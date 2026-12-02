# Stripe payments instructions

## For the agent
Select this component for the payments slot when the shop takes card payments: booking deposits, gift cards or promotion packs. Set `currency` to the shop's currency in lower case. For a trial or local build (the recipe's `live` answer is no) the application creates the client with `simulate: true` and no secret is needed; for a live site set `secretKey` and `webhookSecret` to the owner's secret references and leave the variable names at their defaults unless the host uses others. Connect the provided `payments` to gift-cards and reservations. Never let a public site run simulated mode.

- Select package `pkg:clod/com.clodhub/stripe-payments` version `0.3.0`.
- Settings to configure:
  - `currency` (string, slug; optional; default `eur`)
  - `secretKeyVariable` (string, environment; optional; default `STRIPE_SECRET_KEY`)
  - `webhookSecretVariable` (string, environment; optional; default `STRIPE_WEBHOOK_SECRET`)
  - `publishableKeyVariable` (string, environment; optional; default `STRIPE_PUBLISHABLE_KEY`)
  - `secretKey` (string, identifier; optional; secret, supplied only by reference)
  - `webhookSecret` (string, identifier; optional; secret, supplied only by reference)
- Connect the provided `payments` (com.clodhub/payments 1.0.0) to the consumer that needs it.
- Secrets are given by reference (`secretRef`) only, never by value.

## For the developer
In the Stripe dashboard, copy the secret key into `STRIPE_SECRET_KEY` and the publishable key into `STRIPE_PUBLISHABLE_KEY`, add a webhook endpoint at the site's webhook route (such as https://shop.example.com/api/payments/webhook) for the events `checkout.session.completed` and `payment_intent.succeeded`, and copy its signing secret into `STRIPE_WEBHOOK_SECRET`. Each checkout turns off Managed Payments, which an account can have on by default and which then refuses a card-only checkout: the shop is the seller and handles its own tax, so the account's setting can stay as it is. A restricted key needs write access to checkout sessions, customers, ephemeral keys, payment intents and refunds. Try it with a test-mode key (`sk_test_...`) first; `stripe listen` (the Stripe command-line tool) prints the signing secret for the events it forwards to a local server. To check it works: `await createPayments().createCheckout(request)` gives `ok: true` and an address on checkout.stripe.com; `NOT_CONFIGURED` names the variable that is empty. Stripe also sends `payment_intent.succeeded` for the payment behind every checkout; its metadata is empty, so the webhook route finds no `kind` to hand it to and leaves it.

The webhook route, in a Next.js application:

```ts
export async function POST(request: Request) {
  const verified = await payments.verifyEvent(await request.text(), request.headers.get(payments.signatureHeader));
  if (!verified.ok) return Response.json({ error: verified.code }, { status: verified.code === "NOT_CONFIGURED" ? 500 : 400 });
  // A completed checkout or a succeeded sheet payment; null for any other event.
  const summary = payments.completedCheckout(verified.event);
  // hand summary to reservations or gift-cards by summary.metadata.kind, then answer 200
  return Response.json({ received: true });
}
```

The booking route, for an app that pays with its payment sheet:

```ts
const sheet = await payments.createSheetPayment({ lineItems, customerEmail, metadata: { kind: "reservation", reservationId }, ephemeralKeyVersion });
// answer { kind: "sheet", clientSecret: sheet.clientSecret, customer: sheet.customer, ephemeralKey: sheet.ephemeralKey } with payments.publishableKey
```

## How to check
From the component directory:

- `node --test tests/web.test.ts` (web, required-local; tools: node 26.5)
- `python3 -m clod review <digest> --store STORE --policy POLICY --trusted --allow-network` runs the packaged checks.
