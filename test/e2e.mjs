// End-to-end checks. Needs Microsoft Edge (headless) and playwright-core. Run: node test/e2e.mjs
import { spawn, execFileSync } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as net } from 'node:net';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = join(ROOT, 'shots');
mkdirSync(SHOTS, { recursive: true });
const EDGE = process.env.BROWSER_PATH || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'; // any Chromium-based browser executable
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PAYME_') && !['PUBLIC_BASE_URL', 'PUBLIC_MODE', 'TRUST_PROXY', 'ZIP_DIR', 'HOST', 'PORT'].includes(k)));

const freePort = () => new Promise((ok) => { const s = net(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];

async function start(env) {
  const port = await freePort();
  // PAYME_SKIP_ENV_FILE: the server must never read the real .env (live keys) while it is under test
  const p = spawn('node', ['server.mjs'], { cwd: ROOT, env: { ...CLEAN, PAYME_SKIP_ENV_FILE: '1', PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.logs = '';
  p.stdout.on('data', (d) => { p.logs += d; });
  p.stderr.on('data', (d) => { p.logs += d; });
  children.push(p);
  for (let i = 0; i < 50; i++) { try { await fetch(`http://localhost:${port}/api/config`); return { port, url: `http://localhost:${port}`, proc: p }; } catch { await wait(100); } }
  throw new Error(`server did not start: ${p.logs}`);
}
const step = (s) => console.log(`ok  ${s}`);
const HE = '\u05d4\u05de\u05d8\u05d1\u05e2 \u05d0\u05d9\u05e0\u05d5'; // a Hebrew sentence, written as escapes so no Hebrew sits in this file
const HEBREW = /[\u0590-\u05FF]/;
const jpost = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));

// ---------- A. whole UI against the mock ----------
async function uiRun(browser, name, viewport) {
  const srv = await start({ PAYME_ENV: 'mock' });
  const ctx = await browser.newContext({ viewport, isMobile: viewport.width < 500 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of [45]\d\d/.test(m.text())) errors.push(m.text()); });
  const shot = (n) => page.screenshot({ path: join(SHOTS, `${name}-${n}.png`), fullPage: true });
  await page.goto(srv.url);
  await page.waitForSelector('#banner:not([hidden])');
  assert.match(await page.textContent('#banner'), /Демо/);
  await page.waitForSelector('#card-number input');
  step(`[${name}] banner`);

  const card = { number: '5326105300985846', exp: '12/30', cvv: '658' };
  const payIn = async (frame, c = card) => { await frame.locator('input[name=number]').fill(c.number); await frame.locator('input[name=exp]').fill(c.exp); await frame.locator('input[name=cvv]').fill(c.cvv); await frame.locator('#mock-pay').click(); };
  const chipOf = (title) => page.locator('#log li', { hasText: title }).first().locator('.chip').first();

  // Hosted Fields: the default tab and the shortest form (amount, email, three card fields)
  const visibleNames = (panel) => page.locator(`[data-panel=${panel}]`).locator('input:visible, select:visible, textarea:visible').evaluateAll((els) => els.filter((e) => !e.dataset.mockField && e.type !== 'submit').map((e) => e.name));
  assert.equal(await page.getAttribute('[data-tab=fields]', 'aria-selected'), 'true', 'the embedded form is the first tab and selected on load');
  assert.equal(await page.locator('.tabs [role=tab]').first().getAttribute('data-tab'), 'fields');
  await page.waitForFunction(() => !document.querySelector('#fields-pay').disabled);
  assert.deepEqual(await visibleNames('fields'), ['amount', 'email'], 'only amount and email besides the card fields');
  assert.equal(await page.locator('#fields-form input:visible').count(), 5, 'amount, email and the three card inputs');
  const noForbidden = async (where) => {
    const t = await page.evaluate(() => document.body.innerText);
    assert.ok(!HEBREW.test(t) && !/₪|ILS/.test(t), `${where}: Hebrew, ₪ or ILS visible`);
  };
  await noForbidden('start');
  assert.match(await page.textContent('#fields-pay'), /Оплатить 55,00\s€/, 'the button names the amount');
  assert.equal(await page.isVisible('#debug-list'), false, 'the log is collapsed on this tab');
  assert.deepEqual(await page.evaluate(() => ({ v: window.__mockCreateOptions.buyerPerformValidation, p: window.__mockCreateOptions.tokenIsPermanent, l: window.__mockCreateOptions.language })), { v: true, p: true, l: 'en' }, 'documented defaults');
  const styled = await page.evaluate(() => window.__mockFieldStyles.cardNumber);
  assert.deepEqual(Object.keys(styled).sort(), ['base', 'invalid'], 'only the documented style groups');
  await shot('0-fields-minimal');
  await page.click('#debug-details > summary');
  await page.fill('#fields-form [name=amount]', '55');
  await page.fill('#fields-form [name=email]', 'anna.lee@example.com');
  await page.fill('#card-number input', '5326105300985846');
  await page.fill('#card-expiry input', '12/30');
  await page.fill('#card-cvv input', '658');
  await shot('9-hosted-fields-filled');
  await page.click('#fields-pay');
  await page.waitForFunction(() => /Оплачено/.test(document.querySelector('#fields-msg')?.textContent || ''), null, { timeout: 15000 });
  const sent = await page.evaluate(() => window.__mockTokenize);
  assert.deepEqual(Object.keys(sent).sort(), ['payerEmail', 'payerFirstName', 'payerLastName', 'payerPhone', 'total'], 'saleData holds only documented keys');
  assert.equal(sent.payerFirstName, 'Anna'); assert.equal(sent.payerLastName, 'Lee'); assert.equal(sent.payerPhone, '0500000000'); assert.equal(sent.payerEmail, 'anna.lee@example.com');
  assert.deepEqual(sent.total.amount, { currency: 'EUR', value: '55.00' });
  assert.match(await page.textContent('#log li:first-child'), /55,00\s€/);
  await shot('10-hosted-fields-paid');
  await page.waitForFunction(() => !document.querySelector('#fields-pay').disabled);
  assert.match(await page.textContent('#fields-note'), /введите карту заново/, 'the payer is told the card fields were cleared');
  assert.equal(await page.inputValue('#card-number input'), '', 'fresh fields after a successful attempt');
  await page.fill('#fields-form [name=email]', 'x@example.com'); // no two words in the local part: the fallback name
  await page.fill('#card-number input', '4000000000000002');
  await page.fill('#card-expiry input', '12/30');
  await page.fill('#card-cvv input', '123');
  await page.click('#fields-pay');
  await page.waitForFunction(() => /Отказ/.test(document.querySelector('#fields-msg')?.textContent || ''), null, { timeout: 15000 });
  const sent2 = await page.evaluate(() => window.__mockTokenize);
  assert.equal(`${sent2.payerFirstName} ${sent2.payerLastName}`, 'Donor Online');
  await page.waitForFunction(() => !document.querySelector('#fields-pay').disabled);

  // a tokenize() failure shaped like PayMe's: the cause is named, the whole error object is in the log, the fields are remounted and the next try works
  const fillCard = async (n, c = '12/30', v = '123') => { await page.fill('#card-number input', n); await page.fill('#card-expiry input', c); await page.fill('#card-cvv input', v); };
  await fillCard('1111222233334444');
  await page.click('#fields-pay');
  await page.waitForFunction(() => /ERR-355/.test(document.querySelector('#fields-msg')?.textContent || ''), null, { timeout: 15000 });
  assert.match(await page.textContent('#fields-msg'), /номер карты/);
  await page.waitForFunction(() => !document.querySelector('#fields-pay').disabled);
  assert.equal(await page.inputValue('#card-number input'), '', 'fresh fields after a FAILED attempt: a failed tokenize also ends the session');
  await page.waitForFunction(() => /tokenize: ошибка \(весь объект\)/.test(document.querySelector('#debug-list')?.textContent || ''));
  let logText = await page.textContent('#debug-list');
  for (const k of ['ERR-355', 'statusCode', 'commStatus', 'payload', 'tokenize-error']) assert.ok(logText.includes(k), `the logged error object holds ${k}`);
  for (const k of ['Поля убраны (teardown)', 'Поля смонтированы']) assert.ok(logText.includes(k), k);
  await fillCard('5326105300985846', '12/30', '658');
  await page.click('#fields-pay');
  await page.waitForFunction(() => /Оплачено/.test(document.querySelector('#fields-msg')?.textContent || ''), null, { timeout: 15000 });
  await page.waitForFunction(() => !document.querySelector('#fields-pay').disabled);
  // the generic failure seen on the live account (an Amex): named as unexplained, with hypotheses marked as not documented
  await fillCard('371449635398431', '12/30', '1234');
  await page.click('#fields-pay');
  await page.waitForFunction(() => /remote api/.test(document.querySelector('#fields-msg')?.textContent || ''), null, { timeout: 15000 });
  assert.match(await page.textContent('#fields-msg'), /Не подтверждено документацией/);
  await page.waitForFunction(() => !document.querySelector('#fields-pay').disabled);
  // an amount PayMe refuses is stopped before tokenize() so no session is spent
  const tokenizeStarts = () => page.evaluate(() => document.querySelector('#debug-list').textContent.split('tokenize: старт').length - 1);
  const before = await tokenizeStarts();
  await page.fill('#fields-form [name=amount]', '1');
  await fillCard('5326105300985846', '12/30', '658');
  await page.click('#fields-pay');
  await page.waitForFunction(() => /5,00/.test(document.querySelector('#fields-msg')?.textContent || ''));
  assert.equal(await tokenizeStarts(), before, 'no tokenize attempt for 1 EUR');
  await page.fill('#fields-form [name=amount]', '55');
  // the same Hosted Fields instance refuses a second tokenize() (observed live: «Session already completed»); a new one works
  const twice = await page.evaluate(async () => {
    const box = document.createElement('div'); box.innerHTML = '<div id="t1"></div><div id="t2"></div><div id="t3"></div>'; document.body.append(box);
    const inst = await PayMe.create('k', { testMode: true }); const hfs = inst.hostedFields();
    await Promise.all([hfs.create(PayMe.fields.NUMBER).mount('#t1'), hfs.create(PayMe.fields.EXPIRATION).mount('#t2'), hfs.create(PayMe.fields.CVC).mount('#t3')]);
    const val = (sel, v) => { box.querySelector(`${sel} input`).value = v; };
    val('#t1', '5326105300985846'); val('#t2', '12/30'); val('#t3', '658');
    const sd = { payerFirstName: 'A', payerLastName: 'B', payerEmail: 'a@example.com', payerPhone: '0500000000', total: { label: 'x', amount: { currency: 'EUR', value: '10.00' } } };
    const first = await inst.tokenize(sd).then((t) => t.type, (e) => e.message);
    const second = await inst.tokenize(sd).then((t) => t.type, (e) => e.message);
    box.remove();
    return { first, second };
  });
  assert.deepEqual(twice, { first: 'tokenize-success', second: 'Session already completed' });
  // the log's switches re-create the fields with the chosen options
  await page.click('#debug-more > summary');
  await page.uncheck('#opt-validate');
  await page.waitForFunction(() => window.__mockCreateOptions.buyerPerformValidation === false);
  await page.check('#opt-validate');
  await page.waitForFunction(() => window.__mockCreateOptions.buyerPerformValidation === true && !document.querySelector('#fields-pay').disabled);
  // log content: both sides, masked, no card data
  await page.waitForFunction(() => /PayMe generate-sale/.test(document.querySelector('#debug-list')?.textContent || ''));
  logText = await page.textContent('#debug-list');
  assert.ok(logText.includes('a***@example.com') && !logText.includes('anna.lee@'), 'emails are masked in the log');
  assert.ok(!/\d{13,}/.test(logText), 'no card-length number in the log');
  assert.ok(logText.includes('Сервер') && logText.includes('Браузер'));
  const copied = await page.evaluate(() => document.querySelector('#debug-copy') !== null);
  assert.ok(copied);
  await noForbidden('after fields');
  step(`[${name}] hosted fields (default tab): minimal form, hidden payer values, EUR total, paid, then a decline`);

  // Donation, card, in iframe
  await page.click('[data-tab=donation]');
  assert.deepEqual(await visibleNames('donation'), ['amount', 'email']);
  await shot('1-donation-empty');
  await page.fill('[data-panel=donation] [name=amount]', '55');
  await page.fill('[data-panel=donation] [name=email]', 'donor@example.com');
  await page.click('[data-panel=donation] button.primary');
  const frame = page.frameLocator('#pane-frame');
  await frame.locator('#mock-pay').waitFor();
  assert.equal(await frame.locator('input[name=email]').inputValue(), 'donor@example.com', 'PayMe page prefilled with the email');
  assert.equal(await frame.locator('input[name=first_name]').inputValue(), 'Donor');
  assert.equal(await frame.locator('input[name=last_name]').inputValue(), 'Online');
  await shot('2-donation-page-in-iframe');
  await payIn(frame);
  await page.waitForFunction(() => document.querySelector('#pane-status')?.textContent === 'Оплачено', null, { timeout: 15000 });
  assert.match(await page.textContent('#log li:first-child'), /55,00/);
  await page.waitForFunction(() => /sale-complete/.test(document.querySelector('#log li')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
  await page.click('#log-refresh');
  await page.waitForFunction(() => /Callback: .*sale-complete/.test(document.querySelector('#log li')?.textContent || ''), null, { timeout: 10000 });
  await shot('3-donation-paid');
  step(`[${name}] donation by card in iframe: paid, callback seen`);

  // Donation, multi -> Bit chosen by the buyer
  await page.click('[data-panel=donation] summary');
  await page.selectOption('[data-panel=donation] [name=method]', 'multi');
  await page.fill('[data-panel=donation] [name=amount]', '20');
  await page.click('[data-panel=donation] button.primary');
  await frame.locator('input[value=bit]').waitFor();
  await frame.locator('input[value=bit]').check();
  await frame.locator('#mock-pay').click();
  await page.waitForFunction(() => document.querySelector('#pane-status')?.textContent === 'Оплачено', null, { timeout: 15000 });
  assert.match(await page.textContent('#log li:first-child'), /Bit|выбор покупателя/);
  step(`[${name}] donation via multi/Bit`);

  // Purchase: decline then success, installments, refund
  await page.click('[data-tab=purchase]');
  assert.deepEqual(await visibleNames('purchase'), ['productId', 'qty', 'email']);
  await page.selectOption('#product', 'tee');
  await page.fill('[data-panel=purchase] [name=qty]', '2');
  assert.match(await page.textContent('#purchase-total'), /50,00\s€/);
  await page.click('[data-panel=purchase] button.primary');
  await frame.locator('#mock-pay').waitFor();
  await payIn(frame, { number: '4000000000000002', exp: '12/30', cvv: '123' });
  await frame.locator('#mock-error').waitFor();
  await page.waitForFunction(() => document.querySelector('#pane-status')?.textContent === 'Отказ', null, { timeout: 15000 });
  await shot('4-purchase-declined');
  await payIn(frame);
  await page.waitForFunction(() => document.querySelector('#pane-status')?.textContent === 'Оплачено', null, { timeout: 15000 });
  assert.match(await page.textContent('#log li:first-child'), /50,00\s€/);
  assert.doesNotMatch(await page.textContent('#log li:first-child'), /платежа/, 'EUR sales are never split into installments (PayMe error 312)');
  step(`[${name}] purchase: decline, retry, paid (50,00 €, one payment)`);

  await page.locator('#log li:first-child [data-act=refund]').click();
  await page.fill('#refund-amount', '10');
  await page.click('#refund-go');
  await page.waitForFunction(() => /Частичный возврат/.test(document.querySelector('#log li')?.textContent || ''), null, { timeout: 10000 });
  assert.match(await page.textContent('#log li:first-child'), /Возвращено: 10,00/);
  await shot('5-partial-refund');
  await page.locator('#log li:first-child [data-act=refund]').click();
  await page.fill('#refund-amount', '2'); // below the 5.00 minimum: PayMe-style refusal is shown in the dialog
  await page.click('#refund-go');
  await page.waitForFunction(() => document.querySelector('#refund-err')?.textContent.length > 0);
  await page.fill('#refund-amount', '');
  await page.click('#refund-go');
  await page.waitForFunction(() => document.querySelector('#log li .chip')?.textContent === 'Возвращено', null, { timeout: 10000 });
  step(`[${name}] refund: partial 10.00, below-minimum refused, full remainder`);

  // Invoice link
  await page.click('[data-tab=invoice]');
  assert.deepEqual(await visibleNames('invoice'), ['amount', 'purpose', 'email']);
  await page.fill('[data-panel=invoice] [name=amount]', '250');
  await page.fill('[data-panel=invoice] [name=purpose]', 'Invoice for a workshop');
  await page.click('[data-panel=invoice] button.primary');
  await page.waitForSelector('#invoice-link');
  const link = await page.inputValue('#invoice-link');
  assert.match(link, /\/mock\/sale\//);
  await shot('6-invoice-link');
  const buyer = await ctx.newPage();
  await buyer.goto(link);
  await payIn(buyer);
  await buyer.locator('#result').waitFor();
  assert.match(await buyer.textContent('#result'), /Оплата прошла/);
  await buyer.close();
  await page.waitForFunction(() => /Статус: Оплачено/.test(document.querySelector('#invoice-status')?.textContent || ''), null, { timeout: 15000 });
  step(`[${name}] invoice link paid by a second visitor; return page re-checked status`);

  // Subscription
  await page.click('[data-tab=subscription]');
  assert.deepEqual(await visibleNames('subscription'), ['amount', 'email']);
  await page.click('[data-panel=subscription] summary');
  await page.fill('[data-panel=subscription] [name=iterations]', '12');
  await page.click('[data-panel=subscription] button.primary');
  await frame.locator('#mock-pay').waitFor();
  await payIn(frame);
  await page.waitForFunction(() => document.querySelector('#pane-status')?.textContent === 'Активна', null, { timeout: 15000 });
  await shot('7-subscription-active');
  await page.locator('#log li:first-child [data-act=cancel]').click();
  await page.waitForFunction(() => document.querySelector('#log li .chip')?.textContent === 'Отменена', null, { timeout: 10000 });
  step(`[${name}] subscription: activated then cancelled`);

  // Hosted payment page: iframe + redirect
  await page.click('[data-tab=page]');
  assert.deepEqual(await visibleNames('page'), ['amount', 'email', 'presentation']);
  await page.fill('[data-panel=page] [name=amount]', '100');
  await page.selectOption('[data-panel=page] [name=presentation]', 'iframe');
  await page.click('[data-panel=page] button.primary');
  await frame.locator('#mock-pay').waitFor();
  await payIn(frame);
  await page.waitForFunction(() => document.querySelector('#pane-status')?.textContent === 'Оплачено', null, { timeout: 15000 });
  await page.selectOption('[data-panel=page] [name=presentation]', 'redirect');
  await page.click('[data-panel=page] button.primary');
  await page.waitForURL(/\/mock\/sale\//);
  await payIn(page);
  await page.waitForURL(/\/return\?/);
  assert.match(await page.textContent('#result'), /Оплата прошла/);
  await shot('8-redirect-return-page');
  await page.click('text=Назад в демо');
  await page.waitForSelector('#log li');
  assert.match(await page.textContent('#log'), /Страница PayMe/);
  step(`[${name}] hosted page: iframe and redirect with return page`);

  await page.click('#log-refresh');
  await wait(500);
  await page.click('[data-tab=donation]');
  await shot('11-final-log');
  await noForbidden('end of run');
  assert.ok((await page.textContent('#log')).includes('€'));
  assert.deepEqual(errors, [], `browser errors: ${errors.join(' | ')}`);
  await ctx.close();
  srv.proc.kill();
}

// ---------- B. callback signature (partner keys) ----------
async function signatureRun() {
  const srv = await start({ PAYME_ENV: 'mock', PAYME_CLIENT_KEY: 'testkey', PAYME_CLIENT_PASSWORD: 'testpass' });
  const { body: { sale } } = await jpost(`${srv.url}/api/sale`, { kind: 'donation', amount: '30', method: 'credit-card' });
  // a signed callback from the mock after payment
  const pay = await fetch(`${srv.url}/mock/sale/${sale.paymeSaleId}/pay`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'method=credit-card&number=5326105300985846&exp=12/30&cvv=658', redirect: 'manual' });
  assert.equal(pay.status, 302);
  await wait(600);
  let list = (await (await fetch(`${srv.url}/api/sales`)).json()).sales;
  assert.equal(list[0].events[0].signature, true, 'signed callback must verify');
  assert.equal(list[0].status, 'completed');
  // a forged callback is recorded but never acted on
  const { body: { sale: s2 } } = await jpost(`${srv.url}/api/sale`, { kind: 'donation', amount: '30', method: 'credit-card' });
  await fetch(`${srv.url}/callback`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ notify_type: 'sale-complete', payme_sale_id: s2.paymeSaleId, payme_transaction_id: 'TRAN-FAKE', payme_signature: 'deadbeef', sale_status: 'completed' }) });
  await wait(300);
  list = (await (await fetch(`${srv.url}/api/sales`)).json()).sales;
  const forged = list.find((s) => s.id === s2.id);
  assert.equal(forged.events[0].signature, false);
  assert.equal(forged.status, 'initial', 'forged callback must not change the status');
  step('callback signature: valid accepted, forged ignored, status only from get-sales');
  srv.proc.kill();
}

// ---------- C. no keys in sandbox mode ----------
async function missingKeysRun(browser) {
  // sandbox with no keys; the API base is a dead port so that a leaked key could never reach PayMe from this test
  const srv = await start({ PAYME_ENV: 'sandbox', PAYME_API_BASE: 'http://127.0.0.1:1/api/' });
  const r = await jpost(`${srv.url}/api/sale`, { kind: 'donation', amount: '30' });
  assert.equal(r.status, 503, `no keys must answer 503, got ${r.status}`);
  assert.deepEqual(r.body.missing, ['PAYME_SELLER_ID']);
  for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
    const ctx = await browser.newContext({ viewport });
    const page = await ctx.newPage();
    await page.goto(srv.url);
    await page.waitForSelector('#missing .warn');
    assert.match(await page.textContent('#banner'), /песочница PayMe/);
    await page.screenshot({ path: join(SHOTS, `${name}-12-sandbox-keys-missing.png`), fullPage: true });
    await page.waitForFunction(() => /PAYME_SELLER_ID/.test(document.querySelector('#fields-missing')?.textContent || ''));
    await page.click('[data-tab=donation]');
    await page.click('[data-panel=donation] button.primary');
    await page.waitForFunction(() => /PAYME_SELLER_ID/.test(document.querySelector('[data-panel=donation] .msg')?.textContent || ''));
    await ctx.close();
  }
  step('sandbox without keys: banner, .env hint, API answers 503 with the missing names');
  srv.proc.kill();
}

// ---------- D. real-mode request bodies against a stub that records them ----------
async function bodiesRun() {
  const seen = [];
  const stub = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const b = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const path = req.url.replace('/api/', '');
    seen.push({ path, b });
    const heFail = String(b.sale_payme_id).startsWith('SALE-HE');
    const out = {
      'generate-sale': b.product_name === 'refuse-he' ? { status_code: 1, status_error_code: 252, status_error_details: HE, status_additional_info: HE }
        : b.product_name === 'refuse-en' ? { status_code: 1, status_error_code: 252, status_error_details: 'Currency not enabled' }
        : b.buyer_key === 'DECLINE-HE' ? { status_code: 1, payme_sale_id: 'SALE-HE2', status_error_code: 20004, status_error_details: HE }
        : { status_code: 0, sale_url: 'https://sandbox.payme.io/sale/generate/SALE-X', payme_sale_id: b.product_name === 'he-fail' ? 'SALE-HE' : 'SALE-X', payme_sale_code: 1, price: b.sale_price, transaction_id: b.transaction_id, currency: b.currency, sale_payment_method: b.sale_payment_method },
      'get-sales': { status_code: 0, items_count: 1, items: [{ sale_payme_id: b.sale_payme_id, sale_status: heFail ? 'failed' : 'completed', ...(heFail ? { sale_error_code: 20004, sale_error_text: HE } : {}), sale_price: 8000, sale_payment_method: 'credit-card', sale_buyer_details: { buyer_card_mask: '532610******5846' } }] },
      'refund-sale': { status_code: 0, sale_status: 'partial-refund', sale_refund_buffer: 7000, payme_transaction_total: 1000 },
      'generate-subscription': { status_code: 0, sub_url: 'https://sandbox.payme.io/subscription/generate/SUB-X', sub_payme_id: 'SUB-X', sub_status: 1 },
      'cancel-subscription': { status_code: 0, sub_status: 5 }, 'get-subscriptions': { status_code: 0, items: [{ sub_payme_id: 'SUB-X', sub_status: 5, sub_paid: false, sub_error_text: HE }] },
    }[path] || { status_code: 1, status_error_code: 404 };
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
  });
  const sp = await freePort();
  await new Promise((ok) => stub.listen(sp, '127.0.0.1', ok));
  const stubEnv = { PAYME_ENV: 'sandbox', PAYME_SELLER_ID: 'MPLTEST-0000', PAYME_API_BASE: `http://127.0.0.1:${sp}/api/` };
  const last = (p) => seen.filter((s) => s.path === p).at(-1).b;
  const keys = (o) => Object.keys(o).sort();

  // local run: PayMe refuses localhost URLs (error 21), so none may be sent
  let srv = await start(stubEnv);
  let r = await jpost(`${srv.url}/api/sale`, { kind: 'purchase', productId: 'tee', qty: 2, installments: 3, method: 'credit-card', name: 'A B', email: 'a@example.com', language: 'ru' });
  let b = last('generate-sale');
  assert.equal(b.seller_payme_id, 'MPLTEST-0000');
  assert.equal(b.sale_price, 5000); assert.equal(b.currency, 'EUR'); assert.equal(b.installments, 1, 'installments are ILS-only at PayMe (312), so EUR sales always send 1'); assert.equal(b.sale_type, 'sale'); assert.equal(b.sale_payment_method, 'credit-card'); assert.equal(b.language, 'ru');
  assert.deepEqual(b.items, [{ name: 'T-shirt', quantity: 2, unit_price: 2500, total: 5000 }]);
  assert.equal(b.sale_name, 'A B'); assert.equal(b.sale_email, 'a@example.com');
  assert.ok(!('sale_mobile' in b), 'a placeholder phone is never sent to PayMe');
  const pu = new URL(r.body.sale.saleUrl);
  assert.equal(pu.searchParams.get('first_name'), 'A'); assert.equal(pu.searchParams.get('last_name'), 'B'); assert.equal(pu.searchParams.get('email'), 'a@example.com'); assert.ok(!pu.searchParams.has('phone'));
  const purchaseId = r.body.sale.id;
  await fetch(`${srv.url}/api/sale/${purchaseId}`);
  assert.equal(last('get-sales').language, 'ru', 'get-sales follows the language the payer picked');
  assert.ok(!('sale_callback_url' in b) && !('sale_return_url' in b) && !('cancel_url' in b), 'no localhost URLs may be sent');
  assert.match(b.transaction_id, /^demo-purchase-/); assert.ok(b.transaction_id.length <= 50);
  assert.ok(Number.isInteger(b.sale_price));
  r = await jpost(`${srv.url}/api/sale`, { kind: 'donation', amount: '55,5', method: 'bit', installments: 6, email: 'anna.lee@example.com' });
  b = last('generate-sale'); assert.equal(b.sale_name, 'Anna Lee', 'name derived from the email'); assert.equal(b.language, 'en', 'English unless the payer picked ru');
  assert.equal(new URL(r.body.sale.saleUrl).searchParams.get('last_name'), 'Lee');
  assert.equal(b.sale_price, 5550); assert.equal(b.installments, 1, 'Bit allows one payment only'); assert.equal(b.sale_payment_method, 'bit');
  r = await jpost(`${srv.url}/api/sale`, { kind: 'invoice', amount: '250', purpose: 'Invoice', method: 'multi', expiryHours: 2, email: 'x@example.com', notify: true });
  b = last('generate-sale'); assert.ok(!('sale_mobile' in b), 'an invoice that PayMe sends must never carry a placeholder phone'); assert.equal(b.sale_expiry_seconds, 7200); assert.equal(b.sale_send_notification, true); assert.equal(b.sale_payment_method, 'multi');
  const id = r.body.sale.id;
  const got = await (await fetch(`${srv.url}/api/sale/${id}`)).json();
  b = last('get-sales'); assert.equal(b.sale_payme_id, 'SALE-X'); assert.ok(b.sale_status.includes('initial'), 'initial sales must be requested explicitly'); assert.equal(b.seller_payme_id, 'MPLTEST-0000');
  assert.equal(got.sale.status, 'completed');
  r = await jpost(`${srv.url}/api/refund/${id}`, { amount: '10' });
  b = last('refund-sale'); assert.equal(b.payme_sale_id, 'SALE-X'); assert.equal(b.sale_refund_amount, 1000); assert.equal(b.language, 'en');
  await jpost(`${srv.url}/api/refund/${id}`, {});
  b = last('refund-sale'); assert.ok(!('sale_refund_amount' in b), 'empty amount means refund everything left');
  r = await jpost(`${srv.url}/api/subscription`, { amount: '30', interval: '3', iterations: '12', email: 'e@example.com' });
  b = last('generate-subscription');
  for (const k of ['sub_price', 'sub_currency', 'sub_description', 'sub_iteration_type', 'sub_iterations', 'subscription_id', 'seller_payme_id']) assert.ok(k in b, `generate-subscription needs ${k}`);
  assert.equal(b.sub_currency, 'EUR'); assert.equal(b.language, 'en');
  const subId = r.body.sale.id;
  const subGot = await (await fetch(`${srv.url}/api/sale/${subId}`)).json();
  assert.equal(last('get-subscriptions').language, 'en'); assert.equal(subGot.sale.error, '', 'Hebrew sub_error_text must not be kept');
  await jpost(`${srv.url}/api/subscription/${subId}/cancel`, {});
  assert.equal(last('cancel-subscription').language, 'en');
  assert.equal(b.sub_price, 3000); assert.equal(b.sub_iteration_type, 3); assert.equal(b.sub_iterations, 12); assert.equal(b.sub_email_address, 'e@example.com');
  r = await jpost(`${srv.url}/api/charge-token`, { token: 'BUYER-TOKEN', amount: '55', description: 'Fields' });
  b = last('generate-sale'); assert.equal(b.buyer_key, 'BUYER-TOKEN'); assert.equal(b.sale_price, 5500); assert.ok(!('sale_payment_method' in b));
  assert.equal(b.currency, 'EUR'); assert.equal(b.language, 'en'); assert.ok(!('sale_mobile' in b));
  // Hebrew from PayMe never reaches the payer: details, extra info, journal error text
  r = await jpost(`${srv.url}/api/sale`, { kind: 'invoice', amount: '10', purpose: 'refuse-he' });
  assert.equal(r.status, 422); assert.equal(r.body.code, 252); assert.equal(r.body.error, 'Ошибка PayMe 252'); assert.ok(!HEBREW.test(JSON.stringify(r.body)), 'no Hebrew in the API answer');
  assert.match(r.body.hint, /EUR/, 'the refusal of the currency says EUR');
  r = await jpost(`${srv.url}/api/sale`, { kind: 'invoice', amount: '10', purpose: 'refuse-en' });
  assert.equal(r.body.error, 'Currency not enabled'); assert.match(r.body.hint, /EUR/);
  r = await jpost(`${srv.url}/api/sale`, { kind: 'invoice', amount: '10', purpose: 'he-fail' });
  const heGot = await (await fetch(`${srv.url}/api/sale/${r.body.sale.id}`)).json();
  assert.equal(heGot.sale.status, 'failed'); assert.equal(heGot.sale.error, 'Ошибка PayMe 20004');
  r = await jpost(`${srv.url}/api/charge-token`, { token: 'DECLINE-HE', amount: '55' });
  assert.equal(r.body.sale.error, 'Ошибка PayMe 20004'); assert.ok(!HEBREW.test(JSON.stringify(r.body)));
  assert.ok(seen.every((x) => ['en', 'ru'].includes(x.b.language)), `every request carries language en or ru: ${seen.filter((x) => !['en', 'ru'].includes(x.b.language)).map((x) => x.path)}`);
  const hfCfg = await (await fetch(`${srv.url}/api/config`)).json();
  assert.deepEqual(hfCfg.hostedFieldsMissing, ['PAYME_PUBLIC_KEY']);
  assert.equal((await jpost(`${srv.url}/api/charge-token`, { token: 'T', amount: '55' }).then(r => r.status)), 200, 'charge-token needs no public key on the server');
  // the debug log: PayMe calls are recorded with secrets masked, Hebrew hidden, newest first, a ring of 200, and the browser can post into it
  let dl = (await (await fetch(`${srv.url}/api/debug-log`)).json()).entries;
  const dtext = JSON.stringify(dl);
  assert.ok(dl[0].at >= dl.at(-1).at, 'newest first');
  assert.ok(dtext.includes('generate-sale') && dtext.includes('status_error_code'), 'calls are logged with the PayMe error code');
  assert.ok(!dtext.includes('MPLTEST-0000') && dtext.includes('MPLT'), 'the seller id is masked');
  assert.ok(!dtext.includes('BUYER-TOKEN') && dtext.includes('BUYER-'), 'buyer_key is masked to six characters');
  assert.ok(!dtext.includes('a@example.com') && dtext.includes('a***@example.com'), 'emails are masked');
  assert.ok(!HEBREW.test(dtext) && dtext.includes('текст на иврите скрыт'), 'Hebrew details never enter the log');
  await jpost(`${srv.url}/api/debug-log`, { title: 'из браузера', detail: 'карта 5326105300985846 и שלום' });
  dl = (await (await fetch(`${srv.url}/api/debug-log`)).json()).entries;
  assert.equal(dl[0].src, 'browser'); assert.ok(!/\d{13}/.test(dl[0].detail) && !HEBREW.test(dl[0].detail), 'card-like numbers and Hebrew are scrubbed from browser entries');
  for (let i = 0; i < 230; i++) await jpost(`${srv.url}/api/debug-log`, { title: `n${i}` });
  dl = (await (await fetch(`${srv.url}/api/debug-log`)).json()).entries;
  assert.equal(dl.length, 200); assert.equal(dl[0].title, 'n229');
  step('real-mode bodies (stub): generate-sale, items, installments rule, expiry, get-sales, refund (full/partial), subscription, buyer_key');
  srv.proc.kill();

  // public run behind a tunnel address: URLs are sent, control API is closed on the public host
  const pub = 'https://demo.example.test';
  srv = await start({ ...stubEnv, PUBLIC_BASE_URL: pub });
  await jpost(`${srv.url}/api/sale`, { kind: 'donation', amount: '30', method: 'credit-card' });
  b = last('generate-sale');
  assert.equal(b.sale_callback_url, `${pub}/callback`);
  assert.match(b.sale_return_url, new RegExp(`^${pub}/return\\?ref=demo-donation-`));
  assert.match(b.cancel_url, /cancelled=1$/);
  // fetch() cannot override the Host header, so use node:http to look like a request that came through the tunnel
  const withHost = (host, path, method = 'GET') => new Promise((ok, no) => {
    const r = httpRequest({ host: '127.0.0.1', port: srv.port, path, method, headers: { host } }, (res) => { res.resume(); ok(res.statusCode); });
    r.on('error', no); r.end();
  });
  assert.equal(await withHost('demo.example.test', '/api/sales'), 404);
  assert.equal(await withHost('demo.example.test', '/api/refund/x', 'POST'), 404);
  assert.equal(await withHost('demo.example.test', '/'), 404);
  assert.equal(await withHost('demo.example.test', '/callback', 'POST'), 200);
  assert.equal(await withHost('evil.test', '/api/sales'), 403);
  step('PUBLIC_BASE_URL: callback/return/cancel sent; through the tunnel only /callback and /return answer');
  srv.proc.kill();

  // public mode: nothing may make PayMe contact a stranger, and ids are long random strings
  srv = await start({ ...stubEnv, PUBLIC_MODE: '1' });
  r = await jpost(`${srv.url}/api/sale`, { kind: 'invoice', amount: '25', purpose: 'Invoice', method: 'multi', email: 'someone@example.com', mobile: '0501234567', notify: true });
  b = last('generate-sale');
  assert.ok(!('sale_send_notification' in b), 'public mode: PayMe never emails a typed address');
  assert.ok(!('sale_mobile' in b) && !new URL(r.body.sale.saleUrl).searchParams.has('phone'), 'public mode: a typed phone number is dropped');
  assert.match(b.transaction_id, /^demo-invoice-[0-9a-f]{24}$/);
  step('public mode: no notification, no phone, 96-bit sale ids');
  srv.proc.kill();
  stub.close();
}

// ---------- E. public mode (PUBLIC_MODE=1): closed routes, safe status, limits, headers, zip, UI ----------
async function publicRun(browser) {
  const zipDir = mkdtempSync(join(tmpdir(), 'payme-zip-'));
  const haveZip = existsSync(join(ROOT, '.git'));
  if (haveZip) execFileSync('bash', [join(ROOT, 'scripts/make-zip.sh'), zipDir], { stdio: 'pipe' });
  else console.log('skip  zip checks: no .git here (the archive is made from the repository HEAD)');
  const srv = await start({ PAYME_ENV: 'mock', PUBLIC_MODE: '1', TRUST_PROXY: '1', ZIP_DIR: zipDir });
  const call = (method, path, ip, body, extra = {}) => fetch(`${srv.url}${path}`, { method, headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...extra }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const cfgNow = await (await call('GET', '/api/config', '198.51.100.1')).json();
  assert.equal(cfgNow.publicMode, true);

  // a real sale with buyer data, then the closed routes against its real id
  const mk = await (await call('POST', '/api/sale', '198.51.100.2', { kind: 'donation', amount: '30', method: 'credit-card', email: 'buyer.person@example.com', name: 'Buyer Person', mobile: '0501234567' })).json();
  const id = mk.sale.id;
  assert.match(id, /^demo-donation-[0-9a-f]{24}$/);
  for (const [m, path] of [['GET', '/api/sales'], ['GET', '/api/sales?refresh=1'], ['GET', '/api/debug-log'], ['POST', '/api/debug-log'], ['POST', '/api/refund/x'], ['POST', `/api/refund/${id}`], ['POST', `/api/subscription/${id}/cancel`], ['POST', '/api/subscription/x/cancel']]) {
    const r = await call(m, path, '198.51.100.3', m === 'POST' ? {} : undefined);
    assert.equal(r.status, 404, `${m} ${path} must answer 404 in public mode`);
  }
  await fetch(`${srv.url}/mock/sale/${mk.sale.paymeSaleId}/pay`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'method=credit-card&number=5326105300985846&exp=12/30&cvv=658', redirect: 'manual' });
  await wait(600);
  const st = await call('GET', `/api/sale/${id}`, '198.51.100.4');
  assert.equal(st.status, 200);
  const stBody = await st.json();
  assert.equal(stBody.sale.status, 'completed');
  assert.ok(stBody.sale.card, 'the masked card is in the status');
  const allowed = ['id', 'kind', 'title', 'amount', 'currency', 'status', 'card', 'error', 'isSub', 'mode', 'iterations', 'createdAt', 'checkedAt'];
  assert.deepEqual(Object.keys(stBody.sale).filter((k) => !allowed.includes(k)), [], 'the status route holds only allow-listed fields');
  const stText = JSON.stringify(stBody);
  for (const x of ['buyer.person', 'Buyer', 'Person', '0501234567', 'buyer_key', 'saleUrl', 'sale_email', 'paymeSaleId', 'first_name']) assert.ok(!stText.includes(x), `the status route leaks ${x}`);
  assert.equal((await call('GET', '/api/sale/demo-donation-000000000000000000000000', '198.51.100.4')).status, 404);
  assert.equal((await call('GET', `/api/sale/${id}?refresh=0`, '198.51.100.4')).status, 200);

  // per-address limits: the 11th creating request in ten minutes is refused, a neighbour is not, a faked first X-Forwarded-For entry changes nothing
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/api/sale', '198.51.100.10', { kind: 'nope' })).status, 400);
  const limited = await call('POST', '/api/sale', '198.51.100.10', { kind: 'nope' });
  assert.equal(limited.status, 429); assert.ok(limited.headers.get('retry-after'));
  assert.equal((await call('POST', '/api/charge-token', '198.51.100.10', { token: 'x', amount: '30' })).status, 429, 'one budget for sale, subscription and charge');
  assert.equal((await call('POST', '/api/sale', '1.2.3.4, 198.51.100.10', { kind: 'nope' })).status, 429, 'only the last X-Forwarded-For entry counts');
  assert.equal((await call('POST', '/api/sale', '198.51.100.11', { kind: 'nope' })).status, 400, 'another address is not affected');
  // body size
  assert.equal((await call('POST', '/api/sale', '198.51.100.12', JSON.stringify({ kind: 'donation', pad: 'x'.repeat(30_000) }))).status, 413);
  // headers
  const home = await call('GET', '/', '198.51.100.13');
  const csp = home.headers.get('content-security-policy');
  assert.ok(csp.includes("script-src 'self' https://cdn.payme.io") && csp.includes("frame-src 'self' https://hf.payme.io") && csp.includes("frame-ancestors 'self'"));
  const homeHtml = await home.text();
  for (const x of ['refund-dlg', 'debug-card', 'debug-list', 'Вернуть', 'notify', 'public:off']) assert.ok(!homeHtml.includes(x), `the public page itself holds no ${x}`);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff'); assert.equal(home.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.ok((await call('GET', '/api/config', '198.51.100.13')).headers.get('x-content-type-options') === 'nosniff');
  const hostCode = (host) => new Promise((ok, no) => { const q = httpRequest({ host: '127.0.0.1', port: srv.port, path: '/', headers: { host } }, (res) => { res.resume(); ok(res.statusCode); }); q.on('error', no); q.end(); });
  assert.equal(await hostCode('evil.test'), 403);
  step('public mode API: refund, cancel, debug log and listing answer 404; the status route holds only safe fields; limits, 413, headers');

  // the zip
  if (haveZip) {
    assert.ok(cfgNow.download && cfgNow.download.url === '/download/payme-demo.zip' && /^[0-9a-f]{7,40}$/.test(cfgNow.download.sha));
    const z = await call('GET', '/download/payme-demo.zip', '198.51.100.14');
    assert.equal(z.status, 200);
    assert.equal(z.headers.get('content-type'), 'application/zip');
    assert.match(z.headers.get('content-disposition'), /^attachment; filename="payme-demo\.zip"$/);
    const buf = Buffer.from(await z.arrayBuffer());
    assert.equal(buf.length, cfgNow.download.size, 'the size shown on the page is the size served');
    const zf = join(zipDir, 'got.zip'); writeFileSync(zf, buf);
    const names = execFileSync('unzip', ['-Z1', zf]).toString().split('\n').filter(Boolean);
    assert.ok(names.includes('payme-embedded-demo/server.mjs') && names.includes('payme-embedded-demo/.env.example') && names.includes('payme-embedded-demo/README.md'));
    const forbidden = names.filter((n) => /(^|\/)\.env$|node_modules|(^|\/)shots\/|\.before-|(^|\/)dist\/|\.log$|(^|\/)\.git\//.test(n));
    assert.deepEqual(forbidden, [], 'the zip holds no .env, node_modules, shots, backups, logs or .git');
    assert.equal((await call('GET', '/download/payme-demo.zip', '198.51.100.14')).status, 200);
    step(`public mode: zip served as an attachment, ${names.length} files, size ${buf.length}, none of .env/node_modules/shots/backups`);
  }

  // the page, desktop and phone
  for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
    const ctx = await browser.newContext({ viewport, isMobile: viewport.width < 500 });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/status of [45]\d\d/.test(m.text())) errors.push(m.text()); });
    await page.goto(srv.url);
    await page.waitForSelector('#card-number input');
    await page.waitForFunction(() => !document.querySelector('#fields-pay').disabled);
    assert.equal(await page.isVisible('#public-note'), true);
    assert.match(await page.textContent('#public-note'), /Платежи настоящие/);
    assert.equal(await page.locator('#debug-card').count(), 0, 'no log panel');
    assert.equal(await page.locator('#refund-dlg').count(), 0);
    assert.equal(await page.locator('#notify-row').count(), 0, 'no «send by email» switch');
    if (haveZip) {
      assert.equal(await page.isVisible('#download-link'), true);
      assert.equal(await page.getAttribute('#download-link', 'href'), '/download/payme-demo.zip');
      assert.match(await page.textContent('#download-meta'), new RegExp(`(КБ|МБ).*${cfgNow.download.sha.slice(0, 7)}`));
    }
    assert.equal(await page.isVisible('#log li'), false, 'a new visitor sees none of the payments already made');
    await page.screenshot({ path: join(SHOTS, `${name}-13-public-start.png`), fullPage: true });
    await page.fill('#fields-form [name=amount]', '55');
    await page.fill('#fields-form [name=email]', 'visitor.one@example.com');
    await page.fill('#card-number input', '5326105300985846'); await page.fill('#card-expiry input', '12/30'); await page.fill('#card-cvv input', '658');
    await page.click('#fields-pay');
    await page.waitForFunction(() => /Оплачено/.test(document.querySelector('#fields-msg')?.textContent || ''), null, { timeout: 15000 });
    assert.equal(await page.locator('#log li').count(), 1);
    assert.match(await page.textContent('#log li'), /55,00\s€/);
    assert.equal(await page.locator('[data-act=refund], [data-act=cancel]').count(), 0, 'no refund or cancel button');
    assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /Вернуть|Отменить подписку/);
    await page.screenshot({ path: join(SHOTS, `${name}-14-public-paid.png`), fullPage: true });
    // the journal survives a reload of this tab and holds only this tab's payment, though the server knows several
    await page.reload();
    await page.waitForSelector('#log li');
    assert.equal(await page.locator('#log li').count(), 1);
    assert.match(await page.textContent('#log li'), /Оплачено/);
    await page.click('#log-refresh');
    await page.waitForFunction(() => /Оплачено/.test(document.querySelector('#log li .chip')?.textContent || ''));
    await page.click('[data-tab=subscription]');
    assert.equal(await page.isVisible('#sub-note'), true);
    await page.click('[data-tab=invoice]');
    assert.equal(await page.locator('[data-panel=invoice] [name=notify]').count(), 0);
    // another browser window: an empty journal
    const other = await browser.newContext({ viewport });
    const p2 = await other.newPage();
    await p2.goto(srv.url);
    await p2.waitForSelector('#log-empty:not([hidden])');
    assert.equal(await p2.locator('#log li').count(), 0);
    const r404 = await p2.goto(`${srv.url}/api/sales`);
    assert.equal(r404.status(), 404);
    await other.close();
    assert.deepEqual(errors, [], `browser errors: ${errors.join(' | ')}`);
    await ctx.close();
  }
  step('public mode UI (desktop and phone): note, download link, no log, no refund, own payments only, survives reload');
  srv.proc.kill();

  // the live-mode look, with a dead PayMe address and no public key, so that nothing can reach PayMe from this test
  const live = await start({ PAYME_ENV: 'live', PAYME_ALLOW_LIVE: 'yes', PAYME_SELLER_ID: 'MPLFAKE-0000', PAYME_API_BASE: 'http://127.0.0.1:1/api/', PUBLIC_MODE: '1', ZIP_DIR: zipDir });
  for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
    const ctx = await browser.newContext({ viewport, isMobile: viewport.width < 500 });
    const page = await ctx.newPage();
    const external = [];
    page.on('request', (rq) => { if (!rq.url().startsWith(live.url)) external.push(rq.url()); });
    await page.goto(live.url);
    await page.waitForSelector('#banner:not([hidden])');
    assert.match(await page.textContent('#banner'), /БОЕВОЙ/);
    assert.equal(await page.isVisible('#public-note'), true);
    assert.equal(await page.isVisible('#test-cards'), false, 'no test cards in live mode');
    await page.screenshot({ path: join(SHOTS, `${name}-15-public-live-banner.png`), fullPage: true });
    assert.deepEqual(external, [], 'this check never reaches another host');
    await ctx.close();
  }
  step('live banner and the demonstration line are shown together (no PayMe contact in this check)');
  live.proc.kill();
}

const browser = await chromium.launch({ executablePath: EDGE, headless: true });
try {
  await uiRun(browser, 'desktop', { width: 1440, height: 900 });
  await uiRun(browser, 'phone', { width: 390, height: 844 });
  await signatureRun();
  await missingKeysRun(browser);
  await bodiesRun();
  await publicRun(browser);
  console.log('\nALL E2E CHECKS PASSED');
} catch (e) {
  console.error('\nFAILED:', e);
  process.exitCode = 1;
} finally {
  await browser.close();
  children.forEach((c) => c.kill());
}
