'use strict';
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { log } = require('./util');

/** Hide stream keys in anything we print. */
function redact(text) {
  return String(text)
    .replace(/((?:rtmps?|rtsp):\/\/[^\s/]+\/[^\s/]+\/)[^\s'"]+/gi, '$1••••')
    .replace(/(streamid=[^:\s]+:[^:\s]+:[^:\s]+:)[^\s&'"]+/gi, '$1••••');
}

/**
 * One ffmpeg process with stats parsing and a graceful stop.
 * Emits: 'stats' {kbps, time, speed}, 'exit' {code, ranMs, lastError}
 */
class FfmpegJob extends EventEmitter {
  constructor(name, bin, args) {
    super();
    this.name = name;
    this.bin = bin;
    this.args = args;
    this.proc = null;
    this.startedAt = 0;
    this.lastError = '';
    this.stats = { kbps: 0, time: '', seconds: 0, speed: '' };
    this.lastSize = null;
    this.stopped = false;
  }

  start() {
    this.startedAt = Date.now();
    log(this.name, 'ffmpeg ' + redact(this.args.join(' ')));
    this.proc = spawn(this.bin, this.args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let buf = '';
    this.proc.stderr.on('data', (chunk) => {
      buf += chunk.toString();
      const parts = buf.split(/[\r\n]+/);
      buf = parts.pop();
      for (const line of parts) this.onLine(line);
    });
    this.proc.on('error', (err) => {
      this.lastError = err.message;
    });
    this.proc.on('exit', (code) => {
      const ranMs = Date.now() - this.startedAt;
      this.proc = null;
      this.emit('exit', { code, ranMs, lastError: this.lastError, stopped: this.stopped });
    });
    return this;
  }

  onLine(line) {
    const m = line.match(/time=\s*(-?[\d:.]+)/);
    if (m && /speed=/.test(line)) {
      const br = line.match(/bitrate=\s*([\d.]+)kbits\/s/);
      const sp = line.match(/speed=\s*(\S+)/);
      const [h, mi, se] = m[1].split(':').map(Number);
      const seconds = (h || 0) * 3600 + (mi || 0) * 60 + (se || 0);
      // Prefer the size delta (current rate); ffmpeg's bitrate= is an average or N/A.
      let kbps = br ? Math.round(parseFloat(br[1])) : this.stats.kbps;
      const sz = line.match(/size=\s*(\d+)\s*(kB|KiB|MB|MiB)/i);
      if (sz) {
        const bytes = parseInt(sz[1], 10) * (/m/i.test(sz[2]) ? 1048576 : 1024);
        if (this.lastSize && seconds > this.lastSize.seconds) {
          kbps = Math.round(((bytes - this.lastSize.bytes) * 8) / 1000 / (seconds - this.lastSize.seconds));
        }
        this.lastSize = { bytes, seconds };
      }
      this.stats = {
        time: m[1],
        seconds,
        kbps: Math.max(0, kbps),
        speed: sp ? sp[1] : '',
      };
      this.emit('stats', this.stats);
      return;
    }
    if (/error|failed|refused|denied|invalid|unable|not found|timed out|broken pipe|i\/o/i.test(line)) {
      this.lastError = redact(line.trim()).slice(0, 300);
      log(this.name, this.lastError, 'error');
    }
  }

  /** Ask ffmpeg to finish cleanly ('q'), then force-kill if it hangs. */
  stop() {
    this.stopped = true;
    const p = this.proc;
    if (!p || p.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => resolve();
      p.once('exit', done);
      try {
        p.stdin.write('q');
      } catch {}
      setTimeout(() => {
        if (this.proc === p) p.kill('SIGKILL');
      }, 2500);
    });
  }

  get running() {
    return !!this.proc;
  }
}

module.exports = { FfmpegJob, redact };
