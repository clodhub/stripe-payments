# Stripe payments component

## Purpose and facilities
The web shop takes booking deposits and sells gift cards and promotion packs, on its website and in its apps. This component starts a Stripe Checkout payment page for the line items in the shop's currency and gives the address to send the customer to; starts a payment for an app's native payment sheet (a Stripe customer, an ephemeral key in the app SDK's API version and a card payment intent); checks the signature of the event Stripe posts to the webhook route when a payment completes (`checkout.session.completed`, or `payment_intent.succeeded` for a sheet) and reads either into one summary (paid, amount, metadata, payment reference); reads a checkout or a sheet payment by its id; and refunds a payment, all of it or part, under an idempotency key, so a repeated cancellation never refunds twice. It keeps the source's choices: card payments only, adaptive pricing off, the payment page in the customer's language, the customer's email filled in, and the expiry the caller gives. Each checkout turns Stripe's Managed Payments off: an account that has it on by default refuses a card-only checkout, and the shop is the seller and handles its own tax. It calls Stripe's REST API with `fetch`, without the stripe package. With `simulate: true` it takes payments without an account: checkouts and sheet payments are kept in the process, the application's own payment page or route completes them with `simulated.complete`, and events are signed with a published secret by Stripe's scheme.

Facilities: `payments` (Hosted card checkout, payments for an app's payment sheet, webhook signature checks and refunds by idempotency key through Stripe's REST API, or simulated in the process).

## User inputs
`currency` is the shop's currency as a lower-case ISO 4217 code (`eur`, `gbp`, `usd`). `secretKeyVariable` and `webhookSecretVariable` name the server's environment variables that hold the Stripe secret key and the webhook endpoint's signing secret (`STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` by default); `publishableKeyVariable` names the one that holds the publishable key the apps' payment sheet needs (`STRIPE_PUBLISHABLE_KEY`), which is not a secret. `secretKey` and `webhookSecret` are the references to the two secrets in the owner's secret store; the code reads the values from the variables.

- `currency` (string, slug; optional; default `eur`)
- `secretKeyVariable` (string, environment; optional; default `STRIPE_SECRET_KEY`)
- `webhookSecretVariable` (string, environment; optional; default `STRIPE_WEBHOOK_SECRET`)
- `publishableKeyVariable` (string, environment; optional; default `STRIPE_PUBLISHABLE_KEY`)
- `secretKey` (string, identifier; optional; secret, supplied only by reference)
- `webhookSecret` (string, identifier; optional; secret, supplied only by reference)

## Artefacts and dependencies
`component.json` maps every `implementation/` source into `components/stripe-payments/`:

- `implementation/server/checkout.ts` -> `components/stripe-payments/server/checkout.ts`
- `implementation/server/index.ts` -> `components/stripe-payments/server/index.ts`
- `implementation/server/payments.ts` -> `components/stripe-payments/server/payments.ts`
- `implementation/server/settings.ts` -> `components/stripe-payments/server/settings.ts`
- `implementation/server/signature.ts` -> `components/stripe-payments/server/signature.ts`
- `implementation/server/simulated.ts` -> `components/stripe-payments/server/simulated.ts`
- `implementation/server/stripe.ts` -> `components/stripe-payments/server/stripe.ts`

Dependencies: none.
`tools.lock.json` pins verification tools: node 26.5. Licence: `Apache-2.0` (`LICENCE`, `NOTICE`).

## Provided interfaces
- `interfaces/payments.json` defines `payments` (com.clodhub/payments) version 1.0.0.

The server entry `server/index.ts` exports `createPayments(options)`, which returns a client: `mode`, `currency` (upper case), `signatureHeader` (`stripe-signature`), `publishableKey` (null in simulated mode or when unset), `createCheckout(request)`, `createSheetPayment({ lineItems, customerEmail?, metadata, ephemeralKeyVersion })` (the sheet's `id`, `clientSecret`, `customer` and `ephemeralKey`), `verifyEvent(rawBody, signature)`, `completedCheckout(event)` (a completed checkout or a succeeded sheet payment), `checkout(id)` (either), `refund({ paymentReference, idempotencyKey, amount? })`, and `simulated.complete(id)`, `simulated.signedEvent(summary)`, `simulated.details(id)` (simulated mode only; a live client throws; `details` says whether it is a `checkout` or a `sheet`). Expected failures are values with the codes in the interface document: `INVALID_REQUEST`, `NOT_CONFIGURED` and `PROVIDER_ERROR` for checkouts and sheet payments, `MISSING_SIGNATURE`, `NOT_CONFIGURED` and `INVALID_SIGNATURE` for events, `NOT_CONFIGURED` and `PROVIDER_ERROR` for refunds. It also exports `DEFAULT_SETTINGS`, `settingsFrom` and `installedSettings`.

Not simulated: Stripe's minimum and maximum charge amounts and its list of currencies; a checkout or sheet payment the simulated mode accepts can still be refused live (`PROVIDER_ERROR`). A live sheet payment that fails after its customer is created leaves that customer in the Stripe account.

## Required interfaces
None.

## Integration
Server only. The application creates one client per process with `createPayments()`, or `createPayments({ simulate: true })` for a trial, and gives it to gift-cards and reservations. Its webhook route reads the body with `await request.text()` and the header `payments.signatureHeader` names (`stripe-signature`), calls `verifyEvent`, reads the summary with `completedCheckout(event)` and hands it to the component that `summary.metadata.kind` names (`reservation` or `gift`, as the source did); a sheet payment's event takes the same path with the same metadata. `{CHECKOUT_ID}` in a success address becomes the checkout id. An app that pays with its payment sheet sends the Stripe API version of its SDK, which `createSheetPayment` makes the ephemeral key for, and reads `publishableKey` from the shop. In simulated mode the application serves the payment page at `/simulated-checkout?id=<id>` (or where `simulatedCheckoutUrl` says) and a route the apps' simulated sheet calls: each shows `simulated.details(id)`, calls `simulated.complete(id)` when the customer pays, posts `simulated.signedEvent(summary)` to its own webhook route and, for a checkout, sends the customer to the success address, or to the cancel address. Every simulated client in the process shares the checkouts, payments and refunds, because the route handlers of a Next.js application each have their own copy of the modules. Requests to Stripe stop after 80 seconds and are tried up to three times after a lost connection, a conflict or a server error, under one idempotency key, as the stripe package does.

## Visual definition and connected examples
`visual/definition.json` maps its ports to the provided and required interfaces. `visual/examples/connected.json` connects the component to an illustrative application consumer. Both image formats and a text description are retained under `visual/output/`.

## Infrastructure
A Stripe account with its secret key and publishable key, and a webhook endpoint at the application's webhook route for the events `checkout.session.completed` and `payment_intent.succeeded`, whose signing secret goes in the second variable. The package deploys nothing. Simulated mode needs no account and no network; never run it on a public site, because anyone can sign events with its published secret.

## Verification
`tests/web.test.ts` drives live mode two ways. With a `fetch` double: the form-encoded checkout (card only, adaptive pricing off, Managed Payments off, the page language, line items, metadata without empty values, `{CHECKOUT_SESSION_ID}`, the expiry) with the Stripe-Version and Idempotency-Key headers, refusals before any request, Stripe's errors, the retries, a session read back, and refunds with a replayed key and `charge_already_refunded`. Against a local fake of Stripe's HTTP API on 127.0.0.1 (`tests/fake-stripe.ts`, no network): a checkout on an account with Managed Payments on by default, made with it off, and the same request without `managed_payments[enabled]` refused as Stripe refuses it; a sheet payment's customer, ephemeral key in the SDK's API version and card payment intent, its `payment_intent.succeeded` event read as a completed payment, the intent read back, part and full refunds with a replayed key and `charge_already_refunded`, and Stripe's refusals. It checks webhook signatures against HMAC-SHA-256 computed with node:crypto for a known secret, with Stripe's extra header entries, tampering and the 300-second window both ways, the publishable key, simulated sheet payments, the settings template and the examples. The payments class's own suite (`classes/payments-class/check.mjs`) checks the shared behaviour in simulated mode: every request field kept, refused requests, expiry, sheet payments, the signed events read through the named header, refunds by idempotency key, and a live client without its secrets refusing without a request.

- `node --test tests/web.test.ts` (web, required-local; tools: node 26.5)

## Scenarios and presentation
A shop takes a 50% deposit when a service is booked: reservations starts a checkout that expires after 35 minutes, Stripe posts the event when it is paid, and an owner's cancellation refunds the deposit once however often it is pressed. A customer books in the shop's iPhone app and pays the deposit in the payment sheet; the sheet payment's event confirms the booking as the checkout's would. A gift card buyer pays the full price and the card is issued from the webhook. A developer tries the whole shop on a laptop in simulated mode, paying on the application's own page or the app's simulated sheet.

## Updates and removal
Patch updates replace the files only. The component stores nothing in live mode (Stripe keeps the payments and the customers of sheet payments); simulated payments last as long as the process. Removing the component leaves the Stripe account and its payments as they are; remove the webhook endpoint in Stripe's dashboard.
