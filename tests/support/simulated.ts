// Simulated mode: checkouts, sheet payments, payments and refunds kept in the process, and events signed with a published
// secret, so the shop runs and is checked without a Stripe account. Never for a public site: anyone can sign events with the
// secret.
import {
  CHECKOUT_ID, COMPLETED_EVENT, INTENT_SUCCEEDED_EVENT, MAXIMUM_EXPIRY_MS, checkRefund, checkRequest, checkSheet, completedCheckout, copyMetadata,
  type CheckedLine, type CheckoutSummary, type Payments, type NativePayments, type RefundResult,
} from "../../implementation/server/checkout.ts";
import { SIGNATURE_HEADER, signatureFor, verify } from "../../implementation/server/signature.ts";
import type { SimulatedCheckout, SimulatedPayments } from "./types.ts";

type TestPayments = Payments & NativePayments & { mode: "simulated"; simulated: SimulatedPayments };

export const SIMULATED_WEBHOOK_SECRET = "whsec_simulated";

// A checkout (cs_sim_...) or a sheet payment (pi_sim_...), with what its request gave.
type Entry = {
  id: string;
  kind: "checkout" | "sheet";
  currency: string;
  lineItems: CheckedLine[];
  customerEmail: string | null;
  language: string | null;
  metadata: Record<string, string>;
  successUrl: string | null;
  cancelUrl: string | null;
  expiresAt: Date | null;
  amountTotal: number;
  createdAt: number;
  paymentReference: string | null;
};
type Refund = { id: string; paymentReference: string; amount: number | null };
type Store = {
  checkouts: Map<string, Entry>;
  byReference: Map<string, Entry>;
  refunded: Map<string, number>;
  refunds: Map<string, Refund>;
};

// One store per process, shared by every simulated client, so the checkout route, the payment page and the webhook route
// of a Next.js application (each its own module copy) see the same checkouts.
const REGISTRY = Symbol.for("clodhub.stripe-payments.simulated");

function store(): Store {
  const host = globalThis as unknown as Record<symbol, Store | undefined>;
  return (host[REGISTRY] ??= { checkouts: new Map(), byReference: new Map(), refunded: new Map(), refunds: new Map() });
}

function randomHex(bytes: number): string {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function summaryOf(entry: Entry): CheckoutSummary {
  return {
    id: entry.id,
    paid: entry.paymentReference !== null,
    amountTotal: entry.amountTotal,
    currency: entry.currency,
    metadata: copyMetadata(entry.metadata),
    paymentReference: entry.paymentReference,
    // As Stripe: a payment intent carries no email unless it was given one for the receipt.
    customerEmail: entry.kind === "checkout" ? entry.customerEmail : null,
  };
}

// As Stripe: a checkout at expiresAt, or 24 hours after creation when the request gave none; a sheet payment never.
function expired(entry: Entry, now: Date): boolean {
  if (entry.kind === "sheet") return false;
  const end = entry.expiresAt ? entry.expiresAt.getTime() : entry.createdAt + MAXIMUM_EXPIRY_MS;
  return now.getTime() >= end;
}

// The event Stripe would send, with the fields completedCheckout reads: checkout.session.completed for a checkout,
// payment_intent.succeeded for a sheet payment (pi_ ids).
function eventFor(summary: CheckoutSummary, created: number): Record<string, unknown> {
  const metadata = copyMetadata(summary.metadata);
  const currency = summary.currency.toLowerCase();
  const object = summary.id.startsWith("pi_")
    ? {
        id: summary.id, object: "payment_intent", amount: summary.amountTotal, amount_received: summary.paid ? summary.amountTotal : 0, currency,
        metadata, receipt_email: summary.customerEmail, status: summary.paid ? "succeeded" : "requires_payment_method",
      }
    : {
        id: summary.id, object: "checkout.session", amount_total: summary.amountTotal, currency,
        customer_details: summary.customerEmail === null ? null : { email: summary.customerEmail }, customer_email: summary.customerEmail, metadata,
        mode: "payment", payment_intent: summary.paymentReference, payment_status: summary.paid ? "paid" : "unpaid", status: "complete",
      };
  return {
    id: `evt_sim_${randomHex(12)}`, object: "event", created, livemode: false,
    type: summary.id.startsWith("pi_") ? INTENT_SUCCEEDED_EVENT : COMPLETED_EVENT, data: { object },
  };
}

export type SimulatedOptions = { currency: string; now: () => Date; checkoutUrl: (id: string) => string };

export function simulatedPayments(options: SimulatedOptions): TestPayments {
  const { now, checkoutUrl } = options;
  const currency = options.currency.toUpperCase();
  const shared = store();
  const find = (id: unknown) => (typeof id === "string" ? shared.checkouts.get(id) : undefined);
  const providerError = (message: string) => ({ ok: false as const, code: "PROVIDER_ERROR" as const, message });

  return {
    mode: "simulated",
    currency,
    signatureHeader: SIGNATURE_HEADER,
    publishableKey: null,

    async createCheckout(request) {
      const at = now();
      const checked = checkRequest(request, at);
      if (!checked.ok) return checked;
      const { lineItems, customerEmail, language, metadata, successUrl, cancelUrl, expiresAt, amountTotal } = checked.request;
      const id = `cs_sim_${randomHex(12)}`;
      shared.checkouts.set(id, {
        id, kind: "checkout", currency, lineItems, customerEmail, language, metadata, successUrl, cancelUrl, expiresAt, amountTotal,
        createdAt: at.getTime(), paymentReference: null,
      });
      return { ok: true, id, url: checkoutUrl(id) };
    },

    async createSheetPayment(request) {
      const checked = checkSheet(request);
      if (!checked.ok) return checked;
      const { lineItems, customerEmail, metadata, amountTotal } = checked.request;
      const id = `pi_sim_${randomHex(12)}`;
      shared.checkouts.set(id, {
        id, kind: "sheet", currency, lineItems, customerEmail, language: null, metadata, successUrl: null, cancelUrl: null, expiresAt: null,
        amountTotal, createdAt: now().getTime(), paymentReference: null,
      });
      return { ok: true, id, clientSecret: `${id}_secret_${randomHex(12)}`, customer: `cus_sim_${randomHex(7)}`, ephemeralKey: `ek_sim_${randomHex(16)}` };
    },

    verifyEvent(rawBody, signature) {
      return verify(rawBody, signature, SIMULATED_WEBHOOK_SECRET, now());
    },

    completedCheckout(event) {
      return completedCheckout(event, currency);
    },

    async checkout(id) {
      const entry = find(id);
      return entry ? summaryOf(entry) : null;
    },

    async refund(request): Promise<RefundResult> {
      const checked = checkRefund(request);
      if (!checked.ok) return providerError(checked.message);
      const { paymentReference, idempotencyKey, amount } = checked.refund;
      const earlier = shared.refunds.get(idempotencyKey);
      if (earlier) {
        if (earlier.paymentReference !== paymentReference || earlier.amount !== amount) {
          return providerError(`the idempotency key ${idempotencyKey} was first used with other values`);
        }
        return { ok: true, id: earlier.id, already: true };
      }
      const entry = shared.byReference.get(paymentReference);
      if (!entry) return providerError(`no payment ${paymentReference}`);
      const refunded = shared.refunded.get(paymentReference) ?? 0;
      const left = entry.amountTotal - refunded;
      if (left <= 0) return { ok: true, id: null, already: true };
      const value = amount ?? left;
      if (value > left) return providerError(`the refund of ${value} is more than the ${left} left of the payment`);
      const id = `re_sim_${randomHex(12)}`;
      shared.refunded.set(paymentReference, refunded + value);
      shared.refunds.set(idempotencyKey, { id, paymentReference, amount });
      return { ok: true, id, already: false };
    },

    simulated: {
      complete(id) {
        const entry = find(id);
        if (!entry) return null;
        if (entry.paymentReference === null && !expired(entry, now())) {
          // A sheet payment is refunded by its own id, as Stripe refunds a payment intent; a checkout gets the intent it paid.
          entry.paymentReference = entry.kind === "sheet" ? entry.id : `pi_sim_${randomHex(12)}`;
          shared.byReference.set(entry.paymentReference, entry);
        }
        return summaryOf(entry);
      },

      async signedEvent(summary) {
        const created = Math.floor(now().getTime() / 1000);
        const body = JSON.stringify(eventFor(summary, created));
        return { body, signature: await signatureFor(SIMULATED_WEBHOOK_SECRET, body, created) };
      },

      async details(id): Promise<SimulatedCheckout | null> {
        const entry = find(id);
        if (!entry) return null;
        return {
          kind: entry.kind,
          summary: summaryOf(entry),
          lineItems: entry.lineItems.map((line) => ({ ...line })),
          successUrl: entry.successUrl === null ? null : entry.successUrl.replaceAll(CHECKOUT_ID, entry.id),
          cancelUrl: entry.cancelUrl,
          expiresAt: entry.expiresAt ? new Date(entry.expiresAt.getTime()) : null,
          language: entry.language,
        };
      },
    },
  };
}
