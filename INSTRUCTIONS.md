# Stripe payments instructions

- Connect hosted consumers to `payments` and native presenters to `native-payments` explicitly.
- Supply secrets by reference and expose them through the configured server environment variables.
- Pass the exact received event body and the header named by `signatureHeader` to `verifyEvent`; use only verified events to confirm purchases.
- Native requests carry the provider version required by the application's payment presenter.
- Use application-owned simulation for examples. Neither provider constructor accepts `simulate`.
- Check locally with `node --test tests/web.test.ts tests/boundaries.test.ts tests/support/payment-behaviour.mjs`.
