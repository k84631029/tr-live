'use strict';
const { api, toast, esc } = TR;
const $ = (id) => document.getElementById(id);
let S = null;

function flash(id) {
  const el = $(id);
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 1800);
}

async function save(patch, savedId) {
  try {
    const r = await api('/api/settings', patch);
    S = r.settings;
    render();
    flash(savedId);
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

function render() {
  // Telegram
  if (document.activeElement !== $('tgUrl')) $('tgUrl').value = S.telegram.url || '';
  $('tgKey').value = '';
  $('tgKey').placeholder = S.telegram.hasKey ? 'المفتاح محفوظ — الصق مفتاحاً جديداً لتغييره' : 'الصق المفتاح هنا';
  $('keyHint').textContent = S.telegram.hasKey ? `المفتاح المحفوظ ينتهي بـ ${S.telegram.keyHint.replace(/•/g, '')}` : 'لا يوجد مفتاح محفوظ';
  $('clearKey').hidden = !S.telegram.hasKey;

  // Quality
  document.querySelectorAll('.seg[data-key]').forEach((seg) => {
    const v = S.quality[seg.dataset.key];
    seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === v)));
  });
  $('encodeOpts').hidden = S.quality.mode !== 'encode';
  $('br').value = S.quality.videoBitrate;
  $('brOut').textContent = `${S.quality.videoBitrate} kbps`;

  // Cameras
  $('camFields').innerHTML = S.cameras
    .map(
      (c) => `<div class="field"><label for="cam_${esc(c.id)}">اسم <span class="mono">${esc(c.id)}</span></label>
        <input class="input" id="cam_${esc(c.id)}" data-id="${esc(c.id)}" value="${esc(c.label)}" maxlength="24" placeholder="${esc(c.defaultLabel)}"></div>`
    )
    .join('');
  $('failover').checked = S.autoFailover;

  // Bot
  if (!S.bot.enabled) {
    $('botState').textContent = 'غير مفعّل';
    $('botDesc').textContent = 'اختياري — اتبع الخطوات تحت لتفعيله.';
  } else if (!S.bot.admins) {
    $('botState').textContent = 'يعمل، لكن بدون مشرفين';
    $('botDesc').textContent = 'أرسل /id للبوت وضع الرقم في ADMIN_IDS.';
  } else {
    $('botState').textContent = 'يعمل';
    $('botDesc').textContent = `عدد المشرفين: ${S.bot.admins}`;
  }
}

// Telegram form
$('tgForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('tgUrl').value.trim();
  const key = $('tgKey').value.trim();
  if (url && !/^rtmps?:\/\//i.test(url)) {
    toast('عنوان الخادم يبدأ بـ rtmps://', true);
    $('tgUrl').focus();
    return;
  }
  await save({ telegram: { url, key } }, 'tgSaved');
});
$('clearKey').addEventListener('click', async () => {
  if (!confirm('حذف مفتاح البث المحفوظ؟')) return;
  await save({ clearKey: true }, 'tgSaved');
});
$('peekKey').addEventListener('click', () => {
  const f = $('tgKey');
  const show = f.type === 'password';
  f.type = show ? 'text' : 'password';
  $('peekKey').querySelector('use').setAttribute('href', `/icons.svg#i-${show ? 'eye-off' : 'eye'}`);
});

// Quality: segmented controls save immediately
document.querySelectorAll('.seg[data-key]').forEach((seg) => {
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.getAttribute('aria-pressed') === 'true') return;
    save({ quality: { [seg.dataset.key]: b.dataset.v } }, 'qSaved');
  });
});
$('br').addEventListener('input', () => ($('brOut').textContent = `${$('br').value} kbps`));
$('br').addEventListener('change', () => save({ quality: { videoBitrate: Number($('br').value) } }, 'qSaved'));

// Cameras
$('camForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const camLabels = {};
  $('camFields').querySelectorAll('input').forEach((i) => (camLabels[i.dataset.id] = i.value));
  await save({ camLabels, autoFailover: $('failover').checked }, 'camSaved');
});
$('failover').addEventListener('change', () => save({ autoFailover: $('failover').checked }, 'camSaved'));

// Logout
$('logout').addEventListener('click', async () => {
  await api('/api/logout', {}).catch(() => {});
  location.href = '/login.html';
});

// Section index highlights the section in view
const links = [...document.querySelectorAll('#toc a')];
const io = new IntersectionObserver(
  (entries) => {
    for (const en of entries) {
      if (en.isIntersecting) {
        links.forEach((a) => a.classList.toggle('on', a.getAttribute('href') === `#${en.target.id}`));
      }
    }
  },
  { rootMargin: '-30% 0px -60% 0px' }
);
document.querySelectorAll('.group').forEach((g) => io.observe(g));

(async () => {
  S = await api('/api/settings');
  render();
  links[0].classList.add('on');
})();
