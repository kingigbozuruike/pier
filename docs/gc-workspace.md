# GC procurement workspace

Read-only binding of the canonical GC records into one screen: the package register, each package's decision detail, follow-through, audit history and a register CSV. It adds no send, approve or edit action. Manual intake, inquiry approval and simulated dispatch remain the existing recovery paths.

## Route and access

`/projects/[projectId]/gc` and `/projects/[projectId]/gc/register` share one access gate: local mode, an org admin, and the existing project authorization in the read model. Both deny through the existing not-found response; nothing is exposed to a buyer member, a non-member or another tenant.

## Data

The screen is rendered from [the workspace read model](../src/server/gc-intake/workspace-read-model.ts), never from ad-hoc screen queries:

- [migration 0032](../db/migrations/0032_gc_package_register.sql) holds the project's package register: a stable package ID, the source's own label, a source label, an optional canonical package code and `code_verified`. The screen shows a code only when `code_verified` is true; a labelled stand-in keeps the code for record linkage but reads "No package code · synthetic sheet row". A register row without a code is shown as **Not yet interpreted** and contributes no forecast, variance or decision.
- [#56 forecast history](../src/server/gc-intake/forecast-history.ts) supplies the assumed baseline and the append-only revisions with their stored results.
- [#58 decision approvals](../src/server/gc-intake/decision-approval.ts) supplies the latest draft, its current/stale status and any exact approval receipt.
- [#59 follow-through](../src/server/gc-intake/followup-result.ts) supplies the attempt, transport result, matched reply, accepted revision and human closure.
- `audit_events` for `gc_*` event types supplies the audit history.

The adapter interface (`GcWorkspaceAdapter`) is the seam for a later slice: a live adapter can read the expiring Gmail pilot rows (`gc_gmail_test_*`) and report its own `transport`, `expiresAt` and an `expired` package state without changing the screen. Rows from the pilot store must never be presented as canonical records.

The CSV is generated from the same read model the screen used (`exportWorkspaceRegisterCsv`), so an uninterpreted package, an unverified code, an unknown forecast and the "Supplier claims estimate/commitment" basis wording export exactly what was shown. A closed follow-up exports "Objective resolved; …" only for a resolved closure; an unresolved closure reads "Closed unresolved; objective still open".

## States

| Register state | Meaning |
| --- | --- |
| Exposed | A calculated forecast is later than the need-by week. |
| Unknown | A baseline exists but the current forecast cannot be calculated; the missing fact is named. No date or variance is shown. |
| Conditional | A forecast exists under an explicit overlap assumption. |
| On time | A calculated forecast is on or before the need-by week. |
| Not yet interpreted | The register row has no canonical package code or source-backed facts. |
| Expired | A pilot-backed row whose expiring storage has lapsed (only possible through a future live adapter). |

Supplier claims are shown in a separate "Supplier assertions, unverified" panel. Each carries its quote, source location and claimed certainty; a claim never becomes a confirmed fact, a date or a recommendation. Options compare only supplier statements already accepted into forecast revisions (reusing [#57](../src/server/gc-intake/option-assessment.ts)); unrecorded compliance, capacity, specification, approval and cost stay unknown, and every option is labelled "Not a commitment".

## Synthetic demo

```sh
npm run gc-workspace:demo   # fictional Summit Office Development, disposable loopback database
npm run dev
```

Choose **Morgan Ellis · Breakwater GC (synthetic)**, open Intake review, then **Open GC workspace** on the linked intake, or go directly to `/projects/<projectId>/gc`. The seed composes the canonical services: synthetic intake and project link, approved synthetic inquiry and simulated dispatch, two matched synthetic replies, one assumed baseline per package, append-only forecast revisions, one authorized participant, one exact decision approval and simulated follow-up attempt, and one human closure. It is repeatable and does nothing on a second run.

The fictional register has four packages: Structural steel (week 50 → 56, eight weeks past a week-48 need; `code_verified`), Roofing (the intake sheet's `metal_deck` row and the source of its facts, shown as a synthetic stand-in with no verified package code; the forecast is unknown because the roof dependency is unresolved), and Cooling and Switchgear, which have no source-backed facts and stay "Not yet interpreted". Export rows carry `code_verified` and leave `package_code` blank for an unverified mapping. No price, award or spend is recorded.

## Limits

- Synthetic only. No live mailbox, provider, model or customer data is read, and the screen refuses live transport by construction; the simulated adapter is the only dispatch path here.
- Read-only. Approving a decision, queueing and dispatching a follow-up, accepting a reply into the forecast and closing an item still happen through the existing services and their exact-approval gates.
- The forecast is a package-dependency calculation, not a full critical path or an approved plan. Prior forecasts are stored revisions ("Previously recorded forecast"); pier#55's recalculated comparison is not shown as history.
- No due date, price, comparison across counterparties or public-source evidence is recorded, so none is displayed.
- Browser checks are paused. Focused checks: `npm test -- tests/unit/gc-workspace-alternatives.test.ts tests/unit/gc-workspace-summary.test.ts tests/integration/gc-workspace.test.ts` against a disposable local database, plus `npm run typecheck`, `npm run lint` and `npm run build`.
