# Pier engineering handoff

Round 1A is an operator for one awarded construction job: takeoff → lots and supplier coverage → one exact-batch approval → Pier dispatches, tracks and ingests → an auditable internal recommendation. The buyer handles exceptions and reviews the result. The manual RFQ, reply, quote, comparison and export screens remain available; they are not the operator target.

## On main

Verified 2026-12-16 against `origin/main` at [`54008308e16ea3f8643801e66e76c67c775b01db`](https://github.com/kingigbozuruike/pier/commit/54008308e16ea3f8643801e66e76c67c775b01db). “On main” means integrated into the repository, not deployed to a live environment.

| Scope | Integrated behavior |
| --- | --- |
| Foundation ([#20](https://github.com/kingigbozuruike/pier/pull/20), [#30](https://github.com/kingigbozuruike/pier/pull/30)) | The headless planner freezes takeoff scope, groups recognized lines into lots, routes them through the contractor's supplier directory, and records routing reasons and exceptions. #30 fixed the takeoff import preview's row shape after CI exposed a break. |
| Operator backbone ([#31](https://github.com/kingigbozuruike/pier/pull/31), [`8d67f4e`](https://github.com/kingigbozuruike/pier/commit/8d67f4e8e292efe46fd15c13b62074d295d98099), migrations 0007–0010) | Exact-batch approval gates durable synthetic dispatch. Correlated replies retain private evidence; stale revisions remain history. Deterministic extraction feeds the package solver. Unresolved source rows prevent a definitive result unless corrected or explicitly excluded by an authorized actor. |
| Automatic progression ([#32](https://github.com/kingigbozuruike/pier/pull/32), [`b0f8f90`](https://github.com/kingigbozuruike/pier/commit/b0f8f9079152fe7606582c3aab4577dde46df8a1), migrations 0011–0014) | The worker evaluates sufficient comparable evidence or the response deadline and keeps immutable recommendation versions as late quotes, withdrawals and expiry change the current result. Archiving a contact on a pending batch invalidates it; a replacement must be eligible and the new batch approved. |
| Buyer workflow ([#33](https://github.com/kingigbozuruike/pier/pull/33), `5400830`, migrations 0015–0016) | [`/sourcing`](../src/app/sourcing/) exposes takeoff upload, run progress, scoped exceptions, exact-batch approval, and versioned recommendations. Optional “Finish review” is pinned to the displayed current version; an out-of-date form cannot finish review. A synthetic sample and replay let buyers inspect decisions and evidence. The upload hint and server limit share one bound. |

Start in [sourcing](../src/server/sourcing/), [the worker entry point](../scripts/worker.ts), [the package solver](../src/server/comparison/sourcing-plan.ts), or [SQL migrations](../db/migrations/). The [operator golden test](../tests/integration/sourcing-golden.test.ts) exercises three lots, zero sends before approval, the exact unfiltered set of six approved requests with no duplicate sends across a restart, email and text-PDF replies, and an automatic USD 95 internal plan without buyer entry after approval. The [buyer browser replay](../tests/e2e/sourcing-run.spec.ts) uses a different fixture and reaches a USD 223 plan after one approval and six invented replies.

## In flight

The recovered operator stack (#31–#33) is merged. Inherited [#26](https://github.com/kingigbozuruike/pier/pull/26), [#16](https://github.com/kingigbozuruike/pier/pull/16), [#23](https://github.com/kingigbozuruike/pier/pull/23), [#27](https://github.com/kingigbozuruike/pier/pull/27), and [#28](https://github.com/kingigbozuruike/pier/pull/28) were still open at this baseline. Their selected backbone, residual fixes, progression and UI were recovered via #31–#33; the inherited stack should not be merged wholesale. Check ancestry and compare behavior before deciding what remains. The provisional-result and live-mail work below is not part of the shipped recovery.

## Validation

The [CI workflow](../.github/workflows/ci.yml) uses Node 24, `npm ci`, typecheck, lint, a production build, `npm test` (unit and Postgres integration), and Chromium Playwright. Match results to the checked revision; do not carry green checks across a push or confuse a review status with an application test.

| Revision | Evidence |
| --- | --- |
| `1646d81` (#30), then `8d67f4e` (#31) on `main` | All five jobs green in [main CI for #30](https://github.com/kingigbozuruike/pier/actions/runs/49725991886) and [main CI for #31](https://github.com/kingigbozuruike/pier/actions/runs/49734008561). |
| `b0f8f90` (#32) on `main` | All five jobs green in [main CI for #32](https://github.com/kingigbozuruike/pier/actions/runs/49808092428): 256 unit/integration tests and 23 Playwright tests. |
| `5400830` (#33) on `main` | The merged tree `7212819711fc686c607814541c17589e20c08e33` matches the reviewed [`84bc231`](https://github.com/kingigbozuruike/pier/commit/84bc231e2f7b272d5cad8be493ab464a1d34e222) and rebased [`20859d0`](https://github.com/kingigbozuruike/pier/commit/20859d090037abb83ac3719dec8f8dbb36018dd4) trees. All five jobs passed in [rebased PR CI](https://github.com/kingigbozuruike/pier/actions/runs/49808297951): 268 unit/integration tests and 54 Playwright tests. [Migration coverage](../tests/integration/migrations.test.ts) includes a fresh DB and seeded upgrades from 0006, 0010 and 0014. The [post-merge main run](https://github.com/kingigbozuruike/pier/actions/runs/49809979152) is separate from that PR run. |

For a focused engine replay after [local setup](../README.md#running-locally), use `npm test -- tests/integration/sourcing-golden.test.ts tests/integration/sourcing-progression.test.ts tests/integration/sourcing-approval-recovery.test.ts tests/integration/migrations.test.ts`. For a focused buyer replay, use `npm run test:e2e -- tests/e2e/sourcing-run.spec.ts tests/e2e/sourcing-review-pin.spec.ts tests/e2e/sourcing-send-outcomes.spec.ts`. Use disposable databases and see [test setup](../tests/README.md) for prerequisites.

## Limits and next work

- **Synthetic only.** The [worker](../scripts/worker.ts) uses simulated mail. The [live gate](../src/server/mail/live-gated.ts) can wrap a transport but is not a provider integration. Synthetic acceptance is not delivery, and invented replies are not supplier evidence. There is no production sign-in, hosted storage or live deployment evidenced here. No real supplier traffic, arbitrary quote processing or customer savings has been verified.
- **Narrow input and recovery.** [Quote extraction](round-1a-quote-extraction.md) expects `PIER QUOTE 1` plaintext or a supported text-readable PDF, not OCR or arbitrary quote interpretation. Unsupported or ambiguous material needs human review. Exclusions are not carried forward on re-plan. A stale approval is rejected; an uncertain send is not retried blindly ([outbox contract](round-1a-approval-outbox.md)).
- **Improve the buyer route.** Issue a provisional result once all suppliers answer even if some rows are unsourceable; never turn incomplete scope into a definitive winner. Keep failed and uncertain sends and the next action visible even when a recommendation exists. Improve narrow-table and keyboard friction.
- **Treat live mail as separate work.** Before a separately authorized pilot, prove dispatch-time contact revocation, durable provider receipts, uncertain-send reconciliation, and reply handling with mocked provider boundaries first. Real account access, recipient scope, customer documents and retention require explicit approval. Keep negotiation, awards, orders and spend out of scope.
