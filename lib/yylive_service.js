/**
 * YYLIVE trên CMS — API Node + SQLite game_data/yylive.db + Python bridge.
 */
const path = require('path');
const schedule = require('node-schedule');
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const { registerYyliveApiRoutes } = require('./yylive_api');
const { bootstrap, YYLIVE_DB_PATH, saveTodayProfit } = require('./yylive_db');
const { YYLIVE_MITM_DIR, BRIDGE_SCRIPT } = require('./yylive_python');

dayjs.extend(utc);
dayjs.extend(timezone);

let _dailyProfitSchedulerStarted = false;

function startYyliveDailyProfitScheduler() {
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
      `[YYLIVE] ${nowVN.format('YYYY-MM-DD HH:mm:ss')} — lưu lợi nhuận ngày…`
    );
    try {
      const result = await saveTodayProfit();
      console.log(
        `[YYLIVE] ✅ Đã lưu ngày ${result.date} | profit=${Number(result.profit || 0).toLocaleString('vi-VN')} | nạp=${Number(result.deposit_day || 0).toLocaleString('vi-VN')} | rút=${Number(result.withdraw_day || 0).toLocaleString('vi-VN')}`
      );
    } catch (e) {
      console.error('[YYLIVE] ❌ Lưu lợi nhuận:', e.message);
    }
  });

  console.log(
    '[YYLIVE] Schedule: 23:59 lưu lợi nhuận ngày (Asia/Ho_Chi_Minh)'
  );
}

function registerYyliveRoutes(app) {
  bootstrap().catch((e) => console.error('[YYLIVE] bootstrap:', e.message));
  registerYyliveApiRoutes(app, '/yylive-api');
  startYyliveDailyProfitScheduler();

  app.get('/api/yylive/health', (req, res) => {
    res.json({
      ok: true,
      backend: 'cms-node',
      db: YYLIVE_DB_PATH,
      mitm: YYLIVE_MITM_DIR,
      bridge: BRIDGE_SCRIPT,
      proxy_path: '/yylive-api',
    });
  });

  console.log(`[YYLIVE] API /yylive-api ← bridge ${path.basename(BRIDGE_SCRIPT)}`);
}

module.exports = {
  registerYyliveRoutes,
  startYyliveDailyProfitScheduler,
  YYLIVE_DB_PATH,
};
