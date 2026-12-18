'use strict';
const form = document.getElementById('form');
const pw = document.getElementById('pw');
const err = document.getElementById('err');
const go = document.getElementById('go');
const peek = document.getElementById('peek');

peek.addEventListener('click', () => {
  const show = pw.type === 'password';
  pw.type = show ? 'text' : 'password';
  peek.querySelector('use').setAttribute('href', `/icons.svg#i-${show ? 'eye-off' : 'eye'}`);
  peek.setAttribute('aria-label', show ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور');
  pw.focus();
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  err.textContent = '';
  if (!pw.value) {
    err.textContent = 'اكتب كلمة المرور';
    pw.focus();
    return;
  }
  go.disabled = true;
  go.textContent = 'جارٍ الدخول…';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pw.value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'تعذّر الدخول');
    location.href = '/';
  } catch (ex) {
    err.textContent = ex.message;
    pw.select();
  } finally {
    go.disabled = false;
    go.textContent = 'دخول';
  }
});
