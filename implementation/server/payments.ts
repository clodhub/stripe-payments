import type { Payments, NativePayments } from "./checkout.ts";
import { rawSettings } from "./settings.ts";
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
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new RangeError("Settings must be an object");
  for (const key of Object.keys(raw)) if (!Object.hasOwn(DEFAULT_SETTINGS, key)) throw new RangeError(`Unknown payment setting: ${key}`);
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
};

function adapter(options: CreateOptions) {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new RangeError("Payment options must be an object");
  if ("simulate" in options || "simulatedCheckoutUrl" in options) throw new RangeError("Simulation belongs to application test support");
  for (const key of Object.keys(options)) if (!["env", "settings", "fetch", "now"].includes(key)) throw new RangeError(`Unknown payment option: ${key}`);
  if (options.settings !== undefined && (!options.settings || typeof options.settings !== "object" || Array.isArray(options.settings))) throw new RangeError("settings must be an object");
  if (options.env !== undefined && (!options.env || typeof options.env !== "object" || Array.isArray(options.env))) throw new RangeError("env must be a server environment binding");
  if (options.fetch !== undefined && typeof options.fetch !== "function") throw new RangeError("fetch must be a local function");
  if (options.now !== undefined && typeof options.now !== "function") throw new RangeError("now must be a local clock function");
  const settings = settingsFrom({ ...installedSettings(), ...options.settings });
  const now = options.now ?? (() => new Date());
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

export function createPayments(options: CreateOptions = {}): Payments {
  const client = adapter(options);
  const { currency, signatureHeader, createCheckout, verifyEvent, completedCheckout, checkout, refund, refundStatus } = client;
  return { currency, signatureHeader, createCheckout, verifyEvent, completedCheckout, checkout, refund, refundStatus };
}

export function createNativePayments(options: CreateOptions = {}): NativePayments {
  const { publishableKey, createSheetPayment, payment, cancelPayment } = adapter(options);
  return { publishableKey, createSheetPayment, payment, cancelPayment };
}
