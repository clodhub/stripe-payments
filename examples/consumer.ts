import type { CheckoutSummary, Money, NativePayments, Payments } from "../implementation/server/index.ts";

type DurableIntent = { bookingId: string; idempotencyKey: string; requestedAt: string; amount: Money };

export async function startHostedDeposit(payments: Payments, intent: DurableIntent & {
  expiresAt: string; successUrl: string; cancelUrl: string;
}) {
  return payments.createCheckout({
    idempotencyKey: intent.idempotencyKey,
    requestedAt: intent.requestedAt,
    lineItems: [{ name: "Example booking deposit", amount: intent.amount }],
    metadata: { kind: "booking", bookingId: intent.bookingId },
    successUrl: intent.successUrl,
    cancelUrl: intent.cancelUrl,
    expiresAt: intent.expiresAt,
  });
}

export async function startNativeDeposit(payments: NativePayments, intent: DurableIntent, ephemeralKeyVersion: string) {
  return payments.createSheetPayment({
    idempotencyKey: intent.idempotencyKey,
    requestedAt: intent.requestedAt,
    lineItems: [{ name: "Example booking deposit", amount: intent.amount }],
    metadata: { kind: "booking", bookingId: intent.bookingId },
    ephemeralKeyVersion,
  });
}

export async function refundDeposit(payments: Payments, completed: CheckoutSummary, intent: {
  idempotencyKey: string; requestedAt: string;
}) {
  if (!completed.paid || !completed.paymentReference) throw new Error("A verified paid deposit is required");
  return payments.refund({
    paymentReference: completed.paymentReference,
    idempotencyKey: intent.idempotencyKey,
    requestedAt: intent.requestedAt,
    amount: completed.amountTotal,
  });
}
