# PayMe embedded payments demo

A standalone demo of accepting payments through [PayMe](https://docs.payme.io/) (Israel): PayMe Hosted Fields embedded in your own page (card data never touches your server), plus PayMe's hosted page, payment links and subscriptions. Node 22, no runtime dependencies, no database (sales live in memory and vanish on restart). By default it listens on localhost only; see «Public mode» and «Docker» to put it on the internet.

## Run

```
node server.mjs
```

The port is derived from the absolute path of this folder (range 20000-60000) and printed on start, e.g. `http://localhost:24169/`. Set `PORT` to override. The UI is Russian; strings sent to PayMe are English. Every amount is in euro (EUR).

Three environments, set by `PAYME_ENV` in `.env` (copy `.env.example`; `.env` is git-ignored and is filled in by you, never by a script):

| `PAYME_ENV` | What happens |
| --- | --- |
| `mock` | A local fake of PayMe (generate-sale, get-sales, refund-sale, subscriptions, a fake hosted page, a fake Hosted Fields SDK). No keys needed. Try it first: `PAYME_ENV=mock node server.mjs`. |
| `sandbox` (default) | The real PayMe sandbox, `https://sandbox.payme.io/api/`. Needs `PAYME_SELLER_ID`; the Hosted Fields tab also needs `PAYME_PUBLIC_KEY`. |
| `live` | Real money. Refused unless `PAYME_ALLOW_LIVE=yes`. |

| Variable | Meaning |
| --- | --- |
| `PAYME_SELLER_ID` | Seller MPL (`seller_payme_id`). Server only. |
| `PAYME_PUBLIC_KEY` | Hosted Fields public key (browser-safe uuid), PayMe admin, API & Integration, Hosted Fields JSAPI Credentials. |
| `PAYME_CLIENT_KEY`, `PAYME_CLIENT_PASSWORD` | Partner keys only. With them, callback and return signatures are verified (`md5(client_key + password + payme_transaction_id + payme_sale_id)`). Without them the status is confirmed by `get-sales` alone. |
| `PUBLIC_MODE` | `1` opens the page to everyone, see «Public mode». Default off. |
| `TRUST_PROXY` | `1` behind a reverse proxy: the visitor's address is the last `X-Forwarded-For` entry (used for the limits). Never set it when the server is reachable directly. |
| `HOST`, `PORT` | Listen address (default `127.0.0.1`; the Docker image sets `0.0.0.0`) and port (default derived from the folder path, 8080 in the image). |
| `ZIP_DIR` | Where `payme-demo.zip` and `payme-demo.sha` are read from (default `./dist`), see «The code archive». |
| `PUBLIC_BASE_URL` | A public https address that reaches this server (a tunnel). PayMe refuses localhost for `sale_callback_url`, `sale_return_url` and `cancel_url` (error 21), so without this variable none of the three is sent: no callbacks, and after paying on PayMe's own page the buyer is not redirected back. The demo then polls `get-sales`. Through the tunnel address only `/callback` and `/return` answer; refunds and the rest stay on localhost. |

## Public mode

`PUBLIC_MODE=1` is for a page anyone can open, with real keys. It changes:

- No refunds and no cancelling of subscriptions: the «Вернуть» button is not drawn and `POST /api/refund/*` and `POST /api/subscription/*/cancel` answer 404. A subscription started on the page therefore cannot be cancelled from it.
- No log panel; `/api/debug-log` answers 404.
- No list of payments: `GET /api/sales` answers 404. The page shows only the payments made in the same browser tab (their records are kept in `sessionStorage`); `GET /api/sale/<id>` returns a sale by its id (96 random bits) and only safe fields: status, amount, currency, masked card. No email, name, phone, `buyer_key`, PayMe id or payment link.
- PayMe is never asked to email a typed address (`sale_send_notification`) or to hold a typed phone number.
- Limits per client address: 10 sale, subscription or charge requests per 10 minutes, 600 status reads, 30 downloads; request bodies up to 20 kB; `429` with `Retry-After` beyond that.
- Security headers on every answer (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Strict-Transport-Security` on the public host, `frame-ancestors` and `base-uri` added to the page's CSP); the existing CSP directives are unchanged.
- The page states that it is a demonstration and that payments are real, next to the «БОЕВОЙ режим» banner when `PAYME_ENV=live`.
- With `PUBLIC_BASE_URL` set, the whole page is served on that host (without `PUBLIC_MODE` only `/callback` and `/return` are).

Without partner keys the callback cannot be signature-checked; this does not matter for the payment status, which is always re-read with `get-sales`.

## Docker

```
docker build -t payme-embedded-demo .
docker run --rm -p 127.0.0.1:8080:8080 --env-file .env -e PUBLIC_MODE=1 payme-embedded-demo
```

Map the same port inside and out: the page answers only for `localhost:PORT` and for the host of `PUBLIC_BASE_URL`, any other `Host` gets 403.

The image runs as the non-root `node` user, installs with `npm ci --omit=dev` and has a health check on `/api/config`. `.dockerignore` keeps `.env` out of the image: pass it with `--env-file` or your orchestrator. To publish it, put a TLS-terminating reverse proxy in front and set `TRUST_PROXY=1` and `PUBLIC_BASE_URL=https://your.host`; the demo sends the callback and return addresses with every sale, so nothing needs registering at PayMe for them.

## The code archive

`scripts/make-zip.sh [folder]` writes `payme-demo.zip` and `payme-demo.sha` from `git archive HEAD`: only committed files go in, so `.env`, `node_modules`, `shots/` and logs cannot. When the files are present in `ZIP_DIR`, the page shows «Скачать код (zip)» with the size and commit, served at `/download/payme-demo.zip` as an attachment. Without them there is no link and the server runs as usual. Run the script after every pull of the deployed copy.

## PayMe facts this demo found

- **EUR minimum is 5,00 €.** The docs give 500 to 4 000 000 minor units in every currency; 1 € is refused with error 352. The seller account must also have EUR enabled (error 252 otherwise).
- **Installments are ILS only.** More than one installment in another currency is error 312, so EUR sales always send 1.
- **Language is `en` or `ru`.** Every request carries `language`; PayMe sometimes answers in Hebrew, so any Hebrew text it returns is replaced before it reaches the payer.
- **Hosted Fields: one session per `tokenize()`.** A repeat on the same instance, failed or not, gave «Session already completed», so every attempt ends with `teardown()` and a new `PayMe.create(...)`.
- `tokenize()` needs a first name, last name and phone, which this demo fills with placeholders the payer never sees (the placeholder phone never goes into a sale).
- PayMe refuses `localhost` for `sale_callback_url`, `sale_return_url` and `cancel_url` (error 21), so those are sent only with a public `PUBLIC_BASE_URL`.
- A monthly subscription cannot start after the 28th (error 375); a refund below 5,00 € is refused.
- PayMe's hosted page cannot hide its name, phone and email fields, only be prefilled.

## Currency: euro only

Every price, form, journal line and request is in EUR: `generate-sale` `currency`, `generate-subscription` `sub_currency`, and the Hosted Fields `total.amount.currency`. Amounts travel as minor units (cents). **The live seller account must have EUR enabled in PayMe, otherwise PayMe refuses the sale (error 252) and nothing can be paid.** The refusal is shown in the form with a hint naming EUR. The demo's limits (5,00 to 40 000,00 €) and its test cards are demo values; what PayMe's sandbox or live account accepts in EUR (minimum amount, Bit and installments in EUR) is not checked here.

## Language

Nothing in Hebrew is ever shown to the payer. The page language is `en` or `ru` (default `en`, no Hebrew option); every request to PayMe (`generate-sale`, `generate-subscription`, `refund-sale`, `cancel-subscription`, `get-sales`, `get-subscriptions`, `PayMe.create`) carries `language`, `en` unless `ru` was picked for that payment. Any text PayMe returns that contains Hebrew letters (error details, sale or subscription error text, extra info) is replaced by «Ошибка PayMe <код>» on the server and filtered again in the browser.

## What the payer fills in

- **Поля PayMe на нашей странице** is the first tab and the default: amount (€), email and the three PayMe card fields, nothing else. PayMe's `tokenize()` also needs a first name, last name and phone, so the page passes them as values the payer never sees: the name is taken from the email's local part and split into two words (`anna.lee@…` gives Anna Lee), or «Donor Online» when that does not give two words of letters; the phone is the placeholder `0500000000`. **These are demo placeholders. Whether PayMe accepts placeholders for name and phone in production is not documented.** The placeholder phone goes only into `tokenize()`, never into a sale, so PayMe cannot text a payment request to a made-up number.
- **The hosted-page tabs** (donation, purchase, invoice, subscription, PayMe page) show amount (or product) and email, plus the one control the tab is about (purchase: quantity, invoice: purpose, page: how to present it). The rest (payment method, installments, period, number of payments, expiry, what is paid) sits under «Дополнительно». PayMe's own page has no documented way to hide its name, phone, zip and email fields, only to prefill them: we send `sale_name` (derived from the email as above), `sale_email` and the `sale_url` query parameters `first_name`, `last_name`, `email`. Values that fail PayMe's validation are dropped by PayMe. No phone is prefilled (we do not know it). Subscriptions get `sub_indicative_name` and `sub_email_address` only.

## The embedded form and its log

The first tab is laid out as one narrow centred column: the amount large at the top (editable), email, one combined card block (number with brand icons, expiry and CVV side by side), a dark button naming the amount («Оплатить 55,00 €»), a lock line and «Оплата через PayMe». The card inputs are PayMe iframes and are styled only through the documented per-field `styles` (groups `base`, `invalid`, `valid`; only `color`, `font-size`, `text-align`, `letter-spacing`, `text-decoration`, `text-shadow`, `text-transform`; `::placeholder` nested) and `placeholder`. What cannot be matched exactly: the iframe's font family and its inner padding (the docs drop `font-family`, and padding is not a documented property), so the text inset of the card fields can differ by a pixel or two from our own email input; the border, radius and focus ring belong to our container around the iframes (`:focus-within`). There is no saved-card-by-email feature in PayMe and none is imitated.

**Лог** (right column, collapsed by default): browser and server entries in one list, newest first, timestamped, with «Копировать всё» and «Очистить». Server: every PayMe call (endpoint, request with seller id, partner key, `buyer_key`, email, name and phone masked, HTTP status, `status_code`, `status_error_code`, details with Hebrew hidden, `sale_status`). Browser: `PayMe.create` options (no key), mounted fields, the `saleData` sent to `tokenize()` (no card data), the token masked to six characters or the whole error object (every own and nested property). A ring buffer of the last 200 entries lives on the server: `GET /api/debug-log`, `POST /api/debug-log`; it is closed on the tunnel address. «Дополнительно» in the log has two switches that re-create the fields with `buyerPerformValidation` and `tokenIsPermanent` (both on by default, as in the docs): they are tries, not documented fixes.

**One tokenize() per set of fields.** Every attempt, successful or not, ends with `instance.teardown()` and a new `PayMe.create(...)` before the button is enabled again; the payer is told to enter the card again. The JavaScript reference says a failed attempt may be repeated on the same instance, but a live run showed «Session already completed» on the repeat (and PayMe's README for the SDK says tokenization may be performed once per instance), so the demo does not rely on it.

**Amounts.** The PayMe docs give 500 to 4000000 minor units in every currency, so the minimum is 5,00 € and a payment of 1 € is refused (error 352); the form checks this before `tokenize()`. More than one installment is ILS only (error 312), so EUR sales always send 1 and the demo has no installments choice.

## Scenarios (tabs)


- **Пожертвование**: free amount, email; method chosen in the form (card, Bit, Apple Pay, Google Pay) or left to the buyer (`sale_payment_method: multi`). The PayMe page opens in an iframe (`generate-sale`, then `sale_url`).
- **Покупка**: demo products (25, 12 and 35 €), fixed price times quantity computed on the server, `items[]`, installments 1/3/6/12 (card and multi only: Bit and Apple Pay allow one payment, error 351 otherwise).
- **Счёт по ссылке**: amount, purpose and the payer's email in, a payable link out (copy it, send it). `sale_expiry_seconds` limits its life; optionally PayMe emails it (`sale_send_notification`).
- **Подписка**: a recurring donation, `generate-subscription` with a `sub_url` hosted page, plus `get-subscriptions` and `cancel-subscription`. A monthly start after the 28th is moved to the 1st of next month (PayMe error 375).
- **Страница PayMe**: card entry on PayMe's page, shown two ways: inside our page (iframe, with a fallback link to a new window because some banks block 3D Secure in iframes) or by redirect.
- **Поля PayMe на нашей странице** (first tab): Hosted Fields. The three card fields are PayMe iframes inside our form; `tokenize()` yields a token, the server charges it with `generate-sale` and `buyer_key`. Card data never reaches our server (in mock mode the fake SDK does send test cards to the mock, since it is not real).
- **Журнал платежей** (right column): every sale or subscription, status from `get-sales` / `get-subscriptions` ("Статус"), refund (`refund-sale`, partial from 5,00 € or the whole remainder), cancel subscription.

How status is decided: always by asking PayMe (`get-sales`), never from a return URL query string, a `postMessage` or a callback body. Those only trigger a re-check. The callback replies at once (PayMe waits 5 seconds), checks the signature when partner keys exist (a bad signature is logged and ignored) and then re-reads the sale.

## Not in the demo

Authorize and capture (`sale_type: authorize`), saved cards for later charges (`capture_buyer`, `buyer_key` reuse), 3D Secure challenge handling inside Hosted Fields (PayMe documents a separate guide), Apple Pay through your own page (`appleSale()`), invoices, partner onboarding. Apple Pay only shows in Safari on an Apple device with a card in Wallet and Google Pay needs the services enabled on the seller account; Bit needs the Bit service and has no documented sandbox flow, so ask PayMe how to test it.

## Tests

```
npm install
node test/e2e.mjs
```

The test servers are started with `PAYME_SKIP_ENV_FILE=1`, so they never read your `.env` (live keys): without that, a server meant to have no keys picked the seller id up from `.env` and the missing-keys check got a PayMe answer (422) instead of 503. Do not set that variable when you run the app yourself.

Runs in a headless Chromium-based browser (Microsoft Edge by default; set `BROWSER_PATH` for another executable): the whole UI against the mock at 1440 and 390 px (screenshots in `shots/`), the callback signature check, the missing-keys state, and the real-mode request bodies against a local stub that records them (currency EUR, language on every request, no Hebrew from PayMe reaching the payer, no placeholder phone in a sale), and public mode (closed routes, safe status fields, limits, headers, the zip, desktop and phone views). The last line is `ALL E2E CHECKS PASSED`. The zip checks need the folder to be a git repository.

Checked against the PayMe docs on 22.12.2026. The sandbox itself has not been exercised: that needs your keys.
