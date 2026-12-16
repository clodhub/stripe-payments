// Hosted and native request validation and provider event decoding.

export type Money = { amountMinor: number; currency: string };
export type LineItem = { name: string; description?: string; amount: Money; quantity?: number };
export type CheckoutRequest = {
  idempotencyKey: string;
  requestedAt: string;
  lineItems: LineItem[];
  customerEmail?: string;
  language?: string;
  metadata: Record<string, string>;
  successUrl: string;
  cancelUrl: string;
  expiresAt?: string;
};
export type CheckoutSummary = {
  id: string;
  paid: boolean;
  status: "pending" | "paid" | "cancelled" | "failed" | "expired";
  amountTotal: Money;
  currency: string;
  metadata: Record<string, string>;
  paymentReference: string | null;
  customerEmail: string | null;
};
export type PaymentEvent = { type: string; data: unknown };
export type Failure = { ok: false; code: "INVALID_REQUEST" | "NOT_CONFIGURED" | "PROVIDER_ERROR" | "UNKNOWN_OUTCOME" | "CONFLICT"; message: string };
export type CheckoutResult = { ok: true; id: string; url: string } | Failure;
export type SheetRequest = {
  idempotencyKey: string;
  requestedAt: string;
  lineItems: LineItem[];
  customerEmail?: string;
  metadata: Record<string, string>;
  ephemeralKeyVersion: string;
};
export type SheetPayment = { id: string; clientSecret: string; customer: string; ephemeralKey: string };
export type SheetResult = ({ ok: true } & SheetPayment) | Failure;
export type CancelPaymentResult = { ok: true; payment: CheckoutSummary } | Failure;
export type VerifyResult = { ok: true; event: PaymentEvent } | { ok: false; code: "MISSING_SIGNATURE" | "NOT_CONFIGURED" | "INVALID_SIGNATURE" };
export type RefundRequest = { paymentReference: string; idempotencyKey: string; requestedAt: string; amount?: Money };
export type RefundStatus = "pending" | "succeeded" | "failed" | "cancelled";
export type RefundSummary = { id: string; paymentReference: string; amount: Money; status: RefundStatus };
export type RefundResult = { ok: true; id: string; already: boolean; status: RefundStatus } | Failure;
export interface Payments {
  readonly currency: string;
  readonly signatureHeader: string;
  createCheckout(request: CheckoutRequest): Promise<CheckoutResult>;
  verifyEvent(rawBody: string, signature: string | null): Promise<VerifyResult>;
  completedCheckout(event: PaymentEvent): CheckoutSummary | null;
  checkout(id: string): Promise<CheckoutSummary | null>;
  refund(request: RefundRequest): Promise<RefundResult>;
  refundStatus(id: string): Promise<RefundSummary | null>;
}

export interface NativePayments {
  readonly publishableKey: string | null;
  createSheetPayment(request: SheetRequest): Promise<SheetResult>;
  payment(id: string): Promise<CheckoutSummary | null>;
  cancelPayment(id: string): Promise<CancelPaymentResult>;
}

export type CheckedLine = LineItem & { quantity: number };
export type CheckedRequest = {
  idempotencyKey: string;
  requestedAt: string;
  lineItems: CheckedLine[];
  customerEmail: string | null;
  language: string | null;
  metadata: Record<string, string>;
  successUrl: string;
  cancelUrl: string;
  expiresAt: string | null;
  amountTotal: Money;
};

export const CHECKOUT_ID = "{CHECKOUT_ID}";
export const COMPLETED_EVENT = "checkout.session.completed";
export const INTENT_SUCCEEDED_EVENT = "payment_intent.succeeded";
export const MINIMUM_EXPIRY_MS = 30 * 60 * 1000;
export const MAXIMUM_EXPIRY_MS = 24 * 60 * 60 * 1000;
export const MAXIMUM_REPLAY_MS = 23 * 60 * 60 * 1000;
export const REQUEST_HASH_KEY = "clodhub_request_hash";

const REQUEST_FIELDS = new Set(["idempotencyKey", "requestedAt", "lineItems", "customerEmail", "language", "metadata", "successUrl", "cancelUrl", "expiresAt"]);
const LINE_FIELDS = new Set(["name", "description", "amount", "quantity"]);
const REFUND_FIELDS = new Set(["paymentReference", "idempotencyKey", "requestedAt", "amount"]);
const SHEET_FIELDS = new Set(["idempotencyKey", "requestedAt", "lineItems", "customerEmail", "metadata", "ephemeralKeyVersion"]);
// A Stripe API version: a date, then the release name from 2024 on (2020-08-27, 2026-02-25.clover).
export const API_VERSION_FORM = /^\d{4}-\d{2}-\d{2}(?:\.[a-z]+)?$/;
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;
const LANGUAGE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const REFERENCE = /^[A-Za-z0-9_]{1,255}$/;
// Printable ASCII without surrounding spaces: what an HTTP header carries unchanged.
const IDEMPOTENCY_KEY = /^[\x21-\x7E](?:[\x20-\x7E]{0,253}[\x21-\x7E])?$/;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// A copy that keeps every key as its own property, "__proto__" included.
export function copyMetadata(metadata: Record<string, string>): Record<string, string> {
  const copy: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    Object.defineProperty(copy, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return copy;
}

export function isAddress(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

const refused = (message: string) => ({ ok: false as const, code: "INVALID_REQUEST" as const, message });

type Checked<T> = { ok: true; value: T } | Failure;

function instant(value: unknown): value is string {
  if (typeof value !== "string" || value.startsWith("0000-") || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function repetition(request: Record<string, unknown>, now: Date): Failure | null {
  if (typeof request.idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(request.idempotencyKey)) return refused("idempotencyKey is 1 to 255 printable characters");
  if (!instant(request.requestedAt)) return refused("requestedAt uses YYYY-MM-DDTHH:mm:ss.sssZ in Coordinated Universal Time");
  const age = now.getTime() - Date.parse(request.requestedAt);
  if (!Number.isFinite(age) || age < -300000) return refused("requestedAt is in the future");
  if (age >= MAXIMUM_REPLAY_MS) return { ok: false, code: "UNKNOWN_OUTCOME", message: "The safe retry deadline has passed; check the original payment before starting another" };
  return null;
}

function money(value: unknown, currency?: string): Money | null {
  if (!isPlainObject(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, "amountMinor") || !Object.hasOwn(value, "currency")) return null;
  if (!Number.isSafeInteger(value.amountMinor) || (value.amountMinor as number) < 0
      || typeof value.currency !== "string" || !/^[A-Z]{3}$/.test(value.currency)
      || currency !== undefined && value.currency !== currency.toUpperCase()) return null;
  return { amountMinor: value.amountMinor as number, currency: value.currency };
}

function checkLines(lineItems: unknown, currency: string): Checked<{ lines: CheckedLine[]; amountTotal: Money }> {
  if (!Array.isArray(lineItems) || lineItems.length < 1 || lineItems.length > 20) return refused("lineItems holds 1 to 20 items");
  const lines: CheckedLine[] = [];
  let amountTotal = 0n;
  for (const [index, item] of lineItems.entries()) {
    const where = `lineItems[${index}]`;
    if (!isPlainObject(item)) return refused(`${where} is not an object`);
    for (const key of Object.keys(item)) if (!LINE_FIELDS.has(key)) return refused(`${where}: unknown field ${key}`);
    const { name, description, amount } = item;
    const quantity = item.quantity === undefined ? 1 : item.quantity;
    if (typeof name !== "string" || name.trim() === "" || name.length > 250) return refused(`${where}.name is 1 to 250 characters`);
    if (description !== undefined && typeof description !== "string") return refused(`${where}.description is text`);
    if (typeof description === "string" && description.length > 500) return refused(`${where}.description is at most 500 characters`);
    const price = money(amount, currency);
    if (!price || price.amountMinor < 1) return refused(`${where}.amount is a positive exact amount in the client's currency`);
    if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1) return refused(`${where}.quantity is a whole number, at least 1`);
    const line: CheckedLine = { name, amount: price, quantity };
    if (typeof description === "string" && description !== "") line.description = description;
    lines.push(line);
    amountTotal += BigInt(price.amountMinor) * BigInt(quantity);
  }
  if (amountTotal > BigInt(Number.MAX_SAFE_INTEGER)) return refused("the total is too large");
  return { ok: true, value: { lines, amountTotal: { amountMinor: Number(amountTotal), currency: currency.toUpperCase() } } };
}

function checkEmail(customerEmail: unknown): Checked<string | null> {
  if (customerEmail === undefined) return { ok: true, value: null };
  if (typeof customerEmail !== "string") return refused("customerEmail is text");
  if (customerEmail === "") return { ok: true, value: null };
  if (customerEmail.length > 800 || !EMAIL.test(customerEmail)) return refused("customerEmail is not an email address");
  return { ok: true, value: customerEmail };
}

function checkMetadata(metadata: unknown): Checked<Record<string, string>> {
  if (!isPlainObject(metadata)) return refused("metadata is an object of texts");
  const entries = Object.entries(metadata);
  if (entries.length > 50) return refused("metadata holds at most 50 keys");
  const kept: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (key.length < 1 || key.length > 40 || /[[\]]/.test(key)) return refused(`metadata key ${JSON.stringify(key)} is 1 to 40 characters without square brackets`);
    if (typeof value !== "string" || value.length > 500) return refused(`metadata ${JSON.stringify(key)} is text of at most 500 characters`);
    if (value !== "") Object.defineProperty(kept, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return { ok: true, value: kept };
}

// The request as com.clodhub/payments allows it, copied: empty description, email, language and metadata values left out.
export function checkRequest(request: unknown, now: Date, currency: string): { ok: true; request: CheckedRequest } | Failure {
  if (!isPlainObject(request)) return refused("the checkout request is not an object");
  for (const key of Object.keys(request)) if (!REQUEST_FIELDS.has(key)) return refused(`unknown field ${key}`);
  const repeated = repetition(request, now);
  if (repeated) return repeated;
  const { lineItems, customerEmail, language, metadata, successUrl, cancelUrl, expiresAt } = request;

  const lines = checkLines(lineItems, currency);
  if (!lines.ok) return lines;
  const email = checkEmail(customerEmail);
  if (!email.ok) return email;

  let code: string | null = null;
  if (language !== undefined) {
    if (typeof language !== "string") return refused("language is text");
    if (language !== "") {
      if (!LANGUAGE.test(language)) return refused("language is a language code such as en, es or pt-BR");
      code = language;
    }
  }

  const kept = checkMetadata(metadata);
  if (!kept.ok) return kept;
  if (!isAddress(successUrl)) return refused("successUrl is an absolute http or https address");
  if (!isAddress(cancelUrl)) return refused("cancelUrl is an absolute http or https address");

  let expiry: string | null = null;
  if (expiresAt !== undefined) {
    if (!instant(expiresAt)) return refused("expiresAt uses YYYY-MM-DDTHH:mm:ss.sssZ in Coordinated Universal Time");
    const ahead = Date.parse(expiresAt) - Date.parse(request.requestedAt as string);
    if (ahead < MINIMUM_EXPIRY_MS || ahead > MAXIMUM_EXPIRY_MS) return refused("expiresAt is from 30 minutes to 24 hours after requestedAt");
    expiry = expiresAt;
  }

  return {
    ok: true,
    request: {
      idempotencyKey: request.idempotencyKey as string, requestedAt: request.requestedAt as string,
      lineItems: lines.value.lines, customerEmail: email.value, language: code, metadata: kept.value, successUrl, cancelUrl, expiresAt: expiry,
      amountTotal: lines.value.amountTotal,
    },
  };
}

export type CheckedSheet = { idempotencyKey: string; requestedAt: string; lineItems: CheckedLine[]; customerEmail: string | null; metadata: Record<string, string>; ephemeralKeyVersion: string; amountTotal: Money };

// A sheet payment as com.clodhub/payments allows it, copied as checkRequest copies a checkout.
export function checkSheet(request: unknown, now: Date, currency: string): { ok: true; request: CheckedSheet } | Failure {
  if (!isPlainObject(request)) return refused("the sheet payment request is not an object");
  for (const key of Object.keys(request)) if (!SHEET_FIELDS.has(key)) return refused(`unknown field ${key}`);
  const repeated = repetition(request, now);
  if (repeated) return repeated;
  const lines = checkLines(request.lineItems, currency);
  if (!lines.ok) return lines;
  const email = checkEmail(request.customerEmail);
  if (!email.ok) return email;
  const kept = checkMetadata(request.metadata);
  if (!kept.ok) return kept;
  const version = request.ephemeralKeyVersion;
  if (typeof version !== "string" || !API_VERSION_FORM.test(version)) {
    return refused("ephemeralKeyVersion is the Stripe API version of the app's SDK, such as 2020-08-27");
  }
  return {
    ok: true,
    request: { idempotencyKey: request.idempotencyKey as string, requestedAt: request.requestedAt as string,
      lineItems: lines.value.lines, customerEmail: email.value, metadata: kept.value, ephemeralKeyVersion: version, amountTotal: lines.value.amountTotal },
  };
}

// What a sheet payment says on the provider's dashboard: its line items' names.
export function sheetDescription(lines: CheckedLine[]): string {
  const text = lines.map((line) => (line.quantity > 1 ? `${line.name} x ${line.quantity}` : line.name)).join(", ");
  return text.length > 500 ? `${text.slice(0, 497)}...` : text;
}

export type CheckedRefund = { paymentReference: string; idempotencyKey: string; requestedAt: string; amount: Money | null };

// A refund the provider would accept the form of; anything else is the provider's refusal (PROVIDER_ERROR).
export function checkRefund(request: unknown, now: Date, currency: string): { ok: true; refund: CheckedRefund } | Failure {
  if (!isPlainObject(request)) return refused("the refund request is not an object");
  for (const key of Object.keys(request)) if (!REFUND_FIELDS.has(key)) return refused(`unknown field ${key}`);
  const repeated = repetition(request, now);
  if (repeated) return repeated;
  const { paymentReference, idempotencyKey, amount } = request;
  if (typeof paymentReference !== "string" || !REFERENCE.test(paymentReference) || !paymentReference.startsWith("pi_")) return refused("paymentReference does not name a payment");
  if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
    return refused("idempotencyKey is 1 to 255 printable characters");
  }
  let value: Money | null = null;
  if (amount !== undefined) {
    value = money(amount, currency);
    if (!value || value.amountMinor < 1) return refused("amount is a positive exact amount in the client's currency");
  }
  return { ok: true, refund: { paymentReference, idempotencyKey, requestedAt: request.requestedAt as string, amount: value } };
}

function textMetadata(value: unknown): Record<string, string> {
  const metadata: Record<string, string> = {};
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string") Object.defineProperty(metadata, key, { value: item, enumerable: true, writable: true, configurable: true });
    }
  }
  return metadata;
}

function providerMoney(amount: unknown, currency: unknown): Money | null {
  return typeof currency === "string" ? money({ amountMinor: amount, currency: currency.toUpperCase() }) : null;
}

// A Stripe checkout session (from the API, a webhook event or the simulated mode) as a summary.
export function sessionSummary(session: unknown): CheckoutSummary | null {
  if (!isPlainObject(session) || typeof session.id !== "string" || !/^cs_[A-Za-z0-9_]{1,252}$/.test(session.id)) return null;
  const amountTotal = providerMoney(session.amount_total, session.currency);
  if (!amountTotal || typeof session.status !== "string" || !["open", "complete", "expired"].includes(session.status)
      || typeof session.payment_status !== "string" || !["paid", "unpaid", "no_payment_required"].includes(session.payment_status)) return null;
  const paid = session.payment_status === "paid";
  if (paid && session.status !== "complete") return null;
  const intent = session.payment_intent;
  const paymentReference = typeof intent === "string" ? intent : isPlainObject(intent) && typeof intent.id === "string" ? intent.id : null;
  if (paid && (typeof paymentReference !== "string" || !/^pi_[A-Za-z0-9_]{1,252}$/.test(paymentReference))) return null;
  const enteredEmail = isPlainObject(session.customer_details) ? session.customer_details.email : null;
  const givenEmail = session.customer_email;
  const customerEmail = typeof enteredEmail === "string" && enteredEmail !== ""
    ? enteredEmail
    : typeof givenEmail === "string" && givenEmail !== "" ? givenEmail : null;
  return {
    id: session.id,
    paid, status: paid ? "paid" : session.status === "expired" ? "expired" : "pending",
    amountTotal,
    currency: amountTotal.currency,
    metadata: textMetadata(session.metadata),
    paymentReference: paid ? paymentReference : null,
    customerEmail,
  };
}

// A Stripe payment intent (a sheet payment) as a summary: its id is also what a refund names, once it has succeeded.
export function intentSummary(intent: unknown): CheckoutSummary | null {
  if (!isPlainObject(intent) || typeof intent.id !== "string" || !/^pi_[A-Za-z0-9_]{1,252}$/.test(intent.id)) return null;
  const paid = intent.status === "succeeded";
  const amountTotal = providerMoney(paid ? intent.amount_received : intent.amount, intent.currency);
  if (!amountTotal || typeof intent.status !== "string" || !["requires_payment_method", "requires_confirmation", "requires_action", "processing", "requires_capture", "succeeded", "canceled"].includes(intent.status)) return null;
  const email = intent.receipt_email;
  return {
    id: intent.id,
    paid, status: paid ? "paid" : intent.status === "canceled" ? "cancelled" : "pending",
    amountTotal,
    currency: amountTotal.currency,
    metadata: textMetadata(intent.metadata),
    paymentReference: paid ? intent.id : null,
    customerEmail: typeof email === "string" && email !== "" ? email : null,
  };
}

export function refundSummary(value: unknown): RefundSummary | null {
  if (!isPlainObject(value) || typeof value.id !== "string" || !/^re_[A-Za-z0-9_]{1,252}$/.test(value.id)) return null;
  const amount = providerMoney(value.amount, value.currency);
  const reference = value.payment_intent;
  const paymentReference = typeof reference === "string" ? reference : isPlainObject(reference) ? reference.id : null;
  if (!amount || typeof paymentReference !== "string" || !/^pi_[A-Za-z0-9_]{1,252}$/.test(paymentReference)
      || typeof value.status !== "string" || !["pending", "requires_action", "succeeded", "failed", "canceled"].includes(value.status)) return null;
  return { id: value.id, paymentReference, amount, status: value.status === "requires_action" ? "pending" : value.status === "canceled" ? "cancelled" : value.status as RefundStatus };
}

// The summary of a completed checkout or a succeeded sheet payment; null for any other event.
export function completedCheckout(event: unknown): CheckoutSummary | null {
  if (!isPlainObject(event) || !isPlainObject(event.data)) return null;
  if (event.type === COMPLETED_EVENT) return sessionSummary(event.data.object);
  if (event.type === INTENT_SUCCEEDED_EVENT) return intentSummary(event.data.object);
  return null;
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
