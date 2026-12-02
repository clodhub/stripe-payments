// Live mode: Stripe's REST API through fetch, with form-encoded parameters.
import {
  CHECKOUT_ID, checkRefund, checkRequest, checkSheet, completedCheckout, describe, intentSummary, isPlainObject, sessionSummary, sheetDescription,
  type CheckedRequest, type CheckedSheet, type CheckoutResult, type Payments, type RefundResult, type SheetResult,
} from "./checkout.ts";
import { SIGNATURE_HEADER, verify } from "./signature.ts";

export const API = "https://api.stripe.com";
// The API version the source's stripe package (20.4.1) sends, so responses keep the shape the source read.
export const API_VERSION = "2026-02-25.clover";
// As the stripe package: 80 seconds per attempt, and two more attempts after a lost connection, a conflict or a server error.
const TIMEOUT_MS = 80_000;
const RETRIES = 2;

// The languages of Stripe Checkout's payment page (the locale parameter of POST /v1/checkout/sessions).
const LOCALES = ["bg", "cs", "da", "de", "el", "en", "en-GB", "es", "es-419", "et", "fi", "fil", "fr", "fr-CA", "hr", "hu", "id", "it", "ja",
  "ko", "lt", "lv", "ms", "mt", "nb", "nl", "pl", "pt", "pt-BR", "ro", "ru", "sk", "sl", "sv", "th", "tr", "vi", "zh", "zh-HK", "zh-TW"];
const LOCALE_BY_LOWER = new Map(LOCALES.map((locale) => [locale.toLowerCase(), locale]));

// The page language for a language code: the same one, else its first part (en-US gives en), else the browser's (auto).
export function stripeLocale(language: string | null): string {
  if (!language) return "auto";
  return LOCALE_BY_LOWER.get(language.toLowerCase()) ?? LOCALE_BY_LOWER.get(language.split("-")[0].toLowerCase()) ?? "auto";
}

// The source's checkout: card payments only, adaptive pricing off, the page language, the customer's email, the expiry
// (see SOURCE.md); and Managed Payments off.
export function checkoutForm(request: CheckedRequest, currency: string): Array<[string, string]> {
  const fields: Array<[string, string]> = [
    ["mode", "payment"],
    // The shop is the seller and handles its own tax, so Managed Payments stays off, also where an account turns it on by default.
    ["managed_payments[enabled]", "false"],
    ["payment_method_types[0]", "card"], ["adaptive_pricing[enabled]", "false"], ["locale", stripeLocale(request.language)],
  ];
  request.lineItems.forEach((line, index) => {
    const item = `line_items[${index}]`;
    fields.push([`${item}[price_data][currency]`, currency], [`${item}[price_data][product_data][name]`, line.name]);
    if (line.description) fields.push([`${item}[price_data][product_data][description]`, line.description]);
    fields.push([`${item}[price_data][unit_amount]`, String(line.amount)], [`${item}[quantity]`, String(line.quantity)]);
  });
  for (const [key, value] of Object.entries(request.metadata)) fields.push([`metadata[${key}]`, value]);
  if (request.customerEmail) fields.push(["customer_email", request.customerEmail]);
  fields.push(["success_url", request.successUrl.replaceAll(CHECKOUT_ID, "{CHECKOUT_SESSION_ID}")], ["cancel_url", request.cancelUrl]);
  if (request.expiresAt) fields.push(["expires_at", String(Math.floor(request.expiresAt.getTime() / 1000))]);
  return fields;
}

// A payment for the app's payment sheet: cards only, as the checkout, charged to the customer the sheet's ephemeral key is for.
export function intentForm(request: CheckedSheet, currency: string, customer: string): Array<[string, string]> {
  const fields: Array<[string, string]> = [
    ["amount", String(request.amountTotal)], ["currency", currency], ["customer", customer], ["payment_method_types[0]", "card"],
    ["description", sheetDescription(request.lineItems)],
  ];
  for (const [key, value] of Object.entries(request.metadata)) fields.push([`metadata[${key}]`, value]);
  return fields;
}

type Reply = { status: number; headers: Headers; body: unknown };

const pause = (attempt: number) => new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));

// Every request names the API version whose answers this code reads, except an ephemeral key, which names the app SDK's.
async function call(fetcher: typeof fetch, key: string, method: "GET" | "POST", path: string, fields: Array<[string, string]> | null,
  idempotencyKey: string | null, version: string = API_VERSION): Promise<Reply | { failure: string }> {
  const headers: Record<string, string> = { Authorization: `Bearer ${key}`, "Stripe-Version": version };
  if (fields) headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const body = fields ? new URLSearchParams(fields).toString() : undefined;
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetcher(`${API}${path}`, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      if (attempt < RETRIES) {
        await pause(attempt);
        continue;
      }
      return { failure: `Stripe could not be reached: ${describe(error)}` };
    }
    const advice = response.headers.get("stripe-should-retry");
    if (attempt < RETRIES && advice !== "false" && (advice === "true" || response.status === 409 || response.status >= 500)) {
      await response.arrayBuffer().catch(() => undefined);
      await pause(attempt);
      continue;
    }
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    return { status: response.status, headers: response.headers, body: parsed };
  }
}

const succeeded = (reply: Reply) => reply.status >= 200 && reply.status < 300;

function stripeError(reply: Reply): { code: string | null; message: string } {
  const error = isPlainObject(reply.body) && isPlainObject(reply.body.error) ? reply.body.error : null;
  const code = error && typeof error.code === "string" ? error.code : null;
  const message = error && typeof error.message === "string" ? error.message : `Stripe answered ${reply.status}`;
  return { code, message: code ? `${message} (${code})` : message };
}

function notSimulated(): never {
  throw new Error("simulated payments need a client created with simulate: true");
}

export type LiveOptions = {
  currency: string;
  secretKeyVariable: string;
  webhookSecretVariable: string;
  publishableKeyVariable: string;
  env: Record<string, string | undefined>;
  fetcher: typeof fetch;
  now: () => Date;
};

export function livePayments(options: LiveOptions): Payments {
  const { env, fetcher, now } = options;
  const currency = options.currency.toUpperCase();
  const read = (name: string) => {
    const value = env[name];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  };
  const notConfigured = (name: string) => ({ ok: false as const, code: "NOT_CONFIGURED" as const, message: `${name} is not set` });
  const providerError = (message: string) => ({ ok: false as const, code: "PROVIDER_ERROR" as const, message });

  const object = (reply: Reply | { failure: string }, prefix: string): { ok: true; body: Record<string, unknown> } | ReturnType<typeof providerError> => {
    if ("failure" in reply) return providerError(reply.failure);
    if (!succeeded(reply) || !isPlainObject(reply.body) || typeof reply.body.id !== "string" || !reply.body.id.startsWith(prefix)) {
      return providerError(stripeError(reply as Reply).message);
    }
    return { ok: true, body: reply.body };
  };

  return {
    mode: "live",
    currency,
    signatureHeader: SIGNATURE_HEADER,
    publishableKey: read(options.publishableKeyVariable),

    async createCheckout(request): Promise<CheckoutResult> {
      const checked = checkRequest(request, now());
      if (!checked.ok) return checked;
      const key = read(options.secretKeyVariable);
      if (!key) return notConfigured(options.secretKeyVariable);
      // One key for every attempt, so a retried request cannot create a second checkout.
      const reply = await call(fetcher, key, "POST", "/v1/checkout/sessions", checkoutForm(checked.request, options.currency), crypto.randomUUID());
      if ("failure" in reply) return providerError(reply.failure);
      if (!succeeded(reply) || !isPlainObject(reply.body) || typeof reply.body.id !== "string" || typeof reply.body.url !== "string") {
        return providerError(stripeError(reply).message);
      }
      return { ok: true, id: reply.body.id, url: reply.body.url };
    },

    // A customer, an ephemeral key for the app's SDK and a payment intent, each under its own idempotency key
    // (Stripe's PaymentSheet integration).
    async createSheetPayment(request): Promise<SheetResult> {
      const checked = checkSheet(request);
      if (!checked.ok) return checked;
      const key = read(options.secretKeyVariable);
      if (!key) return notConfigured(options.secretKeyVariable);
      const sheet = checked.request;
      const customerFields: Array<[string, string]> = sheet.customerEmail ? [["email", sheet.customerEmail]] : [];
      const customer = object(await call(fetcher, key, "POST", "/v1/customers", customerFields, crypto.randomUUID()), "cus_");
      if (!customer.ok) return customer;
      const customerId = customer.body.id as string;
      const ephemeral = await call(fetcher, key, "POST", "/v1/ephemeral_keys", [["customer", customerId]], crypto.randomUUID(), sheet.ephemeralKeyVersion);
      const ephemeralKey = object(ephemeral, "ephkey_");
      if (!ephemeralKey.ok) return ephemeralKey;
      if (typeof ephemeralKey.body.secret !== "string") return providerError("Stripe gave an ephemeral key without its secret");
      const intent = object(await call(fetcher, key, "POST", "/v1/payment_intents", intentForm(sheet, options.currency, customerId), crypto.randomUUID()), "pi_");
      if (!intent.ok) return intent;
      if (typeof intent.body.client_secret !== "string") return providerError("Stripe gave a payment intent without its client secret");
      return { ok: true, id: intent.body.id as string, clientSecret: intent.body.client_secret, customer: customerId, ephemeralKey: ephemeralKey.body.secret };
    },

    verifyEvent(rawBody, signature) {
      return verify(rawBody, signature, read(options.webhookSecretVariable), now());
    },

    completedCheckout(event) {
      return completedCheckout(event, currency);
    },

    async checkout(id) {
      if (typeof id !== "string" || !/^[A-Za-z0-9_]{1,255}$/.test(id)) return null;
      const key = read(options.secretKeyVariable);
      if (!key) return null;
      const intent = id.startsWith("pi_");
      const reply = await call(fetcher, key, "GET", intent ? `/v1/payment_intents/${id}` : `/v1/checkout/sessions/${id}`, null, null);
      if ("failure" in reply || !succeeded(reply)) return null;
      return intent ? intentSummary(reply.body, currency) : sessionSummary(reply.body, currency);
    },

    // The source refunded a payment intent under the key refund:<reservation id> and counted charge_already_refunded as
    // refunded.
    async refund(request): Promise<RefundResult> {
      const checked = checkRefund(request);
      if (!checked.ok) return providerError(checked.message);
      const key = read(options.secretKeyVariable);
      if (!key) return notConfigured(options.secretKeyVariable);
      const { paymentReference, idempotencyKey, amount } = checked.refund;
      const fields: Array<[string, string]> = [["payment_intent", paymentReference]];
      if (amount !== null) fields.push(["amount", String(amount)]);
      const reply = await call(fetcher, key, "POST", "/v1/refunds", fields, idempotencyKey);
      if ("failure" in reply) return providerError(reply.failure);
      if (succeeded(reply) && isPlainObject(reply.body) && typeof reply.body.id === "string") {
        return { ok: true, id: reply.body.id, already: reply.headers.get("idempotent-replayed") === "true" };
      }
      const error = stripeError(reply);
      if (error.code === "charge_already_refunded") return { ok: true, id: null, already: true };
      return providerError(error.message);
    },

    simulated: { complete: notSimulated, signedEvent: notSimulated, details: notSimulated },
  };
}
