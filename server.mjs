// PayMe payments demo. Node 22, no dependencies. Demo only: in-memory state, localhost only.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvFile, readConfig, makeClient, isPublicUrl, signatureMatches, PaymeError, hintFor, cleanText, errLine } from './payme.mjs';
import { nameFromEmail } from './public/payer.js';
import { createMock } from './mock.mjs';
import { createLimiter, clientIp } from './limits.mjs';

const DIR = dirname(fileURLToPath(import.meta.url));
loadEnvFile(DIR);
const cfg = readConfig();
if (cfg.env === 'live' && !cfg.allowLive) {
  console.error('PAYME_ENV=live moves real money. Set PAYME_ALLOW_LIVE=yes in .env if you really mean it.');
  process.exit(1);
}

// Deterministic port from the folder path, inside 20000-60000 (never a common dev port).
const PORT = Number(process.env.PORT) || 20000 + (parseInt(createHash('sha1').update(DIR).digest('hex').slice(0, 8), 16) % 40000);
const LOCAL = `http://localhost:${PORT}`;
const HOST = process.env.HOST || '127.0.0.1'; // a container sets HOST=0.0.0.0
const flag = (v) => /^(1|yes|true)$/i.test(v || '');
// PUBLIC_MODE: the page is open to everyone on the internet. No refunds, no cancelling, no debug log, no listing of other
// visitors' payments, per-address limits and security headers. Off by default, so local use is unchanged.
const PUBLIC_MODE = flag(process.env.PUBLIC_MODE);
const TRUST_PROXY = flag(process.env.TRUST_PROXY); // behind a reverse proxy: the client address is the last X-Forwarded-For entry
const ZIP_DIR = process.env.ZIP_DIR || join(DIR, 'dist'); // payme-demo.zip and payme-demo.sha, made by scripts/make-zip.sh
const ZIP_URL = '/download/payme-demo.zip';
const over = createLimiter();
const TEN_MIN = 600_000;
const publicHost = cfg.publicBaseUrl && isPublicUrl(cfg.publicBaseUrl) ? new URL(cfg.publicBaseUrl).host : '';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const mock = cfg.mock ? createMock({ cfg, baseUrl: () => LOCAL, log }) : null;
const client = makeClient(cfg, `${LOCAL}/mock/api/`, (c) => logCall(c));

const PRODUCTS = [
  { id: 'tee', name: 'T-shirt', price: 2500 },
  { id: 'poster', name: 'Poster', price: 1200 },
  { id: 'record', name: 'Vinyl record', price: 3500 },
];
const CURRENCY = 'EUR'; // every amount, request and screen is in euro; amounts are minor units (cents)
const MIN = 500;
const MAX = 4000000;
const euro = (cents) => `${(cents / 100).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\u00a0€`;
const RANGE_MSG = `Сумма должна быть от ${euro(MIN)} до ${euro(MAX)}`;
const INTERVALS = { 1: 'день', 2: 'неделя', 3: 'месяц', 4: 'год', 5: 'квартал' };
const SUB_STATUS = { 1: 'sub-initial', 2: 'sub-active', 3: 'sub-paused', 4: 'sub-failed', 5: 'sub-canceled', 6: 'sub-completed', 7: 'sub-retry' };

const sales = []; // newest first; one record per sale or subscription
const stamp = () => new Date().toISOString().slice(11, 19);

// ---------- urls ----------
const callbackUrl = () => (cfg.mock ? `${LOCAL}/callback` : publicHost ? `${cfg.publicBaseUrl}/callback` : undefined);
const returnBase = () => (cfg.mock ? LOCAL : publicHost ? cfg.publicBaseUrl : undefined);
const returnUrl = (ref, cancelled) => (returnBase() ? `${returnBase()}/return?ref=${ref}${cancelled ? '&cancelled=1' : ''}` : undefined);
const missingKeys = (needPublic) => (cfg.mock ? [] : [!cfg.sellerId && 'PAYME_SELLER_ID', needPublic && !cfg.publicKey && 'PAYME_PUBLIC_KEY'].filter(Boolean));

// ---------- http helpers ----------
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
const BODY_LIMIT = PUBLIC_MODE ? 20_000 : 100_000;
async function body(req, limit = BODY_LIMIT) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw Object.assign(new Error('body too large'), { status: 413 }); chunks.push(c); }
  return Buffer.concat(chunks).toString();
}
const readJson = async (req) => { try { return JSON.parse((await body(req)) || '{}'); } catch (e) { if (e.status) throw e; return {}; } };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const bad = (res, message, status = 400, extra = {}) => json(res, status, { error: message, ...extra });
const agorot = (v) => Math.round(Number(String(v).replace(',', '.')) * 100);
const rid = (kind) => `demo-${kind}-${randomBytes(12).toString('hex')}`; // the id is also the only key to a sale's status in PUBLIC_MODE

// ---------- debug log: a ring buffer of the last 200 entries, from this server and from the browser ----------
const DEBUG_MAX = 200;
const debugLog = [];
let debugSeq = 0;
const maskEmail = (e) => String(e).replace(/^([^@])[^@]*@/, '$1***@');
const maskId = (v, n = 4) => (v ? `${String(v).slice(0, n)}…` : v);
const maskName = (v) => String(v).split(/\s+/).map((w) => `${w.slice(0, 1)}***`).join(' ');
// Last line of defence for anything that enters the log: card-like digit runs and Hebrew letters never stay in it.
const scrub = (t) => String(t ?? '').replace(/\b\d{13,19}\b/g, '[число скрыто]').replace(/[\u0590-\u05FF]+/g, '[иврит скрыт]').slice(0, 6000);
function dlog(src, title, detail = '') {
  if (PUBLIC_MODE) return; // there is no log panel and nobody could read it
  debugLog.push({ id: ++debugSeq, at: new Date().toISOString(), src, title: scrub(title).slice(0, 200), detail: scrub(typeof detail === 'string' ? detail : JSON.stringify(detail)) });
  if (debugLog.length > DEBUG_MAX) debugLog.splice(0, debugLog.length - DEBUG_MAX);
}
function maskRequest(b) {
  const o = { ...b };
  if (o.seller_payme_id) o.seller_payme_id = maskId(o.seller_payme_id);
  if (o.payme_client_key) o.payme_client_key = '***';
  if (o.buyer_key) o.buyer_key = maskId(o.buyer_key, 6);
  for (const k of ['sale_email', 'sub_email_address']) if (o[k]) o[k] = maskEmail(o[k]);
  for (const k of ['sale_name', 'sub_indicative_name']) if (o[k]) o[k] = maskName(o[k]);
  if (o.sale_mobile) o.sale_mobile = `***${String(o.sale_mobile).slice(-2)}`;
  return o;
}
function logCall({ path, request, http, response, networkError }) {
  if (networkError) return dlog('server', `PayMe ${path}: нет ответа`, { request: maskRequest(request), error: networkError });
  const r = response || {};
  const item = r.items?.[0];
  dlog('server', `PayMe ${path}: HTTP ${http}, status_code ${r.status_code}${r.status_error_code ? `, ошибка ${r.status_error_code}` : ''}`, {
    request: maskRequest(request),
    response: {
      http, status_code: r.status_code, status_error_code: r.status_error_code,
      status_error_details: cleanText(r.status_error_details) || (r.status_error_details ? '[текст на иврите скрыт]' : undefined),
      sale_status: r.sale_status ?? item?.sale_status, sub_status: r.sub_status ?? item?.sub_status, payme_sale_id: maskId(r.payme_sale_id ?? item?.sale_payme_id, 12),
      items_count: r.items_count,
    },
  });
}
async function debugApi(req, res, method) {
  if (method === 'GET') return json(res, 200, { entries: [...debugLog].reverse() });
  const b = await readJson(req);
  if (b.clear) { debugLog.length = 0; return json(res, 200, { ok: true }); }
  for (const e of (Array.isArray(b.entries) ? b.entries : [b]).slice(0, 20)) if (e?.title) dlog('browser', e.title, e.detail ?? '');
  json(res, 200, { ok: true });
}

function fail(res, e) {
  if (e instanceof PaymeError) {
    log(`PayMe error ${e.code}: ${e.message}`);
    return json(res, 422, { error: e.message, code: e.code, info: e.info, hint: hintFor(e.code) }); // message and info are already free of Hebrew
  }
  log('error:', e.message);
  return json(res, 502, { error: `Не удалось связаться с PayMe: ${e.message}` });
}

// ---------- records ----------
const MAX_SALES = 5000; // in-memory demo: the oldest records go first
function remember(rec) { sales.unshift(rec); if (sales.length > MAX_SALES) sales.length = MAX_SALES; return rec; }
// What the status route of PUBLIC_MODE tells about a sale: nothing about the buyer (no email, name, phone, buyer_key, PayMe ids or links).
const safeView = (r) => ({ id: r.id, kind: r.kind, title: r.title, amount: r.amount, currency: r.currency, status: r.status, card: r.card, error: r.error, isSub: r.isSub, mode: r.mode, iterations: r.iterations, createdAt: r.createdAt, checkedAt: r.checkedAt });
const find = (id) => sales.find((s) => s.id === id);

async function refreshSale(rec) {
  const item = await client.getSale(rec.paymeSaleId, rec.language); // authoritative: never trust a return URL or a callback body
  rec.checkedAt = stamp();
  if (!item) { rec.note = 'PayMe не вернул такую продажу'; return rec; }
  rec.status = item.sale_status;
  rec.amount = item.sale_price ?? rec.amount;
  rec.method = item.sale_payment_method || rec.method;
  rec.card = item.sale_buyer_details?.buyer_card_mask || rec.card;
  rec.paidAt = item.sale_paid_date || rec.paidAt;
  rec.error = item.sale_status === 'failed' ? errLine(item.sale_error_code, item.sale_error_text) : '';
  rec.note = '';
  return rec;
}

async function refreshSub(rec) {
  const item = await client.getSubscription(rec.paymeSubId, rec.language);
  rec.checkedAt = stamp();
  if (!item) { rec.note = 'PayMe не вернул такую подписку'; return rec; }
  rec.status = SUB_STATUS[item.sub_status] || `sub-${item.sub_status}`;
  rec.card = item.sub_buyer_details?.buyer_card_mask || rec.card;
  rec.iterations = { done: item.sub_iterations_completed, left: item.sub_iterations_left, total: item.sub_iterations };
  rec.nextDate = item.sub_next_date;
  rec.error = cleanText(item.sub_error_text);
  rec.note = '';
  return rec;
}
const refresh = (rec) => (rec.isSub ? refreshSub(rec) : refreshSale(rec));

// ---------- API ----------
// What we know about the payer: the email and a name derived from it (the form asks for neither a name nor a phone).
// A phone is passed only if the caller really has one: never a placeholder, PayMe could text the payment request to it.
const payerName = (b) => (b.name ? String(b.name).trim().slice(0, 100) : b.email ? nameFromEmail(b.email).join(' ') : '');
function buyerFields(b) {
  const name = payerName(b);
  return {
    ...(name ? { sale_name: name } : {}),
    ...(b.email ? { sale_email: String(b.email).slice(0, 100) } : {}),
    ...(b.mobile && !PUBLIC_MODE ? { sale_mobile: String(b.mobile).slice(0, 30) } : {}), // never in PUBLIC_MODE: PayMe could text a stranger's number
  };
}
// The hosted page cannot hide its buyer fields, only be prefilled: first_name, last_name, email, phone as sale_url query params (docs.payme.io).
function prefilledUrl(saleUrl, b) {
  const name = payerName(b);
  if (!saleUrl || !name) return saleUrl;
  try {
    const u = new URL(saleUrl);
    const [first, ...rest] = name.split(/\s+/);
    u.searchParams.set('first_name', first);
    if (rest.length) u.searchParams.set('last_name', rest.join(' '));
    if (b.email) u.searchParams.set('email', String(b.email).slice(0, 100));
    if (b.mobile && !PUBLIC_MODE) u.searchParams.set('phone', String(b.mobile).slice(0, 30));
    return u.toString();
  } catch { return saleUrl; }
}
const language = (b) => (['en', 'ru'].includes(b.language) ? b.language : 'en');

async function createSale(req, res) {
  const missing = missingKeys(false);
  if (missing.length) return bad(res, 'keys_missing', 503, { missing });
  const b = await readJson(req);
  const kind = ['donation', 'purchase', 'invoice', 'page'].includes(b.kind) ? b.kind : null;
  if (!kind) return bad(res, 'Неизвестный сценарий');
  const method = ['credit-card', 'multi', 'bit', 'apple-pay', 'google-pay'].includes(b.method) ? b.method : 'credit-card';
  let price; let productName; let title; let items;
  if (kind === 'purchase') {
    const p = PRODUCTS.find((x) => x.id === b.productId);
    const qty = Math.trunc(Number(b.qty));
    if (!p || !(qty >= 1 && qty <= 10)) return bad(res, 'Выберите товар и количество от 1 до 10');
    price = p.price * qty; // the price is computed here, never taken from the browser
    productName = `${p.name} x${qty} (demo)`;
    title = `${p.name} × ${qty}`;
    items = [{ name: p.name, quantity: qty, unit_price: p.price, total: price }];
  } else {
    price = agorot(b.amount);
    if (kind === 'donation') { productName = 'Donation (demo)'; title = 'Пожертвование'; }
    else {
      const purpose = String(b.purpose || '').trim().slice(0, 100);
      if (!purpose) return bad(res, 'Укажите назначение платежа');
      productName = purpose; title = purpose;
    }
  }
  if (!Number.isInteger(price) || price < MIN || price > MAX) return bad(res, RANGE_MSG);
  const installments = 1; // PayMe allows more than one installment in ILS only (error 312), and every amount here is in EUR
  const id = rid(kind);
  const fields = {
    sale_price: price, currency: CURRENCY, product_name: productName, transaction_id: id, installments, sale_type: 'sale',
    sale_payment_method: method, language: language(b), ...buyerFields(b), ...(items ? { items } : {}),
    ...(callbackUrl() ? { sale_callback_url: callbackUrl() } : {}),
    ...(returnUrl(id) ? { sale_return_url: returnUrl(id), cancel_url: returnUrl(id, true) } : {}),
  };
  if (kind === 'invoice') {
    const hours = Math.min(24 * 30, Math.max(1, Math.trunc(Number(b.expiryHours)) || 24));
    fields.sale_expiry_seconds = hours * 3600;
    if (b.notify && b.email && !PUBLIC_MODE) fields.sale_send_notification = true; // PayMe emails (and SMS if a mobile is given) the payment request; never for strangers' addresses
  }
  try {
    const r = await client.generateSale(fields);
    const rec = remember({ id, kind, title, amount: price, currency: CURRENCY, language: fields.language, method, installments, paymeSaleId: r.payme_sale_id, saleUrl: prefilledUrl(r.sale_url, b), status: 'initial', createdAt: stamp(), events: [], mode: kind === 'invoice' ? 'link' : 'page' });
    log(`sale ${id} created: ${r.payme_sale_id} (${kind}, ${price})`);
    json(res, 200, { sale: rec });
  } catch (e) { fail(res, e); }
}

async function chargeToken(req, res) {
  const missing = missingKeys(false); // the public key is the browser's; the server needs only the seller id
  if (missing.length) return bad(res, 'keys_missing', 503, { missing });
  const b = await readJson(req);
  const price = agorot(b.amount);
  if (!b.token || typeof b.token !== 'string') return bad(res, 'Нет токена карты');
  if (!Number.isInteger(price) || price < MIN || price > MAX) return bad(res, RANGE_MSG);
  const title = String(b.description || '').trim().slice(0, 100) || 'Card payment (demo)';
  const id = rid('fields');
  try {
    const r = await client.chargeToken({
      sale_price: price, currency: CURRENCY, product_name: title, transaction_id: id, installments: 1,
      buyer_key: b.token, language: language(b), ...buyerFields(b), ...(callbackUrl() ? { sale_callback_url: callbackUrl() } : {}),
    });
    if (!r.payme_sale_id) throw new PaymeError(r); // refused before a sale existed
    const ok = r.status_code === 0;
    const rec = remember({
      id, kind: 'fields', title, amount: price, currency: CURRENCY, language: language(b), method: 'credit-card', installments: 1, paymeSaleId: r.payme_sale_id, status: ok ? r.sale_status || 'completed' : 'failed',
      card: r.buyer_card_mask, error: ok ? '' : errLine(r.status_error_code, r.status_error_details), createdAt: stamp(), events: [], mode: 'fields',
    });
    try { await refreshSale(rec); } catch (e) { log('confirm failed:', e.message); }
    log(`charge ${id}: ${rec.status}`);
    json(res, 200, { sale: rec, declined: !ok, hint: ok ? '' : hintFor(r.status_error_code) });
  } catch (e) { fail(res, e); }
}

// First day of the next month when today is after the 28th: PayMe refuses a monthly start on 29-31 (error 375).
function startDateFor(intervalType) {
  const d = new Date();
  if (intervalType !== 3 || d.getDate() <= 28) return undefined;
  const n = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  return `01/${String(n.getMonth() + 1).padStart(2, '0')}/${n.getFullYear()}`;
}

async function createSubscription(req, res) {
  const missing = missingKeys(false);
  if (missing.length) return bad(res, 'keys_missing', 503, { missing });
  const b = await readJson(req);
  const price = agorot(b.amount);
  const type = Math.trunc(Number(b.interval)) || 3;
  const count = b.iterations === '' || b.iterations == null ? -1 : Math.trunc(Number(b.iterations));
  if (!Number.isInteger(price) || price < MIN || price > MAX) return bad(res, RANGE_MSG);
  if (!INTERVALS[type]) return bad(res, 'Неверный период');
  if (!(count === -1 || (count >= 1 && count <= 54))) return bad(res, 'Число платежей: от 1 до 54, пусто — без конца');
  const id = rid('sub');
  const start = startDateFor(type);
  try {
    const r = await client.generateSubscription({
      sub_price: price, sub_currency: CURRENCY, sub_description: 'Regular donation (demo)', sub_iteration_type: type, sub_iterations: count, subscription_id: id,
      ...(start ? { sub_start_date: start } : {}), language: language(b),
      ...(b.name ? { sub_indicative_name: String(b.name).slice(0, 100) } : {}), ...(b.email ? { sub_email_address: String(b.email).slice(0, 100) } : {}),
      ...(callbackUrl() ? { sub_callback_url: callbackUrl() } : {}), ...(returnUrl(id) ? { sub_return_url: returnUrl(id) } : {}),
    });
    const rec = remember({
      id, kind: 'subscription', isSub: true, title: `Подписка: раз в ${INTERVALS[type]}`, amount: price, currency: CURRENCY, language: language(b), method: 'credit-card', paymeSubId: r.sub_payme_id, saleUrl: r.sub_url,
      status: SUB_STATUS[r.sub_status] || 'sub-initial', createdAt: stamp(), events: [], mode: 'page', iterations: { total: count },
    });
    log(`subscription ${id} created: ${r.sub_payme_id}`);
    json(res, 200, { sale: rec });
  } catch (e) { fail(res, e); }
}

async function getOne(res, id, refreshIt) {
  const rec = find(id);
  if (!rec) return bad(res, 'Нет такой записи', 404);
  try { if (refreshIt) await refresh(rec); json(res, 200, { sale: PUBLIC_MODE ? safeView(rec) : rec }); } catch (e) { fail(res, e); }
}

async function refund(req, res, id) {
  const rec = find(id);
  if (!rec || rec.isSub) return bad(res, 'Нет такой продажи', 404);
  const b = await readJson(req);
  let amount;
  if (b.amount !== undefined && b.amount !== '' && b.amount !== null) {
    amount = agorot(b.amount);
    if (!Number.isInteger(amount) || amount < MIN) return bad(res, `Частичный возврат: не меньше ${euro(MIN)}`);
  }
  try {
    const r = await client.refund(rec.paymeSaleId, amount, rec.language); // omitted amount = refund everything left
    rec.status = r.sale_status;
    rec.refundBuffer = r.sale_refund_buffer;
    rec.refunded = (rec.refunded || 0) + (r.payme_transaction_total || 0);
    rec.events.push({ at: stamp(), type: 'refund (ответ API)' });
    log(`refund ${id}: ${r.sale_status}, left ${r.sale_refund_buffer}`);
    try { await refreshSale(rec); } catch { /* the refund answer is already recorded */ }
    json(res, 200, { sale: rec });
  } catch (e) { fail(res, e); }
}

async function cancelSub(res, id) {
  const rec = find(id);
  if (!rec?.isSub) return bad(res, 'Нет такой подписки', 404);
  try { await client.cancelSubscription(rec.paymeSubId, rec.language); await refreshSub(rec); json(res, 200, { sale: rec }); } catch (e) { fail(res, e); }
}

async function listSales(res, refreshAll) {
  if (refreshAll) await Promise.all(sales.map((r) => refresh(r).catch((e) => { r.note = `проверка не удалась: ${e.message}`; })));
  json(res, 200, { sales });
}

async function downloadInfo() {
  try {
    const [st, sha] = await Promise.all([stat(join(ZIP_DIR, 'payme-demo.zip')), readFile(join(ZIP_DIR, 'payme-demo.sha'), 'utf8')]);
    return { url: ZIP_URL, size: st.size, sha: sha.trim().slice(0, 40) };
  } catch { return null; } // no zip made: the page shows no link
}

async function download(res) {
  const info = await downloadInfo();
  if (!info) return json(res, 404, { error: 'not found' });
  res.writeHead(200, { 'content-type': 'application/zip', 'content-length': info.size, 'content-disposition': 'attachment; filename="payme-demo.zip"', 'cache-control': 'no-cache' });
  createReadStream(join(ZIP_DIR, 'payme-demo.zip')).pipe(res);
}

async function config(res) {
  const cb = callbackUrl();
  json(res, 200, {
    publicMode: PUBLIC_MODE, download: await downloadInfo(),
    env: cfg.mock ? 'mock' : cfg.env, missing: missingKeys(false), hostedFieldsMissing: missingKeys(true).filter((k) => k === 'PAYME_PUBLIC_KEY'),
    publicKey: cfg.mock ? 'mock-public-key' : cfg.publicKey, testMode: cfg.env !== 'live',
    hfScript: cfg.mock ? '/mock/hostedfields.js' : 'https://cdn.payme.io/hf/v1/hostedfields.js',
    callback: { enabled: Boolean(cb), url: cb || '', reason: cb ? '' : 'PUBLIC_BASE_URL не задан: PayMe не принимает localhost, статус берётся из get-sales' },
    returnEnabled: Boolean(returnBase()), partnerKeys: Boolean(cfg.clientKey && cfg.clientPassword),
    products: PRODUCTS, currency: CURRENCY, intervals: INTERVALS, min: MIN, max: MAX, base: client.base,
  });
}

// ---------- callback and return ----------
async function onCallback(req, res) {
  const form = Object.fromEntries(new URLSearchParams(await body(req)));
  res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); // PayMe wants an answer in under 5 s: reply first, work after
  const sig = signatureMatches(cfg, form);
  const rec = sales.find((s) => (form.payme_sale_id && s.paymeSaleId === form.payme_sale_id) || (form.sub_payme_id && s.paymeSubId === form.sub_payme_id) || (form.transaction_id && s.id === form.transaction_id));
  log(`callback ${form.notify_type} sale=${form.payme_sale_id || form.sub_payme_id || '-'} signature=${sig === null ? 'not checked (no partner keys)' : sig ? 'ok' : 'BAD'}`);
  if (!rec) return;
  rec.events.push({ at: stamp(), type: form.notify_type || '?', signature: sig });
  if (sig === false) return; // forged or damaged: do not act on it
  try { await refresh(rec); } catch (e) { log('callback re-check failed:', e.message); } // the callback body is never the source of truth
}

async function onReturn(res, url) {
  const q = Object.fromEntries(url.searchParams);
  const rec = sales.find((s) => s.id === q.ref) || sales.find((s) => q.payme_sale_id && s.paymeSaleId === q.payme_sale_id);
  let line = 'Платёж не найден в этом запуске демо.';
  let status = '';
  let sigNote = '';
  if (rec) {
    try { await refresh(rec); status = rec.status; line = ''; } catch (e) { line = `Не удалось проверить статус: ${e.message}`; }
    const sig = signatureMatches(cfg, q);
    sigNote = q.payme_signature ? (sig === null ? 'Подпись в адресе не проверялась: нет партнёрских ключей.' : sig ? 'Подпись в адресе верна.' : 'Подпись в адресе НЕ совпала.') : '';
  }
  const paid = ['completed', 'sub-active', 'authorized'].includes(status);
  const text = paid ? 'Оплата прошла.' : status === 'failed' ? 'Оплата не прошла.' : q.cancelled ? 'Оплата отменена.' : status ? `Статус: ${status}` : line;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...(PUBLIC_MODE ? { 'content-security-policy': "frame-ancestors 'self'" } : {}) });
  res.end(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Результат | PayMe demo</title>
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#f4f6fa;color:#14181f;display:grid;place-items:center;min-height:100vh}.c{background:#fff;border:1px solid #e3e6eb;border-radius:12px;padding:28px 32px;max-width:420px;text-align:center}
h1{font-size:20px;margin:0 0 8px}p{margin:6px 0;color:#566}a{color:#2f5bea}.ok{color:#17603a}</style>
<div class="c"><h1 class="${paid ? 'ok' : ''}" id="result">${esc(text)}</h1>${rec ? `<p>${esc(rec.title)}, ${esc(euro(rec.amount))}</p>` : ''}
<p>Статус подтверждён запросом get-sales, а не адресом страницы.</p>${sigNote ? `<p>${esc(sigNote)}</p>` : ''}
${PUBLIC_MODE ? '<p><a href="/" target="_top">Назад в демо</a></p>' : publicHost && url.host === publicHost ? '<p>Вернитесь на вкладку демо.</p>' : `<p><a href="${LOCAL}/" target="_top">Назад в демо</a></p>`}</div>
<script>try{parent!==window&&parent.postMessage({type:'demo-return',ref:${JSON.stringify(q.ref || '')}},'*')}catch(e){}</script>`);
}

// ---------- static ----------
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/payer.js': ['payer.js', 'text/javascript; charset=utf-8'], '/app.css': ['app.css', 'text/css; charset=utf-8'] };
const CSP = [
  "default-src 'self'", "script-src 'self' https://cdn.payme.io", "frame-src 'self' https://hf.payme.io https://sandbox.payme.io https://live.payme.io",
  "connect-src 'self' https://hf.payme.io", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:",
  ...(PUBLIC_MODE ? ["frame-ancestors 'self'", "base-uri 'none'"] : []), // only added in PUBLIC_MODE; the directives above are unchanged
].join('; ');
const TOO_MANY = 'Слишком много запросов. Попробуйте через несколько минут.';

const server = createServer(async (req, res) => {
  const url = new URL(req.url, LOCAL);
  const host = req.headers.host || '';
  const local = host === `localhost:${PORT}` || host === `127.0.0.1:${PORT}`;
  const isPublic = publicHost && host === publicHost;
  try {
    if (PUBLIC_MODE) {
      // The public address serves the whole page; only the control routes below are closed.
      if (!isPublic && !local) return json(res, 403, { error: 'forbidden host' });
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('x-frame-options', 'SAMEORIGIN');
      res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
      if (isPublic) res.setHeader('strict-transport-security', 'max-age=31536000');
    } else {
      // Through a tunnel only the two PayMe entry points are reachable; the control API (refunds!) is localhost only.
      if (isPublic && !['/callback', '/return'].includes(url.pathname)) return json(res, 404, { error: 'not found' });
      if (!isPublic && !local) return json(res, 403, { error: 'forbidden host' });
    }
    const p = url.pathname;
    const m = req.method;
    if (PUBLIC_MODE) {
      // Closed before any lookup or PayMe call: refunds, cancelling, the debug log, the list of everybody's payments.
      if (p === '/api/sales' || p === '/api/debug-log' || p.startsWith('/api/refund/') || /^\/api\/subscription\/[^/]+\/cancel$/.test(p)) return json(res, 404, { error: 'not found' });
      const ip = clientIp(req, TRUST_PROXY);
      const limit = (bucket, max) => over(bucket, ip, max, TEN_MIN);
      const creates = m === 'POST' && ['/api/sale', '/api/subscription', '/api/charge-token'].includes(p);
      const status = m === 'GET' && p.startsWith('/api/sale/');
      const hit = (creates && limit('create', 10)) || (status && limit('status', 600)) || (p === ZIP_URL && limit('zip', 30)) || ((p === '/callback' || p === '/return') && limit('payme', 120));
      if (hit) { res.setHeader('retry-after', '600'); return json(res, 429, { error: TOO_MANY }); }
    }
    if (p === ZIP_URL && m === 'GET') return await download(res);
    if (p === '/callback' && m === 'POST') return await onCallback(req, res);
    if (p === '/return' && m === 'GET') return await onReturn(res, url);
    if (mock && p.startsWith('/mock/') && await mock.handle(req, res, url)) return;
    if (m === 'GET' && FILES[p]) {
      const [file, type] = FILES[p];
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', ...(file === 'index.html' ? { 'content-security-policy': CSP } : {}) });
      let page = await readFile(join(DIR, 'public', file));
      // PUBLIC_MODE: the log panel, the refund dialog and the «send by email» switch are cut out of the page itself, not just hidden by a script
      if (PUBLIC_MODE && file === 'index.html') page = page.toString().replace(/<!--public:off-->[\s\S]*?<!--\/public:off-->/g, '');
      return res.end(page);
    }
    if (p === '/api/config' && m === 'GET') return await config(res);
    if (p === '/api/debug-log' && (m === 'GET' || m === 'POST')) return await debugApi(req, res, m);
    if (p === '/api/sales' && m === 'GET') return await listSales(res, url.searchParams.get('refresh') === '1');
    if (p === '/api/sale' && m === 'POST') return await createSale(req, res);
    if (p === '/api/subscription' && m === 'POST') return await createSubscription(req, res);
    if (p === '/api/charge-token' && m === 'POST') return await chargeToken(req, res);
    let r;
    if (m === 'GET' && (r = p.match(/^\/api\/sale\/([\w-]+)$/))) return await getOne(res, r[1], url.searchParams.get('refresh') !== '0');
    if (m === 'POST' && (r = p.match(/^\/api\/refund\/([\w-]+)$/))) return await refund(req, res, r[1]);
    if (m === 'POST' && (r = p.match(/^\/api\/subscription\/([\w-]+)\/cancel$/))) return await cancelSub(res, r[1]);
    json(res, 404, { error: 'not found' });
  } catch (e) { log('unhandled:', e.message); if (!res.headersSent) json(res, e.status || 500, { error: e.message }); }
});

server.listen(PORT, HOST, () => {
  log(`PayMe demo [${cfg.env}${PUBLIC_MODE ? ', public mode' : ''}] ${LOCAL}/`);
  if (PUBLIC_MODE && !publicHost) log('PUBLIC_MODE without a valid PUBLIC_BASE_URL: only localhost is served');
  if (missingKeys(false).length) log(`Keys missing: ${missingKeys(false).join(', ')} (put them in demo .env, see .env.example)`);
  log(callbackUrl() && !cfg.mock ? `callbacks go to ${callbackUrl()}` : cfg.mock ? 'mock mode: callbacks go to the local server' : 'no PUBLIC_BASE_URL: no callbacks, status comes from get-sales');
});
