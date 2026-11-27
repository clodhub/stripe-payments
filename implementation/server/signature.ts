// Stripe webhook signatures with WebCrypto: the Stripe-Signature header carries t=<seconds> and one or more v1=<hex>, each an
// HMAC-SHA-256 of "<t>.<body>" keyed by the endpoint's signing secret.
import { isPlainObject, type PaymentEvent, type VerifyResult } from "./checkout.ts";

export const SIGNATURE_HEADER = "stripe-signature";
export const TOLERANCE_SECONDS = 300;

const encoder = new TextEncoder();

export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// The header value Stripe would send for this body, signed at `timestamp` (seconds).
export async function signatureFor(secret: string, body: string, timestamp: number): Promise<string> {
  return `t=${timestamp},v1=${await hmacHex(secret, `${timestamp}.${body}`)}`;
}

// The timestamp and every v1 signature; other entries (v0, secret, destination, payload) are ignored, in any order.
export function parseSignature(header: string): { timestamp: number | null; signatures: string[] } {
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const item of header.split(",")) {
    const at = item.indexOf("=");
    if (at < 0) continue;
    const key = item.slice(0, at).trim();
    const value = item.slice(at + 1).trim();
    if (key === "t") timestamp = /^\d{1,12}$/.test(value) ? Number(value) : null;
    else if (key === "v1") signatures.push(value);
  }
  return { timestamp, signatures };
}

// Compares every character, so the time taken does not tell how much of a forged signature was right.
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}

export async function signs(secret: string, body: string, header: string, nowSeconds: number): Promise<boolean> {
  const { timestamp, signatures } = parseSignature(header);
  if (timestamp === null || signatures.length === 0) return false;
  const expected = await hmacHex(secret, `${timestamp}.${body}`);
  let matched = false;
  for (const signature of signatures) if (sameText(expected, signature)) matched = true;
  return matched && Math.abs(nowSeconds - timestamp) <= TOLERANCE_SECONDS;
}

// The source answered a missing header before looking for the secret (see SOURCE.md).
export async function verify(rawBody: unknown, signature: unknown, secret: string | null, now: Date): Promise<VerifyResult> {
  if (typeof signature !== "string" || signature === "") return { ok: false, code: "MISSING_SIGNATURE" };
  if (!secret) return { ok: false, code: "NOT_CONFIGURED" };
  if (typeof rawBody !== "string" || !(await signs(secret, rawBody, signature, Math.floor(now.getTime() / 1000)))) {
    return { ok: false, code: "INVALID_SIGNATURE" };
  }
  let event: unknown;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { ok: false, code: "INVALID_SIGNATURE" };
  }
  if (!isPlainObject(event) || typeof event.type !== "string" || !isPlainObject(event.data)) return { ok: false, code: "INVALID_SIGNATURE" };
  return { ok: true, event: event as PaymentEvent };
}
