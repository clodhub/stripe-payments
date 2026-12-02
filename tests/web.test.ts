import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { after, before } from "node:test";
import { createPayments, DEFAULT_SETTINGS, installedSettings, settingsFrom, type CheckoutSummary } from "../implementation/server/index.ts";
import { checkRefund, checkRequest, checkSheet, sessionSummary } from "../implementation/server/checkout.ts";
import { parseSignature, signatureFor } from "../implementation/server/signature.ts";
import { SIMULATED_WEBHOOK_SECRET } from "../implementation/server/simulated.ts";
import { API, API_VERSION, checkoutForm, stripeLocale } from "../implementation/server/stripe.ts";
import { payAndRefundDeposit, payDepositBySheet } from "../examples/consumer.ts";
import { startFakeStripe, type FakeStripe } from "./fake-stripe.ts";
import { importRendered, placeholders } from "./render.ts";

const template = new URL("../implementation/server/settings.ts", import.meta.url);
const NOW = Date.parse("2026-06-01T09:00:00.000Z");
const clock = { at: NOW };
const now = () => new Date(clock.at);
const KEY = "sk_test_double";
const WEBHOOK = "whsec_test_double";
const env = { STRIPE_SECRET_KEY: KEY, STRIPE_WEBHOOK_SECRET: WEBHOOK };

type Call = { url: string; method: string; headers: Headers; body: string | null };

// A fetch double: answers each request with the next reply and keeps what was sent.
function stripe(...replies: Array<(call: Call) => Response>) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call: Call = { url: String(input), method: init.method ?? "GET", headers: new Headers(init.headers), body: typeof init.body === "string" ? init.body : null };
    calls.push(call);
    const reply = replies.shift();
    if (!reply) throw new Error(`no reply for ${call.method} ${call.url}`);
    return reply(call);
  }) as typeof fetch;
  return { fetcher, calls };
}
const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const lost = (message: string) => (): Response => {
  throw new TypeError(message);
};

// Stripe's signature scheme computed with node:crypto, apart from the component's WebCrypto code.
const sign = (body: string, timestamp: number, secret = WEBHOOK) => createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
const completedEvent = (session: Record<string, unknown>) =>
  JSON.stringify({ id: "evt_test_1", object: "event", type: "checkout.session.completed", data: { object: session } });

const deposit = () => ({
  lineItems: [{ name: "Booking deposit: 05/06/2026 at 10:00", amount: 3750 }],
  customerEmail: "ana@example.com",
  language: "es",
  metadata: { kind: "reservation", reservationId: "665f1c2e9b1d4a0012345678", note: "" },
  successUrl: "https://shop.example.com/reserve/success?session_id={CHECKOUT_ID}",
  cancelUrl: "https://shop.example.com/reserve/cancelled",
  expiresAt: new Date(NOW + 35 * 60 * 1000),
});

test("the settings template names only declared plain settings and renders to the defaults", async () => {
  assert.deepEqual(placeholders(template).sort(), ["currency", "publishableKeyVariable", "secretKeyVariable", "webhookSecretVariable"]);
  // The defaults declared in authoring/spec.json collect.
  const rendered = await importRendered<{ rawSettings: Record<string, string> }>(template,
    { currency: "eur", secretKeyVariable: "STRIPE_SECRET_KEY", webhookSecretVariable: "STRIPE_WEBHOOK_SECRET", publishableKeyVariable: "STRIPE_PUBLISHABLE_KEY" });
  assert.deepEqual(settingsFrom(rendered.rawSettings), DEFAULT_SETTINGS);
  assert.deepEqual(installedSettings(), DEFAULT_SETTINGS);
  assert.deepEqual(settingsFrom({ currency: "GBP", secretKeyVariable: "SHOP_STRIPE_KEY" }),
    { currency: "gbp", secretKeyVariable: "SHOP_STRIPE_KEY", webhookSecretVariable: "STRIPE_WEBHOOK_SECRET", publishableKeyVariable: "STRIPE_PUBLISHABLE_KEY" });
  for (const wrong of [{ currency: "euro" }, { currency: "e1r" }, { secretKeyVariable: "stripe_key" }, { webhookSecretVariable: "" }, { publishableKeyVariable: "pk" }]) {
    assert.throws(() => settingsFrom(wrong), RangeError, JSON.stringify(wrong));
  }
  assert.throws(() => createPayments({ settings: { currency: "euro" } }), RangeError);
  assert.throws(() => createPayments({ simulate: true, simulatedCheckoutUrl: "/pay" as unknown as (id: string) => string }), RangeError);
});

test("a live checkout is the source's: card only, adaptive pricing off, page language, email, {CHECKOUT_SESSION_ID}, expiry; Managed Payments off", async () => {
  const double = stripe(answer(200, { id: "cs_test_a1", object: "checkout.session", url: "https://checkout.stripe.com/c/pay/cs_test_a1" }));
  const payments = createPayments({ env, fetch: double.fetcher, now });
  assert.deepEqual([payments.mode, payments.currency, payments.signatureHeader], ["live", "EUR", "stripe-signature"]);
  assert.deepEqual(await payments.createCheckout(deposit()), { ok: true, id: "cs_test_a1", url: "https://checkout.stripe.com/c/pay/cs_test_a1" });
  const [call] = double.calls;
  assert.equal(call.url, "https://api.stripe.com/v1/checkout/sessions");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.get("authorization"), `Bearer ${KEY}`);
  assert.equal(call.headers.get("stripe-version"), API_VERSION);
  assert.equal(call.headers.get("content-type"), "application/x-www-form-urlencoded");
  assert.match(call.headers.get("idempotency-key") ?? "", /^[0-9a-f-]{36}$/);
  assert.ok(call.body?.includes("line_items%5B0%5D%5Bprice_data%5D%5Bproduct_data%5D%5Bname%5D=Booking+deposit%3A+05%2F06%2F2026"));
  assert.deepEqual(Object.fromEntries(new URLSearchParams(call.body ?? "")), {
    mode: "payment",
    "managed_payments[enabled]": "false",
    "payment_method_types[0]": "card",
    "adaptive_pricing[enabled]": "false",
    locale: "es",
    "line_items[0][price_data][currency]": "eur",
    "line_items[0][price_data][product_data][name]": "Booking deposit: 05/06/2026 at 10:00",
    "line_items[0][price_data][unit_amount]": "3750",
    "line_items[0][quantity]": "1",
    "metadata[kind]": "reservation",
    "metadata[reservationId]": "665f1c2e9b1d4a0012345678",
    customer_email: "ana@example.com",
    success_url: "https://shop.example.com/reserve/success?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: "https://shop.example.com/reserve/cancelled",
    expires_at: String(Math.floor(NOW / 1000) + 35 * 60),
  });
});

test("on an account with Managed Payments on by default, Stripe's default for new accounts, the checkout is made card only with it off", async () => {
  clock.at = NOW;
  const managed = await startFakeStripe({ secretKey: KEY, webhookSecret: WEBHOOK, now, managedPayments: true });
  try {
    const toManaged = ((input: string | URL | Request, init?: RequestInit) => fetch(String(input).replace(API, managed.url), init)) as typeof fetch;
    const made = await createPayments({ env, fetch: toManaged, now }).createCheckout(deposit());
    assert.ok(made.ok, JSON.stringify(made));
    const session = managed.sessions.get(made.id);
    assert.deepEqual([session?.payment_method_types, session?.managed_payments, made.url], [["card"], { enabled: false }, session?.url]);
    // The same request without the field is refused, as Stripe refuses it.
    const form = new URLSearchParams(managed.requests[0].form);
    form.delete("managed_payments[enabled]");
    const refused = await fetch(`${managed.url}/v1/checkout/sessions`, { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: form });
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: { message: string } }).error.message, /^Unsupported parameter: payment_method_types\. Managed Payments/);
    assert.equal(managed.sessions.size, 1);
  } finally {
    await managed.close();
  }
});

test("line items keep their descriptions and quantities in the client's currency; no language is the browser's", async () => {
  const double = stripe(answer(200, { id: "cs_test_g1", url: "https://checkout.stripe.com/c/pay/cs_test_g1" }));
  const payments = createPayments({ env, fetch: double.fetcher, now, settings: { currency: "gbp" } });
  assert.equal(payments.currency, "GBP");
  const result = await payments.createCheckout({
    lineItems: [{ name: "Gift card", description: "Gift for Ana from Luis", amount: 5000 }, { name: "Example service 2", amount: 8000, quantity: 2 }],
    metadata: { kind: "gift" },
    successUrl: "https://shop.example.com/gift-cards/success?session_id={CHECKOUT_ID}",
    cancelUrl: "https://shop.example.com/gift-cards/cancel",
  });
  assert.equal(result.ok, true);
  const form = new URLSearchParams(double.calls[0].body ?? "");
  assert.equal(form.get("locale"), "auto");
  assert.equal(form.get("line_items[0][price_data][product_data][description]"), "Gift for Ana from Luis");
  assert.equal(form.get("line_items[1][price_data][currency]"), "gbp");
  assert.equal(form.get("line_items[1][price_data][unit_amount]"), "8000");
  assert.equal(form.get("line_items[1][quantity]"), "2");
  assert.equal(form.has("line_items[1][price_data][product_data][description]"), false);
  assert.equal(form.has("customer_email"), false);
  assert.equal(form.has("expires_at"), false);
});

test("languages become the payment page's: the same one, then its first part, else the browser's", () => {
  assert.deepEqual(["es", "EN", "pt-br", "pt-PT", "en-US", "es-419", "zh-hk", "ca", "eu", null].map(stripeLocale),
    ["es", "en", "pt-BR", "pt", "en", "es-419", "zh-HK", "auto", "auto", "auto"]);
});

test("a checkout without the secret key, or outside the contract, makes no request", async () => {
  const double = stripe();
  const unconfigured = createPayments({ env: {}, fetch: double.fetcher, now });
  assert.deepEqual(await unconfigured.createCheckout(deposit()), { ok: false, code: "NOT_CONFIGURED", message: "STRIPE_SECRET_KEY is not set" });
  const renamed = createPayments({ env: { SHOP_STRIPE_KEY: " " }, settings: { secretKeyVariable: "SHOP_STRIPE_KEY" }, fetch: double.fetcher, now });
  assert.deepEqual(await renamed.createCheckout(deposit()), { ok: false, code: "NOT_CONFIGURED", message: "SHOP_STRIPE_KEY is not set" });
  const payments = createPayments({ env, fetch: double.fetcher, now });
  assert.deepEqual(await payments.createCheckout({ ...deposit(), expiresAt: new Date(NOW + 29 * 60 * 1000) }),
    { ok: false, code: "INVALID_REQUEST", message: "expiresAt is from 30 minutes to 24 hours ahead" });
  assert.equal((await payments.createCheckout({ ...deposit(), language: "español" })).ok, false);
  assert.equal((await payments.createCheckout({ ...deposit(), expiresAt: "2026-06-01T10:00:00Z" as unknown as Date })).ok, false);
  assert.equal(double.calls.length, 0);
});

test("Stripe's refusals are PROVIDER_ERROR; a lost connection or a server error is tried three times under one idempotency key", async () => {
  const refused = stripe(answer(400, { error: { type: "invalid_request_error", code: "amount_too_small", message: "Amount must be at least 0.50 eur" } }));
  assert.deepEqual(await createPayments({ env, fetch: refused.fetcher, now }).createCheckout(deposit()),
    { ok: false, code: "PROVIDER_ERROR", message: "Amount must be at least 0.50 eur (amount_too_small)" });
  assert.equal(refused.calls.length, 1);

  const flaky = stripe(lost("socket hang up"), answer(500, { error: { type: "api_error", message: "Something went wrong" } }),
    answer(200, { id: "cs_test_r1", url: "https://checkout.stripe.com/c/pay/cs_test_r1" }));
  assert.deepEqual(await createPayments({ env, fetch: flaky.fetcher, now }).createCheckout(deposit()),
    { ok: true, id: "cs_test_r1", url: "https://checkout.stripe.com/c/pay/cs_test_r1" });
  assert.equal(flaky.calls.length, 3);
  assert.equal(new Set(flaky.calls.map((call) => call.headers.get("idempotency-key"))).size, 1);

  const down = stripe(lost("connect ECONNREFUSED"), lost("connect ECONNREFUSED"), lost("connect ECONNREFUSED"));
  assert.deepEqual(await createPayments({ env, fetch: down.fetcher, now }).createCheckout(deposit()),
    { ok: false, code: "PROVIDER_ERROR", message: "Stripe could not be reached: connect ECONNREFUSED" });
  assert.equal(down.calls.length, 3);

  const told = stripe(answer(500, { error: { type: "api_error", message: "Not retried" } }, { "stripe-should-retry": "false" }));
  assert.equal((await createPayments({ env, fetch: told.fetcher, now }).createCheckout(deposit())).ok, false);
  assert.equal(told.calls.length, 1);
});

test("checkout reads a session: paid, the payment intent as text or expanded, the email entered on the page", async () => {
  const session = {
    id: "cs_test_p1", object: "checkout.session", amount_total: 3750, currency: "eur", metadata: { kind: "reservation", reservationId: "r1" },
    payment_intent: "pi_test_1", payment_status: "paid", customer_email: null, customer_details: { email: "ana@example.com" },
  };
  const double = stripe(answer(200, session), answer(200, { ...session, payment_intent: { id: "pi_test_1", object: "payment_intent" } }),
    answer(404, { error: { type: "invalid_request_error", code: "resource_missing", message: "No such checkout.session: 'cs_test_gone'" } }));
  const payments = createPayments({ env, fetch: double.fetcher, now });
  const expected: CheckoutSummary = {
    id: "cs_test_p1", paid: true, amountTotal: 3750, currency: "EUR", metadata: { kind: "reservation", reservationId: "r1" },
    paymentReference: "pi_test_1", customerEmail: "ana@example.com",
  };
  assert.deepEqual(await payments.checkout("cs_test_p1"), expected);
  assert.deepEqual([double.calls[0].url, double.calls[0].method, double.calls[0].body], ["https://api.stripe.com/v1/checkout/sessions/cs_test_p1", "GET", null]);
  assert.deepEqual(await payments.checkout("cs_test_p1"), expected);
  assert.equal(await payments.checkout("cs_test_gone"), null);
  assert.equal(await payments.checkout("../v1/refunds"), null);
  assert.equal(await createPayments({ env: {}, fetch: double.fetcher, now }).checkout("cs_test_p1"), null);
  assert.equal(double.calls.length, 3);
});

test("an unpaid session has no payment reference; the email given at checkout stands until one is entered", () => {
  const session = { id: "cs_test_u1", amount_total: 5000, currency: "gbp", metadata: { kind: "gift", amount: 50 }, payment_intent: null,
    payment_status: "unpaid", customer_email: "luis@example.com", customer_details: null };
  assert.deepEqual(sessionSummary(session, "EUR"),
    { id: "cs_test_u1", paid: false, amountTotal: 5000, currency: "GBP", metadata: { kind: "gift" }, paymentReference: null, customerEmail: "luis@example.com" });
  assert.equal(sessionSummary({ object: "checkout.session" }, "EUR"), null);
});

test("webhook signatures: a known secret, Stripe's extra entries, tampering and the 300-second window either way", async () => {
  clock.at = NOW;
  const payments = createPayments({ env, now, fetch: stripe().fetcher });
  const body = completedEvent({
    id: "cs_test_p1", object: "checkout.session", amount_total: 3750, currency: "eur", metadata: { kind: "gift" }, payment_intent: "pi_test_1",
    payment_status: "paid", customer_details: { email: "ana@example.com" },
  });
  const t = Math.floor(NOW / 1000);
  const good = `t=${t},v1=${sign(body, t)}`;
  const verified = await payments.verifyEvent(body, good);
  assert.ok(verified.ok);
  assert.deepEqual(verified.event, JSON.parse(body));
  assert.deepEqual(payments.completedCheckout(verified.event),
    { id: "cs_test_p1", paid: true, amountTotal: 3750, currency: "EUR", metadata: { kind: "gift" }, paymentReference: "pi_test_1", customerEmail: "ana@example.com" });
  // As https://docs.stripe.com/webhooks shows it: a second v1 while a secret is rolled, a v0 for sandboxes, debugging entries, any order.
  const rolled = `secret=whsec_****PzVt,v0=${sign(body, t, "whsec_sandbox")},t=${t},v1=${sign(body, t, "whsec_previous")},v1=${sign(body, t)},destination=we_1,payload=a25aefc6`;
  assert.equal((await payments.verifyEvent(body, rolled)).ok, true);
  const invalid = { ok: false, code: "INVALID_SIGNATURE" };
  assert.deepEqual(await payments.verifyEvent(body.replace("3750", "3751"), good), invalid);
  assert.deepEqual(await payments.verifyEvent(body, good.replace(/.$/, (last) => (last === "0" ? "1" : "0"))), invalid);
  assert.deepEqual(await payments.verifyEvent(body, `t=${t},v0=${sign(body, t)}`), invalid);
  assert.deepEqual(await payments.verifyEvent(body, `v1=${sign(body, t)}`), invalid);
  assert.deepEqual(await payments.verifyEvent(body, `t=${t + 1},v1=${sign(body, t)}`), invalid);
  assert.deepEqual(await payments.verifyEvent(body, `t=${t},v1=${sign(body, t, "whsec_wrong")}`), invalid);
  assert.deepEqual(await payments.verifyEvent("not an event", `t=${t},v1=${sign("not an event", t)}`), invalid);
  for (const [seconds, ok] of [[300, true], [301, false], [-300, true], [-301, false]] as const) {
    clock.at = NOW + seconds * 1000;
    assert.equal((await payments.verifyEvent(body, good)).ok, ok, `${seconds} seconds`);
  }
  clock.at = NOW;
  assert.deepEqual(parseSignature(rolled), { timestamp: t, signatures: [sign(body, t, "whsec_previous"), sign(body, t)] });
});

test("a missing signature is answered before the secret is looked for, and without the secret every event is refused", async () => {
  const unconfigured = createPayments({ env: { STRIPE_SECRET_KEY: KEY }, now });
  const body = completedEvent({ id: "cs_test_p1" });
  const t = Math.floor(NOW / 1000);
  assert.deepEqual(await unconfigured.verifyEvent(body, null), { ok: false, code: "MISSING_SIGNATURE" });
  assert.deepEqual(await unconfigured.verifyEvent(body, ""), { ok: false, code: "MISSING_SIGNATURE" });
  assert.deepEqual(await unconfigured.verifyEvent(body, `t=${t},v1=${sign(body, t)}`), { ok: false, code: "NOT_CONFIGURED" });
  assert.equal(unconfigured.completedCheckout({ type: "checkout.session.expired", data: { object: { id: "cs_test_p1" } } }), null);
});

test("refunds name the payment intent under the caller's key; a replay and charge_already_refunded are already", async () => {
  const double = stripe(
    answer(200, { id: "re_test_1", object: "refund", amount: 3750, status: "succeeded" }),
    answer(200, { id: "re_test_1", object: "refund", amount: 3750, status: "succeeded" }, { "idempotent-replayed": "true" }),
    answer(400, { error: { type: "invalid_request_error", code: "charge_already_refunded", message: "Charge ch_test_1 has already been refunded." } }),
    answer(400, { error: { type: "invalid_request_error", code: "resource_missing", message: "No such payment_intent: 'pi_test_gone'" } }),
    answer(200, { id: "re_test_2", object: "refund", amount: 1000, status: "succeeded" }),
  );
  const payments = createPayments({ env, fetch: double.fetcher, now });
  const key = "refund:665f1c2e9b1d4a0012345678";
  assert.deepEqual(await payments.refund({ paymentReference: "pi_test_1", idempotencyKey: key }), { ok: true, id: "re_test_1", already: false });
  const [first] = double.calls;
  assert.deepEqual([first.url, first.method, first.headers.get("idempotency-key")], ["https://api.stripe.com/v1/refunds", "POST", key]);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(first.body ?? "")), { payment_intent: "pi_test_1" });
  assert.deepEqual(await payments.refund({ paymentReference: "pi_test_1", idempotencyKey: key }), { ok: true, id: "re_test_1", already: true });
  assert.deepEqual(await payments.refund({ paymentReference: "pi_test_1", idempotencyKey: "refund:again" }), { ok: true, id: null, already: true });
  assert.deepEqual(await payments.refund({ paymentReference: "pi_test_gone", idempotencyKey: "refund:gone" }),
    { ok: false, code: "PROVIDER_ERROR", message: "No such payment_intent: 'pi_test_gone' (resource_missing)" });
  assert.deepEqual(await payments.refund({ paymentReference: "pi_test_2", idempotencyKey: "refund:part", amount: 1000 }), { ok: true, id: "re_test_2", already: false });
  assert.equal(new URLSearchParams(double.calls[4].body ?? "").get("amount"), "1000");
  for (const wrong of [
    { paymentReference: "", idempotencyKey: "refund:x" },
    { paymentReference: "pi_test_1", idempotencyKey: "" },
    { paymentReference: "pi_test_1", idempotencyKey: "refund:ñ" },
    { paymentReference: "pi_test_1", idempotencyKey: "refund:x", amount: 0 },
  ]) {
    assert.equal((await payments.refund(wrong)).ok, false, JSON.stringify(wrong));
  }
  assert.equal((await createPayments({ env: {}, fetch: double.fetcher, now }).refund({ paymentReference: "pi_test_1", idempotencyKey: key })).ok, false);
  assert.equal(double.calls.length, 5);
});

test("the publishable key is read from the variable the settings name; a simulated client has none", () => {
  assert.equal(createPayments({ env: { ...env, STRIPE_PUBLISHABLE_KEY: " pk_test_double\n" }, now }).publishableKey, "pk_test_double");
  assert.equal(createPayments({ env: { SHOP_PUBLISHABLE: "pk_test_other" }, settings: { publishableKeyVariable: "SHOP_PUBLISHABLE" }, now }).publishableKey, "pk_test_other");
  assert.equal(createPayments({ env, now }).publishableKey, null);
  assert.equal(createPayments({ env: { STRIPE_PUBLISHABLE_KEY: "pk_test_double" }, simulate: true, now }).publishableKey, null);
});

test("a live client has no simulated payments", () => {
  const live = createPayments({ env, now });
  const summary: CheckoutSummary = { id: "cs_test_1", paid: true, amountTotal: 3750, currency: "EUR", metadata: {}, paymentReference: "pi_test_1", customerEmail: null };
  assert.throws(() => live.simulated.complete("cs_test_1"), /simulate: true/);
  assert.throws(() => live.simulated.details("cs_test_1"), /simulate: true/);
  assert.throws(() => live.simulated.signedEvent(summary), /simulate: true/);
});

test("simulated checkouts: the page address, one store for every client, events signed as Stripe signs them", async () => {
  clock.at = NOW;
  const payments = createPayments({ simulate: true, now, simulatedCheckoutUrl: (id) => `http://localhost:3000/simulated-checkout?id=${id}` });
  const started = await payments.createCheckout(deposit());
  assert.ok(started.ok);
  assert.equal(started.url, `http://localhost:3000/simulated-checkout?id=${started.id}`);
  // The source's status route takes only ids of this form (see SOURCE.md).
  assert.match(started.id, /^cs_[A-Za-z0-9_]+$/);
  const other = createPayments({ simulate: true, now });
  const opened = await other.createCheckout(deposit());
  assert.equal(opened.ok && opened.url, `/simulated-checkout?id=${opened.ok ? opened.id : ""}`);
  const paid = other.simulated.complete(started.id);
  assert.ok(paid?.paid);
  assert.match(paid.paymentReference ?? "", /^pi_[A-Za-z0-9_]+$/);
  const event = await payments.simulated.signedEvent(paid);
  assert.equal(event.signature, await signatureFor(SIMULATED_WEBHOOK_SECRET, event.body, Math.floor(NOW / 1000)));
  const live = createPayments({ env: { STRIPE_WEBHOOK_SECRET: SIMULATED_WEBHOOK_SECRET }, now });
  const verified = await live.verifyEvent(event.body, event.signature);
  assert.ok(verified.ok);
  assert.deepEqual(live.completedCheckout(verified.event), paid);
});

test("requests are copied, with the empty values Stripe drops left out", () => {
  const metadata = JSON.parse('{"kind":"gift","message":"","__proto__":"kept as a key"}');
  const checked = checkRequest({ ...deposit(), customerEmail: "", language: "", metadata }, new Date(NOW));
  assert.ok(checked.ok);
  assert.deepEqual(Object.keys(checked.request.metadata), ["kind", "__proto__"]);
  assert.equal(Object.getPrototypeOf(checked.request.metadata), Object.prototype);
  assert.deepEqual([checked.request.customerEmail, checked.request.language, checked.request.amountTotal], [null, null, 3750]);
  assert.equal(checkoutForm(checked.request, "eur").find(([field]) => field === "metadata[__proto__]")?.[1], "kept as a key");
  assert.deepEqual(checkRefund({ paymentReference: "pi_test_1", idempotencyKey: "k".repeat(255) }),
    { ok: true, refund: { paymentReference: "pi_test_1", idempotencyKey: "k".repeat(255), amount: null } });
  assert.equal(checkRefund({ paymentReference: "pi_test_1", idempotencyKey: "k".repeat(256) }).ok, false);
  assert.equal(checkRefund({ paymentReference: "pi_test_1", idempotencyKey: " refund:x" }).ok, false);
});

test("the example takes a deposit through the simulated page and the webhook route, then refunds it", async () => {
  assert.deepEqual(await payAndRefundDeposit(), { paid: true, amountTotal: 3750, kind: "reservation", refunded: true });
});

// The live client against the local fake of Stripe's API: real HTTP to 127.0.0.1, so nothing reaches the network.
let fake: FakeStripe;
before(async () => {
  fake = await startFakeStripe({ secretKey: KEY, webhookSecret: WEBHOOK, now });
});
after(() => fake.close());
const toFake = ((input: string | URL | Request, init?: RequestInit) => fetch(String(input).replace(API, fake.url), init)) as typeof fetch;
const sheetRequest = () => ({
  lineItems: [{ name: "Booking deposit: 05/06/2026 at 10:00", amount: 3750 }, { name: "Home visit", amount: 2500, quantity: 2 }],
  customerEmail: "ana@example.com",
  metadata: { kind: "reservation", reservationId: "665f1c2e9b1d4a0012345678", note: "" },
  ephemeralKeyVersion: "2020-08-27",
});

test("a sheet payment is a customer, an ephemeral key in the app SDK's API version and a card payment intent, each under its own key", async () => {
  clock.at = NOW;
  fake.requests.length = 0;
  const payments = createPayments({ env, fetch: toFake, now });
  const sheet = await payments.createSheetPayment(sheetRequest());
  assert.ok(sheet.ok, JSON.stringify(sheet));
  const intent = fake.intents.get(sheet.id);
  assert.ok(intent);
  assert.match(sheet.id, /^pi_/);
  assert.equal(sheet.clientSecret, intent.client_secret);
  assert.equal(sheet.customer, intent.customer);
  assert.equal(fake.customers.get(sheet.customer)?.email, "ana@example.com");
  const key = [...fake.ephemeralKeys.values()].find((item) => item.secret === sheet.ephemeralKey);
  assert.deepEqual([key?.customer, key?.version], [sheet.customer, "2020-08-27"]);
  assert.deepEqual(fake.requests.map((request) => `${request.method} ${request.path}`), ["POST /v1/customers", "POST /v1/ephemeral_keys", "POST /v1/payment_intents"]);
  assert.deepEqual(fake.requests.map((request) => request.headers["stripe-version"]), [API_VERSION, "2020-08-27", API_VERSION]);
  assert.equal(new Set(fake.requests.map((request) => request.headers["idempotency-key"])).size, 3);
  assert.deepEqual(Object.fromEntries(fake.requests[2].form), {
    amount: "8750", currency: "eur", customer: sheet.customer, "payment_method_types[0]": "card",
    description: "Booking deposit: 05/06/2026 at 10:00, Home visit x 2",
    "metadata[kind]": "reservation", "metadata[reservationId]": "665f1c2e9b1d4a0012345678",
  });
  assert.deepEqual([intent.status, intent.receipt_email], ["requires_payment_method", null]);
});

test("a paid sheet payment's payment_intent.succeeded event gives the summary a completed checkout gives, and the intent is read back and refunded", async () => {
  clock.at = NOW;
  const payments = createPayments({ env, fetch: toFake, now });
  const sheet = await payments.createSheetPayment(sheetRequest());
  assert.ok(sheet.ok);
  const unpaid = await payments.checkout(sheet.id);
  assert.deepEqual([unpaid?.paid, unpaid?.paymentReference], [false, null]);
  const event = fake.succeed(sheet.id);
  const verified = await payments.verifyEvent(event.body, event.signature);
  assert.ok(verified.ok);
  const expected: CheckoutSummary = {
    id: sheet.id, paid: true, amountTotal: 8750, currency: "EUR", metadata: { kind: "reservation", reservationId: "665f1c2e9b1d4a0012345678" },
    paymentReference: sheet.id, customerEmail: null,
  };
  assert.deepEqual(payments.completedCheckout(verified.event), expected);
  assert.deepEqual(await payments.checkout(sheet.id), expected);
  assert.equal(await payments.checkout("pi_test_unknown"), null);

  const key = `refund:${sheet.id}`;
  const part = await payments.refund({ paymentReference: sheet.id, idempotencyKey: `${key}:part`, amount: 2500 });
  assert.deepEqual([part.ok, part.ok && part.already], [true, false]);
  const rest = await payments.refund({ paymentReference: sheet.id, idempotencyKey: key });
  assert.ok(rest.ok && rest.id && !rest.already);
  assert.deepEqual(await payments.refund({ paymentReference: sheet.id, idempotencyKey: key }), { ok: true, id: rest.id, already: true });
  assert.deepEqual(await payments.refund({ paymentReference: sheet.id, idempotencyKey: `${key}:again` }), { ok: true, id: null, already: true });
  const unpaidSheet = await payments.createSheetPayment(sheetRequest());
  assert.ok(unpaidSheet.ok);
  const refused = await payments.refund({ paymentReference: unpaidSheet.id, idempotencyKey: `refund:${unpaidSheet.id}` });
  assert.deepEqual([refused.ok, refused.ok || refused.code], [false, "PROVIDER_ERROR"]);
});

test("sheet payments outside the contract, or without the secret key, make no request; Stripe's refusals are PROVIDER_ERROR", async () => {
  fake.requests.length = 0;
  const payments = createPayments({ env, fetch: toFake, now });
  for (const wrong of [
    { ...sheetRequest(), ephemeralKeyVersion: "latest" },
    { ...sheetRequest(), ephemeralKeyVersion: undefined },
    { ...sheetRequest(), lineItems: [] },
    { ...sheetRequest(), successUrl: "https://shop.example.com/" },
    { ...sheetRequest(), customerEmail: "ana" },
    { ...sheetRequest(), metadata: { "line[0]": "x" } },
  ]) {
    const result = await payments.createSheetPayment(wrong as never);
    assert.deepEqual([result.ok, result.ok || result.code], [false, "INVALID_REQUEST"], JSON.stringify(wrong));
  }
  assert.deepEqual(await createPayments({ env: {}, fetch: toFake, now }).createSheetPayment(sheetRequest()),
    { ok: false, code: "NOT_CONFIGURED", message: "STRIPE_SECRET_KEY is not set" });
  assert.equal(fake.requests.length, 0);
  const small = await payments.createSheetPayment({ ...sheetRequest(), lineItems: [{ name: "Tip", amount: 10 }] });
  assert.deepEqual(small, { ok: false, code: "PROVIDER_ERROR", message: "Amount must be at least 0.50 eur (amount_too_small)" });
  const wrongKey = await createPayments({ env: { STRIPE_SECRET_KEY: "sk_test_wrong" }, fetch: toFake, now }).createSheetPayment(sheetRequest());
  assert.deepEqual([wrongKey.ok, wrongKey.ok || wrongKey.code], [false, "PROVIDER_ERROR"]);
  assert.deepEqual(checkSheet({ ...sheetRequest(), ephemeralKeyVersion: "2026-02-25.clover" }).ok, true);
});

test("only a completed checkout and a succeeded payment intent are completions", () => {
  const payments = createPayments({ env, now });
  const intent = { id: "pi_test_1", object: "payment_intent", amount: 3750, currency: "eur", metadata: { kind: "gift" }, status: "requires_payment_method" };
  assert.equal(payments.completedCheckout({ type: "payment_intent.payment_failed", data: { object: intent } }), null);
  assert.equal(payments.completedCheckout({ type: "payment_intent.created", data: { object: intent } }), null);
  assert.deepEqual(payments.completedCheckout({ type: "payment_intent.succeeded", data: { object: { ...intent, status: "succeeded", receipt_email: "ana@example.com" } } }),
    { id: "pi_test_1", paid: true, amountTotal: 3750, currency: "EUR", metadata: { kind: "gift" }, paymentReference: "pi_test_1", customerEmail: "ana@example.com" });
  assert.equal(payments.completedCheckout({ type: "payment_intent.succeeded", data: { object: { ...intent, id: "cs_test_1" } } }), null);
});

test("simulated sheet payments: the app's sheet, paid by the simulated route, its payment_intent.succeeded event and its refund", async () => {
  clock.at = NOW;
  const payments = createPayments({ simulate: true, now });
  const sheet = await payments.createSheetPayment(sheetRequest());
  assert.ok(sheet.ok);
  assert.match(sheet.id, /^pi_sim_[0-9a-f]{24}$/);
  assert.ok(sheet.clientSecret.startsWith(`${sheet.id}_secret_`) && sheet.customer.startsWith("cus_sim_") && sheet.ephemeralKey.startsWith("ek_sim_"));
  const details = await payments.simulated.details(sheet.id);
  assert.deepEqual(details && [details.kind, details.successUrl, details.cancelUrl, details.expiresAt, details.language, details.summary.amountTotal],
    ["sheet", null, null, null, null, 8750]);
  // A sheet payment does not expire as a checkout does.
  clock.at = NOW + 2 * 24 * 60 * 60 * 1000;
  const paid = payments.simulated.complete(sheet.id);
  assert.deepEqual(paid, { id: sheet.id, paid: true, amountTotal: 8750, currency: "EUR", metadata: { kind: "reservation", reservationId: "665f1c2e9b1d4a0012345678" },
    paymentReference: sheet.id, customerEmail: null });
  const event = await payments.simulated.signedEvent(paid);
  assert.equal(JSON.parse(event.body).type, "payment_intent.succeeded");
  const verified = await payments.verifyEvent(event.body, event.signature);
  assert.ok(verified.ok);
  assert.deepEqual(payments.completedCheckout(verified.event), paid);
  assert.deepEqual(await payments.refund({ paymentReference: sheet.id, idempotencyKey: `refund:${sheet.id}`, amount: 3750 }).then((refund) => refund.ok), true);
  clock.at = NOW;
});

test("the example pays a deposit with the app's payment sheet, simulated", async () => {
  assert.deepEqual(await payDepositBySheet(), { kind: "sheet", paid: true, amountTotal: 3750, event: "payment_intent.succeeded" });
});
