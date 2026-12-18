'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { ROOT, hmac, safeEqual, isLoopback, localAddresses, log } = require('./util');

const WEB_DIR = path.join(ROOT, 'web');
const SESSION_DAYS = 30;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json',
};
const PUBLIC_FILES = new Set(['/login.html', '/css/app.css', '/js/login.js', '/icon.svg', '/icons.svg', '/manifest.webmanifest']);
const isPublic = (p) => PUBLIC_FILES.has(p) || p.startsWith('/fonts/');

function createHttpServer({ cfg, engine, mtx }) {
  const secret = cfg.secrets.sessionSecret;
  const sseClients = new Set();
  const loginAttempts = new Map(); // ip -> {n, first}

  // ---- sessions (stateless signed cookie) ----
  function makeSession() {
    const exp = Date.now() + SESSION_DAYS * 864e5;
    return `${exp}.${hmac(secret, 'session:' + exp)}`;
  }
  function validSession(req) {
    const m = (req.headers.cookie || '').match(/(?:^|;\s*)trl_s=([^;]+)/);
    if (!m) return false;
    const [exp, sig] = decodeURIComponent(m[1]).split('.');
    if (!exp || !sig || Number(exp) < Date.now()) return false;
    return safeEqual(sig, hmac(secret, 'session:' + exp));
  }
  // Short-lived token the panel hands to MediaMTX for WebRTC previews.
  function makePreviewToken() {
    const exp = Date.now() + 12 * 3600e3;
    return `p${exp}.${hmac(secret, 'preview:' + exp)}`;
  }
  function validPreviewToken(tok) {
    const m = /^p(\d+)\.(.+)$/.exec(tok || '');
    if (!m || Number(m[1]) < Date.now()) return false;
    return safeEqual(m[2], hmac(secret, 'preview:' + m[1]));
  }

  // ---- helpers ----
  function send(res, status, body, headers = {}) {
    const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
    res.writeHead(status, {
      'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    });
    res.end(isObj ? JSON.stringify(body) : body);
  }
  function readBody(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          reject(new Error('too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          resolve({});
        }
      });
      req.on('error', reject);
    });
  }
  function clientIp(req) {
    return req.socket.remoteAddress || '';
  }
  function serveFile(res, rel) {
    const file = path.normalize(path.join(WEB_DIR, rel));
    if (!file.startsWith(WEB_DIR)) return send(res, 403, 'forbidden');
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, 'not found');
      const ext = path.extname(file);
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
      });
      res.end(data);
    });
  }

  function settingsView() {
    const s = engine.settings;
    const key = s.telegram.key || '';
    return {
      telegram: {
        url: s.telegram.url,
        hasKey: !!key,
        keyHint: key ? '••••' + key.slice(-4) : '',
      },
      quality: s.quality,
      autoFailover: !!s.autoFailover,
      cameras: cfg.cameras.map((c) => ({ id: c.id, label: engine.label(c.id), defaultLabel: c.label })),
      bot: { enabled: !!cfg.bot.token, admins: cfg.bot.adminIds.length },
    };
  }

  function connectInfo(req) {
    const hosts = localAddresses().map((a) => ({ host: a.ip, kind: a.kind, iface: a.iface }));
    if (cfg.publicHost) hosts.unshift({ host: cfg.publicHost, kind: 'public', iface: 'PUBLIC_HOST' });
    const reqHost = (req.headers.host || '').replace(/:\d+$/, '');
    return {
      hosts,
      requestHost: reqHost,
      ports: cfg.ports,
      publishUser: 'tr',
      publishKey: cfg.secrets.publishKey,
      cameras: cfg.cameras.map((c) => ({ id: c.id, label: engine.label(c.id) })),
    };
  }

  // ---- MediaMTX auth callback ----
  async function mtxAuth(req, res) {
    if (!isLoopback(clientIp(req))) return send(res, 403, 'forbidden');
    const b = await readBody(req);
    const fromLocal = isLoopback(b.ip);
    const camIds = cfg.cameras.map((c) => c.id);
    let ok = false;
    switch (b.action) {
      case 'api':
      case 'metrics':
      case 'pprof':
        ok = fromLocal;
        break;
      case 'publish': {
        if (b.path === 'program') {
          ok = fromLocal;
          break;
        }
        // "cam1" + password, or "cam1/<key>" (Server + Stream key style apps).
        const [camId, pathKey, extra] = String(b.path || '').split('/');
        const key = pathKey !== undefined ? pathKey : b.password || '';
        ok = camIds.includes(camId) && extra === undefined && (fromLocal || safeEqual(key, cfg.secrets.publishKey));
        break;
      }
      case 'read':
        if (fromLocal) ok = true;
        else ok = b.protocol === 'webrtc' && validPreviewToken(b.token || b.password);
        break;
      default:
        ok = false;
    }
    if (!ok && b.action === 'publish' && !fromLocal) {
      log('auth', `رفض نشر على "${String(b.path || '').split('/')[0]}" من ${b.ip} (${b.protocol}) — تأكد من مفتاح النشر`, 'error');
    }
    return send(res, ok ? 200 : 401, ok ? '' : 'unauthorized');
  }

  // ---- SSE ----
  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) res.write(payload);
  }
  engine.on('state', (s) => broadcast('state', s));
  log.onLine((line) => broadcast('log', line));
  setInterval(() => {
    for (const res of sseClients) res.write(': ping\n\n');
  }, 20000);

  // ---- router ----
  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const method = req.method;

    if (p === '/internal/mtx-auth' && method === 'POST') return mtxAuth(req, res);

    if (p === '/api/login' && method === 'POST') {
      const ip = clientIp(req);
      const a = loginAttempts.get(ip) || { n: 0, first: Date.now() };
      if (Date.now() - a.first > 10 * 60e3) {
        a.n = 0;
        a.first = Date.now();
      }
      if (a.n >= 8) return send(res, 429, { ok: false, error: 'محاولات كثيرة. انتظر 10 دقائق.' });
      const b = await readBody(req);
      if (!safeEqual(String(b.password || ''), cfg.secrets.adminPassword)) {
        a.n += 1;
        loginAttempts.set(ip, a);
        return send(res, 401, { ok: false, error: 'كلمة المرور غير صحيحة' });
      }
      loginAttempts.delete(ip);
      return send(res, 200, { ok: true }, {
        'Set-Cookie': `trl_s=${encodeURIComponent(makeSession())}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`,
      });
    }

    const authed = validSession(req);

    if (method === 'GET' && !p.startsWith('/api/')) {
      if (p === '/' || p === '/index.html') return authed ? serveFile(res, 'index.html') : redirect(res, '/login.html');
      if (isPublic(p)) {
        if (p === '/login.html' && authed) return redirect(res, '/');
        return serveFile(res, p);
      }
      if (!authed) return p.endsWith('.html') ? redirect(res, '/login.html') : send(res, 401, 'login required');
      return serveFile(res, p);
    }

    if (!authed) return send(res, 401, { ok: false, error: 'login required' });

    // CSRF guard for state-changing calls: require same-origin JSON.
    if (method === 'POST') {
      // Behind a proxy (Codespaces, tunnels) the browser's host arrives in X-Forwarded-Host.
      const origin = req.headers.origin;
      const hosts = [req.headers.host, ...String(req.headers['x-forwarded-host'] || '').split(',')].map((h) => (h || '').trim()).filter(Boolean);
      let originHost = '';
      try { originHost = origin ? new URL(origin).host : ''; } catch {}
      if (origin && !hosts.includes(originHost)) return send(res, 403, { ok: false, error: 'bad origin' });
    }

    if (p === '/api/logout' && method === 'POST') {
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'trl_s=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
    }
    if (p === '/api/state' && method === 'GET') return send(res, 200, engine.snapshot());
    if (p === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`event: state\ndata: ${JSON.stringify(engine.snapshot())}\n\n`);
      res.write(`event: logs\ndata: ${JSON.stringify(log.lines.slice(-80))}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (p === '/api/live' && method === 'POST') {
      const b = await readBody(req);
      const r = engine.setLive(!!b.on);
      return send(res, r.ok ? 200 : 400, r);
    }
    if (p === '/api/cam' && method === 'POST') {
      const b = await readBody(req);
      const r = engine.setActiveCam(String(b.id || ''));
      return send(res, r.ok ? 200 : 400, r);
    }
    if (p === '/api/settings' && method === 'GET') return send(res, 200, settingsView());
    if (p === '/api/settings' && method === 'POST') {
      const b = await readBody(req);
      const r = engine.updateSettings(b);
      return send(res, r.ok ? 200 : 400, r.ok ? { ok: true, settings: settingsView() } : r);
    }
    if (p === '/api/connect-info' && method === 'GET') return send(res, 200, connectInfo(req));
    if (p === '/api/preview-token' && method === 'GET') {
      return send(res, 200, { token: makePreviewToken(), port: cfg.ports.webrtc, mediamtx: mtx.apiOk });
    }
    return send(res, 404, { ok: false, error: 'not found' });
  }

  function redirect(res, to) {
    res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' });
    res.end();
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log('http', err.stack || err.message, 'error');
      if (!res.headersSent) send(res, 500, { ok: false, error: 'server error' });
    });
  });
  return server;
}

module.exports = { createHttpServer };
