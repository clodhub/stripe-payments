import type { CheckoutSummary, LineItem } from '../../implementation/server/index.ts';

export type SimulatedCheckout = {
  kind: 'checkout' | 'sheet';
  summary: CheckoutSummary;
  lineItems: Array<LineItem & { quantity: number }>;
  successUrl: string | null;
  cancelUrl: string | null;
  expiresAt: Date | null;
  language: string | null;
};
export interface SimulatedPayments {
  complete(id: string): CheckoutSummary | null;
  signedEvent(summary: CheckoutSummary): Promise<{ body: string; signature: string }>;
  details(id: string): Promise<SimulatedCheckout | null>;
}
