/**
 * YYLIVE API trên CMS Node — mount /yylive-api
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const {
  bootstrap,
  listAccounts,
  getAccountByUsername,
  createAccount,
  updateAccount,
  deleteAccount,
  appendProvisionLog,
  diemdanhIndexByAccount,
  diemdanhCmsFields,
  provisionStepLabel,
  YYLIVE_DB_PATH,
  listDailyProfits,
  saveTodayProfit,
  calculateTodayProfit,
  dbRun,
  dbGet,
  dbAll,
} = require('./yylive_db');

/** step name → STT sau khi OK (không need_otp). */
const STEP_TO_PROVISION = {
  register: 1,
  set_pin: 2,
  set_name: 3,
  onboard: 3,
  bind_phone: 4,
  bind_email: 4,
  bind_bank: 5,
};

const PROVISION_PIPELINE = [
  'register',
  'set_pin',
  'set_name',
  'bind_contact',
  'bind_bank',
];
const {
  bootstrap: bootstrapDepositOrders,
  listDepositOrders,
  getDepositOrder,
  updateDepositOrder,
  deleteDepositOrder,
  getDepositOrderQr,
  sumDepositTotalsByUser,
  listPendingDepositUsernames,
  DB_PATH: YYLIVE_DEPOSIT_ORDERS_DB,
} = require('./yylive_deposit_orders');
const {
  bootstrap: bootstrapWithdrawOrders,
  listWithdrawOrders,
  getWithdrawOrder,
  updateWithdrawOrder,
  deleteWithdrawOrder,
  sumWithdrawTotalsByUser,
  DB_PATH: YYLIVE_WITHDRAW_ORDERS_DB,
} = require('./yylive_withdraw_orders');
const { runBridge, YYLIVE_MITM_DIR, BRIDGE_SCRIPT } = require('./yylive_python');

const YYLIVE_CONFIG_PATH =
  process.env.YYLIVE_CONFIG ||
  path.join(YYLIVE_MITM_DIR, 'yylive_config.json');

const DEFAULT_LOGIN_PASSWORD = (
  process.env.YYLIVE_DEFAULT_LOGIN_PASSWORD || 'Valentine1'
).trim();
const DEFAULT_PIN = (process.env.YYLIVE_DEFAULT_PIN || '2702').trim();
const BANK_OPTIONS = [
  { code: 'MSB', name: 'MSB', bankName: 'MSB BANK', bankId: 60022 },
  { code: 'VPB', name: 'VPBank', bankName: 'VPBank', bankId: 30063 },
  { code: 'PGB', name: 'PGbank', bankName: 'PgBank', bankId: 30044 },
  { code: 'VCB', name: 'Vietcombank', bankName: 'VietcomBank', bankId: 30060 },
  { code: 'VIB', name: 'VIB', bankName: 'Vib', bankId: 30056 },
  { code: 'TCB', name: 'Techcombank', bankName: 'TechcomBank', bankId: 30053 },
  { code: 'ACB', name: 'ACB', bankName: 'Acb', bankId: 30018 },
  { code: 'SAB', name: 'SEABANK', bankName: 'SeaBank', bankId: 30050 },
];

function publicRow(row, includeSecrets) {
  if (!row) return null;
  const out = { ...row };
  if (!includeSecrets) {
    if (out.password) out.password = '******';
    if (out.fund_password) out.fund_password = '******';
    if (out.session_auth) out.session_auth = '******';
    if (out.session_json && typeof out.session_json === 'object') {
      out.session_json = { ...out.session_json };
      if (out.session_json.auth) out.session_json.auth = '******';
      if (out.session_json.access_token) out.session_json.access_token = '******';
      if (out.session_json.refresh_token) out.session_json.refresh_token = '******';
    }
  }
  return out;
}

function loadYyliveConfigJsonSafe() {
  if (!fs.existsSync(YYLIVE_CONFIG_PATH)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(YYLIVE_CONFIG_PATH, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch (_) {
    return {};
  }
}

function readWsAccountCount() {
  const cfg = loadYyliveConfigJsonSafe();
  const players = cfg.players && typeof cfg.players === 'object' ? cfg.players : {};
  const n = Number(players.ws_account_count);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 15;
}

function readDepositSlotTtlSec() {
  const cfg = loadYyliveConfigJsonSafe();
  const players = cfg.players && typeof cfg.players === 'object' ? cfg.players : {};
  const n = Number(players.deposit_slot_ttl_sec);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 900;
}

/** Occupied = Đang Chơi ∪ đang nạp trong TTL (không trùng). */
async function getWsSlotOccupancy() {
  const target = readWsAccountCount();
  const depositTtlSec = readDepositSlotTtlSec();
  const playingRows = await dbAll(
    `SELECT username FROM accounts
     WHERE status = 'Đang Chơi' AND TRIM(COALESCE(proxy,'')) != ''`
  );
  const playing = new Set();
  for (const r of playingRows) {
    const u = String(r.username || '').trim();
    if (u) playing.add(u);
  }
  const depositingList = await listPendingDepositUsernames({
    maxAgeSec: depositTtlSec,
  });
  const depositing = new Set();
  for (const u of depositingList) {
    const name = String(u || '').trim();
    if (name) depositing.add(name);
  }
  const occupied = new Set([...playing, ...depositing]);
  return {
    target,
    deposit_slot_ttl_sec: depositTtlSec,
    playing_n: playing.size,
    depositing_n: depositing.size,
    occupied_n: occupied.size,
    need: Math.max(0, target - occupied.size),
    playing: [...playing].sort(),
    depositing: [...depositing].sort(),
    occupied: [...occupied].sort(),
  };
}

async function canClaimWsSlot(username) {
  const user = String(username || '').trim();
  const info = await getWsSlotOccupancy();
  if (!user) return { ok: false, reason: 'username_empty', ...info };
  if (info.occupied.includes(user)) {
    return { ok: true, reason: 'already_occupied', ...info };
  }
  if (info.occupied_n >= info.target) {
    return { ok: false, reason: 'ws_slots_full', ...info };
  }
  return { ok: true, reason: 'ok', ...info };
}

function applyStoredAuthToBody(body, acc) {
  if (!acc || !body) return body;
  if (!body.device_id && acc.device_id) body.device_id = acc.device_id;
  if (!body.session_auth && acc.session_auth) {
    body.session_auth = acc.session_auth;
    body.session_expires_at = acc.session_expires_at || 0;
    body.session_json = acc.session_json || {};
  }
  if (!body.proxy && acc.proxy) body.proxy = acc.proxy;
  if (!body.password && acc.password) body.password = acc.password;
  if (!body.fund_password && !body.pin && acc.fund_password) {
    body.fund_password = acc.fund_password;
  }
  if (!body.phone && acc.phone) body.phone = acc.phone;
  if (!body.email && acc.email) body.email = acc.email;
  if (!body.bind_contact && acc.bind_contact) body.bind_contact = acc.bind_contact;
  if (!body.account_holder && !body.real_name && acc.account_holder) {
    body.account_holder = acc.account_holder;
  }
  if (!body.bank && !body.bank_code && (acc.bank_code || acc.bank_name)) {
    body.bank = acc.bank_code || acc.bank_name;
    body.bank_code = acc.bank_code || acc.bank_name;
  }
  if (!body.account_number && acc.account_number) {
    body.account_number = acc.account_number;
  }
  if (!body.deposit_name && !body.name && acc.account_holder) {
    body.deposit_name = acc.account_holder;
  }
  if (body.provision_step == null && acc.provision_step != null) {
    body.provision_step = Number(acc.provision_step) || 0;
  }
  return body;
}

function resolveProvisionStepFromOut(step, out, prevStep) {
  const prev = Math.max(0, Math.min(5, Number(prevStep) || 0));
  if (!out || !out.ok || out.need_otp) return prev;
  if (out.provision_step != null && Number.isFinite(Number(out.provision_step))) {
    return Math.max(prev, Math.min(5, Number(out.provision_step)));
  }
  if (step === 'onboard' && out.detail && Array.isArray(out.detail.substeps)) {
    let max = prev;
    for (const s of out.detail.substeps) {
      if (!s || !s.ok) break;
      const n = STEP_TO_PROVISION[s.step];
      if (n != null) max = Math.max(max, n);
    }
    return max;
  }
  if (step === 'continue' && Array.isArray(out.steps)) {
    let max = prev;
    for (const s of out.steps) {
      if (!s || !s.ok || s.need_otp) break;
      const key = s.step === 'bind_phone' || s.step === 'bind_email' ? s.step : s.step;
      const n = STEP_TO_PROVISION[key];
      if (n != null) max = Math.max(max, n);
    }
    return max;
  }
  const mapped = STEP_TO_PROVISION[step];
  return mapped != null ? Math.max(prev, mapped) : prev;
}

async function applyProvisionStepPatch(username, step, out, acc, body) {
  if (!username || !out) return null;
  const prev = Number((acc && acc.provision_step) || 0) || 0;
  const patch = {};
  if (body && body.email != null && String(body.email).trim()) {
    patch.email = String(body.email).trim();
  }
  if (body && body.phone != null && String(body.phone).trim()) {
    patch.phone = String(body.phone).trim();
  }
  if (step === 'bind_phone' && out.ok && !out.need_otp) {
    patch.bind_contact = 'phone';
  } else if (step === 'bind_email' && out.ok && !out.need_otp) {
    patch.bind_contact = 'email';
  } else if (body && body.bind_contact) {
    patch.bind_contact = String(body.bind_contact).trim();
  }

  const next = resolveProvisionStepFromOut(step, out, prev);
  if (out.ok && !out.need_otp && next > prev) {
    patch.provision_step = next;
  } else if (out.provision_step != null && out.ok && !out.need_otp) {
    patch.provision_step = Math.max(prev, Number(out.provision_step) || 0);
  }

  if (out.ok && !out.need_otp) {
    if ((step === 'bind_bank' || next >= 5) && next >= 5) {
      patch.status = 'ready';
      patch.provision_step = 5;
    } else if (
      step === 'register' ||
      step === 'onboard' ||
      step === 'set_pin' ||
      step === 'set_name' ||
      (step === 'continue' && next >= 1 && next < 5)
    ) {
      if (!acc || !['Đang Chơi', 'Đủ ngày', 'Hết Tiền', 'Khoá', 'Khóa', 'Khoá Nạp'].includes(acc.status)) {
        if (next >= 1 && next < 5) patch.status = 'registered';
      }
    }
  }

  if (!Object.keys(patch).length) return null;
  const updated = await updateAccount(username, patch);
  out.provision_step = updated ? updated.provision_step : patch.provision_step;
  out.provision_step_label = provisionStepLabel(out.provision_step);
  return updated;
}

/** Chuẩn hoá response nạp → shape UI giống xoso66 (modal QR / CK). */
function enrichDepositForUi(out) {
  const pay = (out && out.pay && typeof out.pay === 'object') ? out.pay : {};
  const order = (out && out.order && typeof out.order === 'object') ? out.order : {};
  const ok = !!(out && out.ok);
  const orderId = order.orderId || out.order_id || pay.order_no || pay.trade_no || '';
  const amount = Number(out.amount_vnd || pay.amount_vnd || out.amount || 0) || 0;
  const bankName = pay.bank_name || '';
  const accountName = pay.account_name || '';
  const accountNo = pay.account_no || '';
  const content = pay.content || '';
  const qrCode = pay.qr_code || '';
  const qrUrl = pay.qr_url || '';
  const jumpUrl = order.jumpUrl || pay.jumpUrl || '';
  let qrBase64 = '';
  if (typeof qrCode === 'string' && qrCode) {
    if (qrCode.startsWith('data:image')) {
      const i = qrCode.indexOf('base64,');
      qrBase64 = i >= 0 ? qrCode.slice(i + 7) : qrCode;
    } else if (/^https?:\/\//i.test(qrCode)) {
      // qrCode là URL ảnh
    } else {
      qrBase64 = qrCode;
    }
  }
  const qrLink =
    qrUrl ||
    (/^https?:\/\//i.test(qrCode) ? qrCode : '') ||
    '';

  const enriched = {
    ...out,
    ok,
    message: ok
      ? 'Tạo lệnh nạp tiền thành công'
      : `Tạo lệnh nạp tiền thất bại: ${(out && (out.error || out.msg)) || 'unknown'}`,
    order_id: orderId,
    amount,
    pay_url: jumpUrl || '',
    trade_no: pay.trade_no || pay.order_no || '',
    qr_base64: qrBase64,
    qr_link: qrLink,
    data: {
      username: (out && out.username) || '',
      orderId,
      order_id: orderId,
      name: accountName,
      accountHolder: accountName,
      receiver: accountNo,
      accountNumber: accountNo,
      amount,
      msg: content,
      transferContent: content,
      bank: bankName,
      type: bankName,
      qr_link: qrLink,
      qrLink,
      qr_base64: qrBase64,
      qrBase64,
      expired: 300,
      pay_url: jumpUrl || '',
      trade_no: pay.trade_no || pay.order_no || '',
    },
  };
  return enriched;
}

async function saveRuntimeFromBridge(username, out) {
  if (!username || !out) return;
  const patch = {};
  if (out.device_id) patch.device_id = String(out.device_id);
  const sess = out.session;
  if (sess && typeof sess === 'object') {
    if (sess.auth) patch.session_auth = String(sess.auth);
    if (sess.expires_at != null) patch.session_expires_at = Number(sess.expires_at) || 0;
    patch.session_json = {
      auth: sess.auth || '',
      access_token: sess.access_token || '',
      refresh_token: sess.refresh_token || '',
      member_id: sess.member_id || '',
      expires_at: sess.expires_at || 0,
    };
  }
  if (!Object.keys(patch).length) return;
  await updateAccount(username, patch);
}

async function upsertFromProvisionBody(body) {
  const username = String(body.username || '').trim();
  if (!username) return null;
  const fields = {
    username,
    password: String(body.password || ''),
    phone: String(body.phone || ''),
    email: String(body.email || ''),
    account_holder: String(body.account_holder || ''),
    fund_password: String(body.fund_password || body.pin || DEFAULT_PIN),
    bank_code: String(body.bank || body.bank_code || ''),
    bank_name: String(body.bank_name || body.bank || body.bank_code || ''),
    account_number: String(body.account_number || ''),
    proxy: String(body.proxy || ''),
    device: String(body.device || ''),
  };
  if (body.bind_contact) fields.bind_contact = String(body.bind_contact || '');
  let acc = await getAccountByUsername(username);
  if (acc) {
    return updateAccount(username, fields);
  }
  return createAccount({ ...fields, status: 'provisioning', provision_step: 0 });
}

function registerYyliveApiRoutes(app, mountPath = '/yylive-api') {
  bootstrap().catch((e) => console.error('[YYLIVE] bootstrap:', e.message));
  bootstrapDepositOrders().catch((e) =>
    console.error('[YYLIVE-DEPOSIT] bootstrap:', e.message)
  );
  bootstrapWithdrawOrders().catch((e) =>
    console.error('[YYLIVE-WITHDRAW] bootstrap:', e.message)
  );
  const router = express.Router();

  router.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      backend: 'cms-node',
      db: YYLIVE_DB_PATH,
      deposit_orders_db: YYLIVE_DEPOSIT_ORDERS_DB,
      withdraw_orders_db: YYLIVE_WITHDRAW_ORDERS_DB,
      mitm: YYLIVE_MITM_DIR,
      bridge: BRIDGE_SCRIPT,
    });
  });

  /** Lợi nhuận theo ngày — giống LC79 /api/daily-profits */
  router.get('/api/daily-profits', async (req, res) => {
    try {
      const from = String(req.query.from || '').trim();
      const to = String(req.query.to || '').trim();
      const limit = req.query.limit;
      const rows = await listDailyProfits({
        from: from || undefined,
        to: to || undefined,
        limit,
      });
      res.json({ ok: true, data: rows });
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message, error: e.message });
    }
  });

  router.post('/api/daily-profits/save', async (req, res) => {
    try {
      const data = await saveTodayProfit();
      res.json({ ok: true, data });
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message, error: e.message });
    }
  });

  router.get('/api/daily-profits/today', async (req, res) => {
    try {
      const data = await calculateTodayProfit();
      res.json({ ok: true, data });
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message, error: e.message });
    }
  });

  router.get('/api/ui-config', (req, res) => {
    res.json({
      needs_api_key: false,
      api_key: '',
      default_login_password: DEFAULT_LOGIN_PASSWORD,
      default_fund_password: DEFAULT_PIN,
      default_pin: DEFAULT_PIN,
      banks: BANK_OPTIONS,
    });
  });

  router.get('/api/banks', (req, res) => {
    res.json({ ok: true, banks: BANK_OPTIONS });
  });

  router.get('/api/accounts', async (req, res) => {
    try {
      const secrets = String(req.query.secrets || '') === 'true' || req.query.secrets === '1';
      const rows = await listAccounts(secrets);
      let depMap = {};
      let wdMap = {};
      let ddMap = {};
      try {
        const dep = await sumDepositTotalsByUser();
        depMap = dep.byUser || {};
      } catch (e) {
        console.warn('[YYLIVE-API] deposit totals:', e.message);
      }
      try {
        const wd = await sumWithdrawTotalsByUser();
        wdMap = wd.byUser || {};
      } catch (e) {
        console.warn('[YYLIVE-API] withdraw totals:', e.message);
      }
      try {
        ddMap = await diemdanhIndexByAccount();
      } catch (e) {
        console.warn('[YYLIVE-API] diemdanh index:', e.message);
      }
      res.json(
        rows.map((r) => {
          const row = publicRow(r, secrets);
          const key = String(row.username || '')
            .trim()
            .toLowerCase();
          const d = depMap[key] || {};
          const w = wdMap[key] || {};
          row.deposit_day_total = Number(d.deposit_day_total) || 0;
          row.deposit_total = Number(d.deposit_total) || 0;
          row.withdraw_day_total = Number(w.withdraw_day_total) || 0;
          row.withdraw_total = Number(w.withdraw_total) || 0;
          Object.assign(row, diemdanhCmsFields(ddMap[key] || null));
          return row;
        })
      );
    } catch (e) {
      res.status(500).json({ detail: e.message });
    }
  });

  /** Check số dư ví (member-wallets) → ghi accounts.balance */
  router.post('/api/accounts/:username/check-balance', async (req, res) => {
    try {
      const username = String(req.params.username || '').trim();
      if (!username) return res.status(400).json({ ok: false, detail: 'username required' });
      const acc = await getAccountByUsername(username);
      if (!acc) return res.status(404).json({ ok: false, detail: 'Không thấy tài khoản' });
      const body = { ...(req.body || {}), username };
      applyStoredAuthToBody(body, acc);
      if (!String(body.proxy || acc.proxy || '').trim()) {
        return res.status(400).json({
          ok: false,
          detail: 'Proxy bắt buộc — gán proxy trước khi check số dư',
        });
      }
      console.log(`[YYLIVE-API] check-balance user=${username}`);
      const out = await runBridge('check_balance', body, 120000);
      await saveRuntimeFromBridge(username, out);
      if (!out || !out.ok) {
        return res.status(400).json({
          ok: false,
          detail: (out && (out.error || out.detail || out.msg)) || 'check balance failed',
          ...out,
        });
      }
      res.json(out);
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message, error: e.message });
    }
  });

  /**
   * Ck trên UI: mặc định flow Đủ ngày (check → rút → điểm danh).
   * Body: { sync_only?: bool, claim?: bool, flow?: bool, delay_sec?: number }
   * - sync_only / claim-only (flow=false): chỉ sync/claim điểm danh cũ
   * - mặc định / flow=true: du_ngay_withdraw
   */
  router.post('/api/accounts/:username/diemdanh', async (req, res) => {
    try {
      const username = String(req.params.username || '').trim();
      if (!username) return res.status(400).json({ detail: 'username required' });
      const body = req.body || {};
      const syncOnly = Boolean(body.sync_only);
      const claimOnly = Boolean(body.claim) && body.flow === false;
      const useFlow = !syncOnly && !claimOnly && body.flow !== false;

      let out;
      if (useFlow) {
        const delaySec =
          body.delay_sec != null && body.delay_sec !== ''
            ? Number(body.delay_sec)
            : 0;
        out = await runBridge(
          'du_ngay_withdraw',
          {
            username,
            delay_sec: Number.isFinite(delaySec) ? delaySec : 0,
            reason: String(body.reason || 'cms_ck'),
            retry_sec: body.retry_sec,
            max_checks: body.max_checks,
            amount_step: body.amount_step,
            min_amount: body.min_amount,
          },
          600000
        );
      } else {
        const claim = Boolean(body.claim);
        out = await runBridge(
          'diemdanh',
          {
            username,
            dry_run: !claim,
            sync_only: !claim,
            force: Boolean(body.force),
            verbose: Boolean(body.verbose),
          },
          180000
        );
      }
      // Trả kèm fields CMS sau sync/claim
      let dd = null;
      try {
        const map = await diemdanhIndexByAccount();
        dd = diemdanhCmsFields(
          map[username.toLowerCase()] || null
        );
      } catch (_) {
        /* ignore */
      }
      res.json({ ...out, diemdanh: dd });
    } catch (e) {
      res.status(500).json({ detail: e.message, ok: false });
    }
  });

  router.post('/api/accounts', async (req, res) => {
    try {
      const body = req.body || {};
      const username = String(body.username || '').trim();
      if (!username) return res.status(400).json({ detail: 'username required' });
      const existing = await getAccountByUsername(username);
      if (existing) {
        const updated = await updateAccount(username, {
          password: body.password,
          phone: body.phone,
          account_holder: body.account_holder,
          fund_password: body.fund_password || body.pin,
          bank_code: body.bank || body.bank_code,
          bank_name: body.bank_name || body.bank || body.bank_code,
          account_number: body.account_number,
          proxy: body.proxy,
          device: body.device,
          status: body.status || existing.status,
        });
        return res.json(publicRow(updated, true));
      }
      const created = await createAccount({
        ...body,
        bank_code: body.bank || body.bank_code,
        bank_name: body.bank_name || body.bank || body.bank_code,
        fund_password: body.fund_password || body.pin || DEFAULT_PIN,
        account_holder: body.account_holder || '',
      });
      res.json(publicRow(created, true));
    } catch (e) {
      res.status(400).json({ detail: e.message });
    }
  });

  router.put('/api/accounts/:username', async (req, res) => {
    try {
      const body = req.body || {};
      const username = decodeURIComponent(req.params.username || '').trim();
      // Chỉ ghi các field thực sự gửi lên — tránh gán NULL vào cột NOT NULL
      // khi UI chỉ đổi status (body = { status }).
      const patch = { ...body };
      delete patch.username;
      delete patch.pin;
      delete patch.bank;
      if (body.fund_password != null || body.pin != null) {
        patch.fund_password = body.fund_password || body.pin;
      } else {
        delete patch.fund_password;
      }
      if (body.bank_code != null || body.bank != null) {
        patch.bank_code = body.bank_code || body.bank;
      } else {
        delete patch.bank_code;
      }
      if (body.bank_name != null || body.bank != null || body.bank_code != null) {
        patch.bank_name = body.bank_name || body.bank || body.bank_code;
      } else {
        delete patch.bank_name;
      }

      // Ép sang Đang Chơi: chặn nếu đủ ws_account_count (tính cả đang nạp)
      const nextStatus = String(patch.status || '').trim();
      if (nextStatus === 'Đang Chơi') {
        const cur = await getAccountByUsername(username);
        const curStatus = String((cur && cur.status) || '').trim();
        if (curStatus !== 'Đang Chơi') {
          const slot = await canClaimWsSlot(username);
          if (!slot.ok) {
            return res.status(409).json({
              detail:
                `Đủ slot ${slot.occupied_n}/${slot.target} ` +
                `(Đang Chơi + đang nạp) — không chuyển Đang Chơi`,
              error: slot.reason,
              ws_slots: {
                target: slot.target,
                occupied_n: slot.occupied_n,
                playing_n: slot.playing_n,
                depositing_n: slot.depositing_n,
              },
            });
          }
        }
      }

      const updated = await updateAccount(username, patch);
      if (!updated) return res.status(404).json({ detail: 'not found' });

      // Chuyển Đủ ngày từ CMS → chạy flow rút + điểm danh (không block response)
      if (nextStatus === 'Đủ ngày' || nextStatus === 'Đủ Ngày') {
        runBridge(
          'du_ngay_withdraw',
          {
            username,
            delay_sec: 0,
            reason: 'cms_status_du_ngay',
          },
          600000
        )
          .then((out) => {
            console.log(
              `[YYLIVE-API] du_ngay after status user=${username} ` +
                `ok=${out && out.ok} action=${out && out.action}`
            );
          })
          .catch((err) => {
            console.warn(
              `[YYLIVE-API] du_ngay after status user=${username}:`,
              err && err.message ? err.message : err
            );
          });
      }

      const secrets =
        String(req.query.secrets || '') === '1' || req.query.secrets === 'true';
      res.json(publicRow(updated, secrets));
    } catch (e) {
      res.status(400).json({ detail: e.message });
    }
  });

  router.delete('/api/accounts/:username', async (req, res) => {
    try {
      const username = decodeURIComponent(req.params.username || '').trim();
      if (!username) return res.status(400).json({ detail: 'username required' });
      const existing = await getAccountByUsername(username);
      if (!existing) return res.status(404).json({ detail: 'not found', ok: false });
      const ok = await deleteAccount(username);
      if (!ok) return res.status(500).json({ detail: 'delete failed', ok: false });
      res.json({ ok: true, username });
    } catch (e) {
      res.status(500).json({ detail: e.message, ok: false });
    }
  });

  router.post('/api/accounts/provision', async (req, res) => {
    try {
      const body = { ...(req.body || {}) };
      let step = String(body.step || '').trim();
      if (!step) return res.status(400).json({ detail: 'step required' });

      let acc = await upsertFromProvisionBody(body);
      const username = (acc && acc.username) || String(body.username || '').trim();
      // Nạp lại (có device_id/session/proxy cũ) rồi gắn vào body bridge
      acc = (username && (await getAccountByUsername(username))) || acc;
      applyStoredAuthToBody(body, acc);

      if (!String(body.proxy || '').trim()) {
        return res.status(400).json({
          ok: false,
          detail:
            'Proxy bắt buộc (host:port:user:pass) — mọi API game phải đi qua proxy, không gọi trực tiếp',
        });
      }

      // continue: API resolve STT → bridge chạy từ bước kế
      if (step === 'continue') {
        const cur = Math.max(0, Math.min(5, Number(acc && acc.provision_step) || 0));
        if (cur >= 5) {
          return res.json({
            ok: true,
            skipped: true,
            username,
            provision_step: 5,
            provision_step_label: provisionStepLabel(5),
            msg: 'Đã hoàn tất (STT 5/5)',
            steps: [{ step: 'continue', ok: true, skipped: true, msg: 'đã đủ 5 bước' }],
          });
        }
        const nextIdx = cur; // 0→register, 1→set_pin, … 3→bind_contact, 4→bind_bank
        const nextStep = PROVISION_PIPELINE[nextIdx];
        if (nextStep === 'bind_contact') {
          const channel = String(body.bind_contact || acc.bind_contact || '')
            .trim()
            .toLowerCase();
          if (channel !== 'phone' && channel !== 'email') {
            return res.json({
              ok: true,
              need_bind_choice: true,
              username,
              provision_step: cur,
              provision_step_label: provisionStepLabel(cur),
              msg: 'Chọn SĐT hoặc Gmail để liên kết (bước 4)',
              steps: [
                {
                  step: 'bind_contact',
                  ok: true,
                  need_bind_choice: true,
                  msg: 'cần chọn SĐT hoặc Gmail',
                },
              ],
            });
          }
          body.bind_contact = channel;
          step = channel === 'email' ? 'bind_email' : 'bind_phone';
          body.step = step;
        } else {
          step = nextStep;
          body.step = step;
        }
        body.from_step = cur + 1;
      }

      // Alias bind_contact → phone|email
      if (step === 'bind_contact') {
        const channel = String(body.bind_contact || '')
          .trim()
          .toLowerCase();
        if (channel !== 'phone' && channel !== 'email') {
          return res.json({
            ok: true,
            need_bind_choice: true,
            username,
            provision_step: Number(acc && acc.provision_step) || 0,
            provision_step_label: provisionStepLabel(
              Number(acc && acc.provision_step) || 0
            ),
            msg: 'Chọn SĐT hoặc Gmail',
            steps: [
              {
                step: 'bind_contact',
                ok: true,
                need_bind_choice: true,
                msg: 'cần chọn SĐT hoặc Gmail',
              },
            ],
          });
        }
        step = channel === 'email' ? 'bind_email' : 'bind_phone';
        body.step = step;
        body.bind_contact = channel;
      }

      console.log(
        `[YYLIVE-API] provision step=${step} user=${username} proxy=yes device_id=${body.device_id || '-'} stt=${(acc && acc.provision_step) || 0}`
      );
      const out = await runBridge('provision', body, 600000);
      out.username = username || null;

      if (username) {
        await saveRuntimeFromBridge(username, out);
        await appendProvisionLog(username, {
          step,
          ok: !!out.ok,
          need_otp: !!out.need_otp,
          skipped: !!out.skipped,
          msg: (out.steps && out.steps[0] && out.steps[0].msg) || out.error || '',
          proxy_used: !!out.proxy_used,
          device_id: out.device_id || '',
          provision_step: out.provision_step,
        });
        await applyProvisionStepPatch(username, step, out, acc, body);
        const fresh = await getAccountByUsername(username);
        if (fresh) {
          out.provision_step = fresh.provision_step;
          out.provision_step_label = provisionStepLabel(fresh.provision_step);
        }
      }

      res.json(out);
    } catch (e) {
      res.status(400).json({ detail: e.message, ok: false });
    }
  });

  router.get('/api/ws-slots', async (req, res) => {
    try {
      const info = await getWsSlotOccupancy();
      res.json({ ok: true, ...info });
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message });
    }
  });

  router.post('/api/deposit', async (req, res) => {
    try {
      const body = { ...(req.body || {}) };
      const username = String(body.username || body.account_id || '').trim();
      if (!username) return res.status(400).json({ ok: false, detail: 'username bắt buộc' });

      const acc = await getAccountByUsername(username);
      if (!acc) return res.status(404).json({ ok: false, detail: 'Không thấy tài khoản' });
      body.username = username;
      applyStoredAuthToBody(body, acc);

      if (!String(body.proxy || '').trim()) {
        return res.status(400).json({
          ok: false,
          detail: 'Proxy bắt buộc — gán proxy cho acc trước khi nạp',
        });
      }

      // Nạp tay CMS: không check ws slot (auto nạp đã gate riêng).

      // amount: bridge tự tính theo nạp ngày (500k target / 100k topup)
      // trừ khi client gửi force_amount + amount
      if (
        body.amount === undefined ||
        body.amount === null ||
        body.amount === '' ||
        body.amount === 'auto'
      ) {
        body.amount = 'auto';
      }

      // send_third_party / use_handler: tạo lệnh + gửi Banking luôn
      console.log(
        `[YYLIVE-API] deposit user=${username} amount=${body.amount} send=${!!(body.send_third_party || body.send || body.use_handler)}`
      );
      const out = await runBridge('deposit', body, 300000);
      await saveRuntimeFromBridge(username, out);
      const ui = enrichDepositForUi(out);
      if (out && out.since_ms != null) {
        ui.since_ms = out.since_ms;
        ui.order_placed_at_ms = out.since_ms;
      }
      if (out && (out.local_order_id != null || out.order_id != null)) {
        ui.local_order_id = out.local_order_id || out.order_id;
        ui.order_id = ui.local_order_id;
      }
      if (out && out.status) ui.status = out.status;
      if (out && out.sent_third_party != null) ui.sent_third_party = out.sent_third_party;
      if (out && out.third_party) ui.third_party = out.third_party;
      if (ui.data && typeof ui.data === 'object') {
        if (out && out.since_ms != null) {
          ui.data.since_ms = out.since_ms;
          ui.data.order_placed_at_ms = out.since_ms;
        }
        if (ui.local_order_id != null) {
          ui.data.local_order_id = ui.local_order_id;
          ui.data.order_id = ui.local_order_id;
        }
      }
      if (!ui.ok) {
        return res.status(400).json(ui);
      }
      res.json(ui);
    } catch (e) {
      res.status(400).json({ ok: false, detail: e.message, error: e.message });
    }
  });

  /** Gửi lệnh nạp đã tạo sang Banking (bên thứ 3). */
  router.post('/api/deposit/send-third-party', async (req, res) => {
    try {
      const body = { ...(req.body || {}) };
      const username = String(body.username || body.account_id || '').trim();
      const orderId = body.order_id || body.orderId || body.local_order_id;
      if (!username) return res.status(400).json({ ok: false, detail: 'username bắt buộc' });
      if (orderId === undefined || orderId === null || orderId === '') {
        return res.status(400).json({ ok: false, detail: 'order_id bắt buộc' });
      }

      const acc = await getAccountByUsername(username);
      if (!acc) return res.status(404).json({ ok: false, detail: 'Không thấy tài khoản' });
      body.username = username;
      body.order_id = orderId;
      // Chỉ cần auth/proxy nếu bridge cần — KHÔNG gắn STK/NH/tên rút của acc
      // (sẽ đè thông tin CK nhận từ lệnh nạp game → sai NH/tên như nap_118).
      applyStoredAuthToBody(body, acc);
      delete body.account_holder;
      delete body.real_name;
      delete body.account_number;
      delete body.bank;
      delete body.bank_code;
      delete body.deposit_name;
      delete body.name;

      console.log(`[YYLIVE-API] send-third-party user=${username} order=${orderId}`);
      const out = await runBridge('send_third_party', body, 120000);
      if (!out.ok) {
        return res.status(400).json({
          ...out,
          detail: out.error || out.msg || 'Gửi bên thứ 3 thất bại',
        });
      }
      res.json(out);
    } catch (e) {
      res.status(400).json({ ok: false, detail: e.message, error: e.message });
    }
  });

  router.post('/api/withdraw', async (req, res) => {
    try {
      const body = { ...(req.body || {}) };
      const username = String(body.username || body.account_id || '').trim();
      const amount = body.amount;
      if (!username) return res.status(400).json({ ok: false, detail: 'username bắt buộc' });
      if (amount === undefined || amount === null || amount === '') {
        return res.status(400).json({ ok: false, detail: 'amount bắt buộc' });
      }

      const acc = await getAccountByUsername(username);
      if (!acc) return res.status(404).json({ ok: false, detail: 'Không thấy tài khoản' });
      body.username = username;
      applyStoredAuthToBody(body, acc);

      if (!String(body.proxy || '').trim()) {
        return res.status(400).json({
          ok: false,
          detail: 'Proxy bắt buộc — gán proxy cho acc trước khi rút',
        });
      }

      // mặc định: tạo lệnh xong detach poll message/list (10s) tới status=2
      if (body.watch_confirm === undefined) body.watch_confirm = true;
      if (body.detach_watch === undefined) body.detach_watch = true;

      console.log(`[YYLIVE-API] withdraw user=${username} amount=${amount}`);
      const timeoutMs = body.wait_confirm ? 1200000 : 300000;
      const out = await runBridge('withdraw', body, timeoutMs);
      await saveRuntimeFromBridge(username, out);
      if (!out.ok) {
        return res.status(400).json({
          ...out,
          detail: out.error || out.msg || 'Rút thất bại',
        });
      }
      res.json(out);
    } catch (e) {
      res.status(400).json({ ok: false, detail: e.message, error: e.message });
    }
  });

  // ---------- Quản lý lệnh nạp (SQLite yylive_deposit_orders.db) ----------
  router.get('/api/deposit-orders', async (req, res) => {
    try {
      const data = await listDepositOrders({
        username: req.query.username,
        status: req.query.status,
        page: req.query.page,
        limit: req.query.limit,
      });
      res.json(data);
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message });
    }
  });

  router.get('/api/deposit-orders/:order_id', async (req, res) => {
    try {
      const row = await getDepositOrder(req.params.order_id);
      if (!row) return res.status(404).json({ ok: false, detail: 'Không tìm thấy lệnh' });
      res.json({ ok: true, data: row, ...row });
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message });
    }
  });

  router.get('/api/deposit-orders/:order_id/qr', async (req, res) => {
    try {
      const payload = await getDepositOrderQr(req.params.order_id);
      if (!payload) {
        return res.status(404).json({ ok: false, error: 'Không tìm thấy lệnh' });
      }
      res.json(payload);
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  router.put('/api/deposit-orders/:order_id', async (req, res) => {
    try {
      const row = await updateDepositOrder(req.params.order_id, req.body || {});
      if (!row) return res.status(404).json({ ok: false, detail: 'Không tìm thấy lệnh' });
      res.json({ ok: true, data: row, ...row });
    } catch (e) {
      res.status(400).json({ ok: false, detail: e.message });
    }
  });

  router.delete('/api/deposit-orders/:order_id', async (req, res) => {
    try {
      const ok = await deleteDepositOrder(req.params.order_id);
      if (!ok) return res.status(404).json({ ok: false, detail: 'Không tìm thấy lệnh' });
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ ok: false, detail: e.message });
    }
  });

  // ---------- Quản lý lệnh rút ----------
  router.get('/api/withdraw-orders', async (req, res) => {
    try {
      const data = await listWithdrawOrders({
        username: req.query.username,
        status: req.query.status,
        page: req.query.page,
        limit: req.query.limit,
      });
      res.json(data);
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message });
    }
  });

  router.get('/api/withdraw-orders/:order_id', async (req, res) => {
    try {
      const row = await getWithdrawOrder(req.params.order_id);
      if (!row) return res.status(404).json({ ok: false, detail: 'Không tìm thấy lệnh' });
      res.json({ ok: true, data: row, ...row });
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message });
    }
  });

  router.put('/api/withdraw-orders/:order_id', async (req, res) => {
    try {
      const row = await updateWithdrawOrder(req.params.order_id, req.body || {});
      if (!row) return res.status(404).json({ ok: false, detail: 'Không tìm thấy lệnh' });
      res.json({ ok: true, data: row, ...row });
    } catch (e) {
      res.status(400).json({ ok: false, detail: e.message });
    }
  });

  router.delete('/api/withdraw-orders/:order_id', async (req, res) => {
    try {
      const ok = await deleteWithdrawOrder(req.params.order_id);
      if (!ok) return res.status(404).json({ ok: false, detail: 'Không tìm thấy lệnh' });
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ ok: false, detail: e.message });
    }
  });

  /**
   * Sau khi bên thứ 3 báo Đã Nạp — poll message/list (operateType=1 → status=2).
   * Body: username, amount?, since_ms (lúc tạo lệnh nạp), wait?
   */
  router.post('/api/poll-deposit', async (req, res) => {
    try {
      const body = { ...(req.body || {}) };
      const username = String(body.username || body.account_id || '').trim();
      if (!username) return res.status(400).json({ ok: false, detail: 'username bắt buộc' });

      const acc = await getAccountByUsername(username);
      if (!acc) return res.status(404).json({ ok: false, detail: 'Không thấy tài khoản' });
      body.username = username;
      applyStoredAuthToBody(body, acc);

      if (!String(body.proxy || '').trim()) {
        return res.status(400).json({
          ok: false,
          detail: 'Proxy bắt buộc — gán proxy cho acc trước khi poll nạp',
        });
      }

      if (body.detach === undefined && !body.wait && !body.wait_confirm) {
        body.detach = true;
      }

      console.log(
        `[YYLIVE-API] poll-deposit user=${username} amount=${body.amount || '-'} since_ms=${body.since_ms || '-'}`
      );
      const timeoutMs = body.wait || body.wait_confirm ? 1200000 : 120000;
      const out = await runBridge('poll_deposit', body, timeoutMs);
      await saveRuntimeFromBridge(username, out);
      if (!out.ok) {
        return res.status(400).json({
          ...out,
          detail: out.error || out.msg || 'Poll nạp thất bại',
        });
      }
      res.json(out);
    } catch (e) {
      res.status(400).json({ ok: false, detail: e.message, error: e.message });
    }
  });

  // ---------- Lì Xì (red-packets 18:05 / 20:05 / 22:05) ----------
  function todayVnYmd() {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  }

  async function ensureLixiHistoryTable() {
    await dbRun(`
      CREATE TABLE IF NOT EXISTS lixi_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        slot TEXT NOT NULL DEFAULT '',
        live_id TEXT NOT NULL DEFAULT '',
        anchor_id TEXT NOT NULL DEFAULT '',
        live_name TEXT NOT NULL DEFAULT '',
        won INTEGER NOT NULL DEFAULT 0,
        amount_api INTEGER NOT NULL DEFAULT 0,
        amount_vnd INTEGER NOT NULL DEFAULT 0,
        record_id TEXT NOT NULL DEFAULT '',
        issue_id TEXT NOT NULL DEFAULT '',
        status_type TEXT NOT NULL DEFAULT '',
        result_msg TEXT NOT NULL DEFAULT '',
        balance_vnd REAL,
        response_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      )
    `);
    await dbRun(
      'CREATE INDEX IF NOT EXISTS idx_lixi_hist_user ON lixi_history(username)'
    );
    await dbRun(
      'CREATE INDEX IF NOT EXISTS idx_lixi_hist_slot ON lixi_history(slot)'
    );
  }

  function loadYyliveConfigJson() {
    if (!fs.existsSync(YYLIVE_CONFIG_PATH)) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(YYLIVE_CONFIG_PATH, 'utf8'));
      return raw && typeof raw === 'object' ? raw : {};
    } catch (e) {
      throw new Error(`Không đọc yylive_config: ${e.message}`);
    }
  }

  function saveYyliveConfigJson(cfg) {
    fs.mkdirSync(path.dirname(YYLIVE_CONFIG_PATH), { recursive: true });
    fs.writeFileSync(
      YYLIVE_CONFIG_PATH,
      JSON.stringify(cfg, null, 2) + '\n',
      'utf8'
    );
  }

  function readLixiEnabled() {
    const cfg = loadYyliveConfigJson();
    const block = cfg.lixi && typeof cfg.lixi === 'object' ? cfg.lixi : {};
    const slots = Array.isArray(block.slots)
      ? block.slots.map(String)
      : ['18:05', '20:05', '22:05'];
    const statuses = Array.isArray(block.statuses)
      ? block.statuses.map(String)
      : ['Đủ ngày', 'Đang Chơi', 'Hết Tiền'];
    return {
      enabled: block.enabled !== false,
      slots,
      statuses,
      gap_sec: Number(block.gap_sec != null ? block.gap_sec : 2),
      room_name: String(block.room_name || ''),
    };
  }

  function writeLixiEnabled(enabled) {
    const cfg = loadYyliveConfigJson();
    if (!cfg.lixi || typeof cfg.lixi !== 'object') {
      cfg.lixi = {
        enabled: true,
        slots: ['18:05', '20:05', '22:05'],
        statuses: ['Đủ ngày', 'Đang Chơi', 'Hết Tiền'],
        gap_sec: 2.0,
        room_name: '',
      };
    }
    cfg.lixi.enabled = Boolean(enabled);
    saveYyliveConfigJson(cfg);
    return readLixiEnabled();
  }

  router.get('/api/lixi/enabled', (req, res) => {
    try {
      res.json({ ok: true, ...readLixiEnabled() });
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message });
    }
  });

  router.put('/api/lixi/enabled', (req, res) => {
    try {
      const body = req.body || {};
      const en =
        body.enabled === true ||
        body.enabled === 1 ||
        body.enabled === '1' ||
        body.enabled === 'true';
      const out = writeLixiEnabled(en);
      res.json({ ok: true, ...out });
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message });
    }
  });

  router.get('/api/lixi/stats', async (req, res) => {
    try {
      await ensureLixiHistoryTable();
      const day = todayVnYmd();
      const row = await dbGet(
        `SELECT
           COALESCE(SUM(amount_vnd), 0) AS today_amount,
           COUNT(*) AS today_success_count
         FROM lixi_history
         WHERE won = 1 AND slot LIKE ?`,
        [`${day}_%`]
      );
      res.json({
        ok: true,
        vn_day: day,
        today_amount: Number(row?.today_amount) || 0,
        today_success_count: Number(row?.today_success_count) || 0,
        ...readLixiEnabled(),
      });
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message });
    }
  });

  router.get('/api/lixi/claims', async (req, res) => {
    try {
      await ensureLixiHistoryTable();
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || 50));
      const date = String(req.query.date || '').trim();
      const username = String(req.query.username || '').trim();
      const status = String(req.query.status || '').trim();
      const where = [];
      const params = [];
      if (date) {
        where.push('slot LIKE ?');
        params.push(`${date}_%`);
      }
      if (username) {
        where.push('username LIKE ? COLLATE NOCASE');
        params.push(`%${username}%`);
      }
      if (status === 'WIN' || status === 'won' || status === 'success') {
        where.push('won = 1');
      } else if (
        status === 'MISS' ||
        status === 'fail' ||
        status === 'already' ||
        status === 'error'
      ) {
        where.push('won = 0');
        if (status === 'already') {
          where.push(
            "(result_msg LIKE '%type=8%' OR result_msg LIKE '%already%')"
          );
        } else if (status === 'error') {
          where.push("result_msg LIKE 'error:%'");
        } else if (status === 'MISS' || status === 'fail') {
          where.push(
            "(IFNULL(result_msg,'') NOT LIKE 'error:%' AND IFNULL(result_msg,'') NOT LIKE '%type=8%')"
          );
        }
      }
      const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
      const totalRow = await dbGet(
        `SELECT COUNT(*) AS c FROM lixi_history${clause}`,
        params
      );
      const sumFiltered = await dbGet(
        `SELECT COALESCE(SUM(CASE WHEN won = 1 THEN amount_vnd ELSE 0 END), 0) AS s
         FROM lixi_history${clause}`,
        params
      );
      const sumAll = await dbGet(
        `SELECT COALESCE(SUM(amount_vnd), 0) AS s FROM lixi_history WHERE won = 1`
      );
      const offset = (page - 1) * limit;
      const rows = await dbAll(
        `SELECT * FROM lixi_history${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );
      res.json({
        ok: true,
        total: Number(totalRow?.c) || 0,
        page,
        limit,
        rows,
        total_amount_filtered: Number(sumFiltered?.s) || 0,
        total_amount_all: Number(sumAll?.s) || 0,
      });
    } catch (e) {
      res.status(500).json({ ok: false, detail: e.message });
    }
  });

  app.use(mountPath, router);
}

module.exports = {
  registerYyliveApiRoutes,
  BANK_OPTIONS,
  DEFAULT_PIN,
  enrichDepositForUi,
  DEFAULT_LOGIN_PASSWORD,
};
