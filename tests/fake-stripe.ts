// A local fake of the part of Stripe's HTTP API the component calls (checkout sessions, customers, ephemeral keys, payment
// intents, refunds), served on 127.0.0.1 so the live client is tested over real HTTP without the network. It keeps what
// Stripe keeps, refuses what Stripe refuses (wrong key, unknown objects, amounts below 0.50, an ephemeral key without an API
// version, refunds beyond the payment and, with managedPayments, a checkout that leaves Managed Payments on and names what it
// handles), replays a request sent again under its idempotency key, and signs the events it sends.
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Recorded = { method: string; path: string; headers: Record<string, string | string[] | undefined>; form: URLSearchParams };
type Intent = {
  id: string; object: "payment_intent"; amount: number; amount_received: number; currency: string; customer: string | null; description: string | null;
  metadata: Record<string, string>; payment_method_types: string[]; status: string; client_secret: string; receipt_email: string | null; livemode: false;
};
type Session = {
  id: string; object: "checkout.session"; url: string; mode: string | null; status: "open"; payment_status: "unpaid"; payment_method_types: string[];
  managed_payments: { enabled: boolean }; metadata: Record<string, string>; livemode: false;
};
type Answer = { status: number; body: unknown };

const stripeError = (status: number, code: string | null, message: string, type = "invalid_request_error"): Answer =>
  ({ status, body: { error: { type, ...(code ? { code } : {}), message } } });

// The values of form fields such as metadata[kind] or payment_method_types[0], by the name inside the brackets.
function nested(form: URLSearchParams, prefix: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of form) {
    const match = /^([^[]+)\[([^\]]+)\]$/.exec(key);
    if (match && match[1] === prefix) out[match[2]] = value;
  }
  return out;
}

function read(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

// Stripe's refusal on an account with Managed Payments on by default (Stripe's default for new accounts), as the sandbox
// answers for payment_method_types; adaptive_pricing is refused the same way once payment_method_types is left out.
const managedRefusal = (param: string) =>
  `Unsupported parameter: ${param}. Managed Payments, which is enabled by default on your account, handles this parameter for you. ` +
  `Remove ${param}, or pass managed_payments[enabled]=false to disable it for this request.`;

// managedPayments: the account has Managed Payments on by default.
export async function startFakeStripe(options: { secretKey: string; webhookSecret: string; now: () => Date; managedPayments?: boolean }) {
  const requests: Recorded[] = [];
  const sessions = new Map<string, Session>();
  const customers = new Map<string, { id: string; object: "customer"; email: string | null }>();
  const ephemeralKeys = new Map<string, { id: string; secret: string; customer: string; version: string }>();
  const intents = new Map<string, Intent>();
  const refunded = new Map<string, number>();
  const replies = new Map<string, { fingerprint: string; answer: Answer }>();
  let counter = 0;
  const next = (prefix: string) => `${prefix}${String(++counter).padStart(14, "0")}`;

  function route(method: string, path: string, form: URLSearchParams, version: string | undefined): Answer {
    if (method === "POST" && path === "/v1/checkout/sessions") {
      const managed = options.managedPayments === true && form.get("managed_payments[enabled]") !== "false";
      for (const param of managed ? ["payment_method_types", "adaptive_pricing"] : []) {
        if ([...form.keys()].some((name) => name.startsWith(`${param}[`))) return stripeError(400, null, managedRefusal(param));
      }
      const id = next("cs_test_");
      const session: Session = {
        id, object: "checkout.session", url: `https://checkout.stripe.com/c/pay/${id}`, mode: form.get("mode"), status: "open", payment_status: "unpaid",
        payment_method_types: Object.values(nested(form, "payment_method_types")), managed_payments: { enabled: managed }, metadata: nested(form, "metadata"),
        livemode: false,
      };
      sessions.set(id, session);
      return { status: 200, body: session };
    }
    if (method === "POST" && path === "/v1/customers") {
      const customer = { id: next("cus_test_"), object: "customer" as const, email: form.get("email") };
      customers.set(customer.id, customer);
      return { status: 200, body: customer };
    }
    if (method === "POST" && path === "/v1/ephemeral_keys") {
      if (!version || !/^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/.test(version)) {
        return stripeError(400, null, "Stripe-Version header is required when creating an ephemeral key. Use the API version of your mobile SDK.");
      }
      const customer = form.get("customer") ?? "";
      if (!customers.has(customer)) return stripeError(400, "resource_missing", `No such customer: '${customer}'`);
      const key = { id: next("ephkey_test_"), secret: `ek_test_${next("")}`, customer, version };
      ephemeralKeys.set(key.id, key);
      const created = Math.floor(options.now().getTime() / 1000);
      return {
        status: 200,
        body: { id: key.id, object: "ephemeral_key", associated_objects: [{ id: customer, type: "customer" }], created, expires: created + 3600, livemode: false, secret: key.secret },
      };
    }
    if (method === "POST" && path === "/v1/payment_intents") {
      const amount = Number(form.get("amount"));
      const currency = form.get("currency") ?? "";
      if (!Number.isInteger(amount) || amount < 1) return stripeError(400, "parameter_invalid_integer", "Invalid integer: amount");
      if (amount < 50) return stripeError(400, "amount_too_small", `Amount must be at least 0.50 ${currency}`);
      const customer = form.get("customer");
      if (customer !== null && !customers.has(customer)) return stripeError(400, "resource_missing", `No such customer: '${customer}'`);
      const id = next("pi_test_");
      const intent: Intent = {
        id, object: "payment_intent", amount, amount_received: 0, currency, customer, description: form.get("description"), metadata: nested(form, "metadata"),
        payment_method_types: Object.values(nested(form, "payment_method_types")), status: "requires_payment_method",
        client_secret: `${id}_secret_${next("")}`, receipt_email: form.get("receipt_email"), livemode: false,
      };
      intents.set(id, intent);
      return { status: 200, body: intent };
    }
    const got = /^\/v1\/payment_intents\/([A-Za-z0-9_]+)$/.exec(path);
    if (method === "GET" && got) {
      const intent = intents.get(got[1]);
      return intent ? { status: 200, body: intent } : stripeError(404, "resource_missing", `No such payment_intent: '${got[1]}'`);
    }
    if (method === "POST" && path === "/v1/refunds") {
      const id = form.get("payment_intent") ?? "";
      const intent = intents.get(id);
      if (!intent) return stripeError(400, "resource_missing", `No such payment_intent: '${id}'`);
      if (intent.status !== "succeeded") return stripeError(400, "charge_not_found", `This PaymentIntent (${id}) does not have a successful charge to refund.`);
      const left = intent.amount_received - (refunded.get(id) ?? 0);
      if (left <= 0) return stripeError(400, "charge_already_refunded", `Charge ch_for_${id} has already been refunded.`);
      const amount = form.has("amount") ? Number(form.get("amount")) : left;
      if (amount > left) return stripeError(400, "amount_too_large", `Refund amount (${amount}) is greater than unrefunded amount on charge (${left})`);
      refunded.set(id, (refunded.get(id) ?? 0) + amount);
      return { status: 200, body: { id: next("re_test_"), object: "refund", amount, payment_intent: id, status: "succeeded" } };
    }
    return stripeError(404, null, `Unrecognized request URL (${method}: ${path}).`);
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const body = await read(request);
    const method = request.method ?? "GET";
    const path = new URL(request.url ?? "/", "http://fake").pathname;
    const form = new URLSearchParams(body);
    requests.push({ method, path, headers: { ...request.headers }, form });
    const send = (answer: Answer, replayed = false) => {
      response.writeHead(answer.status, { "content-type": "application/json", ...(replayed ? { "idempotent-replayed": "true" } : {}) });
      response.end(JSON.stringify(answer.body));
    };
    if (request.headers.authorization !== `Bearer ${options.secretKey}`) {
      send(stripeError(401, null, "Invalid API Key provided", "invalid_request_error"));
      return;
    }
    const key = request.headers["idempotency-key"];
    const fingerprint = `${method} ${path} ${body}`;
    if (typeof key === "string" && method === "POST") {
      const earlier = replies.get(key);
      if (earlier) {
        if (earlier.fingerprint !== fingerprint) {
          send(stripeError(400, null, "Keys for idempotent requests can only be used with the same parameters they were first used with.", "idempotency_error"));
        } else {
          send(earlier.answer, true);
        }
        return;
      }
    }
    const version = request.headers["stripe-version"];
    const answer = route(method, path, form, typeof version === "string" ? version : undefined);
    if (typeof key === "string" && method === "POST" && answer.status < 500) replies.set(key, { fingerprint, answer });
    send(answer);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { type: "api_error", message: String(error) } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    requests,
    sessions,
    customers,
    ephemeralKeys,
    intents,
    // What the app's payment sheet does with a card that is accepted: the intent succeeds and Stripe posts the signed event.
    succeed(id: string): { body: string; signature: string } {
      const intent = intents.get(id);
      if (!intent) throw new Error(`no payment intent ${id}`);
      intent.status = "succeeded";
      intent.amount_received = intent.amount;
      const created = Math.floor(options.now().getTime() / 1000);
      const body = JSON.stringify({ id: next("evt_test_"), object: "event", created, livemode: false, type: "payment_intent.succeeded", data: { object: intent } });
      const signature = createHmac("sha256", options.webhookSecret).update(`${created}.${body}`, "utf8").digest("hex");
      return { body, signature: `t=${created},v1=${signature}` };
    },
    close(): Promise<void> {
      return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

export type FakeStripe = Awaited<ReturnType<typeof startFakeStripe>>;
