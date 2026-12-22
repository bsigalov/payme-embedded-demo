// A tiny local fake of PayMe: generate-sale, get-sales, refund-sale, subscriptions, a fake hosted page and a fake Hosted Fields SDK.
// It imitates the documented request/response shapes; it is not PayMe and proves nothing about the real service.
import { randomBytes } from 'node:crypto';
import { signature } from './payme.mjs';

const METHODS = ['credit-card', 'multi', 'bit', 'apple-pay', 'google-pay'];
const SUCCESS_CARDS = ['4557430402053431', '375516193000090', '5326105300985846', '4111111111111111', '5555555555554444', '378282246310005'];
const DECLINES = {
  4000000000000002: [20004, 'Card declined'], 4000000000000051: [21001, 'Card blocked'], 4000000000000085: [21002, 'Card stolen'],
  4000000000000069: [21004, 'Card expired'], 4000000000000101: [21007, 'CVV required'], 4000000000000127: [21008, 'Incorrect CVV'],
  4000000000000135: [21006, 'Credit limit reached'], 4242424242424241: [21005, 'Incorrect card number'],
};

const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const rid = (p) => `${p}${Date.now().toString().slice(-5)}-${randomBytes(4).toString('hex').toUpperCase()}-${randomBytes(4).toString('hex').toUpperCase()}-${randomBytes(4).toString('hex').toUpperCase()}`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const err = (code, details, info) => ({ status_code: 1, status_error_code: code, status_error_details: details, ...(info ? { status_additional_info: info } : {}), session: randomBytes(4).toString('hex') });

function checkCard(number, exp, cvv) {
  const n = String(number || '').replace(/\s+/g, '');
  if (DECLINES[n]) return { ok: false, code: DECLINES[n][0], text: DECLINES[n][1] };
  if (!SUCCESS_CARDS.includes(n)) return { ok: false, code: 21005, text: 'Incorrect card number' };
  if (!/^\d{2}\/?\d{2}$/.test(String(exp || '').trim())) return { ok: false, code: 21004, text: 'Card expired / invalid expiry' };
  if (!/^\d{3,4}$/.test(String(cvv || '').trim())) return { ok: false, code: 21007, text: 'CVV required' };
  return { ok: true, mask: `${n.slice(0, 6)}******${n.slice(-4)}` };
}

export function createMock({ cfg, baseUrl, log }) {
  const sales = new Map();
  const subs = new Map();
  const tokens = new Map();

  const callbackPayload = (sale, notify, tx) => ({
    notify_type: notify, status_code: notify === 'sale-failure' ? 1 : 0, transaction_id: sale.transaction_id, payme_sale_id: sale.sale_payme_id,
    payme_transaction_id: tx, price: sale.sale_price, currency: sale.sale_currency, sale_status: sale.sale_status,
    ...(cfg.clientKey ? { payme_signature: signature(cfg.clientKey, cfg.clientPassword, tx, sale.sale_payme_id) } : {}),
  });

  async function sendCallback(sale, notify, tx) {
    if (!sale._callback) return;
    try {
      await fetch(sale._callback, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(callbackPayload(sale, notify, tx)), signal: AbortSignal.timeout(5000) });
    } catch (e) { log(`mock: callback to ${sale._callback} failed: ${e.message}`); }
  }

  function settle(sale, result) {
    const tx = rid('TRAN');
    if (result.ok) {
      sale.sale_status = 'completed'; sale.sale_paid_date = now(); sale.sale_error_code = 0; sale.sale_error_text = null; sale.refund_buffer = sale.sale_price;
      sale.sale_buyer_details = { buyer_card_mask: result.mask || null, buyer_name: sale.buyer_name || null, buyer_email: sale.buyer_email || null };
      sale.sale_payment_method = result.method || sale.sale_payment_method;
      sendCallback(sale, 'sale-complete', tx);
    } else {
      sale.sale_status = 'failed'; sale.sale_error_code = result.code; sale.sale_error_text = result.text;
      sendCallback(sale, 'sale-failure', tx);
    }
    return tx;
  }

  function newSale(b, extra = {}) {
    if (!b.seller_payme_id) return err(1, 'Seller key is missing', 'seller_payme_id');
    if (!Number.isInteger(b.sale_price) || b.sale_price < 500 || b.sale_price > 4000000) return err(352, 'Invalid sale price', 'sale_price');
    if (b.currency !== 'EUR') return err(252, 'Currency not enabled', 'currency'); // the mock account has EUR only
    if (!b.product_name) return err(353, 'Product name is missing', 'product_name');
    const method = String(b.sale_payment_method || 'credit-card').toLowerCase();
    if (!METHODS.includes(method) && !extra.token) return err(24, 'Unknown payment method', 'sale_payment_method');
    const inst = Number(b.installments ?? 1);
    if (!Number.isFinite(inst)) return err(10, 'Installments must be numeric', 'installments');
    if (inst > 1 && (method === 'bit' || method === 'apple-pay' || method === 'google-pay')) return err(351, 'Invalid installments for this method', 'installments');
    const id = rid('SALE');
    const sale = {
      seller_payme_id: b.seller_payme_id, seller_id: null, sale_payme_id: id, sale_payme_code: Math.floor(1e7 + Math.random() * 9e7),
      transaction_id: b.transaction_id || '', sale_type: 1, sale_payment_method: method, sale_created: now(), sale_status: 'initial',
      sale_description: b.product_name, sale_url: `${baseUrl()}/mock/sale/${id}`, sale_is_3ds: false, sale_currency: 'EUR', sale_price: b.sale_price,
      sale_installments: inst || 1, sale_paid_date: null, sale_error_code: null, sale_error_text: null, sale_invoices: {},
      sale_buyer_details: {}, buyer_name: b.sale_name, buyer_email: b.sale_email, buyer_mobile: b.sale_mobile, refund_buffer: 0,
      _callback: b.sale_callback_url, _return: b.sale_return_url, _cancel: b.cancel_url, _lang: b.language, _expiry: b.sale_expiry_seconds ? Date.now() + b.sale_expiry_seconds * 1000 : null,
    };
    sales.set(id, sale);
    return sale;
  }

  const pub = (s) => Object.fromEntries(Object.entries(s).filter(([k]) => !k.startsWith('_') && k !== 'buyer_name' && k !== 'buyer_email' && k !== 'buyer_mobile' && k !== 'refund_buffer'));

  const api = {
    'generate-sale'(b) {
      if (b.buyer_key) {
        const card = tokens.get(b.buyer_key);
        if (!card) return err(604, 'Token inactive or already used', 'buyer_key');
        const sale = newSale(b, { token: true });
        if (sale.status_code === 1) return sale;
        const result = checkCard(card.number, card.exp, card.cvv);
        const tx = settle(sale, { ...result, method: 'credit-card' });
        const ok = result.ok;
        return {
          status_code: ok ? 0 : 1, payme_status: ok ? 'success' : 'error', status_error_code: ok ? 0 : result.code, ...(ok ? {} : { status_error_details: result.text }),
          payme_sale_id: sale.sale_payme_id, payme_sale_code: sale.sale_payme_code, sale_status: ok ? 'completed' : 'failed', sale_type: 'Sale', sale_payment_method: 'credit-card',
          price: sale.sale_price, currency: 'EUR', transaction_id: sale.transaction_id, is_token_sale: false, payme_transaction_id: tx, payme_transaction_total: sale.sale_price,
          buyer_card_mask: sale.sale_buyer_details.buyer_card_mask, installments: sale.sale_installments, sale_paid_date: sale.sale_paid_date, sale_3ds: false, session: 'mock',
        };
      }
      const sale = newSale(b);
      if (sale.status_code === 1) return sale;
      return { status_code: 0, session: 'mock', sale_url: sale.sale_url, payme_sale_id: sale.sale_payme_id, payme_sale_code: sale.sale_payme_code, price: sale.sale_price, transaction_id: sale.transaction_id, currency: 'EUR', sale_payment_method: sale.sale_payment_method };
    },
    'get-sales'(b) {
      const ids = [].concat(b.sale_payme_id ?? []);
      const statuses = b.sale_status ? [].concat(b.sale_status) : null;
      const items = [...sales.values()].filter((s) => (!ids.length || ids.includes(s.sale_payme_id)) && (statuses ? statuses.includes(s.sale_status) : s.sale_status !== 'initial')).map(pub);
      return { status_code: 0, items_count: items.length, items };
    },
    'refund-sale'(b) {
      const s = sales.get(b.payme_sale_id) || [...sales.values()].find((x) => x.transaction_id === b.payme_sale_id);
      if (!s) return err(303, 'Sale not found');
      if (s.sale_status === 'refunded' || (s.sale_status === 'partial-refund' && s.refund_buffer === 0)) return err(309, 'Sale already fully refunded');
      if (!['completed', 'partial-refund'].includes(s.sale_status)) return err(305, 'Sale status does not allow refund', s.sale_status);
      let amount = b.sale_refund_amount;
      if (amount === undefined) amount = s.refund_buffer;
      else {
        if (!Number.isInteger(amount) || amount < 500) return err(352, 'Refund amount out of limits', 'sale_refund_amount');
        if (amount > s.sale_price) return err(517, 'Refund exceeds sale price');
        if (amount > s.refund_buffer) return err(503, 'Refund exceeds remaining balance');
      }
      s.refund_buffer -= amount;
      s.sale_status = b.sale_refund_amount === undefined ? 'refunded' : 'partial-refund';
      const tx = rid('TRAN');
      sendCallback(s, 'refund', tx);
      return { status_code: 0, status_error_code: 0, payme_status: 'success', refunded_from_creditcard: false, sale_invoice_number: null, sale_invoice_url: null, sale_refund_buffer: s.refund_buffer, sale_status: s.sale_status, payme_transaction_total: amount, payme_transaction_total_aft_deduction: amount, payme_transaction_id: tx, session: 'mock' };
    },
    'generate-subscription'(b) {
      if (!b.seller_payme_id) return err(1, 'Seller key is missing', 'seller_payme_id');
      if (!Number.isInteger(b.sub_price) || b.sub_price < 500) return err(352, 'Invalid price', 'sub_price');
      if (b.sub_currency !== 'EUR') return err(252, 'Currency not enabled');
      if (!b.sub_description) return err(1, 'Required field missing', 'sub_description');
      if (![1, 2, 3, 4, 5].includes(b.sub_iteration_type)) return err(372, 'sub_iteration_type must be 1-5');
      const it = b.sub_iterations ?? -1;
      if (!(it === -1 || (Number.isInteger(it) && it >= 1 && it <= 54))) return err(373, 'sub_iterations must be -1 or 1-54');
      let start = new Date();
      if (b.sub_start_date) {
        const m = String(b.sub_start_date).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
        if (m) start = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
        const today = new Date(); today.setUTCHours(0, 0, 0, 0);
        if (start < today) return err(374, 'sub_start_date before today');
      }
      if (b.sub_iteration_type === 3 && start.getUTCDate() > 28) return err(375, 'Monthly subscription cannot start after the 28th');
      const id = rid('SUB');
      const sub = {
        seller_payme_id: b.seller_payme_id, seller_id: null, sub_payme_id: id, sub_payme_code: Math.floor(1e5 + Math.random() * 9e5), subscription_id: b.subscription_id || null, sub_type: 1,
        sub_created: now(), sub_start_date: start.toISOString().slice(0, 10) + ' 00:00:00', sub_prev_date: null, sub_next_date: start.toISOString().slice(0, 10) + ' 00:00:00', sub_status: 1,
        sub_iteration_type: b.sub_iteration_type, sub_currency: 'EUR', sub_price: b.sub_price, sub_description: b.sub_description, sub_iterations: it, sub_iterations_completed: 0,
        sub_iterations_skipped: 0, sub_iterations_left: it, sub_payment_date: null, sub_error_text: null, sub_url: `${baseUrl()}/mock/subscription/${id}`, sub_paid: false,
        sub_buyer_details: {}, _callback: b.sub_callback_url, _return: b.sub_return_url,
      };
      subs.set(id, sub);
      const { _callback, _return, sub_buyer_details, sub_payment_date, ...rest } = sub;
      return { status_code: 0, payme_status: 'success', status_error_code: 0, ...rest };
    },
    'get-subscriptions'(b) {
      const ids = [].concat(b.sub_payme_id ?? []);
      const items = [...subs.values()].filter((s) => !ids.length || ids.includes(s.sub_payme_id)).map((s) => Object.fromEntries(Object.entries(s).filter(([k]) => !k.startsWith('_'))));
      return { status_code: 0, items_count: items.length, items };
    },
    'cancel-subscription'(b) {
      const s = subs.get(b.sub_payme_id);
      if (!s) return err(251, 'Subscription not found');
      s.sub_status = 5; s.sub_error_text = 'Canceled by seller';
      return { status_code: 0, payme_status: 'success', status_error_code: 0, sub_payme_id: s.sub_payme_id, sub_status: 5, sub_price: s.sub_price, sub_error_text: s.sub_error_text };
    },
    // mock only: stands in for the Hosted Fields iframe, which keeps card data away from the merchant server in the real service
    'hf/tokenize'(b) {
      const digits = String(b.number).replace(/\s+/g, '');
      // the magic Amex number imitates a failure seen on a live account: PayMe's generic refusal with a text the docs do not list
      if (digits === '371449635398431') return { status_code: 1, tokenizeError: { code: 'ERR-020', message: 'Error occurred when remote api called', statusCode: 500, commStatus: 500, payload: { note: 'mock' } } };
      const r = checkCard(b.number, b.exp, b.cvv);
      if (!r.ok && !DECLINES[digits]) return { status_code: 1, tokenizeError: { code: 'ERR-355', message: 'Invalid credit card number', statusCode: 500, commStatus: 500, payload: { note: 'mock' } } };
      const token = rid('BUYER');
      tokens.set(token, { number: b.number, exp: b.exp, cvv: b.cvv });
      return { status_code: 0, token, card: { cardMask: String(b.number).replace(/\s+/g, '').replace(/^(\d{6})\d+(\d{4})$/, '$1******$2') } };
    },
  };

  // The mock refuses a request with no language, or one that is not en/ru: PayMe's own default may be Hebrew, and no Hebrew may reach the payer.
  for (const name of Object.keys(api)) {
    if (name.startsWith('hf/')) continue;
    const fn = api[name];
    api[name] = (b) => (['en', 'ru'].includes(b.language) ? fn(b) : err(51, 'Language not supported or missing', 'language'));
  }

  const shell = (title, body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>*{box-sizing:border-box}body{margin:0;font:15px/1.4 system-ui,sans-serif;background:#f4f6fa;color:#14181f}.box{max-width:420px;margin:0 auto;padding:20px}
.tag{display:inline-block;background:#fff3cd;color:#664d03;font-size:12px;padding:3px 8px;border-radius:99px;margin-bottom:10px}
h1{font-size:18px;margin:4px 0 2px}.sum{color:#566;margin:0 0 14px}label{display:block;font-size:13px;color:#445;margin:10px 0 4px}
input,select{width:100%;padding:10px;border:1px solid #cfd5df;border-radius:8px;font:inherit;background:#fff}.row{display:flex;gap:10px}.row>*{flex:1}
button{width:100%;margin-top:16px;padding:12px;border:0;border-radius:8px;background:#2f5bea;color:#fff;font:600 15px system-ui;cursor:pointer}
.err{background:#fde8e8;color:#8a1c1c;padding:10px;border-radius:8px;margin:10px 0}.ok{background:#e6f6ec;color:#17603a;padding:12px;border-radius:8px}
.hint{font-size:12px;color:#667;margin-top:10px}.meth{display:flex;gap:8px;flex-wrap:wrap}.meth label{display:flex;gap:6px;align-items:center;margin:0;padding:8px 10px;border:1px solid #cfd5df;border-radius:8px;background:#fff}.meth input{width:auto}</style>
<div class="box"><span class="tag">MOCK of the PayMe hosted page, not the real service</span>${body}</div>`;

  // PayMe's hosted page keeps its own buyer fields; the docs only say they can be prefilled by sale_name, sale_email, sale_mobile or the query params first_name, last_name, phone, email.
  function buyerRows(sale, q) {
    const [fn, ...ln] = String(sale.buyer_name || '').split(' ');
    const v = (k, d) => esc(q?.get(k) ?? d ?? '');
    return `<div class="row"><div><label>First name</label><input name="first_name" value="${v('first_name', fn)}"></div><div><label>Last name</label><input name="last_name" value="${v('last_name', ln.join(' '))}"></div></div>
<label>Email</label><input name="email" value="${v('email', sale.buyer_email)}"><label>Phone</label><input name="phone" value="${v('phone', sale.buyer_mobile)}">`;
  }

  function salePage(sale, error, q) {
    const multi = sale.sale_payment_method === 'multi';
    const methodRow = multi
      ? `<div class="meth"><label><input type="radio" name="method" value="credit-card" checked>Card</label><label><input type="radio" name="method" value="bit">Bit</label><label><input type="radio" name="method" value="apple-pay">Apple Pay</label><label><input type="radio" name="method" value="google-pay">Google Pay</label></div>`
      : `<input type="hidden" name="method" value="${esc(sale.sale_payment_method)}">`;
    const card = sale.sale_payment_method === 'credit-card' || multi
      ? `<label>Card number</label><input name="number" inputmode="numeric" autocomplete="off" placeholder="5326 1053 0098 5846"><div class="row"><div><label>Expiry</label><input name="exp" placeholder="12/30"></div><div><label>CVV</label><input name="cvv" placeholder="658"></div></div>`
      : `<p class="hint">Mock ${esc(sale.sale_payment_method)} flow: press pay to approve.</p>`;
    return shell('Mock PayMe', `<h1>${esc(sale.sale_description)}</h1><p class="sum">${(sale.sale_price / 100).toFixed(2)} ${esc(sale.sale_currency)}${sale.sale_installments > 1 ? `, ${sale.sale_installments} payments` : ''}</p>
${error ? `<div class="err" id="mock-error">${esc(error)}</div>` : ''}
<form method="post" action="/mock/sale/${esc(sale.sale_payme_id)}/pay">${methodRow}${buyerRows(sale, q)}${card}<button type="submit" id="mock-pay">Pay ${(sale.sale_price / 100).toFixed(2)}</button></form>
<p class="hint">Test cards: 5326105300985846 12/30 658 (ok), 4000000000000002 (declined), 4000000000000127 (wrong CVV).</p>`);
  }

  function donePage(title, text, params, parentMsg) {
    return shell(title, `<div class="ok" id="mock-done">${esc(text)}</div>
<script>try{parent.postMessage(${JSON.stringify(parentMsg)},'*')}catch(e){}</script>`);
  }

  function subPage(sub, error) {
    return shell('Mock PayMe subscription', `<h1>${esc(sub.sub_description)}</h1><p class="sum">${(sub.sub_price / 100).toFixed(2)} ${esc(sub.sub_currency)} per period</p>
${error ? `<div class="err" id="mock-error">${esc(error)}</div>` : ''}
<form method="post" action="/mock/subscription/${esc(sub.sub_payme_id)}/pay"><label>Card number</label><input name="number" inputmode="numeric" autocomplete="off"><div class="row"><div><label>Expiry</label><input name="exp"></div><div><label>CVV</label><input name="cvv"></div></div><button type="submit" id="mock-pay">Subscribe</button></form>
<p class="hint">Test card: 5326105300985846 12/30 658.</p>`);
  }

  const HF_SCRIPT = `// Fake Hosted Fields SDK (mock mode only). The real one is https://cdn.payme.io/hf/v1/hostedfields.js
(function(){
  const NAMES={NUMBER:'cardNumber',EXPIRATION:'cardExpiration',CVC:'cvc'};
  const PH={cardNumber:'Card number',cardExpiration:'MM/YY',cvc:'CVV'};
  window.PayMe={fields:NAMES,create:async function(key,opts){
    const mounted={};
    let sessionDone=false; // one Hosted Fields session serves ONE tokenize() that reached PayMe, failed or not (observed live: «Session already completed»)
    window.__mockCreateOptions=opts;
    return {
      teardown(){for(const n of Object.keys(mounted)){mounted[n].remove();delete mounted[n];}},
      hostedFields(){return {create(name,fo){const handlers={};return {on(ev,h){handlers[ev]=h;},mount(sel){const host=document.querySelector(sel);const i=document.createElement('input');i.placeholder=(fo&&fo.placeholder)||PH[name];i.autocomplete='off';i.dataset.mockField=name;window.__mockFieldStyles=window.__mockFieldStyles||{};window.__mockFieldStyles[name]=fo&&fo.styles;i.style.cssText='width:100%;height:100%;border:0;padding:0 12px;font:inherit;background:transparent;outline:0';const st=(fo&&fo.styles&&fo.styles.base)||{};for(const k of ['color','font-size','text-align','letter-spacing','text-decoration','text-shadow','text-transform']){if(typeof st[k]==='string')i.style.setProperty(k,st[k]);}i.addEventListener('input',()=>{const h=handlers['card-type-changed'];if(!h)return;const v=i.value.replace(/\\s+/g,'');const t=/^4/.test(v)?'visa':/^(5[1-5]|2[2-7])/.test(v)?'mastercard':/^3[47]/.test(v)?'amex':'unknown';h({type:'card-type-changed',event:'card-type-changed',field:'cardNumber',cardType:t});});host.appendChild(i);mounted[name]=i;return Promise.resolve();}};}};},
      async tokenize(payload){
        // the documented contract: three mounted card fields, the four payer values (each a field or a value in saleData), and nothing else but total
        const errors={};
        const ALLOWED=['payerFirstName','payerLastName','payerEmail','payerPhone','payerSocialId','payerZipCode','total'];
        for(const k of Object.keys(payload||{})){ if(!ALLOWED.includes(k)) errors[k]='Unknown saleData key'; }
        for(const n of Object.values(NAMES)){ if(!mounted[n]) errors[n]='Field not mounted'; }
        for(const k of ['payerFirstName','payerLastName','payerEmail','payerPhone']){ if(!String((payload||{})[k]||'').trim()) errors[k]='Required'; }
        if(payload&&payload.payerPhone&&!/^\\+?\\d+$/.test(payload.payerPhone)) errors.payerPhone='Digits with an optional +';
        const t=payload&&payload.total; if(t&&(!t.amount||t.amount.currency!=='EUR'||!/^\\d+\\.\\d{2}$/.test(String(t.amount.value)))) errors.total='total.amount needs currency EUR and value like 55.00';
        window.__mockTokenize=payload;
        for(const n of Object.values(NAMES)){ if(mounted[n] && !mounted[n].value.trim()) errors[n]='Required'; }
        if(Object.keys(errors).length){const e=new Error('Validation failed');e.type='tokenize-error';e.validationError=true;e.errors=errors;throw e;}
        if(sessionDone){const e=new Error('Session already completed');e.type='tokenize-error';e.error='Bad session';e.statusCode=400;throw e;}
        sessionDone=true;
        const r=await fetch('/mock/api/hf/tokenize',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({number:mounted.cardNumber.value,exp:mounted.cardExpiration.value,cvv:mounted.cvc.value})});
        const d=await r.json();
        if(d.status_code!==0){const t=d.tokenizeError||{};const e=Object.assign(new Error(t.message||'Card rejected'),{type:'tokenize-error',code:t.code,statusCode:t.statusCode,commStatus:t.commStatus,payload:t.payload,timestamp:new Date().toISOString()});throw e;}
        return {type:'tokenize-success',token:d.token,card:d.card};
      }
    };
  }};
})();`;

  const readForm = async (req) => { const chunks = []; for await (const c of req) chunks.push(c); return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString())); };
  const readJson = async (req) => { const chunks = []; for await (const c of req) chunks.push(c); try { return JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { return {}; } };
  const send = (res, status, type, body) => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };

  async function handle(req, res, url) {
    const p = url.pathname;
    if (p === '/mock/hostedfields.js') return send(res, 200, 'text/javascript', HF_SCRIPT), true;
    let m;
    if (req.method === 'POST' && (m = p.match(/^\/mock\/api\/(.+)$/))) {
      const fn = api[m[1]];
      if (!fn) return send(res, 404, 'application/json', JSON.stringify(err(404, 'Unknown endpoint'))), true;
      const out = fn(await readJson(req));
      return send(res, out.status_code === 1 && !out.errors ? 500 : 200, 'application/json', JSON.stringify(out)), true;
    }
    if ((m = p.match(/^\/mock\/sale\/([^/]+)(\/pay)?$/))) {
      const sale = sales.get(m[1]);
      if (!sale) return send(res, 404, 'text/plain', 'Sale not found'), true;
      if (sale._expiry && Date.now() > sale._expiry) return send(res, 403, 'text/plain', 'Sale expired'), true;
      if (!m[2]) return send(res, 200, 'text/html; charset=utf-8', salePage(sale, '', url.searchParams)), true;
      const f = await readForm(req);
      if (sale.sale_status === 'completed') return send(res, 200, 'text/html; charset=utf-8', salePage(sale, 'Already paid')), true;
      const method = f.method || 'credit-card';
      const result = method === 'credit-card' ? checkCard(f.number, f.exp, f.cvv) : { ok: true, mask: null };
      const tx = settle(sale, { ...result, method });
      if (!result.ok) return send(res, 200, 'text/html; charset=utf-8', salePage(sale, `${result.text} (${result.code})`)), true;
      const q = new URLSearchParams({ payme_status: 'success', payme_sale_id: sale.sale_payme_id, payme_transaction_id: tx, price: String(sale.sale_price), currency: 'EUR', transaction_id: sale.transaction_id, ...(cfg.clientKey ? { payme_signature: signature(cfg.clientKey, cfg.clientPassword, tx, sale.sale_payme_id) } : {}) });
      if (sale._return) {
        res.writeHead(302, { location: `${sale._return}${sale._return.includes('?') ? '&' : '?'}${q}` }); res.end();
        return true;
      }
      return send(res, 200, 'text/html; charset=utf-8', donePage('Paid', 'Payment accepted (mock).', q, { type: 'payme-mock', status: 'success', payme_sale_id: sale.sale_payme_id })), true;
    }
    if ((m = p.match(/^\/mock\/subscription\/([^/]+)(\/pay)?$/))) {
      const sub = subs.get(m[1]);
      if (!sub) return send(res, 404, 'text/plain', 'Subscription not found'), true;
      if (!m[2]) return send(res, 200, 'text/html; charset=utf-8', subPage(sub)), true;
      const f = await readForm(req);
      const r = checkCard(f.number, f.exp, f.cvv);
      if (!r.ok) return send(res, 200, 'text/html; charset=utf-8', subPage(sub, `${r.text} (${r.code})`)), true;
      sub.sub_paid = true; sub.sub_status = 2; sub.sub_payment_date = now(); sub.sub_iterations_completed = 1;
      sub.sub_iterations_left = sub.sub_iterations === -1 ? -1 : sub.sub_iterations - 1;
      sub.sub_buyer_details = { buyer_card_mask: r.mask };
      return send(res, 200, 'text/html; charset=utf-8', donePage('Subscribed', 'Subscription activated (mock).', null, { type: 'payme-mock', status: 'success', sub_payme_id: sub.sub_payme_id })), true;
    }
    return false;
  }
  return { handle };
}
