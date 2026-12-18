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
  const list = hostList();
  if (host && list.some((h) => h.host === host)) return;
  const req = info.requestHost;
  const byReq = list.find((h) => h.host === req);
  host = (byReq || list[0] || { host: req || 'localhost' }).host;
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
function larixLink(cam) {
  const e = encodeURIComponent;
  return (
    'larix://set/v1?' +
    [
      `conn[][url]=${e(srtUrl())}`,
      `conn[][name]=${e('TR LIVE · ' + cam.label)}`,
      'conn[][overwrite]=on',
      'conn[][active]=on',
      'conn[][mode]=va',
      'conn[][srtmode]=c',
      'conn[][srtlatency]=500',
      `conn[][srtstreamid]=${e(streamId(cam))}`,
    ].join('&')
  );
}

function qrSvg(text) {
  const q = qrcode(0, 'L');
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
  $('pairs').innerHTML = info.cameras
    .map((cam, i) => {
      const st = state && state.cams.find((c) => c.id === cam.id);
      const online = st && st.online;
      const ic = /آيباد|ipad|تابلت/i.test(cam.label) ? 'tablet' : 'phone';
      return `<article class="pair">
        <div class="pair-head">
          ${icon(ic)}
          <h3>${esc(cam.label)}</h3>
          <span class="st"><i class="dot${online ? ' on' : ''}"></i>${online ? `متصل · <span class="mono">${kbps(st.kbps)}</span>` : 'غير متصل'}</span>
        </div>
        <div class="pair-body">
          <div>
            <div class="qr">${qrSvg(larixLink(cam))}</div>
            <div class="qr-cap">امسحه من الجهاز رقم ${i + 1}</div>
          </div>
          <div class="kv">
            <a class="btn" href="${esc(larixLink(cam))}">${icon('external')}افتح في Larix</a>
            ${line('URL (SRT)', srtUrl())}
            ${line('Stream ID', streamId(cam))}
            <details class="more">
              <summary>بدلاً من SRT: رابط RTMP</summary>
              ${line('URL (RTMP)', rtmpUrl(cam))}
            </details>
          </div>
        </div>
      </article>`;
    })
    .join('');
  $('pairs').querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copy(b.dataset.copy, b)));
}

(async () => {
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
