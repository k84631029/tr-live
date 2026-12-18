'use strict';
const { EventEmitter } = require('events');
const { FfmpegJob } = require('./ffmpeg');
const { saveSettings, RESOLUTIONS } = require('./config');
const { findBinary, log } = require('./util');

const AUDIO_RE = /audio|opus|aac|g711|g722|lpcm|ac3|mp3|speex|flac|vorbis/i;

/**
 * The switcher/output state machine. A 1-second reconcile loop compares what
 * should run with what runs, so crashes, reconnects and switches all go
 * through the same code path.
 */
class Engine extends EventEmitter {
  constructor(cfg, settings, mtx) {
    super();
    this.cfg = cfg;
    this.settings = settings;
    this.mtx = mtx;
    this.ffmpeg = findBinary('ffmpeg');
    this.switcher = null; // { job, cam, mode }
    this.output = null; // FfmpegJob
    this.switcherRetryAt = 0;
    this.outputRetryAt = 0;
    this.outputFailures = 0;
    this.outputState = 'off'; // off | connecting | live | retrying | error | no-key
    this.outputSince = null;
    this.outputError = '';
    this.notice = '';
    this.failoverCandidateSince = 0;
    this.timer = null;

    if (!this.ffmpeg) log('engine', 'لم يتم العثور على FFmpeg. شغّل: npm run setup', 'error');

    mtx.on('path', (name, online) => {
      const cam = this.cfg.cameras.find((c) => c.id === name);
      if (cam) {
        log('engine', `${this.label(name)} ${online ? 'اتصلت' : 'انقطعت'}`);
        this.emit('cam', { id: name, label: this.label(name), online });
      }
      this.reconcile();
    });
    mtx.on('update', () => this.changed());
  }

  start() {
    this.timer = setInterval(() => this.reconcile(), 1000);
    if (this.settings.live) log('engine', 'استئناف البث بعد إعادة التشغيل');
  }

  async shutdown() {
    clearInterval(this.timer);
    // A clean stop ends the broadcast; only a crash resumes it on next start.
    if (this.settings.live) {
      this.settings.live = false;
      saveSettings(this.settings);
    }
    await Promise.all([this.stopSwitcher(), this.stopOutput()]);
  }

  label(id) {
    const cam = this.cfg.cameras.find((c) => c.id === id);
    return this.settings.camLabels[id] || (cam ? cam.label : id);
  }

  telegramUrl() {
    const { url, key } = this.settings.telegram;
    if (!url || !key) return null;
    return url.replace(/\/*$/, '/') + key;
  }

  persist() {
    saveSettings(this.settings);
    this.changed();
  }

  changed() {
    clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(() => this.emit('state', this.snapshot()), 50);
  }

  // ---------- public actions ----------

  setLive(on) {
    on = !!on;
    if (on && !this.telegramUrl()) {
      return { ok: false, error: 'أضف عنوان الخادم ومفتاح البث من الإعدادات أولاً' };
    }
    if (!this.ffmpeg) return { ok: false, error: 'FFmpeg غير مثبت. شغّل npm run setup' };
    if (this.settings.live === on) return { ok: true };
    this.settings.live = on;
    this.outputFailures = 0;
    this.outputRetryAt = 0;
    this.outputError = '';
    log('engine', on ? 'تشغيل البث إلى تيليجرام' : 'إيقاف البث');
    this.persist();
    this.emit('live', { on });
    this.reconcile();
    return { ok: true };
  }

  setActiveCam(id) {
    if (!this.cfg.cameras.some((c) => c.id === id)) return { ok: false, error: 'كاميرا غير معروفة' };
    if (this.settings.activeCam === id) return { ok: true };
    this.settings.activeCam = id;
    this.switcherRetryAt = 0;
    log('engine', `التبديل إلى ${this.label(id)}`);
    this.persist();
    this.emit('switch', { id, label: this.label(id) });
    this.reconcile();
    return { ok: true };
  }

  updateSettings(patch) {
    const s = this.settings;
    let restartSwitcher = false;
    let restartOutput = false;
    if (patch.telegram) {
      const url = typeof patch.telegram.url === 'string' ? patch.telegram.url.trim() : s.telegram.url;
      if (url && !/^rtmps?:\/\/[^\s]+$/i.test(url)) return { ok: false, error: 'عنوان الخادم يجب أن يبدأ بـ rtmps://' };
      const key = typeof patch.telegram.key === 'string' && patch.telegram.key.trim() ? patch.telegram.key.trim() : s.telegram.key;
      if (url !== s.telegram.url || key !== s.telegram.key) restartOutput = true;
      s.telegram = { url, key };
    }
    if (patch.clearKey) {
      s.telegram.key = '';
      restartOutput = true;
    }
    if (patch.quality) {
      const q = { ...s.quality };
      if (['copy', 'encode'].includes(patch.quality.mode)) q.mode = patch.quality.mode;
      if (patch.quality.resolution in RESOLUTIONS) q.resolution = patch.quality.resolution;
      if (['landscape', 'portrait'].includes(patch.quality.orientation)) q.orientation = patch.quality.orientation;
      const br = parseInt(patch.quality.videoBitrate, 10);
      if (Number.isFinite(br)) q.videoBitrate = Math.max(800, Math.min(8000, br));
      if (JSON.stringify(q) !== JSON.stringify(s.quality)) restartSwitcher = true;
      s.quality = q;
    }
    if (typeof patch.autoFailover === 'boolean') s.autoFailover = patch.autoFailover;
    if (patch.camLabels && typeof patch.camLabels === 'object') {
      for (const c of this.cfg.cameras) {
        const v = patch.camLabels[c.id];
        if (typeof v === 'string') {
          const t = v.trim().slice(0, 24);
          if (t) s.camLabels[c.id] = t;
          else delete s.camLabels[c.id];
        }
      }
    }
    this.persist();
    if (this.mtx.orientation && this.mtx.orientation !== s.quality.orientation) {
      log('engine', 'تغيير اتجاه شاشة الانتظار — إعادة تشغيل سيرفر الوسائط');
      this.mtx.restart();
    }
    if (restartSwitcher) this.stopSwitcher().then(() => this.reconcile());
    if (restartOutput && this.output) this.stopOutput().then(() => this.reconcile());
    if (!this.telegramUrl() && s.live) this.setLive(false);
    return { ok: true };
  }

  // ---------- reconcile loop ----------

  reconcile() {
    if (!this.mtx.apiOk || !this.ffmpeg) {
      this.changed();
      return;
    }
    const now = Date.now();
    const active = this.settings.activeCam;
    const activeOnline = this.mtx.path(active).online;

    // Optional automatic failover to another online camera.
    if (this.settings.autoFailover && !activeOnline) {
      const other = this.cfg.cameras.find((c) => c.id !== active && this.mtx.path(c.id).online);
      if (other) {
        if (!this.failoverCandidateSince) this.failoverCandidateSince = now;
        if (now - this.failoverCandidateSince > 3000) {
          this.failoverCandidateSince = 0;
          log('engine', `تبديل تلقائي: ${this.label(active)} غير متصلة`);
          this.setActiveCam(other.id);
          return;
        }
      }
    } else {
      this.failoverCandidateSince = 0;
    }

    // Switcher: active camera -> program.
    const activePath = this.mtx.path(active).name;
    if (this.switcher && this.switcher.path !== activePath && activeOnline) {
      this.stopSwitcher();
      this.startSwitcher(active);
    } else if (this.switcher && this.switcher.cam !== active) {
      // Start the new camera right away: MediaMTX lets the new publisher take
      // over "program", so the gap is only the new feed's start-up time.
      this.stopSwitcher();
      if (activeOnline) this.startSwitcher(active);
    } else if (!this.switcher && activeOnline && now >= this.switcherRetryAt) {
      this.startSwitcher(active);
    }

    // Output: program -> Telegram.
    const wantOutput = !!this.settings.live && !!this.telegramUrl();
    if (wantOutput && !this.output && now >= this.outputRetryAt) {
      this.startOutput();
    } else if (!wantOutput && this.output) {
      this.stopOutput();
    }
    if (!wantOutput && !this.output) {
      this.outputState = this.telegramUrl() ? 'off' : 'no-key';
      this.outputSince = null;
    }
    // Promote "connecting" to "live" once ffmpeg has been pushing for a few seconds.
    if (this.output && this.outputState === 'connecting' && now - this.output.startedAt > 3000 && this.output.stats.seconds > 2) {
      this.outputState = 'live';
      this.outputSince = this.outputSince || now;
      this.outputFailures = 0;
      log('output', 'البث وصل تيليجرام ✓');
      this.emit('output', { state: 'live' });
    }
    this.changed();
  }

  // ---------- switcher ----------

  switcherArgs(cam) {
    const p = this.mtx.path(cam);
    const q = this.settings.quality;
    const tracks = p.tracks || [];
    const hasAudio = tracks.length === 0 || tracks.some((t) => AUDIO_RE.test(t));
    const video = tracks.find((t) => !AUDIO_RE.test(t));
    let encode = q.mode === 'encode';
    this.notice = '';
    if (!encode && video && video !== 'H264') {
      encode = true;
      this.notice = `الكاميرا ترسل ${video}. تيليجرام يحتاج H.264، فتم التحويل تلقائياً (يستهلك المعالج). الأفضل تغيير الترميز في تطبيق البث إلى H.264.`;
    }
    const rtsp = (name) => `rtsp://127.0.0.1:${this.cfg.ports.rtsp}/${name}`;
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'warning', '-stats', '-stats_period', '1'];
    // Small probe window: MediaMTX already describes the tracks, so start fast.
    args.push('-rtsp_transport', 'tcp', '-probesize', '500000', '-analyzeduration', '1000000', '-i', rtsp(p.name));
    if (!hasAudio) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
    args.push('-map', '0:v:0', '-map', hasAudio ? '0:a:0' : '1:a:0');

    if (encode) {
      const res = RESOLUTIONS[q.resolution];
      const filters = [];
      if (res) {
        const [w, h] = q.orientation === 'portrait' ? [res.h, res.w] : [res.w, res.h];
        filters.push(`scale=${w}:${h}:force_original_aspect_ratio=decrease`, `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`);
      }
      filters.push('fps=30', 'format=yuv420p');
      const br = q.videoBitrate;
      args.push(
        '-vf', filters.join(','),
        '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'high',
        '-b:v', `${br}k`, '-maxrate', `${br}k`, '-bufsize', `${br * 2}k`,
        '-g', '60', '-keyint_min', '60', '-sc_threshold', '0'
      );
    } else {
      args.push('-c:v', 'copy');
    }
    // Audio is always normalised: the "program" path expects AAC 48 kHz stereo.
    args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2');
    if (!hasAudio) args.push('-shortest');
    args.push('-f', 'rtsp', '-rtsp_transport', 'tcp', rtsp('program'));
    // ffmpeg needs stdin for the graceful 'q', so drop -nostdin.
    args.splice(args.indexOf('-nostdin'), 1);
    return { args, mode: encode ? 'encode' : 'copy' };
  }

  startSwitcher(cam) {
    const { args, mode } = this.switcherArgs(cam);
    const job = new FfmpegJob('switcher', this.ffmpeg, args);
    this.switcher = { job, cam, mode, path: this.mtx.path(cam).name };
    job.on('stats', () => this.changed());
    job.on('exit', ({ code, ranMs, stopped }) => {
      if (this.switcher && this.switcher.job === job) this.switcher = null;
      if (!stopped) {
        log('switcher', `توقف (code ${code}) بعد ${Math.round(ranMs / 1000)} ث`);
        this.switcherRetryAt = Date.now() + (ranMs < 5000 ? 3000 : 1000);
      }
      this.reconcile();
    });
    job.start();
    this.changed();
  }

  stopSwitcher() {
    const s = this.switcher;
    this.switcher = null;
    return s ? s.job.stop() : Promise.resolve();
  }

  // ---------- output ----------

  startOutput() {
    const url = this.telegramUrl();
    const args = [
      '-hide_banner', '-loglevel', 'warning', '-stats', '-stats_period', '1',
      '-rtsp_transport', 'tcp', '-i', `rtsp://127.0.0.1:${this.cfg.ports.rtsp}/program`,
      '-map', '0', '-c', 'copy',
      '-f', 'flv', '-flvflags', 'no_duration_filesize', url,
    ];
    const job = new FfmpegJob('output', this.ffmpeg, args);
    this.output = job;
    this.outputState = 'connecting';
    job.on('stats', () => this.changed());
    job.on('exit', ({ code, ranMs, lastError, stopped }) => {
      if (this.output === job) this.output = null;
      if (stopped || !this.settings.live) {
        this.outputState = this.telegramUrl() ? 'off' : 'no-key';
        this.outputSince = null;
        this.reconcile();
        return;
      }
      this.outputError = lastError || `ffmpeg exited (${code})`;
      if (ranMs < 15000) this.outputFailures += 1;
      else this.outputFailures = 1;
      const delay = Math.min(30000, 2000 * 2 ** Math.min(this.outputFailures - 1, 4));
      this.outputRetryAt = Date.now() + delay;
      const wasLive = this.outputState === 'live';
      this.outputState = this.outputFailures >= 5 ? 'error' : 'retrying';
      this.outputSince = null;
      log('output', `انقطع الاتصال بتيليجرام، إعادة المحاولة بعد ${delay / 1000} ث`, 'error');
      if (wasLive || this.outputFailures === 5) {
        this.emit('output', { state: this.outputState, error: this.outputError });
      }
      this.reconcile();
    });
    job.start();
    this.changed();
  }

  stopOutput() {
    const job = this.output;
    this.output = null;
    return job ? job.stop() : Promise.resolve();
  }

  // ---------- state for UI / bot ----------

  snapshot() {
    const now = Date.now();
    const cams = this.cfg.cameras.map((c) => {
      const p = this.mtx.path(c.id);
      return {
        id: c.id,
        path: p.name,
        label: this.label(c.id),
        online: !!p.online,
        kbps: p.kbps || 0,
        tracks: p.tracks || [],
        since: p.since,
      };
    });
    return {
      t: now,
      live: !!this.settings.live,
      activeCam: this.settings.activeCam,
      cams,
      program: {
        cam: this.switcher ? this.switcher.cam : null,
        running: !!(this.switcher && this.switcher.job.running),
        mode: this.switcher ? this.switcher.mode : this.settings.quality.mode,
        kbps: this.switcher ? this.switcher.job.stats.kbps : 0,
        notice: this.notice,
        // Changes whenever a new feed takes over "program" (used to refresh previews).
        publishedAt: this.mtx.path('program').since || null,
      },
      output: {
        state: this.outputState,
        kbps: this.output ? this.output.stats.kbps : 0,
        since: this.outputSince,
        error: this.outputState === 'retrying' || this.outputState === 'error' ? this.outputError : '',
        retryIn: this.output ? 0 : Math.max(0, Math.round((this.outputRetryAt - now) / 1000)),
      },
      telegramConfigured: !!this.telegramUrl(),
      autoFailover: !!this.settings.autoFailover,
      quality: this.settings.quality,
      system: {
        mediamtx: this.mtx.apiOk,
        ffmpeg: !!this.ffmpeg,
      },
    };
  }
}

module.exports = { Engine };
