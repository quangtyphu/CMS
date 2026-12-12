/**
 * YYLIVE SQLite — CMS/game_data/yylive.db
 * PK = username (không dùng id).
 */
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

const CMS_GAME_DATA = path.join(__dirname, '..', 'game_data');
const YYLIVE_DB_PATH =
  process.env.YYLIVE_DB || path.join(CMS_GAME_DATA, 'yylive.db');

let _ready = null;

function nowIso() {
  return new Date().toISOString();
}

function ensureDirs() {
  fs.mkdirSync(CMS_GAME_DATA, { recursive: true });
}

const db = new sqlite3.Database(YYLIVE_DB_PATH, (err) => {
  db.run('PRAGMA busy_timeout=5000');
  db.run('PRAGMA synchronous=NORMAL');
  ensureDirs();
  if (err) console.error('[YYLIVE] DB:', err.message);
  else console.log(`[YYLIVE] DB → ${YYLIVE_DB_PATH}`);
});

function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function dbGet(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row || null);
    });
  });
}

function dbAll(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
}

async function migrateDropIdIfNeeded() {
  const table = await dbGet(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='accounts'"
  );
  if (!table) return;
  const cols = await dbAll('PRAGMA table_info(accounts)');
  const names = new Set(cols.map((c) => c.name));
  if (!names.has('id')) return;

  console.log('[YYLIVE] migrate accounts: drop id → PK username');
  await dbRun(`
    CREATE TABLE IF NOT EXISTS accounts_v2 (
      username TEXT PRIMARY KEY COLLATE NOCASE,
      password TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      account_holder TEXT NOT NULL DEFAULT '',
      fund_password TEXT NOT NULL DEFAULT '',
      bank_code TEXT NOT NULL DEFAULT '',
      bank_name TEXT NOT NULL DEFAULT '',
      account_number TEXT NOT NULL DEFAULT '',
      proxy TEXT NOT NULL DEFAULT '',
      device TEXT NOT NULL DEFAULT '',
      device_id TEXT NOT NULL DEFAULT '',
      session_auth TEXT NOT NULL DEFAULT '',
      session_expires_at REAL NOT NULL DEFAULT 0,
      session_json TEXT NOT NULL DEFAULT '{}',
      balance REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'new',
      provision_log TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  await dbRun(`
    INSERT OR REPLACE INTO accounts_v2 (
      username, password, phone, account_holder, fund_password,
      bank_code, bank_name, account_number, proxy, device, balance, status,
      provision_log, created_at, updated_at
    )
    SELECT
      username, password, phone, account_holder, fund_password,
      bank_code, bank_name, account_number, proxy, device, balance, status,
      provision_log, created_at, updated_at
    FROM accounts
    WHERE username IS NOT NULL AND TRIM(username) != ''
  `);
  await dbRun('DROP TABLE accounts');
  await dbRun('ALTER TABLE accounts_v2 RENAME TO accounts');
}

async function migrateSessionDeviceColumns() {
  const table = await dbGet(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='accounts'"
  );
  if (!table) return;
  const cols = await dbAll('PRAGMA table_info(accounts)');
  const names = new Set(cols.map((c) => c.name));
  const adds = [
    ['device_id', "TEXT NOT NULL DEFAULT ''"],
    ['session_auth', "TEXT NOT NULL DEFAULT ''"],
    ['session_expires_at', 'REAL NOT NULL DEFAULT 0'],
    ['session_json', "TEXT NOT NULL DEFAULT '{}'"],
    // Tổng cược ngày (VND) — reset 00:00 giờ VN (bot ghi + lazy theo bet_day_date)
    ['bet_day_total', 'REAL NOT NULL DEFAULT 0'],
    ['bet_day_date', "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [col, typ] of adds) {
    if (names.has(col)) continue;
    await dbRun(`ALTER TABLE accounts ADD COLUMN ${col} ${typ}`);
    console.log(`[YYLIVE] accounts +${col}`);
  }
}

/** provision_step 0–5 + email / bind_contact cho resume + liên kết SĐT|Gmail. */
async function migrateProvisionStepColumns() {
  const table = await dbGet(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='accounts'"
  );
  if (!table) return;
  const cols = await dbAll('PRAGMA table_info(accounts)');
  const names = new Set(cols.map((c) => c.name));
  const adds = [
    ['provision_step', 'INTEGER NOT NULL DEFAULT 0'],
    ['email', "TEXT NOT NULL DEFAULT ''"],
    ['bind_contact', "TEXT NOT NULL DEFAULT ''"],
  ];
  let added = false;
  for (const [col, typ] of adds) {
    if (names.has(col)) continue;
    await dbRun(`ALTER TABLE accounts ADD COLUMN ${col} ${typ}`);
    console.log(`[YYLIVE] accounts +${col}`);
    added = true;
  }
  // Backfill heuristic: status vận hành / đã có STK → coi đủ 5 bước
  // (SQLite LOWER không fold Đ/đ đúng → so khớp status exact + ASCII)
  await dbRun(`
    UPDATE accounts SET provision_step = 5
    WHERE provision_step < 5
      AND (
        TRIM(COALESCE(status,'')) IN (
          'ready', 'bank_linked', 'Ready', 'READY',
          'Đủ ngày', 'Đủ Ngày', 'đủ ngày',
          'Đang Chơi', 'Đang chơi',
          'Hết Tiền', 'Hết tiền',
          'Khoá', 'Khóa', 'Khoá Nạp', 'Khóa Nạp'
        )
        OR LOWER(TRIM(COALESCE(status,''))) IN (
          'ready', 'bank_linked'
        )
        OR (
          TRIM(COALESCE(account_number,'')) != ''
          AND (
            TRIM(COALESCE(bank_code,'')) != ''
            OR TRIM(COALESCE(bank_name,'')) != ''
          )
          AND (
            TRIM(COALESCE(phone,'')) != ''
            OR TRIM(COALESCE(email,'')) != ''
          )
        )
      )
  `);
  await dbRun(`
    UPDATE accounts SET provision_step = 3
    WHERE provision_step = 0
      AND LOWER(TRIM(COALESCE(status,''))) = 'registered'
  `);
  if (added) {
    console.log('[YYLIVE] provision_step columns added + backfill');
  }
}

const PROVISION_STEP_LABELS = {
  0: 'Chưa bắt đầu',
  1: 'Đăng ký',
  2: 'PIN',
  3: 'Tên',
  4: 'Liên kết SĐT/Gmail',
  5: 'Bank',
};

function provisionStepLabel(step) {
  const n = Math.max(0, Math.min(5, Number(step) || 0));
  return PROVISION_STEP_LABELS[n] || String(n);
}

/** YYYY-MM-DD theo giờ Việt Nam (UTC+7). */
function vnToday() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  return `${y}-${m}-${d}`;
}

/** Ngày hôm qua theo giờ VN (YYYY-MM-DD). */
function vnYesterday() {
  const today = vnToday();
  const noon = Date.parse(`${today}T12:00:00+07:00`);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(
    new Date(noon - 86400000)
  );
}

/** Nếu bet_day_date ≠ hôm nay VN → coi total = 0 khi trả API (lazy, không bắt buộc bot). */
function effectiveBetDayTotal(row) {
  const today = vnToday();
  const d = String(row?.bet_day_date || '').trim();
  if (d && d === today) return Number(row.bet_day_total) || 0;
  return 0;
}

async function ensureDiemdanhTable() {
  await dbRun(`
    CREATE TABLE IF NOT EXISTS account_diemdanh (
      username TEXT PRIMARY KEY COLLATE NOCASE,
      activity_id INTEGER NOT NULL DEFAULT 90003,
      current_day INTEGER NOT NULL DEFAULT 0,
      today_claimed INTEGER NOT NULL DEFAULT 0,
      synced_day TEXT NOT NULL DEFAULT '',
      day1_status INTEGER,
      day2_status INTEGER,
      day3_status INTEGER,
      day4_status INTEGER,
      day5_status INTEGER,
      day6_status INTEGER,
      day7_status INTEGER,
      reward INTEGER NOT NULL DEFAULT 0,
      recharge_progress REAL NOT NULL DEFAULT 0,
      recharge_need REAL NOT NULL DEFAULT 0,
      consumption_progress REAL NOT NULL DEFAULT 0,
      consumption_need REAL NOT NULL DEFAULT 0,
      last_award_api REAL NOT NULL DEFAULT 0,
      last_award_vnd REAL NOT NULL DEFAULT 0,
      last_claim_day INTEGER NOT NULL DEFAULT 0,
      last_claim_vn_day TEXT NOT NULL DEFAULT '',
      synced_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    )
  `);
  await migrateDiemdanhLastClaimCols();
}

/** account_diemdanh: lưu ngày vừa điểm danh (để CMS hiện ô «chưa» hôm sau — giống MINI xoso66). */
async function migrateDiemdanhLastClaimCols() {
  const table = await dbGet(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='account_diemdanh'"
  );
  if (!table) return;
  const cols = await dbAll('PRAGMA table_info(account_diemdanh)');
  const names = new Set(cols.map((c) => c.name));
  if (!names.has('last_claim_vn_day')) {
    await dbRun(
      "ALTER TABLE account_diemdanh ADD COLUMN last_claim_vn_day TEXT NOT NULL DEFAULT ''"
    );
    console.log('[YYLIVE] account_diemdanh +last_claim_vn_day');
  }
  if (!names.has('last_claim_day')) {
    await dbRun(
      'ALTER TABLE account_diemdanh ADD COLUMN last_claim_day INTEGER NOT NULL DEFAULT 0'
    );
    console.log('[YYLIVE] account_diemdanh +last_claim_day');
  }
  // Backfill từ chuỗi ✓ D1..DN khi chưa có last_claim (idempotent)
  const rows = await dbAll(
    `SELECT username, today_claimed, synced_day,
      day1_status, day2_status, day3_status, day4_status,
      day5_status, day6_status, day7_status
     FROM account_diemdanh
     WHERE IFNULL(last_claim_day, 0) = 0
       AND TRIM(IFNULL(last_claim_vn_day, '')) = ''`
  );
  const today = vnToday();
  const yest = vnYesterday();
  let n = 0;
  for (const r of rows || []) {
    let prefix = 0;
    for (let i = 1; i <= 7; i++) {
      if (parseInt(r[`day${i}_status`], 10) === 4) prefix = i;
      else break;
    }
    if (prefix <= 0) continue;
    const synced = String(r.synced_day || '').trim();
    const claimedToday =
      Number(r.today_claimed) === 1 && (!synced || synced === today);
    const claimDay = claimedToday ? today : synced && synced < today ? synced : yest;
    await dbRun(
      `UPDATE account_diemdanh
       SET last_claim_day = ?, last_claim_vn_day = ?
       WHERE username = ? COLLATE NOCASE
         AND IFNULL(last_claim_day, 0) = 0`,
      [prefix, claimDay, r.username]
    );
    n += 1;
  }
  if (n) console.log(`[YYLIVE] account_diemdanh backfill last_claim: ${n} rows`);
}

/**
 * API day status → badge CMS (giống MINI xoso66).
 * YYLive: 4=đã, 2=claimable, 1=chưa.
 */
function diemdanhDayBadge(day, status, { orphan = false, todayWait = false } = {}) {
  if (todayWait) {
    const st =
      status === null || status === undefined || status === ''
        ? 0
        : parseInt(status, 10);
    if (st !== 4) {
      return {
        day,
        status: Number.isFinite(st) ? st : 0,
        label: st === 2 ? '!' : '○',
        css: st === 2 ? 'mini-claim' : 'mini-today-wait',
        orphan: false,
      };
    }
  }
  if (status === null || status === undefined || status === '') {
    return { day, status: null, label: '—', css: 'mini-none', orphan: false };
  }
  const st = parseInt(status, 10);
  if (st === 4) {
    if (orphan) {
      return { day, status: st, label: 'cũ', css: 'mini-orphan', orphan: true };
    }
    return { day, status: st, label: '✓', css: 'mini-done', orphan: false };
  }
  if (st === 2) return { day, status: st, label: '!', css: 'mini-claim', orphan: false };
  if (st === 1) return { day, status: st, label: '○', css: 'mini-pending', orphan: false };
  return { day, status: st, label: '○', css: 'mini-pending', orphan: false };
}

/**
 * Fields CMS cột Điểm danh — logic hiển thị theo last_claim_* giống MINI xoso66.
 * Nhận DN → D1..DN xanh; ô kế = DN+1 (đỏ nếu hôm nay chưa nhận).
 */
function diemdanhCmsFields(row) {
  if (!row) {
    return {
      diemdanh_current_day: 0,
      diemdanh_today_claimed: false,
      diemdanh_synced_day: '',
      diemdanh_week_days: [1, 2, 3, 4, 5, 6, 7].map((d) =>
        diemdanhDayBadge(d, null)
      ),
      diemdanh_synced_at: '',
      diemdanh_last_claim_day: 0,
      diemdanh_last_claim_vn_day: null,
    };
  }

  const syncedDay = String(row.synced_day || '').trim();
  const apiCurrent = Number(row.current_day) || 0;
  const dayStatuses = [];
  for (let i = 1; i <= 7; i++) dayStatuses.push(row[`day${i}_status`]);

  const lastClaimN = parseInt(row.last_claim_day, 10) || 0;
  const lastClaimD = String(row.last_claim_vn_day || '').trim();
  // Ưu tiên ngày đã lưu (giống xoso66); fallback today_claimed + synced_day
  let claimedToday = !!lastClaimD && lastClaimD === vnToday();
  if (!lastClaimD) {
    claimedToday = Number(row.today_claimed) === 1;
    if (syncedDay && syncedDay !== vnToday()) claimedToday = false;
  }

  // Hiển thị theo ngày đã lưu: nhận DN → D1..DN xanh; ô kế = DN+1.
  // Hôm qua nhận D7 → hôm nay chu kỳ mới: D1 đỏ (không giữ ✓ tuần cũ).
  // Chỉ coi đứt chuỗi khi bỏ ≥1 ngày lịch (lastClaim < hôm qua) + API về D1.
  const newCycle = lastClaimN >= 7 && !claimedToday;
  const streakBroken =
    !!lastClaimD &&
    lastClaimD < vnYesterday() &&
    apiCurrent === 1 &&
    lastClaimN > 1;
  const doneThrough = newCycle || streakBroken ? 0 : lastClaimN > 0 ? lastClaimN : 0;

  let currentDay;
  let todayWait;
  if (lastClaimN > 0) {
    if (claimedToday) {
      if (lastClaimN >= 7) {
        currentDay = 7;
        todayWait = false;
      } else {
        currentDay = lastClaimN + 1;
        todayWait = false;
      }
    } else if (newCycle || streakBroken) {
      currentDay = 1;
      todayWait = true;
    } else {
      currentDay = lastClaimN + 1;
      todayWait = true;
    }
  } else {
    currentDay = apiCurrent;
    const curSt =
      currentDay > 0 && currentDay <= 7
        ? parseInt(dayStatuses[currentDay - 1], 10)
        : null;
    todayWait = currentDay > 0 && curSt !== 4 && curSt !== 2;
  }

  const badges = [];
  for (let i = 1; i <= 7; i++) {
    if (doneThrough > 0 && i <= doneThrough) {
      badges.push({ day: i, status: 4, label: '✓', css: 'mini-done', orphan: false });
      continue;
    }
    let apiSt = dayStatuses[i - 1];
    // ✓ API ngoài chuỗi đã lưu → không tin (đứt chuỗi cũ / stale)
    if (parseInt(apiSt, 10) === 4 && (doneThrough <= 0 || i > doneThrough)) {
      apiSt = 1;
    }
    badges.push(
      diemdanhDayBadge(i, apiSt, {
        orphan: false,
        todayWait: todayWait && i === currentDay,
      })
    );
  }

  return {
    diemdanh_current_day: currentDay,
    diemdanh_today_claimed: claimedToday,
    diemdanh_synced_day: syncedDay,
    diemdanh_week_days: badges,
    diemdanh_reward: Number(row.reward) === 1,
    diemdanh_synced_at: String(row.synced_at || ''),
    diemdanh_last_award_vnd: Number(row.last_award_vnd) || 0,
    diemdanh_last_claim_day: lastClaimN,
    diemdanh_last_claim_vn_day: lastClaimD || null,
  };
}

async function diemdanhIndexByAccount() {
  await bootstrap();
  const rows = await dbAll('SELECT * FROM account_diemdanh');
  const map = Object.create(null);
  for (const r of rows) {
    const key = String(r.username || '')
      .trim()
      .toLowerCase();
    if (!key) continue;
    map[key] = r;
  }
  return map;
}

async function bootstrap() {
  if (_ready) return _ready;
  _ready = (async () => {
    ensureDirs();
    await migrateDropIdIfNeeded();
    await dbRun(`
      CREATE TABLE IF NOT EXISTS accounts (
        username TEXT PRIMARY KEY COLLATE NOCASE,
        password TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL DEFAULT '',
        bind_contact TEXT NOT NULL DEFAULT '',
        account_holder TEXT NOT NULL DEFAULT '',
        fund_password TEXT NOT NULL DEFAULT '',
        bank_code TEXT NOT NULL DEFAULT '',
        bank_name TEXT NOT NULL DEFAULT '',
        account_number TEXT NOT NULL DEFAULT '',
        proxy TEXT NOT NULL DEFAULT '',
        device TEXT NOT NULL DEFAULT '',
        device_id TEXT NOT NULL DEFAULT '',
        session_auth TEXT NOT NULL DEFAULT '',
        session_expires_at REAL NOT NULL DEFAULT 0,
        session_json TEXT NOT NULL DEFAULT '{}',
        balance REAL NOT NULL DEFAULT 0,
        bet_day_total REAL NOT NULL DEFAULT 0,
        bet_day_date TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'new',
        provision_step INTEGER NOT NULL DEFAULT 0,
        provision_log TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    await migrateSessionDeviceColumns();
    await migrateProvisionStepColumns();
    await ensureDiemdanhTable();
    await ensureDailyProfitsTable();
  })();
  return _ready;
}

function rowToAccount(row, includeSecrets = true) {
  if (!row) return null;
  let provision_log = [];
  try {
    provision_log = JSON.parse(row.provision_log || '[]');
  } catch (_) {
    provision_log = [];
  }
  let session_json = {};
  try {
    session_json = JSON.parse(row.session_json || '{}');
  } catch (_) {
    session_json = {};
  }
  const provision_step = Math.max(0, Math.min(5, Number(row.provision_step) || 0));
  const out = {
    username: row.username || '',
    password: row.password || '',
    phone: row.phone || '',
    email: row.email || '',
    bind_contact: row.bind_contact || '',
    account_holder: row.account_holder || '',
    fund_password: row.fund_password || '',
    bank_code: row.bank_code || '',
    bank_name: row.bank_name || '',
    account_number: row.account_number || '',
    proxy: row.proxy || '',
    device: row.device || '',
    device_id: row.device_id || '',
    session_auth: row.session_auth || '',
    session_expires_at: Number(row.session_expires_at) || 0,
    session_json,
    balance: Number(row.balance) || 0,
    bet_day_total: effectiveBetDayTotal(row),
    bet_day_date: String(row.bet_day_date || ''),
    status: row.status || 'new',
    provision_step,
    provision_step_label: provisionStepLabel(provision_step),
    provision_log,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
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

async function listAccounts(includeSecrets = false) {
  await bootstrap();
  const rows = await dbAll('SELECT * FROM accounts ORDER BY username COLLATE NOCASE');
  return rows.map((r) => rowToAccount(r, includeSecrets));
}

async function getAccountByUsername(username) {
  await bootstrap();
  const u = String(username || '').trim();
  if (!u) return null;
  const row = await dbGet(
    'SELECT * FROM accounts WHERE username = ? COLLATE NOCASE',
    [u]
  );
  return rowToAccount(row, true);
}

/** Alias — key = username. */
async function getAccount(username) {
  return getAccountByUsername(username);
}

async function createAccount(payload) {
  await bootstrap();
  const now = nowIso();
  const p = payload || {};
  const username = String(p.username || '').trim();
  if (!username) throw new Error('username required');
  const provision_step = Math.max(
    0,
    Math.min(5, Number(p.provision_step) || 0)
  );
  await dbRun(
    `INSERT INTO accounts (
      username, password, phone, email, bind_contact, account_holder, fund_password,
      bank_code, bank_name, account_number, proxy, device,
      device_id, session_auth, session_expires_at, session_json,
      balance, status, provision_step, provision_log, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      username,
      String(p.password || ''),
      String(p.phone || ''),
      String(p.email || ''),
      String(p.bind_contact || ''),
      String(p.account_holder || ''),
      String(p.fund_password || ''),
      String(p.bank_code || p.bank || ''),
      String(p.bank_name || p.bank || ''),
      String(p.account_number || ''),
      String(p.proxy || ''),
      String(p.device || ''),
      String(p.device_id || ''),
      String(p.session_auth || ''),
      Number(p.session_expires_at) || 0,
      typeof p.session_json === 'string'
        ? p.session_json
        : JSON.stringify(p.session_json || {}),
      Number(p.balance) || 0,
      String(p.status || 'new'),
      provision_step,
      JSON.stringify(p.provision_log || []),
      now,
      now,
    ]
  );
  return getAccountByUsername(username);
}

async function updateAccount(username, fields) {
  await bootstrap();
  const u = String(username || '').trim();
  if (!u) return null;
  const allowed = new Set([
    'password',
    'phone',
    'email',
    'bind_contact',
    'account_holder',
    'fund_password',
    'bank_code',
    'bank_name',
    'account_number',
    'proxy',
    'device',
    'device_id',
    'session_auth',
    'session_expires_at',
    'session_json',
    'balance',
    'bet_day_total',
    'bet_day_date',
    'status',
    'provision_step',
    'provision_log',
  ]);
  const patch = { ...(fields || {}) };
  // Sửa tổng cược ngày từ UI → gắn ngày VN hôm nay (tránh lazy đọc ra 0)
  if (Object.prototype.hasOwnProperty.call(patch, 'bet_day_total')) {
    patch.bet_day_total = Number(patch.bet_day_total) || 0;
    if (patch.bet_day_date == null || String(patch.bet_day_date).trim() === '') {
      patch.bet_day_date = vnToday();
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'provision_step')) {
    patch.provision_step = Math.max(
      0,
      Math.min(5, Number(patch.provision_step) || 0)
    );
  }
  const parts = [];
  const vals = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!allowed.has(k)) continue;
    if (v === undefined) continue;
    if (k === 'provision_log') {
      parts.push('provision_log = ?');
      vals.push(typeof v === 'string' ? v : JSON.stringify(v || []));
      continue;
    }
    if (k === 'session_json') {
      parts.push('session_json = ?');
      vals.push(typeof v === 'string' ? v : JSON.stringify(v || {}));
      continue;
    }
    parts.push(`${k} = ?`);
    vals.push(v == null ? '' : v);
  }
  if (!parts.length) return getAccountByUsername(u);
  parts.push('updated_at = ?');
  vals.push(nowIso());
  vals.push(u);
  await dbRun(
    `UPDATE accounts SET ${parts.join(', ')} WHERE username = ? COLLATE NOCASE`,
    vals
  );
  return getAccountByUsername(u);
}

async function appendProvisionLog(username, entry) {
  const acc = await getAccountByUsername(username);
  if (!acc) return null;
  const log = Array.isArray(acc.provision_log) ? acc.provision_log : [];
  log.push({ ...entry, at: nowIso() });
  return updateAccount(username, { provision_log: log });
}

async function deleteAccount(username) {
  await bootstrap();
  const u = String(username || '').trim();
  if (!u) return false;
  const r = await dbRun(
    'DELETE FROM accounts WHERE username = ? COLLATE NOCASE',
    [u]
  );
  if (r.changes > 0) {
    try {
      await ensureDiemdanhTable();
      await dbRun(
        'DELETE FROM account_diemdanh WHERE username = ? COLLATE NOCASE',
        [u]
      );
    } catch (_) {
      /* bảng điểm danh có thể chưa có */
    }
  }
  return r.changes > 0;
}

async function ensureDailyProfitsTable() {
  await dbRun(`CREATE TABLE IF NOT EXISTS daily_profits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL UNIQUE,
    total_deposit INTEGER DEFAULT 0,
    total_withdraw INTEGER DEFAULT 0,
    deposit_day INTEGER DEFAULT 0,
    withdraw_day INTEGER DEFAULT 0,
    total_balance INTEGER DEFAULT 0,
    profit INTEGER DEFAULT 0,
    total_bet_day INTEGER DEFAULT 0,
    account_count INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  )`);
}

function _sumUserMap(byUser, totalKey, dayKey, allowSet = null) {
  let total = 0;
  let day = 0;
  for (const [uname, u] of Object.entries(byUser || {})) {
    if (allowSet && !allowSet.has(uname)) continue;
    total += Number(u[totalKey]) || 0;
    day += Number(u[dayKey]) || 0;
  }
  return { total, day };
}

/** Username trong accounts (lower) — bỏ đơn test/smoke không thuộc CMS. */
async function accountUsernameSet() {
  const rows = await dbAll(
    `SELECT lower(trim(username)) AS u FROM accounts WHERE trim(COALESCE(username, '')) != ''`
  );
  return new Set((rows || []).map((r) => String(r.u || '').trim()).filter(Boolean));
}

/** Snapshot lợi nhuận hôm nay VN — profit = rút + số dư − nạp (VND), chỉ acc CMS. */
async function calculateTodayProfit() {
  await bootstrap();
  await ensureDailyProfitsTable();
  const today = vnToday();
  // Lazy require — tránh vòng phụ thuộc lúc load module
  const { sumDepositTotalsByUser } = require('./yylive_deposit_orders');
  const { sumWithdrawTotalsByUser } = require('./yylive_withdraw_orders');

  const [dep, wd, accAgg, allowSet] = await Promise.all([
    sumDepositTotalsByUser(today),
    sumWithdrawTotalsByUser(today),
    dbGet(
      `SELECT
        COALESCE(SUM(balance), 0) AS total_balance,
        COUNT(*) AS account_count,
        COALESCE(SUM(
          CASE WHEN TRIM(COALESCE(bet_day_date, '')) = ?
            THEN COALESCE(bet_day_total, 0) ELSE 0 END
        ), 0) AS total_bet_day
       FROM accounts`,
      [today]
    ),
    accountUsernameSet(),
  ]);

  const depSum = _sumUserMap(dep.byUser, 'deposit_total', 'deposit_day_total', allowSet);
  const wdSum = _sumUserMap(wd.byUser, 'withdraw_total', 'withdraw_day_total', allowSet);
  const totalDeposit = depSum.total;
  const totalWithdraw = wdSum.total;
  const depositDay = depSum.day;
  const withdrawDay = wdSum.day;
  const totalBalance = Number(accAgg?.total_balance) || 0;
  const totalBetDay = Number(accAgg?.total_bet_day) || 0;
  const accountCount = Number(accAgg?.account_count) || 0;
  const profit = totalWithdraw + totalBalance - totalDeposit;

  return {
    date: today,
    total_deposit: totalDeposit,
    total_withdraw: totalWithdraw,
    deposit_day: depositDay,
    withdraw_day: withdrawDay,
    total_balance: totalBalance,
    profit,
    total_bet_day: totalBetDay,
    account_count: accountCount,
  };
}

async function saveTodayProfit() {
  const data = await calculateTodayProfit();
  await dbRun(
    `INSERT OR REPLACE INTO daily_profits
      (date, total_deposit, total_withdraw, deposit_day, withdraw_day,
       total_balance, profit, total_bet_day, account_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      data.date,
      data.total_deposit,
      data.total_withdraw,
      data.deposit_day,
      data.withdraw_day,
      data.total_balance,
      data.profit,
      data.total_bet_day,
      data.account_count,
    ]
  );
  return data;
}

async function listDailyProfits({ from, to, limit = 30 } = {}) {
  await bootstrap();
  await ensureDailyProfitsTable();
  let rows;
  if (from && to) {
    rows = await dbAll(
      'SELECT * FROM daily_profits WHERE date BETWEEN ? AND ? ORDER BY date DESC',
      [from, to]
    );
  } else {
    const lim = Math.max(1, Math.min(365, parseInt(limit, 10) || 30));
    rows = await dbAll(
      'SELECT * FROM daily_profits ORDER BY date DESC LIMIT ?',
      [lim]
    );
  }

  const today = vnToday();
  const shouldIncludeToday =
    !from || !to || (today >= String(from) && today <= String(to));
  if (shouldIncludeToday) {
    try {
      const todayData = await calculateTodayProfit();
      const idx = rows.findIndex((r) => r.date === today);
      if (idx >= 0) rows[idx] = todayData;
      else rows.unshift(todayData);
    } catch (e) {
      console.error('[YYLIVE] calculateTodayProfit:', e.message);
    }
  }
  return rows;
}

module.exports = {
  YYLIVE_DB_PATH,
  bootstrap,
  listAccounts,
  getAccount,
  getAccountByUsername,
  createAccount,
  updateAccount,
  deleteAccount,
  appendProvisionLog,
  diemdanhIndexByAccount,
  diemdanhCmsFields,
  diemdanhDayBadge,
  ensureDiemdanhTable,
  ensureDailyProfitsTable,
  calculateTodayProfit,
  saveTodayProfit,
  listDailyProfits,
  vnToday,
  vnYesterday,
  provisionStepLabel,
  PROVISION_STEP_LABELS,
  dbRun,
  dbGet,
  dbAll,
};
