import type { Payments } from "./checkout.ts";
import { rawSettings } from "./settings.ts";
import { simulatedPayments } from "./simulated.ts";
import { livePayments } from "./stripe.ts";

export type StripePaymentsSettings = { currency: string; secretKeyVariable: string; webhookSecretVariable: string; publishableKeyVariable: string };

export const DEFAULT_SETTINGS: StripePaymentsSettings = {
  currency: "eur",
  secretKeyVariable: "STRIPE_SECRET_KEY",
  webhookSecretVariable: "STRIPE_WEBHOOK_SECRET",
  publishableKeyVariable: "STRIPE_PUBLISHABLE_KEY",
};

// A value still in its {{name}} form (the source, before installation renders it) takes the default.
const unrendered = (value: unknown) => typeof value === "string" && /^\{\{[A-Za-z][A-Za-z0-9_.-]*\}\}$/.test(value);
const ENVIRONMENT = /^[A-Z][A-Z0-9_]{0,63}$/;
const VARIABLES = {
  secretKeyVariable: "STRIPE_SECRET_KEY",
  webhookSecretVariable: "STRIPE_WEBHOOK_SECRET",
  publishableKeyVariable: "STRIPE_PUBLISHABLE_KEY",
} as const;

export function settingsFrom(raw: { [K in keyof StripePaymentsSettings]?: unknown }): StripePaymentsSettings {
  const pick = (name: keyof StripePaymentsSettings) => (raw[name] === undefined || unrendered(raw[name]) ? DEFAULT_SETTINGS[name] : raw[name]);
  const currency = pick("currency");
  if (typeof currency !== "string" || !/^[A-Za-z]{3}$/.test(currency)) throw new RangeError("currency is a three-letter ISO 4217 code such as eur");
  const variable = (name: keyof typeof VARIABLES): string => {
    const value = pick(name);
    if (typeof value !== "string" || !ENVIRONMENT.test(value)) throw new RangeError(`${name} is an environment variable name such as ${VARIABLES[name]}`);
    return value;
  };
  return {
    currency: currency.toLowerCase(),
    secretKeyVariable: variable("secretKeyVariable"),
    webhookSecretVariable: variable("webhookSecretVariable"),
    publishableKeyVariable: variable("publishableKeyVariable"),
  };
}

export const installedSettings = (): StripePaymentsSettings => settingsFrom(rawSettings);

export type CreateOptions = {
  env?: Record<string, string | undefined>;
  settings?: Partial<StripePaymentsSettings>;
  fetch?: typeof fetch;
  now?: () => Date;
  simulate?: boolean;
  simulatedCheckoutUrl?: (id: string) => string;
};

const pagePath = (id: string) => `/simulated-checkout?id=${encodeURIComponent(id)}`;

// A payments client with the installed settings: live with Stripe, or simulated when options.simulate is true.
export function createPayments(options: CreateOptions = {}): Payments {
  const settings = settingsFrom({ ...installedSettings(), ...options.settings });
  const now = options.now ?? (() => new Date());
  if (options.simulatedCheckoutUrl !== undefined && typeof options.simulatedCheckoutUrl !== "function") {
    throw new RangeError("simulatedCheckoutUrl is a function from a checkout id to the address of the simulated payment page");
  }
  if (options.simulate) {
    return simulatedPayments({ currency: settings.currency, now, checkoutUrl: options.simulatedCheckoutUrl ?? pagePath });
  }
  return livePayments({
    currency: settings.currency,
    secretKeyVariable: settings.secretKeyVariable,
    webhookSecretVariable: settings.webhookSecretVariable,
    publishableKeyVariable: settings.publishableKeyVariable,
    env: options.env ?? process.env,
    fetcher: options.fetch ?? fetch,
    now,
  });
}
