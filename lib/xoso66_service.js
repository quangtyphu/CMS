/**
 * XOSO66 trên CMS — API Node (SQLite game_data/xoso66.db), không chạy xoso66_api.py :8799.
 * Nạp/rút/provision vẫn gọi Python bridge (logic site).
 */
const path = require('path');
const schedule = require('node-schedule');
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const { registerXoso66ApiRoutes } = require('./xoso66_api');
const {
  XOSO66_DB_PATH,
  XOSO66_CONFIG_PATH,
  bootstrapGameData,
  loadApiKey,
  saveTodayProfit,
  rollUserYesterdayBets,
  ensureUserYesterdayBets,
} = require('./xoso66_db');

dayjs.extend(utc);
dayjs.extend(timezone);

let _dailyProfitSchedulerStarted = false;

function startXoso66DailyProfitScheduler() {
  if (_dailyProfitSchedulerStarted) return;
  _dailyProfitSchedulerStarted = true;

  const saveRule = new schedule.RecurrenceRule();
  saveRule.hour = 23;
  saveRule.minute = 59;
  saveRule.second = 0;
  saveRule.tz = 'Asia/Ho_Chi_Minh';

  schedule.scheduleJob(saveRule, async () => {
    const nowVN = dayjs().tz('Asia/Ho_Chi_Minh');
    console.log(
      `[XOSO66] ${nowVN.format('YYYY-MM-DD HH:mm:ss')} — lưu lợi nhuận + chốt cược từng user…`
    );
    try {
      const result = await saveTodayProfit();
      const rolled = await rollUserYesterdayBets(result.date);
      console.log(
        `[XOSO66] ✅ Đã lưu ngày ${result.date} | profit=${result.profit.toLocaleString('vi-VN')} | cược/user→hôm qua=${Number(rolled.total_bet || 0).toLocaleString('vi-VN')} (${rolled.accounts} acc)`
      );
    } catch (e) {
      console.error('[XOSO66] ❌ Lưu lợi nhuận / roll cược user:', e.message);
    }
  });

  // 00:00:30 VN — backup nếu lỡ 23:59 (còn daily_bet_day = hôm qua)
  const rollRule = new schedule.RecurrenceRule();
  rollRule.hour = 0;
  rollRule.minute = 0;
  rollRule.second = 30;
  rollRule.tz = 'Asia/Ho_Chi_Minh';

  schedule.scheduleJob(rollRule, async () => {
    const nowVN = dayjs().tz('Asia/Ho_Chi_Minh');
    try {
      const result = await ensureUserYesterdayBets();
      console.log(
        `[XOSO66] ${nowVN.format('YYYY-MM-DD HH:mm:ss')} — cược từng user hôm qua ${result.date}: ${Number(result.total_bet || 0).toLocaleString('vi-VN')} (${result.source})`
      );
    } catch (e) {
      console.error('[XOSO66] ❌ ensureUserYesterdayBets:', e.message);
    }
  });

  console.log(
    '[XOSO66] Schedule: 23:59 lưu LN + chốt cược từng user; 00:00:30 backup (Asia/Ho_Chi_Minh)'
  );
}

const XOSO66_STANDALONE_DIR =
  process.env.XOSO66_STANDALONE_DIR ||
  path.resolve(__dirname, '../../LC79/xoso66_standalone');

/** @deprecated — không còn proxy Python :8799 */
const XOSO66_API_PORT = parseInt(process.env.XOSO66_API_PORT || '8799', 10);
const XOSO66_API_BASE = `http://127.0.0.1:${XOSO66_API_PORT}`;

function registerXoso66Routes(app) {
  bootstrapGameData();
  registerXoso66ApiRoutes(app, '/xoso66-api');
  startXoso66DailyProfitScheduler();

  app.get('/api/xoso66/health', (req, res) => {
    res.json({
      ok: true,
      backend: 'cms-node',
      db: XOSO66_DB_PATH,
      config: XOSO66_CONFIG_PATH,
      proxy_path: '/xoso66-api',
      python_api: false,
      bridge: path.join(XOSO66_STANDALONE_DIR, 'xoso66_cms_bridge.py'),
    });
  });

  app.post('/api/xoso66/ensure', (req, res) => {
    res.json({
      ok: true,
      already_running: true,
      mode: 'cms-node',
      message: 'Không cần spawn xoso66_api.py — API đã nằm trong CMS Node',
      url: '/xoso66-api',
    });
  });
}

async function ensureXoso66Api() {
  return {
    ok: true,
    already_running: true,
    mode: 'cms-node',
    url: '/xoso66-api',
  };
}

async function fetchHealth() {
  return true;
}

module.exports = {
  registerXoso66Routes,
  ensureXoso66Api,
  fetchHealth,
  startXoso66DailyProfitScheduler,
  XOSO66_API_BASE,
  XOSO66_CONFIG_PATH,
  XOSO66_STANDALONE_DIR,
  XOSO66_AUTO_START: false,
  loadApiKey,
};
