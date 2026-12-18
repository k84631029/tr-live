'use strict';
const { api, icon, esc, copy, kbps } = TR;
const $ = (id) => document.getElementById(id);

let info = null;
let state = null;
let host = localStorage.getItem('trl.host') || '';

const KIND = { tailscale: 'Tailscale — من أي مكان', lan: 'نفس الواي فاي', public: 'عام', page: 'هذا العنوان' };

function hostList() {
  const list = [...info.hosts];
  const req = info.requestHost;
  if (req && req !== 'localhost' && req !== '127.0.0.1' && !list.some((h) => h.host === req)) {
    list.unshift({ host: req, kind: 'page' });
  }
  return list;
}

function pickDefaultHost() {
  if (onlyCam && info.requestHost) {
    host = info.requestHost;
    return;
  }
  const list = hostList();
  if (host && list.some((h) => h.host === host)) return;
  const req = info.requestHost;
  const byReq = list.find((h) => h.host === req);
  host = (byReq || list[0] || { host: req || 'localhost' }).host;
}

const onlyCam = new URLSearchParams(location.search).get('cam');
const panelPort = location.port || (location.protocol === 'https:' ? '443' : '80');

function rtmpServer(cam) {
  return `rtmp://${host}:${info.ports.rtmp}/${cam.id}`;
}
function setupPageUrl(cam) {
  // Opened on the phone itself (after scanning), where copy buttons are handy.
  const port = panelPort === '80' || panelPort === '443' ? '' : `:${panelPort}`;
  return `${location.protocol}//${host}${port}/connect.html?cam=${encodeURIComponent(cam.id)}`;
}
function srtUrl() {
  return `srt://${host}:${info.ports.srt}`;
}
function streamId(cam) {
  return `publish:${cam.id}:${info.publishUser}:${info.publishKey}`;
}
function rtmpUrl(cam) {
  return `rtmp://${host}:${info.ports.rtmp}/${cam.id}?user=${info.publishUser}&pass=${info.publishKey}`;
}
function qrSvg(text) {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  return q.createSvgTag({ cellSize: 4, margin: 0, scalable: true, alt: 'رمز ربط Larix' });
}

function line(label, value) {
  return `<div class="field"><label>${label}</label>
    <div class="copyline"><code>${esc(value)}</code><button type="button" data-copy="${esc(value)}" aria-label="نسخ ${label}">${icon('copy')}</button></div></div>`;
}

function renderHosts() {
  const list = hostList();
  const local = list.length === 0;
  $('hosts').innerHTML = local
    ? `<span class="notice" style="width:100%">${icon('alert')}<span>ما لقينا عنوان شبكة. تأكد أن الكمبيوتر متصل بالواي فاي.</span></span>`
    : list
        .map(
          (h) => `<button type="button" data-host="${esc(h.host)}" aria-pressed="${h.host === host}">
            <span class="mono">${esc(h.host)}</span><span>· ${KIND[h.kind] || h.kind}</span></button>`
        )
        .join('');
  $('hosts').querySelectorAll('button[data-host]').forEach((b) =>
    b.addEventListener('click', () => {
      host = b.dataset.host;
      localStorage.setItem('trl.host', host);
      renderHosts();
      renderPairs();
    })
  );
  const sel = list.find((h) => h.host === host);
  $('hostHelp').textContent =
    sel && sel.kind === 'tailscale'
      ? 'عنوان Tailscale: يشتغل من أي مكان بشرط أن Tailscale شغّال على الجوال.'
      : 'هذا العنوان يشتغل لما يكون الجوال على نفس الواي فاي. للبث من برّا استخدم Tailscale.';
}

function renderPairs() {
  const cams = onlyCam ? info.cameras.filter((c) => c.id === onlyCam) : info.cameras;
  $('pairs').innerHTML = cams
    .map((cam) => {
      const st = state && state.cams.find((c) => c.id === cam.id);
      const online = st && st.online;
      const ic = /آيباد|ipad|تابلت/i.test(cam.label) ? 'tablet' : 'phone';
      const i = info.cameras.indexOf(cam);
      return `<article class="pair">
        <div class="pair-head">
          ${icon(ic)}
          <h3>${esc(cam.label)}</h3>
          <span class="st"><i class="dot${online ? ' on' : ''}"></i>${online ? `متصل · <span class="mono">${kbps(st.kbps)}</span>` : 'غير متصل'}</span>
        </div>
        <div class="pair-body${onlyCam ? ' solo' : ''}">
          ${onlyCam ? '' : `<div>
            <div class="qr">${qrSvg(setupPageUrl(cam))}</div>
            <div class="qr-cap">امسحه بكاميرا الجهاز رقم ${i + 1}</div>
          </div>`}
          <div class="kv">
            <div class="app-label">PRISM Live Studio · أو أي تطبيق فيه Custom RTMP</div>
            ${line('Server / RTMP URL', rtmpServer(cam))}
            ${line('Stream key', info.publishKey)}
            <details class="more">
              <summary>Larix Screencaster (SRT)</summary>
              <div class="kv">
                ${line('URL', srtUrl())}
                ${line('Stream ID', streamId(cam))}
                <p class="hint" style="margin:0;font-size:12.5px;color:var(--faint)">نسخة الآيفون والآيباد المجانية توقف بعد 5 دقائق.</p>
              </div>
            </details>
          </div>
        </div>
      </article>`;
    })
    .join('');
  $('pairs').querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copy(b.dataset.copy, b)));
}

(async () => {
  if (onlyCam) {
    $('hostSection').hidden = true;
    $('allLink').hidden = false;
  }
  info = await api('/api/connect-info');
  pickDefaultHost();
  renderHosts();
  try { state = await api('/api/state'); } catch {}
  renderPairs();
  // Light status refresh so the "connected" dot flips when the phone starts.
  const es = new EventSource('/api/events');
  es.addEventListener('state', (e) => {
    const next = JSON.parse(e.data);
    const sig = (s) => s && s.cams.map((c) => c.online + ':' + Math.round(c.kbps / 100)).join();
    if (sig(next) !== sig(state)) {
      state = next;
      renderPairs();
    }
  });
})();
