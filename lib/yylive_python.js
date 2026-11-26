/**
 * Gọi yylive_cms_bridge.py trong repo YYLive/mitm-logs.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const YYLIVE_MITM_DIR =
  process.env.YYLIVE_MITM_DIR ||
  path.resolve(__dirname, '../../YYLive/mitm-logs');
const BRIDGE_SCRIPT = path.join(YYLIVE_MITM_DIR, 'yylive_cms_bridge.py');

function pythonExecutable() {
  const candidates = [];
  if (process.env.YYLIVE_PYTHON && fs.existsSync(process.env.YYLIVE_PYTHON)) {
    candidates.push(process.env.YYLIVE_PYTHON);
  }
  if (process.env.PYTHON) candidates.push(process.env.PYTHON);
  candidates.push('python');
  return candidates[0] || 'python';
}

function bridgeEnv() {
  return {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    YYLIVE_MITM_DIR,
    CMS_ROOT: process.env.CMS_ROOT || path.resolve(__dirname, '..'),
  };
}

function runBridge(action, body = {}, timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(BRIDGE_SCRIPT)) {
      return reject(new Error(`Không thấy YYLive bridge: ${BRIDGE_SCRIPT}`));
    }
    const py = pythonExecutable();
    const jsonBody = JSON.stringify(body || {});
    const child = spawn(py, [BRIDGE_SCRIPT, action, '--json', jsonBody], {
      cwd: YYLIVE_MITM_DIR,
      env: bridgeEnv(),
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`YYLive bridge timeout ${timeoutMs}ms (${action})`));
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      const s = d.toString();
      stdout += s;
      for (const line of s.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || (t.startsWith('{') && t.endsWith('}'))) continue;
        process.stderr.write(`[YYLIVE-PROVISION] ${t}\n`);
      }
    });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      process.stderr.write(`[YYLIVE-BRIDGE] ${s}`);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = stdout
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean);
      let parsed = null;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.startsWith('{')) continue;
        try {
          parsed = JSON.parse(line);
          break;
        } catch (_) {
          /* continue */
        }
      }
      if (parsed) return resolve(parsed);
      reject(
        new Error(
          `YYLive bridge no JSON (exit=${code}): ${(stderr || stdout).slice(-800)}`
        )
      );
    });
  });
}

module.exports = {
  runBridge,
  YYLIVE_MITM_DIR,
  BRIDGE_SCRIPT,
};
