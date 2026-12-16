// Live mode: Stripe's REST API through fetch, with form-encoded parameters.
import { createHash } from "node:crypto";
import {
  CHECKOUT_ID, REQUEST_HASH_KEY, checkRefund, checkRequest, checkSheet, completedCheckout, describe, intentSummary, isAddress, isPlainObject, refundSummary, sessionSummary, sheetDescription,
  type CheckedRequest, type CheckedSheet, type CheckoutResult, type Failure, type Payments, type NativePayments, type RefundResult, type SheetResult,
} from "./checkout.ts";
import { SIGNATURE_HEADER, verify } from "./signature.ts";

export const API = "https://api.stripe.com";
// The API version the source's stripe package (20.4.1) sends, so responses keep the shape the source read.
export const API_VERSION = "2026-02-25.clover";
const TIMEOUT_MS = 8_000;

const operationKey = (key: string, operation: string) => createHash("sha256").update(`clodhub/stripe-payments/${operation}\0${key}`).digest("hex");
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (isPlainObject(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
  return value;
}
const requestHash = (value: unknown) => createHash("sha256").update(JSON.stringify(ordered(value))).digest("hex");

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
    fields.push([`${item}[price_data][unit_amount]`, String(line.amount.amountMinor)], [`${item}[quantity]`, String(line.quantity)]);
  });
  for (const [key, value] of Object.entries(request.metadata)) fields.push([`metadata[${key}]`, value]);
  fields.push(["client_reference_id", requestHash(request)]);
  if (request.customerEmail) fields.push(["customer_email", request.customerEmail]);
  fields.push(["success_url", request.successUrl.replaceAll(CHECKOUT_ID, "{CHECKOUT_SESSION_ID}")], ["cancel_url", request.cancelUrl]);
  if (request.expiresAt) fields.push(["expires_at", String(Math.floor(Date.parse(request.expiresAt) / 1000))]);
  return fields;
}

// A payment for the app's payment sheet: cards only, as the checkout, charged to the customer the sheet's ephemeral key is for.
export function intentForm(request: CheckedSheet, currency: string, customer: string): Array<[string, string]> {
  const fields: Array<[string, string]> = [
    ["amount", String(request.amountTotal.amountMinor)], ["currency", currency], ["customer", customer], ["payment_method_types[0]", "card"],
    ["description", sheetDescription(request.lineItems)],
  ];
  for (const [key, value] of Object.entries(request.metadata)) fields.push([`metadata[${key}]`, value]);
  return fields;
}

type Reply = { status: number; headers: Headers; body: unknown };
type LostReply = { failure: string; unknownOutcome: boolean };

// Every request names the API version whose answers this code reads, except an ephemeral key, which names the app SDK's.
async function call(fetcher: typeof fetch, key: string, method: "GET" | "POST", path: string, fields: Array<[string, string]> | null,
  idempotencyKey: string | null, version: string = API_VERSION): Promise<Reply | LostReply> {
  const headers: Record<string, string> = { Authorization: `Bearer ${key}`, "Stripe-Version": version };
  if (fields) headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const body = fields ? new URLSearchParams(fields).toString() : undefined;
  try {
    const response = await fetcher(`${API}${path}`, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const parsed: unknown = await response.json().catch(() => null);
    return { status: response.status, headers: response.headers, body: parsed };
  } catch (error) {
    return { failure: `Stripe could not be reached: ${describe(error)}`, unknownOutcome: method === "POST" };
  }
}

const succeeded = (reply: Reply) => reply.status >= 200 && reply.status < 300;

function stripeError(reply: Reply): { code: string | null; type: string | null; message: string } {
  const error = isPlainObject(reply.body) && isPlainObject(reply.body.error) ? reply.body.error : null;
  const code = error && typeof error.code === "string" ? error.code : null;
  const message = error && typeof error.message === "string" ? error.message : `Stripe answered ${reply.status}`;
  return { code, type: error && typeof error.type === "string" ? error.type : null, message: code ? `${message} (${code})` : message };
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

export function livePayments(options: LiveOptions): Payments & NativePayments {
  const { env, fetcher, now } = options;
  const currency = options.currency.toUpperCase();
  const read = (name: string) => {
    const value = env[name];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  };
  const notConfigured = (name: string) => ({ ok: false as const, code: "NOT_CONFIGURED" as const, message: `${name} is not set` });
  const failure = (code: Failure["code"], message: string): Failure => {
    for (const value of [read(options.secretKeyVariable), read(options.webhookSecretVariable)]) {
      if (value) message = message.replaceAll(value, "[redacted]");
    }
    return { ok: false, code, message };
  };
  const writeError = (reply: Reply | LostReply): Failure => {
    if ("failure" in reply) return failure(reply.unknownOutcome ? "UNKNOWN_OUTCOME" : "PROVIDER_ERROR", reply.failure);
    const error = stripeError(reply);
    if (error.type === "idempotency_error") return failure("CONFLICT", error.message);
    if (reply.status === 409 || reply.status >= 500 || succeeded(reply)) return failure("UNKNOWN_OUTCOME", error.message);
    return failure(reply.status === 400 ? "INVALID_REQUEST" : "PROVIDER_ERROR", error.message);
  };

  const object = (reply: Reply | LostReply, prefix: string): { ok: true; body: Record<string, unknown> } | Failure => {
    if ("failure" in reply) return writeError(reply);
    if (!succeeded(reply) || !isPlainObject(reply.body) || typeof reply.body.id !== "string" || !reply.body.id.startsWith(prefix)
        || reply.body.id.length <= prefix.length || !/^[A-Za-z0-9_]{1,255}$/.test(reply.body.id)) {
      return writeError(reply);
    }
    return { ok: true, body: reply.body };
  };

  return {
    currency,
    signatureHeader: SIGNATURE_HEADER,
    publishableKey: read(options.publishableKeyVariable),

    async createCheckout(request): Promise<CheckoutResult> {
      const checked = checkRequest(request, now(), currency);
      if (!checked.ok) return checked;
      const key = read(options.secretKeyVariable);
      if (!key) return notConfigured(options.secretKeyVariable);
      const reply = await call(fetcher, key, "POST", "/v1/checkout/sessions", checkoutForm(checked.request, options.currency),
        operationKey(checked.request.idempotencyKey, "hosted/checkout"));
      if ("failure" in reply) return writeError(reply);
      if (!succeeded(reply) || !isPlainObject(reply.body) || typeof reply.body.id !== "string" || !reply.body.id.startsWith("cs_") || !isAddress(reply.body.url)) {
        return writeError(reply);
      }
      const summary = sessionSummary(reply.body);
      if (!summary || summary.amountTotal.currency !== checked.request.amountTotal.currency
          || summary.amountTotal.amountMinor !== checked.request.amountTotal.amountMinor) return writeError(reply);
      return { ok: true, id: reply.body.id, url: reply.body.url };
    },

    // A customer, an ephemeral key for the app's SDK and a payment intent, each under its own idempotency key
    // (Stripe's PaymentSheet integration).
    async createSheetPayment(request): Promise<SheetResult> {
      const checked = checkSheet(request, now(), currency);
      if (!checked.ok) return checked;
      const key = read(options.secretKeyVariable);
      if (!key) return notConfigured(options.secretKeyVariable);
      const sheet = checked.request;
      const customerFields: Array<[string, string]> = sheet.customerEmail ? [["email", sheet.customerEmail]] : [];
      customerFields.push([`metadata[${REQUEST_HASH_KEY}]`, requestHash(sheet)]);
      const customer = object(await call(fetcher, key, "POST", "/v1/customers", customerFields, operationKey(sheet.idempotencyKey, "native/customer")), "cus_");
      if (!customer.ok) return customer;
      const customerId = customer.body.id as string;
      const ephemeral = await call(fetcher, key, "POST", "/v1/ephemeral_keys", [["customer", customerId]],
        operationKey(sheet.idempotencyKey, "native/ephemeral-key"), sheet.ephemeralKeyVersion);
      const ephemeralKey = object(ephemeral, "ephkey_");
      if (!ephemeralKey.ok) return ephemeralKey;
      if (typeof ephemeralKey.body.secret !== "string" || !ephemeralKey.body.secret) return failure("UNKNOWN_OUTCOME", "Stripe gave an ephemeral key without its secret");
      const intent = object(await call(fetcher, key, "POST", "/v1/payment_intents", intentForm(sheet, options.currency, customerId),
        operationKey(sheet.idempotencyKey, "native/payment")), "pi_");
      if (!intent.ok) return intent;
      if (typeof intent.body.client_secret !== "string" || !intent.body.client_secret) return failure("UNKNOWN_OUTCOME", "Stripe gave a payment intent without its client secret");
      const summary = intentSummary(intent.body);
      if (!summary || summary.amountTotal.currency !== sheet.amountTotal.currency
          || summary.amountTotal.amountMinor !== sheet.amountTotal.amountMinor) return failure("UNKNOWN_OUTCOME", "Stripe returned an unexpected payment amount");
      return { ok: true, id: intent.body.id as string, clientSecret: intent.body.client_secret, customer: customerId, ephemeralKey: ephemeralKey.body.secret };
    },

    verifyEvent(rawBody, signature) {
      return verify(rawBody, signature, read(options.webhookSecretVariable), now());
    },

    completedCheckout(event) {
      return completedCheckout(event);
    },

    async checkout(id) {
      if (typeof id !== "string" || !/^cs_[A-Za-z0-9_]{1,252}$/.test(id)) return null;
      const key = read(options.secretKeyVariable);
      if (!key) return null;
      const reply = await call(fetcher, key, "GET", `/v1/checkout/sessions/${id}`, null, null);
      if ("failure" in reply || !succeeded(reply)) return null;
      const summary = sessionSummary(reply.body);
      return summary?.id === id ? summary : null;
    },

    async payment(id) {
      if (typeof id !== "string" || !/^pi_[A-Za-z0-9_]{1,252}$/.test(id)) return null;
      const key = read(options.secretKeyVariable);
      if (!key) return null;
      const reply = await call(fetcher, key, "GET", `/v1/payment_intents/${id}`, null, null);
      if ("failure" in reply || !succeeded(reply)) return null;
      const summary = intentSummary(reply.body);
      return summary?.id === id ? summary : null;
    },

    async cancelPayment(id) {
      if (typeof id !== "string" || !/^pi_[A-Za-z0-9_]{1,252}$/.test(id)) return failure("INVALID_REQUEST", "The native payment reference is invalid");
      const key = read(options.secretKeyVariable);
      if (!key) return notConfigured(options.secretKeyVariable);
      const reply = await call(fetcher, key, "POST", `/v1/payment_intents/${id}/cancel`,
        [["cancellation_reason", "abandoned"]], operationKey(id, "native/cancel"));
      if ("failure" in reply) return writeError(reply);
      const payment = succeeded(reply) ? intentSummary(reply.body) : null;
      if (payment?.id === id) return { ok: true, payment };
      if (reply.status === 400) {
        const found = await call(fetcher, key, "GET", `/v1/payment_intents/${id}`, null, null);
        const current = "failure" in found || !succeeded(found) ? null : intentSummary(found.body);
        if (current?.id === id) return { ok: true, payment: current };
      }
      return writeError(reply);
    },

    async refund(request): Promise<RefundResult> {
      const checked = checkRefund(request, now(), currency);
      if (!checked.ok) return checked;
      const key = read(options.secretKeyVariable);
      if (!key) return notConfigured(options.secretKeyVariable);
      const { paymentReference, idempotencyKey, amount } = checked.refund;
      const fields: Array<[string, string]> = [["payment_intent", paymentReference], [`metadata[${REQUEST_HASH_KEY}]`, requestHash(checked.refund)]];
      if (amount !== null) fields.push(["amount", String(amount.amountMinor)]);
      const reply = await call(fetcher, key, "POST", "/v1/refunds", fields, operationKey(idempotencyKey, "refund"));
      if ("failure" in reply) return writeError(reply);
      const summary = succeeded(reply) ? refundSummary(reply.body) : null;
      if (summary && summary.paymentReference === paymentReference && summary.amount.currency === currency
          && (amount === null || summary.amount.amountMinor === amount.amountMinor)) {
        return { ok: true, id: summary.id, status: summary.status, already: reply.headers.get("idempotent-replayed") === "true" };
      }
      const error = stripeError(reply);
      if (error.code === "charge_already_refunded") return failure("CONFLICT", "The payment was already refunded; reconcile the provider's recorded refunds");
      return writeError(reply);
    },

    async refundStatus(id) {
      if (typeof id !== "string" || !/^re_[A-Za-z0-9_]{1,252}$/.test(id)) return null;
      const key = read(options.secretKeyVariable);
      if (!key) return null;
      const reply = await call(fetcher, key, "GET", `/v1/refunds/${id}`, null, null);
      if ("failure" in reply || !succeeded(reply)) return null;
      const summary = refundSummary(reply.body);
      return summary?.id === id ? summary : null;
    },
  };
}
