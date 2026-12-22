import { nameFromEmail, PLACEHOLDER_PHONE } from '/payer.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const money = (a) => `${(a / 100).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\u00a0€`;
// Second line of defence: the server already replaces Hebrew from PayMe, and nothing Hebrew may be drawn here either.
const HEBREW = /[\u0590-\u05FF]/;
const clean = (t, fallback = 'Ошибка PayMe') => (t && HEBREW.test(String(t)) ? fallback : t);

const LABELS = {
  initial: ['Ждёт оплаты', ''], completed: ['Оплачено', 'ok'], failed: ['Отказ', 'bad'], authorized: ['Заблокировано', 'warn'], refunded: ['Возвращено', 'warn'],
  'partial-refund': ['Частичный возврат', 'warn'], chargeback: ['Спор по карте', 'bad'],
  'sub-initial': ['Ждёт карту', ''], 'sub-active': ['Активна', 'ok'], 'sub-paused': ['На паузе', 'warn'], 'sub-failed': ['Ошибка списания', 'bad'],
  'sub-canceled': ['Отменена', 'warn'], 'sub-completed': ['Завершена', ''], 'sub-retry': ['Повтор списания', 'warn'],
};
// ---------- debug log: the browser's entries go to the server (POST /api/debug-log) so both sides are in one list ----------
const maskMail = (e) => String(e || '').replace(/^([^@])[^@]*@/, '$1***@');
// every own and nested property of an error (Error fields are not enumerable, so getOwnPropertyNames), depth-limited
function dump(v, depth = 0, seen = new WeakSet()) {
  if (v == null || typeof v !== 'object') return typeof v === 'function' ? '[function]' : v;
  if (seen.has(v)) return '[цикл]';
  seen.add(v);
  if (depth > 4) return '[слишком глубоко]';
  if (Array.isArray(v)) return v.map((x) => dump(x, depth + 1, seen));
  const o = {};
  if (v instanceof Error) o.name = v.name;
  for (const k of Object.getOwnPropertyNames(v)) { try { o[k] = k === 'stack' ? String(v[k]).slice(0, 500) : dump(v[k], depth + 1, seen); } catch { o[k] = '[не читается]'; } }
  for (const k of ['type', 'code', 'message', 'error', 'errors', 'payload', 'response', 'status', 'statusCode', 'commStatus']) if (!(k in o) && v[k] !== undefined) o[k] = dump(v[k], depth + 1, seen);
  return o;
}
let postChain = Promise.resolve();
function dlog(title, data) {
  if (cfg?.publicMode) return Promise.resolve(); // no log panel in public mode
  const detail = data === undefined ? '' : typeof data === 'string' ? data : JSON.stringify(data, null, 1);
  postChain = postChain.then(() => fetch('/api/debug-log', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title, detail }) })).then(() => loadDebug()).catch(() => {});
  return postChain;
}
let debugEntries = [];
const hhmmss = (iso) => { const d = new Date(iso); return `${d.toLocaleTimeString('ru-RU', { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}`; };
async function loadDebug() {
  const { entries } = await api('/api/debug-log');
  if (JSON.stringify(entries) === JSON.stringify(debugEntries)) return;
  debugEntries = entries;
  $('#debug-count').textContent = entries.length ? `записей: ${entries.length}` : 'пусто';
  $('#debug-list').replaceChildren(...entries.map((e) => el('li', {},
    el('div', { class: 'd1' }, el('time', {}, hhmmss(e.at)), el('span', { class: `chip ${e.src === 'server' ? '' : 'warn'}` }, e.src === 'server' ? 'Сервер' : 'Браузер'), el('strong', {}, e.title)),
    e.detail ? el('pre', {}, e.detail) : '')));
}
const debugText = () => debugEntries.map((e) => `[${hhmmss(e.at)}] [${e.src === 'server' ? 'Сервер' : 'Браузер'}] ${e.title}${e.detail ? `\n${e.detail}` : ''}`).join('\n\n');

const label = (s) => LABELS[s] || [clean(s, '—') || '—', ''];
const KIND = { donation: 'Пожертвование', purchase: 'Покупка', invoice: 'Счёт по ссылке', page: 'Страница PayMe', fields: 'Поля PayMe', subscription: 'Подписка' };
const METHOD = { 'credit-card': 'карта', multi: 'выбор покупателя', bit: 'Bit', 'apple-pay': 'Apple Pay', 'google-pay': 'Google Pay' };

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) n.append(k instanceof Node ? k : document.createTextNode(String(k ?? '')));
  return n;
}
const icon = (id) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('class', 'ic'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', `#i-${id}`); s.append(u); return s; };

async function api(path, opts) {
  const r = await fetch(path, opts && { ...opts, headers: { 'content-type': 'application/json' }, body: opts.body && JSON.stringify(opts.body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data.error || `Ошибка ${r.status}`); e.data = data; e.status = r.status; throw e; }
  return data;
}
const errText = (e) => {
  const d = e.data || {};
  if (e.message === 'keys_missing') return `Не заполнен .env: ${(d.missing || []).join(', ')}`;
  const msg = clean(e.message, d.code ? `Ошибка PayMe ${d.code}` : 'Ошибка PayMe');
  return [msg, d.code && !msg.includes(String(d.code)) ? `(код PayMe ${d.code})` : '', d.hint ? `— ${d.hint}` : ''].filter(Boolean).join(' ');
};

// PayMe's own wording for tokenize() failures, and what we know about each (docs.payme.io/payments/hosted-fields/javascript-reference unless noted).
const FIELD_RU = { cardNumber: 'номер карты', cardExpiration: 'срок', cvc: 'CVV', payerEmail: 'почта', payerPhone: 'телефон', payerFirstName: 'имя', payerLastName: 'фамилия' };
const CAUSES = [
  [/remote api/i, 'PayMe не назвал причину: такого текста нет в документации. Не подтверждено документацией, но стоит проверить: включён ли этот тип карты (например Amex) у продавца, включена ли валюта EUR, совпадают ли ключ и testMode по среде; можно снять проверку карты в «Дополнительно» лога.'],
  [/Bad session|Session (already completed|expired)|already returned a token/i, 'Сессия полей PayMe уже использована: одна сессия на одну попытку. Поля создаются заново, введите карту ещё раз.'],
  [/ERR-355|Invalid credit card number/i, 'PayMe не принял номер карты.'],
  [/ERR-020/, 'Общий отказ PayMe без названной причины (ERR-020).'],
  [/Invalid phone/i, 'PayMe не принял телефон: нужны только цифры и необязательный + в начале.'],
  [/Invalid email/i, 'PayMe не принял почту.'],
  [/currency should not be empty/i, 'В total не передана валюта.'],
];
function explain(e) {
  if (e?.validationError) return `Не заполнены поля: ${Object.entries(e.errors || {}).map(([k, v]) => `${FIELD_RU[k] || k} (${clean(String(v))})`).join(', ')}.`;
  const text = [e?.message, e?.error, e?.code].filter(Boolean).join(' ');
  const raw = `${clean(e?.message) || ''}${e?.code ? ` ${e.code}` : ''}`.trim();
  for (const [re, ru] of CAUSES) if (re.test(text)) return `${ru}${raw ? ` [PayMe: ${raw}]` : ''}`;
  return raw || 'ошибка PayMe без описания';
}

let cfg;
let sales = [];
const lang = () => $('#lang').value;

// ---------- public mode ----------
// The page is open to everyone: no refund or cancel, no log panel, and the journal holds only the payments made in THIS browser tab
// (their records are kept in sessionStorage; the server has no list of payments to give).
const MINE = 'payme-demo-mine';
const mine = () => { try { return JSON.parse(sessionStorage.getItem(MINE) || '[]'); } catch { return []; } };
const keepMine = (list) => { try { sessionStorage.setItem(MINE, JSON.stringify(list.slice(0, 30))); } catch { /* storage may be blocked: the journal then lasts until reload */ } };
function setupPublic() {
  $('#public-note').hidden = false;
  $('#debug-card')?.remove();
  $('#refund-dlg')?.remove();
  $('#notify-row')?.remove();
  $('#sub-note').hidden = false;
  $('#journal-title').textContent = 'Ваши платежи';
  $('#log-empty').textContent = 'Здесь появятся платежи, сделанные в этом окне браузера. Чужих платежей страница не показывает.';
  $('#callback-note').hidden = true;
}
function showDownload(d) {
  const kb = d.size / 1024;
  $('#download-meta').textContent = `${kb >= 1024 ? `${(kb / 1024).toFixed(1)} МБ` : `${Math.max(1, Math.round(kb))} КБ`} · версия ${d.sha.slice(0, 7)}`;
  $('#download-link').href = d.url;
  $('#download-bar').hidden = false;
}

// ---------- boot ----------
async function boot() {
  cfg = await api('/api/config');
  const b = $('#banner');
  if (cfg.env === 'sandbox') { b.textContent = 'Демо · песочница PayMe'; b.hidden = false; }
  else if (cfg.env === 'mock') { b.textContent = 'Демо · локальная имитация PayMe (без ключей, деньги не движутся)'; b.className = 'banner mock'; b.hidden = false; }
  else { b.textContent = 'БОЕВОЙ режим PayMe: списываются настоящие деньги'; b.className = 'banner live'; b.hidden = false; }

  if (cfg.missing.length && !cfg.publicMode) {
    const box = $('#missing');
    box.hidden = false;
    box.append(el('div', { class: 'warn setup' }, el('strong', {}, 'Не заполнены ключи PayMe.'), ' Создайте файл ', el('code', {}, '.env'), ' (образец: .env.example) и перезапустите сервер:',
      el('pre', {}, `PAYME_ENV=sandbox\nPAYME_SELLER_ID=<seller_payme_id из кабинета PayMe>\nPAYME_PUBLIC_KEY=<публичный ключ Hosted Fields, нужен только для вкладки с полями>`)));
  }
  if (cfg.publicMode) setupPublic();
  if (cfg.download) showDownload(cfg.download);
  dlog('Демо загружено', { режим: cfg.env, testMode: cfg.testMode, ключ_Hosted_Fields: cfg.publicKey ? `есть (${cfg.publicKey.length} знаков, не показывается)` : 'нет', скрипт: cfg.hfScript, валюта: cfg.currency, пределы_суммы: [cfg.min, cfg.max], браузер: navigator.userAgent });
  selectTab('fields');
  payLabel();
  $('#product').append(...cfg.products.map((p) => el('option', { value: p.id }, `${p.name}, ${money(p.price)}`)));
  $('#interval').append(...Object.entries(cfg.intervals).map(([k, v]) => el('option', { value: k, selected: k === '3' }, `раз в ${v}`)));
  $('#callback-note').textContent = cfg.callback.enabled ? `Callback включён: ${cfg.callback.url}` : cfg.callback.reason;
  const tc = $('#test-cards');
  if (cfg.env === 'live') tc.hidden = true;
  else tc.append(el('strong', {}, 'Тестовые карты. '), 'Успех: ', el('code', {}, '5326105300985846'), ' срок 12/30, CVV 658. Отказ: ', el('code', {}, '4000000000000002'), '. Неверный CVV: ', el('code', {}, '4000000000000127'), '. Другие карты — в документации PayMe, страница Test Cards. Все суммы в евро: валюта EUR должна быть включена на аккаунте продавца в PayMe, иначе PayMe откажет в продаже (ошибка 252).');
  updateTotal();
  await loadLog(false);
}

// ---------- tabs ----------
function selectTab(name) {
  $$('.tabs [role=tab]').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
  $$('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== name; });
  clearPane();
  if (name === 'fields') initFields();
}
$$('.tabs [role=tab]').forEach((t) => t.addEventListener('click', () => selectTab(t.dataset.tab)));

function updateTotal() {
  const f = $('[data-panel=purchase]');
  const p = cfg?.products.find((x) => x.id === f.productId.value);
  const q = Math.min(10, Math.max(1, Math.trunc(Number(f.qty.value)) || 1));
  $('#purchase-total').textContent = p ? money(p.price * q) : '';
}
$('[data-panel=purchase]').addEventListener('input', updateTotal);

// ---------- creating a sale ----------
const formData = (f) => Object.fromEntries(new FormData(f));
async function withBusy(btn, fn) { btn.disabled = true; try { await fn(); } finally { btn.disabled = false; } }

$$('form[data-kind]').forEach((f) => f.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const kind = f.dataset.kind;
  const btn = $('button.primary', f);
  const msg = f.querySelector('.msg') || btn.insertAdjacentElement('afterend', el('p', { class: 'msg err', role: 'alert' }));
  msg.textContent = '';
  await withBusy(btn, async () => {
    try {
      const d = formData(f);
      const body = { ...d, kind, language: lang(), notify: d.notify === 'on' };
      const { sale } = await api(kind === 'subscription' ? '/api/subscription' : '/api/sale', { method: 'POST', body });
      upsert(sale);
      if (kind === 'invoice') return showInvoice(sale);
      if (kind === 'page' && d.presentation === 'redirect') { location.href = sale.saleUrl; return; }
      showPane(sale);
    } catch (e) { msg.textContent = errText(e); }
  });
}));

// ---------- payment pane (iframe with the PayMe page) ----------
let watching = null;
let timer = null;
function clearPane() { stopWatch(); $('#pane').hidden = true; $('#pane-frame').removeAttribute('src'); $('#invoice-result').hidden = true; }
function stopWatch() { watching = null; clearInterval(timer); timer = null; }

function showPane(sale) {
  $('#pane').hidden = false;
  $('#pane-title').textContent = `${sale.title}, ${money(sale.amount)}`;
  $('#pane-frame').src = sale.saleUrl;
  $('#pane-frame').hidden = false;
  $('#pane-open').href = sale.saleUrl;
  $('#pane-msg').textContent = 'Введите данные на странице PayMe. Статус обновляется сам: запрос get-sales каждые несколько секунд.';
  setPaneStatus(sale);
  watch(sale.id);
  $('#pane').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function setPaneStatus(sale) { const [t, c] = label(sale.status); const s = $('#pane-status'); s.textContent = t; s.className = `chip ${c}`; }

function watch(id) {
  stopWatch();
  watching = id;
  const until = Date.now() + 15 * 60 * 1000;
  timer = setInterval(() => { if (Date.now() > until) stopWatch(); else poll(id); }, 2500);
}
async function poll(id) {
  if (watching !== id) return;
  try {
    const { sale } = await api(`/api/sale/${id}`);
    if (watching !== id) return;
    upsert(sale);
    setPaneStatus(sale);
    const done = ['completed', 'refunded', 'partial-refund', 'authorized', 'sub-active', 'sub-canceled', 'sub-completed'].includes(sale.status);
    if (done) {
      $('#pane-msg').textContent = ['completed', 'sub-active', 'authorized'].includes(sale.status) ? 'Оплата прошла. Статус подтверждён PayMe.' : 'Готово.';
      stopWatch();
    } else if (sale.status === 'failed') $('#pane-msg').textContent = `PayMe отклонил платёж${sale.error ? `: ${clean(sale.error)}` : ''}. Можно попробовать другую карту на той же странице.`;
    if (sale.mode === 'link') renderInvoiceStatus(sale);
  } catch (e) { $('#pane-msg').textContent = errText(e); }
}
window.addEventListener('message', (ev) => {
  // A message only says "look again"; the status itself always comes from get-sales.
  let ok = ev.origin === location.origin;
  try { ok = ok || /(^|\.)payme\.io$/.test(new URL(ev.origin).hostname); } catch { /* opaque origin */ }
  if (ok && watching) poll(watching);
});

// ---------- invoice link ----------
function showInvoice(sale) {
  const box = $('#invoice-result');
  box.hidden = false;
  box.replaceChildren(
    el('strong', {}, 'Ссылка на оплату готова'),
    el('div', { class: 'link-row' },
      el('input', { id: 'invoice-link', readonly: true, value: sale.saleUrl, 'aria-label': 'Ссылка на оплату' }),
      el('button', { type: 'button', class: 'ghost', id: 'invoice-copy', onclick: async (e) => { await navigator.clipboard.writeText(sale.saleUrl).catch(() => { $('#invoice-link').select(); document.execCommand('copy'); }); e.currentTarget.lastChild.textContent = 'Скопировано'; } }, icon('copy'), el('span', {}, 'Копировать'))),
    el('a', { href: sale.saleUrl, target: '_blank', rel: 'noopener', id: 'invoice-open' }, icon('ext'), 'Открыть как покупатель'),
    el('p', { class: 'note', id: 'invoice-status' }));
  renderInvoiceStatus(sale);
  watching = null;
  watch(sale.id);
}
function renderInvoiceStatus(sale) { const n = $('#invoice-status'); if (n) n.textContent = `Статус: ${label(sale.status)[0]}`; }

// ---------- hosted fields ----------
let hf = null;
const DESCRIPTION = 'Card payment (demo)';
const FIELD_STYLES = { base: { color: '#111827', 'font-size': '16px', '::placeholder': { color: '#9aa3b2' } }, invalid: { color: '#b42318' } }; // the documented groups and properties only
const setBrand = (t) => $$('.brands svg').forEach((n) => n.classList.toggle('on', n.dataset.brand === t));
const payLabel = () => {
  const c = Math.round(Number(String($('#amount-input').value).replace(',', '.')) * 100);
  $('#fields-pay').textContent = c >= (cfg?.min ?? 0) && c > 0 ? `Оплатить ${money(c)}` : 'Оплатить';
};
const sizeAmount = () => { const i = $('#amount-input'); i.style.width = `${Math.max(2, i.value.length + 0.5)}ch`; };
$('#amount-input').addEventListener('input', () => { sizeAmount(); payLabel(); });

async function initFields(reason) {
  if (hf) return;
  const miss = $('#fields-missing');
  if (cfg.hostedFieldsMissing.length || cfg.missing.length) {
    miss.hidden = false;
    miss.textContent = `Нужны ключи в .env: ${[...cfg.missing, ...cfg.hostedFieldsMissing].join(', ')}`;
    return;
  }
  miss.hidden = true;
  const msg = $('#fields-msg');
  try {
    if (!window.PayMe) await new Promise((ok, no) => { const s = el('script', { src: cfg.hfScript }); s.onload = ok; s.onerror = () => no(new Error('Не загрузился скрипт PayMe Hosted Fields')); document.head.append(s); });
    const options = { testMode: cfg.testMode, language: 'en', buyerPerformValidation: $('#opt-validate')?.checked ?? true, tokenIsPermanent: $('#opt-permanent')?.checked ?? true }; // the switches exist only outside public mode; the documented defaults are both on
    dlog('PayMe.create', { options, ключ: 'не показывается', причина: reason || 'первая загрузка' });
    const instance = await PayMe.create(cfg.publicKey, options);
    const fields = instance.hostedFields();
    const num = fields.create(PayMe.fields.NUMBER, { placeholder: '1234 1234 1234 1234', styles: FIELD_STYLES });
    try { num.on?.('card-type-changed', (ev) => { setBrand(ev?.cardType); dlog('Тип карты определён', { cardType: ev?.cardType }); }); } catch { /* the event is optional */ }
    await Promise.all([
      num.mount('#card-number'),
      fields.create(PayMe.fields.EXPIRATION, { placeholder: 'ММ / ГГ', styles: FIELD_STYLES }).mount('#card-expiry'),
      fields.create(PayMe.fields.CVC, { placeholder: 'CVC', styles: FIELD_STYLES }).mount('#card-cvv'),
    ]);
    hf = instance;
    dlog('Поля смонтированы', { поля: ['cardNumber → #card-number', 'cardExpiration → #card-expiry', 'cvc → #card-cvv'] });
    $('#fields-pay').disabled = false;
  } catch (e) { msg.className = 'msg err-small'; msg.textContent = e.message; dlog('Поля не смонтировались', dump(e)); }
}

// PayMe's Hosted Fields session serves ONE tokenize() attempt, failed or not (seen live: «Session already completed» on a repeat; the docs say a failed
// attempt can be repeated on the same instance: this demo follows what was observed). So every attempt ends with a teardown and a fresh instance.
async function resetFields(reason) {
  const old = hf;
  hf = null;
  $('#fields-pay').disabled = true;
  try { if (old?.teardown) { await old.teardown(); dlog('Поля убраны (teardown)', { причина: reason }); } else dlog('Поля убраны (старый экземпляр без teardown)', { причина: reason }); } catch (e) { dlog('teardown: ошибка', dump(e)); }
  for (const s of ['#card-number', '#card-expiry', '#card-cvv']) $(s).replaceChildren();
  setBrand('');
  await initFields(reason);
}
$('#opt-validate')?.addEventListener('change', () => resetFields('смена настройки проверки карты'));
$('#opt-permanent')?.addEventListener('change', () => resetFields('смена настройки постоянного токена'));

$('#fields-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!hf) return;
  const f = ev.currentTarget; const d = formData(f); const msg = $('#fields-msg'); const btn = $('#fields-pay'); const note = $('#fields-note');
  msg.className = 'msg err-small'; msg.textContent = ''; note.textContent = '';
  const cents = Math.round(Number(String(d.amount).replace(',', '.')) * 100);
  if (!(cents >= cfg.min && cents <= cfg.max)) {
    msg.textContent = `Сумма должна быть от ${money(cfg.min)} до ${money(cfg.max)}: так сказано в документации PayMe.`;
    dlog('Сумма вне пределов, tokenize не запускался', { cents, min: cfg.min, max: cfg.max });
    return;
  }
  let consumed = false;
  await withBusy(btn, async () => {
    try {
      // PayMe's tokenize() needs a name and a phone besides the email; the payer is asked for neither. Demo placeholders, see README.
      const [first, last] = nameFromEmail(d.email);
      // The "total" is shown to the buyer only; the charged amount is set by our server.
      const saleData = { payerFirstName: first, payerLastName: last, payerEmail: d.email, payerPhone: PLACEHOLDER_PHONE, total: { label: DESCRIPTION, amount: { currency: 'EUR', value: (cents / 100).toFixed(2) } } };
      dlog('tokenize: старт', { ...saleData, payerEmail: maskMail(d.email) });
      consumed = true;
      let tok;
      try { tok = await hf.tokenize(saleData); } catch (e) { dlog('tokenize: ошибка (весь объект)', dump(e)); throw e; }
      dlog('tokenize: готово', { type: tok.type, token: `${String(tok.token).slice(0, 6)}…`, testMode: tok.testMode, card: dump(tok.card) });
      // no mobile goes to the sale itself: the placeholder phone exists only for tokenize()
      const r = await api('/api/charge-token', { method: 'POST', body: { token: tok.token, amount: d.amount, description: DESCRIPTION, name: `${first} ${last}`, email: d.email, language: lang() } });
      upsert(r.sale);
      dlog('Ответ нашего сервера на списание', { declined: r.declined, status: r.sale.status, error: r.sale.error || undefined, hint: r.hint || undefined });
      if (r.declined) { msg.textContent = `Отказ: ${clean(r.sale.error) || 'карта отклонена'}${r.hint ? ` (${r.hint})` : ''}.`; }
      else { msg.className = 'msg ok-small'; msg.textContent = `Оплачено: ${money(r.sale.amount)}, карта ${tok.card?.cardMask || r.sale.card || ''}. Статус подтверждён запросом get-sales.`; }
    } catch (e) {
      msg.className = 'msg err-small';
      msg.textContent = e.data ? errText(e) : explain(e);
    } finally {
      if (consumed) {
        await resetFields('после попытки tokenize');
        note.textContent = 'Поля карты очищены: PayMe очищает их после каждой попытки, введите карту заново.';
      }
    }
  });
  btn.disabled = !hf;
});

$('#debug-copy')?.addEventListener('click', async (e) => { await navigator.clipboard.writeText(debugText()).catch(() => {}); const b = e.currentTarget; const old = b.lastChild.textContent; b.lastChild.textContent = 'Скопировано'; setTimeout(() => { b.lastChild.textContent = old; }, 1500); });
$('#debug-clear')?.addEventListener('click', async () => { await api('/api/debug-log', { method: 'POST', body: { clear: true } }); debugEntries = []; await loadDebug(); });
setInterval(() => { if (!document.hidden && !cfg?.publicMode) loadDebug().catch(() => {}); }, 3000);
sizeAmount();

// ---------- journal ----------
function upsert(sale) {
  const i = sales.findIndex((s) => s.id === sale.id);
  if (i >= 0) sales[i] = { ...sales[i], ...sale }; else sales.unshift(sale); // merge: the public status route leaves out the payment link and ids
  if (cfg?.publicMode) keepMine(sales);
  renderLog();
}
async function loadLog(refreshAll) {
  if (!cfg.publicMode) { sales = (await api(`/api/sales${refreshAll ? '?refresh=1' : ''}`)).sales; renderLog(); return; }
  sales = mine();
  renderLog();
  const fresh = await Promise.all(sales.map((s) => api(`/api/sale/${s.id}${refreshAll ? '' : '?refresh=0'}`).then((r) => ({ ...s, ...r.sale }), (e) => (e.status === 404 ? null : s))));
  sales = fresh.filter(Boolean); // a record the server no longer has (it restarted) is dropped
  keepMine(sales);
  renderLog();
}

function renderLog() {
  $('#log-empty').hidden = sales.length > 0;
  $('#log').replaceChildren(...sales.map((s) => {
    const [t, c] = label(s.status);
    const left = s.amount - (s.refunded || 0);
    const canRefund = !cfg.publicMode && !s.isSub && ['completed', 'partial-refund'].includes(s.status) && (s.refundBuffer ?? left) > 0;
    const events = (s.events || []).slice(-3).map((e) => `${e.type}${e.signature === false ? ' (подпись неверна)' : e.signature ? ' (подпись верна)' : ''}`);
    const meta = [KIND[s.kind], s.isSub ? '' : METHOD[s.method], s.installments > 1 ? `${s.installments} платежа` : '', s.card, s.createdAt, s.paymeSaleId || s.paymeSubId].filter(Boolean).join(' · ');
    return el('li', { 'data-id': s.id },
      el('div', { class: 'l1' }, el('span', { class: 't' }, clean(s.title, '—')), el('span', { class: 'amt' }, money(s.amount))),
      el('div', {}, el('span', { class: 'chip ' + c, 'data-status': s.status }, t), s.error ? el('span', { class: 'meta' }, ` ${clean(s.error)}`) : ''),
      el('div', { class: 'meta' }, meta),
      s.refunded ? el('div', { class: 'meta' }, `Возвращено: ${money(s.refunded)}`) : '',
      s.iterations && s.isSub ? el('div', { class: 'meta' }, `Платежей: ${s.iterations.done ?? 0}${s.iterations.total > 0 ? ` из ${s.iterations.total}` : ', без конца'}`) : '',
      events.length ? el('div', { class: 'meta' }, `Callback: ${events.join(', ')}`) : '',
      s.note ? el('div', { class: 'meta' }, clean(s.note)) : '',
      el('div', { class: 'acts' },
        el('button', { class: 'ghost', type: 'button', 'data-act': 'check', onclick: () => check(s.id) }, icon('refresh'), 'Статус'),
        s.status === 'initial' || s.status === 'failed' || s.status === 'sub-initial' ? el('a', { class: 'ghost', href: s.saleUrl, target: '_blank', rel: 'noopener', style: 'text-decoration:none;padding:6px 10px;border:1px solid var(--line);border-radius:8px;font-size:13px' }, icon('ext'), 'Ссылка') : '',
        canRefund ? el('button', { class: 'ghost', type: 'button', 'data-act': 'refund', onclick: () => openRefund(s) }, icon('undo'), 'Вернуть') : '',
        !cfg.publicMode && s.isSub && ['sub-active', 'sub-initial', 'sub-paused', 'sub-retry'].includes(s.status) ? el('button', { class: 'ghost', type: 'button', 'data-act': 'cancel', onclick: () => cancelSub(s.id) }, icon('x'), 'Отменить подписку') : ''));
  }));
}
async function check(id) { try { upsert((await api(`/api/sale/${id}`)).sale); } catch (e) { alert(errText(e)); } }
async function cancelSub(id) { try { upsert((await api(`/api/subscription/${id}/cancel`, { method: 'POST', body: {} })).sale); } catch (e) { alert(errText(e)); } }
$('#log-refresh').addEventListener('click', () => loadLog(true).catch((e) => alert(errText(e))));

// ---------- refund ----------
let refunding = null;
function openRefund(s) {
  refunding = s;
  const left = s.refundBuffer ?? s.amount - (s.refunded || 0);
  $('#refund-info').textContent = `${s.title}: оплачено ${money(s.amount)}, можно вернуть до ${money(left)}.`;
  $('#refund-amount').value = '';
  $('#refund-err').textContent = '';
  $('#refund-dlg').showModal();
}
$('#refund-cancel')?.addEventListener('click', () => $('#refund-dlg').close());
$('#refund-form')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const go = $('#refund-go');
  await withBusy(go, async () => {
    try {
      const { sale } = await api(`/api/refund/${refunding.id}`, { method: 'POST', body: { amount: $('#refund-amount').value.trim() } });
      upsert(sale);
      $('#refund-dlg').close();
      if (watching === sale.id) poll(sale.id);
    } catch (e) { $('#refund-err').textContent = errText(e); }
  });
});

boot().catch((e) => { document.body.prepend(el('p', { class: 'warn' }, `Не удалось загрузить демо: ${e.message}`)); });
