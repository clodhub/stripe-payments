import { createPayments as hosted, createNativePayments, settingsFrom } from '../../implementation/server/index.ts';
import { simulatedPayments } from './simulated.ts';

export function createPayments(options: Record<string, any> = {}) {
  const { simulate, simulatedCheckoutUrl, ...provider } = options;
  if (simulatedCheckoutUrl !== undefined && typeof simulatedCheckoutUrl !== 'function') throw new RangeError('simulatedCheckoutUrl is a function');
  if (simulate) return simulatedPayments({
    currency: settingsFrom(options.settings ?? {}).currency,
    now: options.now ?? (() => new Date()),
    checkoutUrl: simulatedCheckoutUrl ?? ((id: string) => `/simulated-checkout?id=${encodeURIComponent(id)}`),
  });
  const refuse = () => { throw new Error('Simulation is test support'); };
  return { ...hosted(provider), ...createNativePayments(provider), mode: 'live', simulated: { complete: refuse, signedEvent: refuse, details: refuse } };
}
