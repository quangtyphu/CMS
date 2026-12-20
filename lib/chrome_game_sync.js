/**
 * Đồng bộ device / proxy từ Quản Lý Chrome → LC79 + các game satellite.
 *
 * Thêm game sau: thêm 1 entry vào SATELLITE_GAMES (cùng schema accounts:
 * device, proxy, username, updated_at). Không sửa 3 hàm sync.
 */
const { dbRun: xoso66DbRun } = require('./xoso66_db');
const { dbRun: yyliveDbRun, bootstrap: yyliveBootstrap } = require('./yylive_db');

/** Game phụ — schema accounts giống nhau. */
const SATELLITE_GAMES = [
  { id: 'xoso66', run: xoso66DbRun },
  {
    id: 'yylive',
    run: async (sql, params) => {
      await yyliveBootstrap();
      return yyliveDbRun(sql, params);
    },
  },
  // Thêm game: { id: 'c168', run: c168DbRun },
];

function emptySyncCounts() {
  const out = { lc79: 0 };
  for (const g of SATELLITE_GAMES) out[g.id] = 0;
  return out;
}

function createChromeGameSync(gameDbRun, gameDbAll) {
  async function runSatellite(game, sql, params) {
    try {
      const r = await game.run(sql, params);
      return r?.changes || 0;
    } catch (e) {
      console.warn(`⚠️ sync ${game.id}:`, e.message);
      return 0;
    }
  }

  function profileUsernames(row) {
    const out = [];
    for (const k of ['name', 'lc79_username']) {
      const u = String(row?.[k] || '').trim();
      if (u && !out.some((x) => x.toLowerCase() === u.toLowerCase())) out.push(u);
    }
    return out;
  }

  /**
   * Xóa acc game gắn với Chrome profile (theo device + username profile).
   * LC79: accounts + user_profiles + bet_totals.
   * Satellite: accounts.
   */
  async function deleteAccountsForChromeProfile(row) {
    const out = emptySyncCounts();
    const devKey = String(row?.device || '').trim().toLowerCase();
    const users = profileUsernames(row);
    if (!devKey && !users.length) return out;

    // LC79: lấy username theo device trước khi xoá
    const lc79Users = new Set(users.map((u) => u.toLowerCase()));
    if (devKey && typeof gameDbAll === 'function') {
      try {
        const rows = await gameDbAll(
          `SELECT username FROM accounts WHERE LOWER(TRIM(device)) = ?
           UNION
           SELECT username FROM user_profiles WHERE LOWER(TRIM(device)) = ?`,
          [devKey, devKey]
        );
        for (const r of rows || []) {
          const u = String(r.username || '').trim();
          if (u) lc79Users.add(u.toLowerCase());
        }
      } catch (e) {
        console.warn('⚠️ delete chrome→lc79 list users:', e.message);
      }
    }

    if (devKey) {
      try {
        const a = await gameDbRun(
          `DELETE FROM accounts WHERE LOWER(TRIM(device)) = ?`,
          [devKey]
        );
        const p = await gameDbRun(
          `DELETE FROM user_profiles WHERE LOWER(TRIM(device)) = ?`,
          [devKey]
        );
        out.lc79 += (a.changes || 0) + (p.changes || 0);
      } catch (e) {
        console.warn('⚠️ delete chrome→lc79 by device:', e.message);
      }
    }

    for (const u of lc79Users) {
      try {
        const a = await gameDbRun(
          `DELETE FROM accounts WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))`,
          [u]
        );
        const p = await gameDbRun(
          `DELETE FROM user_profiles WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))`,
          [u]
        );
        const b = await gameDbRun(
          `DELETE FROM bet_totals WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))`,
          [u]
        );
        out.lc79 += (a.changes || 0) + (p.changes || 0) + (b.changes || 0);
      } catch (e) {
        console.warn('⚠️ delete chrome→lc79 by user:', e.message);
      }
    }

    for (const g of SATELLITE_GAMES) {
      let n = 0;
      if (devKey) {
        n += await runSatellite(
          g,
          `DELETE FROM accounts WHERE LOWER(TRIM(device)) = ?`,
          [devKey]
        );
      }
      for (const u of users) {
        n += await runSatellite(
          g,
          `DELETE FROM accounts WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))`,
          [u]
        );
      }
      out[g.id] = n;
    }

    const satParts = SATELLITE_GAMES.map((g) => `${g.id}=${out[g.id]}`).join(', ');
    if (out.lc79 || SATELLITE_GAMES.some((g) => out[g.id])) {
      console.log(
        `✅ Xóa acc theo Chrome device="${row?.device || ''}": LC79=${out.lc79}, ${satParts}`
      );
    }
    return out;
  }

  /** Gán device theo username (fallback khi device DB lệch profile Chrome). */
  async function syncDeviceToUsername(username, device) {
    const u = String(username || '').trim();
    const dev = String(device || '').trim();
    const out = emptySyncCounts();
    if (!u || !dev) return out;

    const lc79Acc = await gameDbRun(
      `UPDATE accounts SET device = ? WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))`,
      [dev, u]
    );
    const lc79Prof = await gameDbRun(
      `UPDATE user_profiles SET device = ? WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))`,
      [dev, u]
    );
    out.lc79 = (lc79Acc.changes || 0) + (lc79Prof.changes || 0);

    const now = new Date().toISOString();
    for (const g of SATELLITE_GAMES) {
      out[g.id] = await runSatellite(
        g,
        `UPDATE accounts SET device = ?, updated_at = ? WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))`,
        [dev, now, u]
      );
    }
    return out;
  }

  /** Đổi tên device → LC79 + satellites (theo device cũ và/hoặc username profile Chrome). */
  async function syncDeviceRename(oldDevice, newDevice, username, opts = {}) {
    const oldKey = String(oldDevice || '').trim().toLowerCase();
    const newVal = String(newDevice || '').trim();
    const out = emptySyncCounts();

    if (oldKey && newVal && oldKey !== newVal.toLowerCase()) {
      const lc79Acc = await gameDbRun(
        `UPDATE accounts SET device = ? WHERE LOWER(TRIM(device)) = ?`,
        [newVal, oldKey]
      );
      const lc79Prof = await gameDbRun(
        `UPDATE user_profiles SET device = ? WHERE LOWER(TRIM(device)) = ?`,
        [newVal, oldKey]
      );
      out.lc79 = (lc79Acc.changes || 0) + (lc79Prof.changes || 0);

      const now = new Date().toISOString();
      for (const g of SATELLITE_GAMES) {
        out[g.id] = await runSatellite(
          g,
          `UPDATE accounts SET device = ?, updated_at = ? WHERE LOWER(TRIM(device)) = ?`,
          [newVal, now, oldKey]
        );
      }

      if (!opts.skipDeviceBalances) {
        try {
          await gameDbRun(
            `UPDATE device_balances SET device = ? WHERE LOWER(TRIM(device)) = ?`,
            [newVal, oldKey]
          );
        } catch (e) {
          console.warn('⚠️ sync device rename device_balances:', e.message);
        }
      }

      const satParts = SATELLITE_GAMES.map((g) => `${g.id}=${out[g.id]}`).join(', ');
      if (out.lc79 || SATELLITE_GAMES.some((g) => out[g.id])) {
        console.log(
          `✅ Đổi tên device "${oldDevice}" → "${newVal}": LC79=${out.lc79}, ${satParts}`
        );
      }
    }

    const byUser = await syncDeviceToUsername(username, newVal);
    out.lc79 += byUser.lc79;
    for (const g of SATELLITE_GAMES) {
      out[g.id] += byUser[g.id] || 0;
    }
    return out;
  }

  /** Đồng bộ proxy từ Quản Lý Chrome → LC79 + satellites theo device. */
  async function syncProxyByDevice(device, proxy, username) {
    const devKey = String(device || '').trim().toLowerCase();
    const out = emptySyncCounts();
    if (!devKey) return out;

    const proxyVal = String(proxy || '').trim();
    const now = new Date().toISOString();

    // LC79: proxy ở user_profiles; device trên QuanLyLC79 ở accounts.device
    const lc79 = await gameDbRun(
      `UPDATE user_profiles SET proxy = ?
       WHERE username IN (
         SELECT username FROM accounts WHERE LOWER(TRIM(device)) = ?
       )
       OR LOWER(TRIM(device)) = ?`,
      [proxyVal, devKey, devKey]
    );
    out.lc79 = lc79.changes || 0;

    for (const g of SATELLITE_GAMES) {
      out[g.id] = await runSatellite(
        g,
        `UPDATE accounts SET proxy = ?, updated_at = ? WHERE LOWER(TRIM(device)) = ?`,
        [proxyVal, now, devKey]
      );
    }

    const u = String(username || '').trim();
    if (u) {
      try {
        const lc79Acc = await gameDbRun(
          `UPDATE user_profiles SET proxy = ?
           WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))`,
          [proxyVal, u]
        );
        out.lc79 += lc79Acc.changes || 0;
      } catch (e) {
        console.warn('⚠️ sync proxy username lc79:', e.message);
      }
      for (const g of SATELLITE_GAMES) {
        out[g.id] += await runSatellite(
          g,
          `UPDATE accounts SET proxy = ?, updated_at = ? WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))`,
          [proxyVal, now, u]
        );
      }
    }

    const satParts = SATELLITE_GAMES.map((g) => `${g.id}=${out[g.id]}`).join(', ');
    if (out.lc79 || SATELLITE_GAMES.some((g) => out[g.id])) {
      console.log(
        `✅ Đồng bộ proxy device "${device}": LC79=${out.lc79}, ${satParts}`
      );
    }
    return out;
  }

  return {
    syncDeviceToUsername,
    syncDeviceRename,
    syncProxyByDevice,
    deleteAccountsForChromeProfile,
    emptySyncCounts,
    SATELLITE_GAMES,
  };
}

module.exports = {
  createChromeGameSync,
  emptySyncCounts,
  SATELLITE_GAMES,
};
