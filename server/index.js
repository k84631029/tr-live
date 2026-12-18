'use strict';
const { loadDotEnv, log, localAddresses } = require('./util');
loadDotEnv();

const { loadConfig, loadSettings } = require('./config');
const { MediaMTX } = require('./mediamtx');
const { Engine } = require('./engine');
const { createHttpServer } = require('./http');
const { ControlBot } = require('./bot');

const major = parseInt(process.versions.node, 10);
if (major < 18) {
  console.error(`Node.js 18 أو أحدث مطلوب (عندك ${process.versions.node})`);
  process.exit(1);
}

const cfg = loadConfig();
const settings = loadSettings(cfg.cameras);
const mtx = new MediaMTX(cfg, () => settings.quality.orientation);
const engine = new Engine(cfg, settings, mtx);
const server = createHttpServer({ cfg, engine, mtx });
const bot = new ControlBot(cfg, engine);

server.listen(cfg.panelPort, cfg.panelHost, () => {
  log('panel', `لوحة التحكم: http://localhost:${cfg.panelPort}`);
  for (const a of localAddresses()) {
    log('panel', `            http://${a.ip}:${cfg.panelPort}  (${a.kind === 'tailscale' ? 'Tailscale' : 'الشبكة المحلية'})`);
  }
  // MediaMTX calls back into our HTTP server for auth, so start it after.
  mtx.start();
  engine.start();
  bot.start();
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    log('panel', `المنفذ ${cfg.panelPort} مستخدم. غيّر PANEL_PORT في ملف .env أو أغلق النسخة الأخرى.`, 'error');
    process.exit(1);
  }
  throw err;
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log('panel', 'إيقاف…');
  bot.stop();
  await engine.shutdown();
  mtx.stop();
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
