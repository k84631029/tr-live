'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const BIN_DIR = path.join(ROOT, 'bin');
const IS_WIN = process.platform === 'win32';

/** Minimal .env loader (no dependencies). Existing env vars win. */
function loadDotEnv(file = path.join(ROOT, '.env')) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function randomToken(bytes = 18) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** Human-friendly random password: letters + digits, no look-alikes. */
function randomPassword(len = 10) {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  for (const b of crypto.randomBytes(len)) out += abc[b % abc.length];
  return out;
}

function hmac(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** IPv4 addresses of this machine, labelled so the panel can show them. */
function localAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      let kind = 'lan';
      if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address) || /tailscale/i.test(name)) kind = 'tailscale';
      out.push({ ip: a.address, iface: name, kind });
    }
  }
  // Tailscale first, then LAN.
  return out.sort((x, y) => (x.kind === y.kind ? 0 : x.kind === 'tailscale' ? -1 : 1));
}

function isLoopback(ip) {
  if (!ip) return false;
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip.startsWith('127.');
}

/** Tiny ring-buffer logger shared by the panel and the console. */
const logLines = [];
const logListeners = new Set();
function log(scope, msg, level = 'info') {
  const line = { t: Date.now(), scope, level, msg: String(msg) };
  logLines.push(line);
  if (logLines.length > 300) logLines.shift();
  const time = new Date(line.t).toLocaleTimeString('en-GB');
  const out = `[${time}] ${scope.padEnd(8)} ${msg}`;
  if (level === 'error') console.error(out);
  else console.log(out);
  for (const fn of logListeners) fn(line);
}
log.lines = logLines;
log.onLine = (fn) => {
  logListeners.add(fn);
  return () => logListeners.delete(fn);
};

/** Find an executable: ./bin first, then PATH. */
function findBinary(name) {
  const exe = IS_WIN ? `${name}.exe` : name;
  const local = path.join(BIN_DIR, exe);
  if (fs.existsSync(local)) return local;
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const d of dirs) {
    const p = path.join(d, exe);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

module.exports = {
  ROOT,
  DATA_DIR,
  BIN_DIR,
  IS_WIN,
  loadDotEnv,
  ensureDir,
  readJson,
  writeJson,
  randomToken,
  randomPassword,
  hmac,
  safeEqual,
  localAddresses,
  isLoopback,
  log,
  findBinary,
};
