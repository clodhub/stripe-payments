# Stripe payments

`createPayments` supplies hosted checkout, verified payment facts, payment lookup and refunds through `com.clodhub/payments`.

`createNativePayments` supplies native payment hand-off through `com.clodhub/native-payments`. Hosted clients do not expose native or simulation operations.

Amounts are `{amountMinor,currency}` values in the configured currency; dates and times use `YYYY-MM-DDTHH:mm:ss.sssZ` in Coordinated Universal Time. Creation and refund requests require immutable `idempotencyKey` and `requestedAt` values.

Every creation step uses a stable derived key. Lost replies return `UNKNOWN_OUTCOME`; changed payloads conflict. No creation or refund is resubmitted once `requestedAt` is 23 hours old. Uncertain outcomes require checking the provider's recorded state, not a fresh key.

`checkout`, native `payment` and `refundStatus` read authoritative state. Null does not prove absence. Refund acceptance includes its current status; only `succeeded` establishes settlement. Native `cancelPayment` abandons an existing payment and returns its current state.

The server reads credentials from the configured environment variable names. Checkout disables Managed Payments and adaptive pricing. Refunds use the caller's repetition key.

Simulation belongs to application examples and `tests/support/`. It is not installed provider code.
