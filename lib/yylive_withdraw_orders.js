/**
 * Đọc/ghi lệnh rút YYLive — SQLite mitm-logs/yylive_withdraw_orders.db
 */
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { YYLIVE_MITM_DIR } = require('./yylive_python');

const DB_PATH =
  process.env.YYLIVE_WITHDRAW_ORDERS_DB ||
  path.join(YYLIVE_MITM_DIR, 'yylive_withdraw_orders.db');

let _ready = null;

function ensureDirs() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
}

const db = new sqlite3.Database(DB_PATH, (err) => {
  db.run('PRAGMA busy_timeout=5000');
  ensureDirs();
  if (err) console.error('[YYLIVE-WITHDRAW] DB:', err.message);
  else console.log(`[YYLIVE-WITHDRAW] DB → ${DB_PATH}`);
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
      CREATE TABLE IF NOT EXISTS withdraw_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        amount INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'Chờ Rút',
        since_ms INTEGER NOT NULL DEFAULT 0,
        order_placed_at_ms INTEGER NOT NULL DEFAULT 0,
        bank_json TEXT NOT NULL DEFAULT '{}',
        channel_json TEXT NOT NULL DEFAULT '{}',
        confirm_json TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    await dbRun(
      'CREATE INDEX IF NOT EXISTS idx_yylive_wd_user ON withdraw_orders(username)'
    );
    await dbRun(
      'CREATE INDEX IF NOT EXISTS idx_yylive_wd_status ON withdraw_orders(status)'
    );
  })();
  return _ready;
}

function parseJson(raw, fallback) {
  try {
    return JSON.parse(raw || '') || fallback;
  } catch (_) {
    return fallback;
  }
}

function rowToOrder(row) {
  if (!row) return null;
  const bank = parseJson(row.bank_json, {});
  const channel = parseJson(row.channel_json, {});
  return {
    id: row.id,
    username: row.username || '',
    amount: Number(row.amount) || 0,
    status: row.status || 'Chờ Rút',
    since_ms: Number(row.since_ms) || 0,
    order_placed_at_ms: Number(row.order_placed_at_ms) || 0,
    bankName: bank.bankName || bank.bank_name || '',
    cardNumber: bank.cardNumber || bank.card_number || '',
    bankId: bank.id || '',
    channelId: channel.id || '',
    channelName: channel.showName || channel.name || '',
    bank,
    channel,
    error_message: row.error_message || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function listWithdrawOrders({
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
    `SELECT COUNT(*) AS c FROM withdraw_orders ${wh}`,
    params
  );
  const totalItems = Number(totalRow && totalRow.c) || 0;
  const rows = await dbAll(
    `SELECT * FROM withdraw_orders ${wh} ORDER BY id DESC LIMIT ? OFFSET ?`,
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

async function getWithdrawOrder(orderId) {
  await bootstrap();
  const row = await dbGet('SELECT * FROM withdraw_orders WHERE id = ?', [
    Number(orderId),
  ]);
  return rowToOrder(row);
}

async function updateWithdrawOrder(orderId, fields) {
  await bootstrap();
  const allowed = new Set([
    'status',
    'amount',
    'error_message',
    'bank_json',
    'channel_json',
    'confirm_json',
    'since_ms',
  ]);
  const parts = [];
  const vals = [];
  const f = fields || {};
  for (const [k, v] of Object.entries(f)) {
    if (!allowed.has(k)) continue;
    if (
      (k === 'bank_json' || k === 'channel_json' || k === 'confirm_json') &&
      typeof v === 'object'
    ) {
      parts.push(`${k} = ?`);
      vals.push(JSON.stringify(v || {}));
      continue;
    }
    parts.push(`${k} = ?`);
    vals.push(v);
  }
  if (!parts.length) return getWithdrawOrder(orderId);
  parts.push("updated_at = datetime('now','localtime')");
  vals.push(Number(orderId));
  await dbRun(
    `UPDATE withdraw_orders SET ${parts.join(', ')} WHERE id = ?`,
    vals
  );
  return getWithdrawOrder(orderId);
}

async function deleteWithdrawOrder(orderId) {
  await bootstrap();
  const r = await dbRun('DELETE FROM withdraw_orders WHERE id = ?', [
    Number(orderId),
  ]);
  return r.changes > 0;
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

/** Bounds [start, end) của ngày VN — epoch ms + ISO UTC. */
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
 * Map username → { withdraw_total, withdraw_day_total } từ lệnh status=Thành Công.
 * Ngày: order_placed_at_ms (ưu tiên) hoặc updated_at, theo giờ VN.
 */
async function sumWithdrawTotalsByUser(dayStr) {
  await bootstrap();
  const b = vnDayBounds(dayStr);
  const allRows = await dbAll(
    `SELECT lower(trim(username)) AS u, SUM(amount) AS total
     FROM withdraw_orders
     WHERE status = 'Thành Công'
     GROUP BY lower(trim(username))`
  );
  const dayRows = await dbAll(
    `SELECT lower(trim(username)) AS u, SUM(amount) AS total
     FROM withdraw_orders
     WHERE status = 'Thành Công'
       AND (
         (IFNULL(order_placed_at_ms, 0) > 0
           AND order_placed_at_ms >= ? AND order_placed_at_ms < ?)
         OR (IFNULL(order_placed_at_ms, 0) <= 0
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
      withdraw_total: Number(r.total) || 0,
      withdraw_day_total: 0,
    };
  }
  for (const r of dayRows) {
    const u = String(r.u || '').trim();
    if (!u) continue;
    if (!out[u]) out[u] = { withdraw_total: 0, withdraw_day_total: 0 };
    out[u].withdraw_day_total = Number(r.total) || 0;
  }
  return { day: b.day, byUser: out };
}

module.exports = {
  DB_PATH,
  bootstrap,
  listWithdrawOrders,
  getWithdrawOrder,
  updateWithdrawOrder,
  deleteWithdrawOrder,
  sumWithdrawTotalsByUser,
};
