# Stripe payments instructions

- Connect hosted consumers to `payments` and native presenters to `native-payments` explicitly.
- Supply secrets by reference and expose them through the configured server environment variables.
- Pass the exact received event body and the header named by `signatureHeader` to `verifyEvent`; use only verified events to confirm purchases.
- Native requests carry the provider version required by the application's payment presenter.
- Persist each operation's key, requestedAt, exact payload and intended action before contacting the provider. Retry unchanged within 23 hours; check older or unknown outcomes against the provider without creating a fresh key.
- Use exact money objects and date strings in Coordinated Universal Time. A native payment is cancelled only when its returned status says cancelled; a refund is settled only when its status says succeeded.
- Keep native client secrets out of ordinary snapshots and exports. Payment-status reads return no client secrets.
- Use application-owned simulation for examples. Neither provider constructor accepts `simulate`.
- Check locally with `node --test tests/web.test.ts tests/boundaries.test.ts tests/support/payment-behaviour.mjs`.
