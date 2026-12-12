/**
 * Đọc/ghi lệnh nạp YYLive — SQLite mitm-logs/yylive_deposit_orders.db
 */
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { YYLIVE_MITM_DIR } = require('./yylive_python');

const DB_PATH =
  process.env.YYLIVE_DEPOSIT_ORDERS_DB ||
  path.join(YYLIVE_MITM_DIR, 'yylive_deposit_orders.db');

let _ready = null;

function ensureDirs() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
}

const db = new sqlite3.Database(DB_PATH, (err) => {
  db.run('PRAGMA busy_timeout=5000');
  ensureDirs();
  if (err) console.error('[YYLIVE-DEPOSIT] DB:', err.message);
  else console.log(`[YYLIVE-DEPOSIT] DB → ${DB_PATH}`);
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

async function bootstrap() {
  if (_ready) return _ready;
  _ready = (async () => {
    ensureDirs();
    await dbRun(`
      CREATE TABLE IF NOT EXISTS deposit_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        amount INTEGER NOT NULL DEFAULT 0,
        game_order_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Chờ Nạp',
        since_ms INTEGER NOT NULL DEFAULT 0,
        order_placed_at_ms INTEGER NOT NULL DEFAULT 0,
        da_nap_at_ms INTEGER NOT NULL DEFAULT 0,
        third_party_tx_id TEXT NOT NULL DEFAULT '',
        transfer_json TEXT NOT NULL DEFAULT '{}',
        card_text TEXT NOT NULL DEFAULT '',
        jump_url TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        device_nap TEXT NOT NULL DEFAULT '',
        confirm_json TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    await dbRun(
      'CREATE INDEX IF NOT EXISTS idx_yylive_dep_user ON deposit_orders(username)'
    );
    await dbRun(
      'CREATE INDEX IF NOT EXISTS idx_yylive_dep_status ON deposit_orders(status)'
    );
  })();
  return _ready;
}

function parseTransfer(row) {
  let ti = {};
  try {
    ti = JSON.parse(row.transfer_json || '{}') || {};
  } catch (_) {
    ti = {};
  }
  return ti;
}

function rowToOrder(row) {
  if (!row) return null;
  const ti = parseTransfer(row);
  return {
    id: row.id,
    username: row.username || '',
    amount: Number(row.amount) || 0,
    game_order_id: row.game_order_id || '',
    status: row.status || 'Chờ Nạp',
    since_ms: Number(row.since_ms) || 0,
    order_placed_at_ms: Number(row.order_placed_at_ms) || 0,
    da_nap_at_ms: Number(row.da_nap_at_ms) || 0,
    third_party_tx_id: row.third_party_tx_id || '',
    accountNumber: ti.account_no || ti.accountNumber || '',
    accountHolder: ti.account_name || ti.accountHolder || '',
    bank: ti.bank_name || ti.bank || '',
    transferContent: ti.transfer_content || ti.transferContent || '',
    qr_code: ti.qr_code || '',
    qr_url: ti.qr_url || '',
    jump_url: row.jump_url || ti.jumpUrl || '',
    card_text: row.card_text || '',
    error_message: row.error_message || '',
    device_nap: row.device_nap || '',
    deviceNap: row.device_nap || '',
    transfer_info: ti,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function listDepositOrders({
  username = '',
  status = '',
  page = 1,
  limit = 20,
} = {}) {
  await bootstrap();
  const p = Math.max(1, parseInt(page, 10) || 1);
  const lim = Math.max(1, Math.min(200, parseInt(limit, 10) || 20));
  const offset = (p - 1) * lim;

  const where = [];
  const params = [];
  if (String(username || '').trim()) {
    where.push('username LIKE ? COLLATE NOCASE');
    params.push(`%${String(username).trim()}%`);
  }
  if (String(status || '').trim()) {
    where.push('status = ?');
    params.push(String(status).trim());
  }
  const wh = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const totalRow = await dbGet(
    `SELECT COUNT(*) AS c FROM deposit_orders ${wh}`,
    params
  );
  const totalItems = Number(totalRow && totalRow.c) || 0;
  const rows = await dbAll(
    `SELECT * FROM deposit_orders ${wh} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, lim, offset]
  );
  return {
    data: rows.map(rowToOrder),
    page: p,
    limit: lim,
    totalItems,
    totalPages: Math.max(1, Math.ceil(totalItems / lim)),
  };
}

async function getDepositOrder(orderId) {
  await bootstrap();
  const row = await dbGet('SELECT * FROM deposit_orders WHERE id = ?', [
    Number(orderId),
  ]);
  return rowToOrder(row);
}

async function updateDepositOrder(orderId, fields) {
  await bootstrap();
  const allowed = new Set([
    'status',
    'amount',
    'game_order_id',
    'third_party_tx_id',
    'card_text',
    'jump_url',
    'error_message',
    'device_nap',
    'transfer_json',
    'da_nap_at_ms',
  ]);
  const parts = [];
  const vals = [];
  const f = fields || {};

  // cho phép patch transfer fields → merge vào transfer_json
  const transferPatch = {};
  if (f.accountNumber != null || f.account_number != null) {
    transferPatch.account_no = String(f.accountNumber || f.account_number || '');
  }
  if (f.accountHolder != null || f.account_holder != null) {
    transferPatch.account_name = String(f.accountHolder || f.account_holder || '');
  }
  if (f.bank != null) transferPatch.bank_name = String(f.bank || '');
  if (f.transferContent != null || f.transfer_content != null) {
    transferPatch.transfer_content = String(
      f.transferContent || f.transfer_content || ''
    );
  }

  if (Object.keys(transferPatch).length) {
    const cur = await getDepositOrder(orderId);
    const ti = { ...(cur && cur.transfer_info) || {}, ...transferPatch };
    parts.push('transfer_json = ?');
    vals.push(JSON.stringify(ti));
  }

  for (const [k, v] of Object.entries(f)) {
    if (!allowed.has(k)) continue;
    if (k === 'transfer_json' && typeof v === 'object') {
      parts.push('transfer_json = ?');
      vals.push(JSON.stringify(v || {}));
      continue;
    }
    parts.push(`${k} = ?`);
    vals.push(v);
  }
  if (!parts.length) return getDepositOrder(orderId);
  parts.push("updated_at = datetime('now','localtime')");
  vals.push(Number(orderId));
  await dbRun(
    `UPDATE deposit_orders SET ${parts.join(', ')} WHERE id = ?`,
    vals
  );
  return getDepositOrder(orderId);
}

async function deleteDepositOrder(orderId) {
  await bootstrap();
  const r = await dbRun('DELETE FROM deposit_orders WHERE id = ?', [
    Number(orderId),
  ]);
  return r.changes > 0;
}

function normalizeQrPayload(order) {
  if (!order) {
    return { ok: false, qrBase64: '', qrLink: '', order: null };
  }
  let qrBase64 = String(order.qr_code || '').trim();
  let qrLink = String(order.qr_url || '').trim();
  const jump = String(order.jump_url || '').trim();

  if (qrBase64 && !qrBase64.startsWith('data:image') && !/^https?:\/\//i.test(qrBase64)) {
    // raw base64
    qrBase64 = `data:image/png;base64,${qrBase64}`;
  }
  if (/^https?:\/\//i.test(qrBase64) && !qrLink) {
    qrLink = qrBase64;
    qrBase64 = '';
  }
  // một số cổng chỉ có URL ảnh trong qr_url / jumpUrl dạng .png
  if (!qrLink && jump && /\.(png|jpe?g|webp)(\?|$)/i.test(jump)) {
    qrLink = jump;
  }

  return {
    ok: Boolean(qrBase64 || qrLink),
    qrBase64,
    qrLink,
    order: {
      id: order.id,
      username: order.username,
      amount: order.amount,
      accountNumber: order.accountNumber,
      accountHolder: order.accountHolder,
      bank: order.bank,
      transferContent: order.transferContent,
      status: order.status,
      deviceNap: order.deviceNap || order.device_nap || '',
      jump_url: order.jump_url || '',
    },
  };
}

async function getDepositOrderQr(orderId) {
  const order = await getDepositOrder(orderId);
  if (!order) return null;
  return normalizeQrPayload(order);
}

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

/** Bounds [start, end) của ngày VN hôm nay — epoch ms + ISO UTC. */
function vnDayBounds(dayStr) {
  const day = String(dayStr || vnToday());
  const start = new Date(`${day}T00:00:00+07:00`);
  const end = new Date(start.getTime() + 86400000);
  return {
    day,
    startMs: start.getTime(),
    endMs: end.getTime(),
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  };
}

/**
 * Map username → { deposit_total, deposit_day_total } từ lệnh status=Thành Công.
 * Ngày: da_nap_at_ms (ưu tiên) hoặc updated_at, theo giờ VN.
 */
async function sumDepositTotalsByUser(dayStr) {
  await bootstrap();
  const b = vnDayBounds(dayStr);
  const allRows = await dbAll(
    `SELECT lower(trim(username)) AS u, SUM(amount) AS total
     FROM deposit_orders
     WHERE status = 'Thành Công'
     GROUP BY lower(trim(username))`
  );
  const dayRows = await dbAll(
    `SELECT lower(trim(username)) AS u, SUM(amount) AS total
     FROM deposit_orders
     WHERE status = 'Thành Công'
       AND (
         (IFNULL(da_nap_at_ms, 0) > 0
           AND da_nap_at_ms >= ? AND da_nap_at_ms < ?)
         OR (IFNULL(da_nap_at_ms, 0) <= 0
           AND updated_at >= ? AND updated_at < ?)
       )
     GROUP BY lower(trim(username))`,
    [b.startMs, b.endMs, b.startIso, b.endIso]
  );
  const out = {};
  for (const r of allRows) {
    const u = String(r.u || '').trim();
    if (!u) continue;
    out[u] = {
      deposit_total: Number(r.total) || 0,
      deposit_day_total: 0,
    };
  }
  for (const r of dayRows) {
    const u = String(r.u || '').trim();
    if (!u) continue;
    if (!out[u]) out[u] = { deposit_total: 0, deposit_day_total: 0 };
    out[u].deposit_day_total = Number(r.total) || 0;
  }
  return { day: b.day, byUser: out };
}

const PENDING_DEPOSIT_STATUSES = [
  'Chờ Nạp',
  'Chờ bên thứ 3',
  'Đang Nạp',
  'Đã Nạp',
];
const DEFAULT_DEPOSIT_SLOT_TTL_SEC = 900; // 15 phút

function orderPlacedMs(row) {
  let placed = Number(row && row.order_placed_at_ms) || 0;
  if (placed <= 0) placed = Number(row && row.since_ms) || 0;
  if (placed <= 0 && row && row.created_at) {
    const t = Date.parse(String(row.created_at));
    if (Number.isFinite(t)) placed = t;
  }
  return placed;
}

/**
 * Nick còn lệnh nạp chưa xong — chiếm slot ws_account_count.
 * Quá maxAgeSec (mặc định 15p) kể từ lúc tạo lệnh → loại khỏi poll.
 */
async function listPendingDepositUsernames(opts = {}) {
  await bootstrap();
  const maxAgeSec =
    opts.maxAgeSec != null
      ? Number(opts.maxAgeSec)
      : DEFAULT_DEPOSIT_SLOT_TTL_SEC;
  const ttlMs = Math.max(0, Number.isFinite(maxAgeSec) ? maxAgeSec : DEFAULT_DEPOSIT_SLOT_TTL_SEC) * 1000;
  const placeholders = PENDING_DEPOSIT_STATUSES.map(() => '?').join(',');
  const rows = await dbAll(
    `SELECT username, order_placed_at_ms, since_ms, created_at
     FROM deposit_orders
     WHERE status IN (${placeholders})
     ORDER BY id DESC`,
    PENDING_DEPOSIT_STATUSES
  );
  const now = Date.now();
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    const u = String(r.username || '').trim();
    if (!u || seen.has(u)) continue;
    const placed = orderPlacedMs(r);
    if (ttlMs > 0 && placed > 0 && now - placed > ttlMs) continue;
    seen.add(u);
    out.push(u);
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

/**
 * Số tiền nạp gợi ý theo nạp ngày Thành Công:
 *   day < 500k → còn thiếu tới 500k
 *   day >= 500k → 100k
 */
async function resolveDepositAmountVnd(username, opts = {}) {
  const target = Math.max(1, Number(opts.dayTargetVnd) || 500000);
  const topup = Math.max(1, Number(opts.topupVnd) || 100000);
  const user = String(username || '').trim().toLowerCase();
  const { byUser } = await sumDepositTotalsByUser();
  const day = Number((byUser[user] && byUser[user].deposit_day_total) || 0);
  const amount = day < target ? Math.max(1, target - day) : topup;
  return {
    ok: true,
    username: String(username || '').trim(),
    deposit_day_total: day,
    day_target_vnd: target,
    topup_vnd: topup,
    amount_vnd: amount,
    reason:
      day < target
        ? `day=${day} < ${target} → nạp còn thiếu ${amount}`
        : `day=${day} >= ${target} → nạp topup ${amount}`,
  };
}

module.exports = {
  DB_PATH,
  bootstrap,
  listDepositOrders,
  getDepositOrder,
  updateDepositOrder,
  deleteDepositOrder,
  getDepositOrderQr,
  rowToOrder,
  sumDepositTotalsByUser,
  resolveDepositAmountVnd,
  listPendingDepositUsernames,
  PENDING_DEPOSIT_STATUSES,
  DEFAULT_DEPOSIT_SLOT_TTL_SEC,
  vnToday,
  vnDayBounds,
};
