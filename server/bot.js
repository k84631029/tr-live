'use strict';
const { log } = require('./util');

/**
 * Telegram control bot (Bot API, long polling, no dependencies).
 * Only user IDs in ADMIN_IDS can control the stream; anyone can send /id
 * to learn their own ID during setup.
 */
class ControlBot {
  constructor(cfg, engine) {
    this.token = cfg.bot.token;
    this.admins = new Set(cfg.bot.adminIds.map(String));
    this.engine = engine;
    this.offset = 0;
    this.running = false;
    this.lastPanel = new Map(); // chatId -> message_id of the latest control panel
  }

  async api(method, body) {
    const res = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(method === 'getUpdates' ? 40000 : 15000),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(`${method}: ${data.description}`);
    return data.result;
  }

  start() {
    if (!this.token) {
      log('bot', 'BOT_TOKEN غير موجود — البوت متوقف (اختياري)');
      return;
    }
    if (!this.admins.size) log('bot', 'ADMIN_IDS فارغ — أرسل /id للبوت ثم ضع الرقم في ملف .env', 'error');
    this.running = true;
    this.api('setMyCommands', {
      commands: [
        { command: 'panel', description: 'لوحة التحكم' },
        { command: 'live_on', description: 'تشغيل البث' },
        { command: 'live_off', description: 'إيقاف البث' },
        { command: 'status', description: 'حالة البث' },
        { command: 'id', description: 'رقم حسابك' },
      ],
    }).catch((e) => log('bot', e.message, 'error'));
    this.loop();
    this.bindEvents();
    log('bot', 'البوت يعمل');
  }

  stop() {
    this.running = false;
  }

  async loop() {
    while (this.running) {
      try {
        const updates = await this.api('getUpdates', {
          offset: this.offset,
          timeout: 30,
          allowed_updates: ['message', 'callback_query'],
        });
        for (const u of updates) {
          this.offset = u.update_id + 1;
          this.handle(u).catch((e) => log('bot', e.message, 'error'));
        }
      } catch (e) {
        log('bot', `getUpdates: ${e.message}`, 'error');
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  isAdmin(userId) {
    return this.admins.has(String(userId));
  }

  // ---------- rendering ----------

  statusText() {
    const s = this.engine.snapshot();
    const out = {
      off: '⚪️ متوقف',
      'no-key': '⚪️ متوقف — لم يُضبط مفتاح البث',
      connecting: '🟡 جارٍ الاتصال بتيليجرام…',
      live: '🔴 على الهواء',
      retrying: '🟠 انقطع — إعادة المحاولة',
      error: '⛔️ فشل الاتصال بتيليجرام',
    }[s.output.state] || s.output.state;
    const lines = [`<b>TR LIVE</b>`, `البث: ${out}`];
    if (s.output.since) lines.push(`المدة: ${fmtDuration(Date.now() - s.output.since)}`);
    if (s.output.kbps) lines.push(`سرعة الإرسال: ${s.output.kbps} kbps`);
    if (s.output.error) lines.push(`<i>${escapeHtml(s.output.error.slice(0, 160))}</i>`);
    lines.push('', '<b>الكاميرات</b>');
    for (const c of s.cams) {
      const mark = c.id === s.activeCam ? '▶️' : '▫️';
      lines.push(`${mark} ${escapeHtml(c.label)} — ${c.online ? `🟢 متصلة${c.kbps ? ` (${c.kbps} kbps)` : ''}` : '⚫️ غير متصلة'}`);
    }
    if (!s.system.mediamtx) lines.push('', '⚠️ سيرفر الوسائط لا يعمل');
    return lines.join('\n');
  }

  keyboard() {
    const s = this.engine.snapshot();
    const rows = [];
    rows.push([
      s.live
        ? { text: '⏹ إيقاف البث', callback_data: 'live:off' }
        : { text: '🔴 ابدأ البث', callback_data: 'live:on' },
    ]);
    const camRow = s.cams.map((c) => ({
      text: `${c.id === s.activeCam ? '● ' : ''}${c.label}${c.online ? '' : ' (✕)'}`,
      callback_data: `cam:${c.id}`,
    }));
    for (let i = 0; i < camRow.length; i += 2) rows.push(camRow.slice(i, i + 2));
    rows.push([{ text: '↻ تحديث', callback_data: 'refresh' }]);
    return { inline_keyboard: rows };
  }

  async sendPanel(chatId) {
    const msg = await this.api('sendMessage', {
      chat_id: chatId,
      text: this.statusText(),
      parse_mode: 'HTML',
      reply_markup: this.keyboard(),
    });
    this.lastPanel.set(String(chatId), msg.message_id);
  }

  async refreshPanel(chatId, messageId) {
    try {
      await this.api('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: this.statusText(),
        parse_mode: 'HTML',
        reply_markup: this.keyboard(),
      });
    } catch (e) {
      if (!/not modified/.test(e.message)) throw e;
    }
  }

  // ---------- handlers ----------

  async handle(u) {
    if (u.callback_query) return this.onCallback(u.callback_query);
    const m = u.message;
    if (!m || !m.text) return;
    const cmd = m.text.trim().split(/\s+/)[0].replace(/@\w+$/, '').toLowerCase();
    const chatId = m.chat.id;

    if (cmd === '/id') {
      return this.api('sendMessage', { chat_id: chatId, text: `رقم حسابك: <code>${m.from.id}</code>`, parse_mode: 'HTML' });
    }
    if (!this.isAdmin(m.from.id)) {
      return this.api('sendMessage', { chat_id: chatId, text: 'هذا البوت خاص. أرسل /id لمعرفة رقم حسابك.' });
    }
    if (cmd === '/start' || cmd === '/panel' || cmd === '/status') return this.sendPanel(chatId);
    if (cmd === '/live_on' || cmd === '/live_off') {
      const r = this.engine.setLive(cmd === '/live_on');
      if (!r.ok) return this.api('sendMessage', { chat_id: chatId, text: '⚠️ ' + r.error });
      return this.sendPanel(chatId);
    }
  }

  async onCallback(q) {
    if (!this.isAdmin(q.from.id)) {
      return this.api('answerCallbackQuery', { callback_query_id: q.id, text: 'غير مسموح', show_alert: true });
    }
    const [kind, arg] = String(q.data || '').split(':');
    let r = { ok: true };
    let toast = '';
    if (kind === 'live') {
      r = this.engine.setLive(arg === 'on');
      toast = r.ok ? (arg === 'on' ? 'جارٍ تشغيل البث…' : 'تم الإيقاف') : r.error;
    } else if (kind === 'cam') {
      r = this.engine.setActiveCam(arg);
      toast = r.ok ? `تم التبديل إلى ${this.engine.label(arg)}` : r.error;
    }
    await this.api('answerCallbackQuery', { callback_query_id: q.id, text: toast, show_alert: !r.ok });
    if (q.message) {
      this.lastPanel.set(String(q.message.chat.id), q.message.message_id);
      // Small delay so the state reflects the action.
      setTimeout(() => this.refreshPanel(q.message.chat.id, q.message.message_id).catch(() => {}), 800);
    }
  }

  // ---------- notifications ----------

  notify(text) {
    for (const id of this.admins) {
      this.api('sendMessage', { chat_id: id, text, parse_mode: 'HTML', disable_notification: false }).catch((e) =>
        log('bot', `notify ${id}: ${e.message}`, 'error')
      );
    }
    // Keep any open panels current.
    for (const [chatId, msgId] of this.lastPanel) this.refreshPanel(chatId, msgId).catch(() => {});
  }

  bindEvents() {
    const e = this.engine;
    e.on('cam', ({ label, online }) => this.notify(online ? `🟢 ${escapeHtml(label)} اتصلت` : `⚫️ ${escapeHtml(label)} انقطعت`));
    e.on('output', ({ state, error }) => {
      if (state === 'live') this.notify('🔴 البث وصل تيليجرام — أنت على الهواء');
      else if (state === 'retrying') this.notify('🟠 انقطع الاتصال بتيليجرام، جارٍ إعادة المحاولة…');
      else if (state === 'error') this.notify(`⛔️ تعذّر الاتصال بتيليجرام.\n<i>${escapeHtml((error || '').slice(0, 200))}</i>\nتأكد من المفتاح ومن الضغط على «توصيل البث».`);
    });
    e.on('live', ({ on }) => {
      if (!on) this.notify('⏹ تم إيقاف البث');
    });
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
}

function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h, m, sec].map((n) => String(n).padStart(2, '0')).join(':');
}

module.exports = { ControlBot };
