// PayMe client + configuration. Field names follow https://docs.payme.io/ (checked 22.12.2026).
import { readFileSync, existsSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';

export function loadEnvFile(dir) {
  if (process.env.PAYME_SKIP_ENV_FILE) return; // test hook: tests must never pick up the real keys of .env
  const file = join(dir, '.env');
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    const v = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

export function readConfig(env = process.env) {
  const mode = (env.PAYME_ENV || 'sandbox').toLowerCase();
  if (!['sandbox', 'live', 'mock'].includes(mode)) throw new Error(`PAYME_ENV must be sandbox, live or mock (got "${mode}")`);
  return {
    env: mode,
    mock: mode === 'mock',
    sellerId: env.PAYME_SELLER_ID || (mode === 'mock' ? 'MOCKMPL-MOCKMPL-MOCKMPL-0000000' : ''),
    publicKey: env.PAYME_PUBLIC_KEY || '',
    clientKey: env.PAYME_CLIENT_KEY || '',
    clientPassword: env.PAYME_CLIENT_PASSWORD || '',
    publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    allowLive: /^(yes|true|1)$/i.test(env.PAYME_ALLOW_LIVE || ''),
    apiBaseOverride: env.PAYME_API_BASE || '', // test hook: point the client at a stub
  };
}

export function isPublicUrl(u) {
  try {
    const { hostname, protocol } = new URL(u);
    if (!/^https?:$/.test(protocol)) return false;
    if (hostname === 'localhost' || hostname.endsWith('.local') || hostname.includes(':')) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(hostname)) return false;
    return true;
  } catch { return false; }
}

// payme_signature = md5(client_key + client_password + payme_transaction_id + payme_sale_id), lowercase hex
export function signature(clientKey, clientPassword, transactionId, saleId) {
  return createHash('md5').update(`${clientKey}${clientPassword}${transactionId}${saleId}`).digest('hex');
}

export function signatureMatches(cfg, params) {
  if (!cfg.clientKey || !cfg.clientPassword) return null; // cannot verify without partner keys
  if (!params.payme_signature) return false;
  const want = Buffer.from(signature(cfg.clientKey, cfg.clientPassword, params.payme_transaction_id || '', params.payme_sale_id || ''));
  const got = Buffer.from(String(params.payme_signature).toLowerCase());
  return want.length === got.length && timingSafeEqual(want, got);
}

// PayMe sometimes answers in Hebrew. Nothing Hebrew may reach the payer: such text is replaced by «Ошибка PayMe <code>».
export const hasHebrew = (t) => /[\u0590-\u05FF]/.test(String(t ?? ''));
export const cleanText = (t) => (t && !hasHebrew(t) ? String(t) : '');
export const payText = (text, code) => cleanText(text) || (code ? `Ошибка PayMe ${code}` : 'Ошибка PayMe');
// one line for a journal entry: «<code> <text>», or only the fallback when the text is Hebrew
export const errLine = (code, text) => (cleanText(text) ? [code, text].filter(Boolean).join(' ') : code ? `Ошибка PayMe ${code}` : '');

export class PaymeError extends Error {
  constructor(data) {
    super(payText(data.status_error_details, data.status_error_code));
    this.code = data.status_error_code;
    this.info = cleanText(data.status_additional_info);
    this.http = data._http;
    this.data = data;
  }
}

// Russian hints for the codes listed in the docs.
const HINTS = {
  1: 'не передан seller_payme_id (MPL) или обязательное поле',
  4: 'эта опция недоступна для такого типа продажи или способа',
  20: 'неверные данные (в полях не должно быть номера карты)',
  21: 'адрес callback/return/cancel должен быть публичным (не localhost)',
  24: 'неизвестный способ оплаты',
  51: 'язык не поддерживается',
  130: 'сумма выше лимита продавца',
  251: 'продавец (MPL) не найден — проверьте PAYME_SELLER_ID и среду (sandbox/live)',
  252: 'PayMe не принимает валюту EUR: она не включена на аккаунте продавца. Включите EUR в PayMe (или попросите поддержку PayMe), без этого ни одна продажа не пройдёт',
  305: 'возврат возможен только для оплаченной продажи',
  309: 'продажа уже возвращена полностью',
  312: 'несколько платежей (installments) PayMe разрешает только в ILS; в EUR всегда один платёж',
  320: 'валюта EUR не подходит для этого способа оплаты',
  351: 'недопустимое число платежей для этого способа (Bit и Apple Pay — только один платёж)',
  352: 'сумма вне допустимых пределов: по документации от 5,00 до 40 000,00 в любой валюте (1 € не пройдёт)',
  353: 'не указано название товара',
  372: 'неверный период подписки',
  373: 'неверное число итераций подписки (-1 или 1–54)',
  374: 'дата старта подписки раньше сегодняшней',
  375: 'ежемесячная подписка не может стартовать после 28-го числа',
  503: 'сумма возврата больше остатка',
  517: 'сумма возврата больше суммы продажи',
  604: 'токен уже использован или не активен',
  720: 'этот способ оплаты не включён в аккаунте продавца',
  998: 'по этой продаже уже идёт другой запрос, повторите позже',
  20004: 'карта отклонена',
};
export const hintFor = (code) => HINTS[code] || '';

export function makeClient(cfg, mockBase, onCall) {
  const base = cfg.apiBaseOverride || (cfg.mock ? mockBase : cfg.env === 'live' ? 'https://live.payme.io/api/' : 'https://sandbox.payme.io/api/');
  const withBase = (b) => (b.endsWith('/') ? b : `${b}/`);

  async function call(path, body) {
    let res;
    try {
      res = await fetch(withBase(base) + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25000),
      });
    } catch (e) {
      try { onCall?.({ path, request: body, networkError: e.message }); } catch { /* a log hook never breaks a call */ }
      throw e;
    }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { status_code: 1, status_error_details: `HTTP ${res.status}, not JSON` }; }
    data._http = res.status;
    try { onCall?.({ path, request: body, http: res.status, response: data }); } catch { /* a log hook never breaks a call */ }
    return data;
  }
  // PayMe answers declines with HTTP 200 + status_code 1, and many request errors with HTTP 500: branch on status_code only.
  async function ok(path, body) {
    const data = await call(path, body);
    if (data.status_code !== 0) throw new PaymeError(data);
    return data;
  }
  // every request carries a language: 'en' unless the payer picked 'ru' (never Hebrew)
  const seller = (lang = 'en') => ({ seller_payme_id: cfg.sellerId, ...(cfg.clientKey ? { payme_client_key: cfg.clientKey } : {}), language: lang });

  return {
    base,
    generateSale: (fields) => ok('generate-sale', { ...seller(), ...fields }),
    // a decline of a token charge is a normal outcome, so return the raw answer
    chargeToken: (fields) => call('generate-sale', { ...seller(), ...fields }),
    // "initial" sales are excluded by default, so ask for every status explicitly
    getSale: async (paymeSaleId, lang) => {
      const r = await ok('get-sales', {
        ...seller(lang),
        sale_payme_id: paymeSaleId,
        sale_status: ['initial', 'completed', 'failed', 'authorized', 'refunded', 'partial-refund', 'chargeback'],
      });
      return r.items?.[0] || null;
    },
    refund: (paymeSaleId, amount, lang) => ok('refund-sale', { ...seller(lang), payme_sale_id: paymeSaleId, ...(amount ? { sale_refund_amount: amount } : {}) }),
    generateSubscription: (fields) => ok('generate-subscription', { ...seller(), ...fields }),
    getSubscription: async (subId, lang) => {
      const r = await ok('get-subscriptions', { ...seller(lang), sub_payme_id: subId });
      return r.items?.[0] || null;
    },
    cancelSubscription: (subId, lang) => ok('cancel-subscription', { ...seller(lang), sub_payme_id: subId }),
  };
}
