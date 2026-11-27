import { createPayments } from "../implementation/server/index.ts";

// Example Studio takes a booking deposit: the reserve route starts a checkout, the simulated payment page pays it, the webhook
// route reads the signed event, and the owner's cancellation refunds it. A live client (simulate left out) does the same with Stripe.
export async function payAndRefundDeposit(): Promise<{ paid: boolean; amountTotal: number; kind: string; refunded: boolean }> {
  const payments = createPayments({ simulate: true });
  const reservationId = crypto.randomUUID();
  const checkout = await payments.createCheckout({
    lineItems: [{ name: "Booking deposit: 05/06/2026 at 10:00", description: "Relaxing Massage, 60 minutes", amount: 3750 }],
    customerEmail: "ana@example.com",
    language: "en",
    metadata: { kind: "reservation", reservationId },
    successUrl: "http://localhost:3000/en/reserve/success?checkout={CHECKOUT_ID}",
    cancelUrl: "http://localhost:3000/en/reserve/cancelled",
    expiresAt: new Date(Date.now() + 35 * 60 * 1000),
  });
  if (!checkout.ok) throw new Error(checkout.message);

  // The simulated payment page: what it shows, then the customer pays.
  const page = await payments.simulated.details(checkout.id);
  if (!page) throw new Error("no such checkout");
  const summary = payments.simulated.complete(checkout.id);
  if (!summary?.paid) throw new Error("the checkout has expired");

  // What the provider would post to the webhook route, and the route reading it.
  const event = await payments.simulated.signedEvent(summary);
  const request = new Request("http://localhost:3000/api/payments/webhook", {
    method: "POST", body: event.body, headers: { "content-type": "application/json", [payments.signatureHeader]: event.signature },
  });
  const verified = await payments.verifyEvent(await request.text(), request.headers.get(payments.signatureHeader));
  if (!verified.ok) throw new Error(verified.code);
  const completed = payments.completedCheckout(verified.event);
  if (!completed?.paymentReference) throw new Error("not a completed checkout");

  const refund = await payments.refund({ paymentReference: completed.paymentReference, idempotencyKey: `refund:${reservationId}` });
  return { paid: completed.paid, amountTotal: completed.amountTotal, kind: completed.metadata.kind, refunded: refund.ok && !refund.already };
}

// The same deposit paid from Example Studio's app: the booking route answers the sheet's parameters (simulated while the site is
// not live, so the app shows its simulated sheet), the app's simulate call pays it, and the webhook route reads the
// payment_intent.succeeded event as it reads a completed checkout.
export async function payDepositBySheet(): Promise<{ kind: string; paid: boolean; amountTotal: number; event: string }> {
  const payments = createPayments({ simulate: true });
  const sheet = await payments.createSheetPayment({
    lineItems: [{ name: "Booking deposit: 05/06/2026 at 10:00", amount: 3750 }],
    customerEmail: "ana@example.com",
    metadata: { kind: "reservation", reservationId: crypto.randomUUID() },
    // The Stripe API version of the app's SDK, sent by the app with its booking.
    ephemeralKeyVersion: "2020-08-27",
  });
  if (!sheet.ok) throw new Error(sheet.message);
  const details = await payments.simulated.details(sheet.id);
  const summary = payments.simulated.complete(sheet.id);
  if (!details || !summary?.paid) throw new Error("the sheet payment was not paid");
  const event = await payments.simulated.signedEvent(summary);
  const verified = await payments.verifyEvent(event.body, event.signature);
  if (!verified.ok) throw new Error(verified.code);
  const completed = payments.completedCheckout(verified.event);
  if (!completed) throw new Error("not a completed payment");
  return { kind: details.kind, paid: completed.paid, amountTotal: completed.amountTotal, event: verified.event.type };
}
