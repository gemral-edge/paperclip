// PM2 ecosystem config for Paperclip server.
// Docs: https://pm2.keymetrics.io/docs/usage/application-declaration/
//
// Usage:
//   cd server && pm2 start ecosystem.config.cjs && pm2 save
//   pm2 status | pm2 logs paperclip-server | pm2 restart paperclip-server
//
// Override log dir via env: PAPERCLIP_PM2_LOG_DIR=/path/to/logs pm2 start ...

const fs = require('fs');
const path = require('path');
const os = require('os');

// GEM-3226: Node v24.15.0 (libuv 1.51.0) dính lỗi libuv#5107 (uninitialized OSVERSIONINFOW trong
// uv__tcp_keepalive) gây crash 0xC0000409 STATUS_STACK_BUFFER_OVERRUN trên Windows.
// Chọn bản Node v24.x >= 24.16.0 cao nhất trong C:\nvm (trả về đường dẫn KHÔNG có `.exe`
// để khớp `RegExp('node$').test(interpreter)` trong PM2 ForkMode.js).
function resolvePaperclipNodeInterpreter(nvmRoot = 'C:\\nvm', platform = process.platform) {
  if (platform !== 'win32') return 'node';
  try {
    const entries = fs.readdirSync(nvmRoot, { withFileTypes: true });
    let best = null;
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const m = /^v24\.(\d+)\.(\d+)$/.exec(ent.name);
      if (!m) continue;
      const minor = Number(m[1]);
      const patch = Number(m[2]);
      if (minor < 16) continue;
      const exePath = path.join(nvmRoot, ent.name, 'node.exe');
      if (!fs.existsSync(exePath)) continue;
      if (!best || minor > best.minor || (minor === best.minor && patch > best.patch)) {
        best = { minor, patch, interpreter: path.join(nvmRoot, ent.name, 'node') };
      }
    }
    if (best) return best.interpreter;
  } catch {
    // fallback to PATH 'node'
  }
  return 'node';
}

const RESOLVED_NODE_INTERPRETER = resolvePaperclipNodeInterpreter();
const RESOLVED_NODE_BIN_DIR =
  RESOLVED_NODE_INTERPRETER !== 'node' ? path.dirname(RESOLVED_NODE_INTERPRETER) : null;
const PATH_SEP = process.platform === 'win32' ? ';' : ':';
const RESOLVED_PATH = RESOLVED_NODE_BIN_DIR
  ? [RESOLVED_NODE_BIN_DIR, process.env.PATH || ''].filter(Boolean).join(PATH_SEP)
  : process.env.PATH;

// Default log dir: ~/.paperclip/logs (portable across machines/users)
const LOG_DIR =
  process.env.PAPERCLIP_PM2_LOG_DIR ||
  path.join(os.homedir(), '.paperclip', 'logs');
const CRASH_REPORT_DIR = path.join(LOG_DIR, 'crash-reports').replace(/\\/g, '/');

module.exports = {
  apps: [
    {
      name: 'paperclip-server',
      script: 'node_modules/tsx/dist/cli.mjs',
      args: 'src/index.ts',
      cwd: __dirname,
      interpreter: RESOLVED_NODE_INTERPRETER,

      // Restart policy
      autorestart: true,
      watch: false,
      max_memory_restart: '2G',
      // 2026-08-01: min_uptime 30s -> 120s. Sự cố cạn pooler 31/07: khi DB kẹt, paperclip sống
      // ~40s (quét khởi động 67s bị cắt giữa chừng) rồi chết. min_uptime=30s < 40s ⇒ PM2 coi mỗi
      // lần là "start thành công rồi mới sập" ⇒ reset bộ đếm ⇒ max_restarts=10 KHÔNG BAO GIỜ kích
      // ⇒ crash-loop vô hạn dội vào pooler. 120s > survival window ⇒ death-in-40s tính là unstable
      // ⇒ phanh max_restarts:10 dừng loop. Report: crypto-pattern-scanner/memory/reports/
      // 2026-08-01-supabase-pooler-connection-exhaustion-incident.md §8.
      min_uptime: '120s',
      max_restarts: 10,
      restart_delay: 2000,
      exp_backoff_restart_delay: 100,

      // Logging — merge stdout+stderr into one file for easy tail -f
      out_file: path.join(LOG_DIR, 'server.log'),
      error_file: path.join(LOG_DIR, 'server.log'),
      merge_logs: true,
      // No log_date_format — pino already adds [HH:mm:ss] prefix itself

      env: {
        ...(RESOLVED_PATH ? { PATH: RESOLVED_PATH } : {}),
        NODE_ENV: 'development',
        NODE_OPTIONS: `--max-old-space-size=4096 --report-on-fatalerror --report-directory="${CRASH_REPORT_DIR}"`,
        // Force ANSI colors from pino-pretty even though stdout isn't a TTY
        // (PM2 captures stdout into a file, which would normally disable colors).
        FORCE_COLOR: '1',
        // Redirect paperclip's own file logger to a separate debug folder.
        // The app's logger.ts writes server.log too — without this redirect,
        // PM2 (colored) and the app's logger (uncolored) race to append to
        // the same file, producing mixed/garbled output.
        PAPERCLIP_LOG_DIR: path.join(LOG_DIR, 'debug'),
        // Delegation feature (P4 rollout 2026-04-21). Enables inline CEO→subagent
        // delegation via MCP tools. See runbook: crypto-pattern-scanner/memory/
        // reports/2026-04-21-delegation-rollout-runbook.md for rollback procedure.
        PAPERCLIP_DELEGATION_ENABLED: 'true',
        // 2026-04-22 — revert to static-ui mode. Defender exclusion allows
        // `npx vite build` to succeed directly; serve the built ui/dist/ bundle.
        // Set to 'true' only if build fails and Vite dev middleware is needed.
        PAPERCLIP_UI_DEV_MIDDLEWARE: 'false',
        // 2026-04-26 — auto-apply pending Drizzle migrations on startup. Without
        // this, any new migration file in packages/db/src/migrations causes the
        // server to refuse to start and crash-loop until db:migrate is run by
        // hand. Trade-off: very small risk that a half-written local migration
        // gets applied on next restart — acceptable on this single-machine
        // single-developer setup. If/when a team works on the same DB, flip
        // back to false and require explicit `pnpm db:migrate`.
        PAPERCLIP_MIGRATION_AUTO_APPLY: 'true',
      },
    },
  ],
};
