'use strict';
const path = require('path');
const { DATA_DIR, readJson, writeJson, randomToken, randomPassword, log } = require('./util');

const SECRETS_FILE = path.join(DATA_DIR, 'secrets.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

function int(name, def) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : def;
}

/** Cameras come from CAMERAS="cam1:أندرويد,cam2:آيباد". Path ids must be simple. */
function parseCameras(raw) {
  const list = String(raw || 'cam1:أندرويد,cam2:آيباد')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [id, ...rest] = s.split(':');
      return { id: id.trim().toLowerCase(), label: rest.join(':').trim() || id.trim() };
    })
    .filter((c) => /^[a-z0-9_-]{1,32}$/.test(c.id) && c.id !== 'program');
  return list.length ? list : [{ id: 'cam1', label: 'كاميرا 1' }];
}

/**
 * Secrets that must survive restarts. Values in .env win; anything missing is
 * generated once and kept in data/secrets.json.
 */
function loadSecrets() {
  const saved = readJson(SECRETS_FILE, {});
  const secrets = {
    sessionSecret: saved.sessionSecret || randomToken(32),
    publishKey: process.env.PUBLISH_KEY || saved.publishKey || randomPassword(12),
    adminPassword: process.env.ADMIN_PASSWORD || saved.adminPassword || randomPassword(10),
  };
  const generatedPassword = !process.env.ADMIN_PASSWORD && !saved.adminPassword;
  writeJson(SECRETS_FILE, {
    sessionSecret: secrets.sessionSecret,
    publishKey: process.env.PUBLISH_KEY ? saved.publishKey : secrets.publishKey,
    adminPassword: process.env.ADMIN_PASSWORD ? saved.adminPassword : secrets.adminPassword,
  });
  if (generatedPassword) {
    log('setup', `كلمة مرور لوحة التحكم (احفظها): ${secrets.adminPassword}`);
  }
  return secrets;
}

const RESOLUTIONS = {
  source: null,
  '720p': { w: 1280, h: 720 },
  '1080p': { w: 1920, h: 1080 },
};

const DEFAULT_SETTINGS = {
  activeCam: null,
  telegram: {
    url: process.env.TG_RTMP_URL || '',
    key: process.env.TG_STREAM_KEY || '',
  },
  quality: {
    // encode = one consistent picture even when a phone (20:9) and an iPad (4:3)
    // take turns; copy = no video re-encode (lightest, needs matching sources).
    mode: 'encode',
    resolution: '720p',
    orientation: 'landscape', // landscape | portrait
    videoBitrate: 4000, // kbps, encode mode
  },
  autoFailover: false,
  camLabels: {},
};

function loadSettings(cameras) {
  const saved = readJson(SETTINGS_FILE, {});
  const s = {
    ...DEFAULT_SETTINGS,
    ...saved,
    telegram: { ...DEFAULT_SETTINGS.telegram, ...(saved.telegram || {}) },
    quality: { ...DEFAULT_SETTINGS.quality, ...(saved.quality || {}) },
    camLabels: { ...(saved.camLabels || {}) },
  };
  if (!cameras.some((c) => c.id === s.activeCam)) s.activeCam = cameras[0].id;
  return s;
}

function saveSettings(settings) {
  writeJson(SETTINGS_FILE, settings);
}

function loadConfig() {
  const cameras = parseCameras(process.env.CAMERAS);
  return {
    panelPort: int('PANEL_PORT', 8080),
    panelHost: process.env.PANEL_HOST || '0.0.0.0',
    ports: {
      rtsp: int('RTSP_PORT', 8554),
      rtmp: int('RTMP_PORT', 1935),
      srt: int('SRT_PORT', 8890),
      webrtc: int('WEBRTC_PORT', 8889),
      webrtcUdp: int('WEBRTC_UDP_PORT', 8189),
      api: int('MEDIAMTX_API_PORT', 9997),
    },
    publicHost: process.env.PUBLIC_HOST || '',
    cameras,
    bot: {
      token: process.env.BOT_TOKEN || '',
      adminIds: String(process.env.ADMIN_IDS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    },
    secrets: loadSecrets(),
  };
}

module.exports = { loadConfig, loadSettings, saveSettings, RESOLUTIONS };
