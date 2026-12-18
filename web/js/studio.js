'use strict';
/* Control room: live state over SSE, WebRTC previews, switching, ON AIR. */
const { api, toast, icon, esc, timecode, kbps } = TR;
const $ = (id) => document.getElementById(id);

let state = null;
let clockOffset = 0; // server time - client time
let preview = { token: null, port: 8889 };
let previewsOn = localStorage.getItem('trl.previews') !== 'off';
const readers = new Map(); // path -> { reader, video }
let busBuilt = '';
let lastProgramFeed = null;
let refreshTimer = null;

// ---------- previews (WebRTC from MediaMTX) ----------

function whepUrl(path) {
  return `${location.protocol}//${location.hostname}:${preview.port}/${path}/whep`;
}

function attach(path, video) {
  const cur = readers.get(path);
  if (cur && cur.video === video) return;
  detach(path);
  if (!window.MediaMTXWebRTCReader || !preview.token) return;
  const reader = new MediaMTXWebRTCReader({
    url: whepUrl(path),
    token: preview.token,
    onError: () => {},
    onTrack: (evt) => {
      if (video.srcObject !== evt.streams[0]) {
        video.srcObject = evt.streams[0];
        video.play().catch(() => {});
      }
    },
  });
  readers.set(path, { reader, video });
}

function detach(path) {
  const cur = readers.get(path);
  if (!cur) return;
  try { cur.reader.close(); } catch {}
  cur.video.srcObject = null;
  readers.delete(path);
}

function syncPreviews() {
  if (!state) return;
  const want = new Map();
  if (previewsOn && state.system.mediamtx) {
    // Program is "always available" (it shows the standby slate between cameras).
    if (state.cams.some((c) => c.online) || state.live) want.set('program', $('pgmVideo'));
    for (const c of state.cams) {
      if (c.online) {
        const v = document.querySelector(`.key[data-id="${c.id}"] video`);
        if (v) want.set(c.id, v);
      }
    }
  }
  for (const path of [...readers.keys()]) if (!want.has(path)) detach(path);
  for (const [path, video] of want) attach(path, video);
  $('pgmEmpty').hidden = want.has('program');
}

function renderPreviewToggle() {
  const b = $('previewToggle');
  b.innerHTML = previewsOn ? `${icon('eye')}المعاينة تعمل` : `${icon('eye-off')}المعاينة متوقفة`;
  b.setAttribute('aria-pressed', String(previewsOn));
  b.title = previewsOn ? 'أوقف المعاينة لتوفير بيانات الجوال' : 'تشغيل المعاينة';
}

$('previewToggle').addEventListener('click', () => {
  previewsOn = !previewsOn;
  localStorage.setItem('trl.previews', previewsOn ? 'on' : 'off');
  renderPreviewToggle();
  syncPreviews();
  if (!previewsOn) $('pgmEmpty').hidden = false;
});

// ---------- rendering ----------

const AIR_TEXT = {
  off: 'متوقف',
  'no-key': 'بدون مفتاح',
  connecting: 'جارٍ الاتصال',
  live: 'على الهواء',
  retrying: 'إعادة المحاولة',
  error: 'تعذّر الاتصال',
};

function buildBus() {
  const sig = state.cams.map((c) => c.id + c.label).join('|');
  if (sig === busBuilt) return;
  busBuilt = sig;
  for (const path of [...readers.keys()]) if (path !== 'program') detach(path);
  $('bus').innerHTML = state.cams
    .map(
      (c, i) => `
      <button class="key" type="button" data-id="${esc(c.id)}" aria-pressed="false">
        <span class="thumb"><video muted playsinline autoplay></video><span class="off">${icon('cam-off')}</span></span>
        <span class="tally">PVW</span>
        <span class="meta"><span class="dot"></span><span class="name">${esc(c.label)}</span><span class="kb"></span></span>
      </button>`
    )
    .join('');
  $('bus').querySelectorAll('.key').forEach((k) => k.addEventListener('click', () => switchTo(k.dataset.id)));
}

function render() {
  const s = state;
  if (!s) return;
  buildBus();

  // WebRTC players don't follow a mid-stream camera change (new codec
  // parameters), so reconnect the program preview when a new feed takes over.
  const feed = s.program.publishedAt;
  if (lastProgramFeed !== null && feed && feed !== lastProgramFeed) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      detach('program');
      syncPreviews();
    }, 600);
  }
  if (feed) lastProgramFeed = feed;
  const out = s.output;
  const live = out.state === 'live';

  // Air chip + ON AIR key
  $('air').dataset.state = out.state;
  $('airText').textContent = AIR_TEXT[out.state] || out.state;
  $('airTc').hidden = !out.since;

  const onair = $('onair');
  onair.dataset.state = s.live ? out.state : 'off';
  onair.disabled = !s.telegramConfigured && !s.live;
  if (!s.live) {
    $('onairTitle').textContent = 'ابدأ البث';
    $('onairSub').textContent = s.telegramConfigured ? 'إلى قناتك على تيليجرام' : 'أضف مفتاح البث من الإعدادات';
  } else if (live) {
    $('onairTitle').textContent = 'على الهواء';
    $('onairSub').textContent = 'اضغط للإيقاف';
  } else if (out.state === 'connecting') {
    $('onairTitle').textContent = 'جارٍ الاتصال…';
    $('onairSub').textContent = 'لا تنسَ «توصيل البث» في تيليجرام';
  } else {
    $('onairTitle').textContent = out.state === 'error' ? 'تعذّر الاتصال' : 'انقطع — نعيد المحاولة';
    $('onairSub').textContent = out.retryIn ? `محاولة جديدة بعد ${out.retryIn} ث · اضغط للإيقاف` : 'اضغط للإيقاف';
  }
  if (!s.live) $('confirm').classList.remove('show');

  // Monitor
  const pgmCam = s.cams.find((c) => c.id === s.activeCam);
  $('monitor').classList.toggle('is-live', live);
  $('monitor').classList.toggle('portrait', s.quality.orientation === 'portrait' && s.quality.mode === 'encode');
  $('pgmName').textContent = pgmCam ? pgmCam.label : '—';
  $('pgmRate').hidden = !live;
  $('pgmRate').textContent = kbps(out.kbps);

  // Keys
  for (const c of s.cams) {
    const k = document.querySelector(`.key[data-id="${c.id}"]`);
    if (!k) continue;
    const active = c.id === s.activeCam;
    k.setAttribute('aria-pressed', String(active));
    k.classList.toggle('on-air', active && live);
    k.classList.toggle('offline', !c.online);
    k.querySelector('.tally').textContent = active && live ? 'ON AIR' : 'PGM';
    k.querySelector('.dot').classList.toggle('on', c.online);
    k.querySelector('.kb').textContent = c.online ? kbps(c.kbps) : 'غير متصلة';
    k.querySelector('.off').hidden = c.online && previewsOn;
    k.setAttribute('aria-label', `${c.label}${c.online ? '' : ' — غير متصلة'}${active ? ' — محددة' : ''}`);
  }

  // Readout
  $('rDest').textContent = s.telegramConfigured ? 'تيليجرام' : 'لم تُضبط بعد';
  $('rOut').textContent = s.live ? kbps(out.kbps) : '—';
  $('rMeter').style.width = `${Math.min(100, (out.kbps / 6000) * 100)}%`;
  $('rSrc').textContent = pgmCam ? `${pgmCam.label}${pgmCam.online ? '' : ' (غير متصلة)'}` : '—';
  $('rMode').textContent = s.program.mode === 'encode' ? 'توحيد الصورة (ترميز)' : 'نسخ مباشر (خفيف)';
  $('rMtx').innerHTML = s.system.mediamtx
    ? '<span style="display:inline-flex;align-items:center;gap:6px"><i class="dot on"></i>يعمل</span>'
    : '<span style="color:var(--danger)">متوقف</span>';

  renderNotices();
  syncPreviews();
  tick();
}

function renderNotices() {
  const s = state;
  const n = [];
  const bad = (html) => n.push(`<div class="notice bad">${icon('alert')}<div>${html}</div></div>`);
  const warn = (html) => n.push(`<div class="notice">${icon('alert')}<div>${html}</div></div>`);
  if (!s.system.ffmpeg) bad('FFmpeg غير مثبت. أغلق البرنامج وشغّل <b class="mono">npm run setup</b>.');
  if (!s.system.mediamtx) bad('سيرفر الوسائط (MediaMTX) لا يعمل. إذا استمر، أغلق البرنامج وشغّل <b class="mono">npm run setup</b>.');
  if (!s.telegramConfigured) warn('ما أضفت بيانات البث حق تيليجرام. <a href="/settings.html#telegram">افتح الإعدادات</a> والصق عنوان الخادم ومفتاح البث.');
  if (s.output.state === 'error' || s.output.state === 'retrying') {
    bad(`تيليجرام ما قبل الاتصال. تأكد أن المفتاح صحيح وأنك ضغطت <b>«توصيل البث»</b> في القناة.${s.output.error ? `<br><span class="mono" style="font-size:12px;color:var(--faint)">${esc(s.output.error)}</span>` : ''}`);
  }
  if (s.program.notice) warn(esc(s.program.notice));
  if (s.system.mediamtx && !s.cams.some((c) => c.online)) {
    warn('ما فيه كاميرا متصلة. <a href="/connect.html">اربط جوالك أو الآيباد</a> بمسح الرمز من تطبيق Larix.');
  }
  const html = n.join('');
  if ($('notices').innerHTML !== html) $('notices').innerHTML = html;
}

function tick() {
  if (!state) return;
  const since = state.output.since;
  const tc = since ? timecode(Date.now() + clockOffset - since) : '00:00:00';
  $('onairTc').textContent = tc;
  $('airTc').textContent = tc;
}
setInterval(tick, 1000);

// ---------- actions ----------

async function switchTo(id) {
  if (!state || id === state.activeCam) return;
  const cam = state.cams.find((c) => c.id === id);
  try {
    await api('/api/cam', { id });
    if (cam && !cam.online) toast(`${cam.label} غير متصلة — بتظهر أول ما تتصل`);
  } catch (e) {
    toast(e.message, true);
  }
}

$('onair').addEventListener('click', async () => {
  if (!state) return;
  if (state.live) {
    $('confirm').classList.add('show');
    $('doStop').focus();
    return;
  }
  try {
    await api('/api/live', { on: true });
    toast('جارٍ الاتصال بتيليجرام…');
  } catch (e) {
    toast(e.message, true);
  }
});
$('cancelStop').addEventListener('click', () => $('confirm').classList.remove('show'));
$('doStop').addEventListener('click', async () => {
  $('confirm').classList.remove('show');
  try {
    await api('/api/live', { on: false });
    toast('تم إيقاف البث');
  } catch (e) {
    toast(e.message, true);
  }
});

// ---------- log ----------

function addLog(line) {
  const box = $('log');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  const d = document.createElement('div');
  if (line.level === 'error') d.className = 'err';
  const t = new Date(line.t).toLocaleTimeString('en-GB');
  d.innerHTML = `<time>${t}</time>${esc(line.scope)}  ${esc(line.msg)}`;
  box.appendChild(d);
  while (box.childElementCount > 200) box.firstChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
}

// ---------- live connection ----------

function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', (e) => {
    state = JSON.parse(e.data);
    clockOffset = state.t - Date.now();
    render();
  });
  es.addEventListener('logs', (e) => {
    $('log').innerHTML = '';
    JSON.parse(e.data).forEach(addLog);
  });
  es.addEventListener('log', (e) => addLog(JSON.parse(e.data)));
  es.onerror = async () => {
    // Session expired? api() redirects to login on 401.
    try { await api('/api/state'); } catch {}
  };
}

(async () => {
  renderPreviewToggle();
  try {
    preview = await api('/api/preview-token');
  } catch {}
  connect();
  // Refresh the preview token twice a day for long sessions.
  setInterval(async () => {
    try { preview = await api('/api/preview-token'); } catch {}
  }, 6 * 3600e3);
})();
