# Stripe payments

`createPayments` supplies hosted checkout, verified payment facts, payment lookup and refunds through `com.clodhub/payments`.

`createNativePayments` supplies native payment hand-off through `com.clodhub/native-payments`. Hosted clients do not expose native or simulation operations.

The server reads credentials from the configured environment variable names. Checkout disables Managed Payments and adaptive pricing. Refunds use the caller's repetition key.

Simulation belongs to application examples and `tests/support/`. It is not installed provider code.
