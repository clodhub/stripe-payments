# stripe-payments ownership

Repository: https://github.com/clodhub/stripe-payments.git.
Current code: `implementation/server/checkout.ts`, `implementation/server/index.ts`, `implementation/server/payments.ts`, `implementation/server/settings.ts`, `implementation/server/signature.ts`, `implementation/server/simulated.ts`, `implementation/server/stripe.ts`.
`component.json`, `tools.lock.json` and `visual/` are generated from `authoring/spec.json`. Licence documents belong to their respective authors and are included as supplied. `CONTRACT.md`, `INSTRUCTIONS.md` and `SOURCE.md` are hand-written and kept on regeneration.
Every artefact installs under `components/stripe-payments/`, which clod places at `components/<slot id>/` of the application; other code reaches this component only through the entry modules in each interface document's `x-clodhub-modules` (paths relative to the component root; set by the scaffolder from `spec.modules`, or from `implementation/<platform>/index.ts` and the native source folders).
