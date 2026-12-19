# GC procurement workspace

Read-only binding of the canonical GC records into one screen: the package register, each package's decision detail, follow-through, audit history and a register CSV. It adds no send, approve or edit action. Manual intake, inquiry approval and local dispatch remain the existing recovery paths.

## Route and access

`/projects/[projectId]/gc` and `/projects/[projectId]/gc/register` share one access gate: local mode, an org admin, and the existing project authorization in the read model. Both deny through the existing not-found response; nothing is exposed to a buyer member, a non-member or another tenant.

## Data

The screen is rendered from [the workspace read model](../src/server/gc-intake/workspace-read-model.ts), never from ad-hoc screen queries:

- [migration 0032](../db/migrations/0032_gc_package_register.sql) holds the project's package register: a stable package ID, the source's own label, a source label, an optional canonical package code and `code_verified`. [Migration 0033](../db/migrations/0033_gc_package_codes.sql) makes the code a source token (`^[a-z][a-z0-9_]{0,63}$`) instead of one of two fixed trades, so steel, roofing, cooling and switchgear are all ordinary packages; see [the package model](gc-inquiry.md#package-model). The screen shows a code only when `code_verified` is true; a labelled stand-in keeps the code for record linkage but reads "No package code · sheet label only". A register row without a code is shown as **Not yet interpreted** and contributes no forecast, variance or decision.
- [#56 forecast history](../src/server/gc-intake/forecast-history.ts) supplies the assumed baseline and the append-only revisions with their stored results.
- [#58 decision approvals](../src/server/gc-intake/decision-approval.ts) supplies the latest draft, its current/stale status and any exact approval receipt.
- [#59 follow-through](../src/server/gc-intake/followup-result.ts) supplies the attempt, transport result, matched reply, accepted revision and human closure.
- [The reply clock](../src/server/gc-intake/reply-clock.ts) turns the return-by date frozen in the inquiry or follow-up envelope into the register's awaiting/overdue/received line. It is a pure calculation over stored dates and today's UTC date; it sends nothing and schedules no reminder.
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

## Reply clock

Every inquiry and follow-up envelope now carries a **return-by date**: five working days (Monday to Friday, no holiday calendar) after the receipt time the source message records (`receivedAt` on the intake, UTC), so the clock starts at the event that started the request and the date is derived from stored evidence rather than the current clock, staying stable if the draft is recomputed. On the live pilot path the inquiry draft stamps it from the draft instant and a follow-up stamps it when drafted, because the pilot store records no separate message receipt instant; both dates are stated in the approved body and frozen in the digest, and the follow-up's own clock reads as pending until its exact send is accepted. A draft, approved, sending or uncertain live inquiry carries no clock at all: nobody has been asked yet, so nothing can be awaiting or overdue. A canonical follow-up clock is derived from the recorded accepted send.

The register shows one clock line per package, and the CSV carries the same values:

| Clock state | Meaning |
| --- | --- |
| Awaiting reply | No reply yet and the return-by date has not passed; the line names the request, the date and the days left. |
| Overdue | No reply yet and the return-by date has passed; the line states the request and the days overdue, and the next action becomes "Chase the counterpart reply". Overdue also raises the package into "Needs attention". |
| Reply received | A matched reply is recorded; the line states how many days before or after the return-by date it arrived. A reply after the date is labelled **Reply received late** in an amber pill, never the green on-time pill; the wording carries the meaning, the pill only repeats it. |
| Nothing sent | A request exists but no send was recorded, so nobody was asked; the line reads "No return-by date: nothing sent" instead of a countdown. |
| No return-by date recorded | The package has no request at all; nothing is inferred. |

Every clock line names the request it measures ("Initial inquiry: …" or "Follow-up: …"), and dates are written as `YYYY-MM-DD` in the screen, the clock text and the CSV alike, so one date reads the same everywhere. The CSV exports `days_before_return_by` as a signed number and leaves `reply_received_at` empty whenever no reply answers the request the clock reads.

The clock is presentation and wording only. Nothing is auto-sent, retried or reminded: an overdue line changes what the register says, never what Pier does. A resolved closure keeps its own wording; an unresolved closure carries the clock, so open work never loses its deadline.

Supplier claims are shown in a separate "Supplier assertions, unverified" panel. Each carries its quote, source location and claimed certainty; a claim never becomes a confirmed fact, a date or a recommendation. Options compare only supplier statements already accepted into forecast revisions (reusing [#57](../src/server/gc-intake/option-assessment.ts)); unrecorded compliance, capacity, specification, approval and cost stay unknown, and every option is labelled "Not a commitment".

## Public-source research

Behind `PIER_RESEARCH_ENABLE=1` and the confirmed model gate, the GC workspace runs **one metered research call per run** against the operator's own questions (one to three, 12–240 characters each) and Pier's own stored context: project name and job reference, each package's scope, need-by week and latest accepted forecast, and a risk line per package that is behind its need-by week. With the Anthropic route entitled to the server-side search tool the call searches at most three times; without it the operator can paste up to three sources instead, and each pasted source is `https://url` followed by its text on the next lines.

Findings are stored as **unverified notes** in `gc_research_notes` (migration 0036), one row per note, 168 hours, immutable except for the review columns. A note survives validation only when it is marked `unverified`, carries at least one `https` citation whose URL the run actually saw (and, in pasted mode, whose quote really appears in the pasted text), and states no price, award, equivalence or recommendation. Notes the model returns without usable sources are dropped and counted, and expired notes are deleted when the workspace is read because the canonical database has no pilot sweeper. A human then accepts or dismisses each note in its own project; the card presents each finding plainly with its dated source, link and one limits line ("Public-source signal, not a supplier quote"), and an accepted note still feeds no forecast, package, inquiry or decision.

What this cannot promise: in tool mode the quote text comes from the model. Where the provider returns its own cited text for a search result, the quote must appear in it; otherwise Pier can refuse an invented URL but cannot re-check the quote against the page. That difference is stated on the card and is why a note is never more than a research signal.

## Local demo

```sh
npm run gc-workspace:demo   # Summit Office Development demo project, disposable loopback database
npm run dev
```

Choose **Morgan Ellis · Breakwater GC**, open Intake review, then **Open GC workspace** on the linked intake, or go directly to `/projects/<projectId>/gc`. The seed composes the canonical services: local intake and project link, approved inquiry and local dispatch, two matched replies, one assumed baseline per package, append-only forecast revisions, one authorized participant, one exact decision approval and a local follow-up attempt, and one human closure. It is repeatable and does nothing on a second run.

The demo register has four packages: Structural steel (week 50 → 56, eight weeks past a week-48 need; `code_verified`), Roofing (the intake sheet's `metal_deck` row and the source of its facts, shown as a labelled stand-in with no verified package code; the forecast is unknown because the roof dependency is unresolved), and Cooling and Switchgear, which have no source-backed facts and stay "Not yet interpreted". Cooling and Switchgear are ordinary packages with no code yet, not a closed list of trades: a sheet naming `cooling`, `switchgear` or any other lowercase token would propose them exactly as it proposes steel. Export rows carry `code_verified` and leave `package_code` blank for an unverified mapping. No price, award or spend is recorded.

## Limits

- Local only. No live mailbox, provider, model or customer data is read, and the screen refuses live transport by construction; the local adapter is the only dispatch path here.
- Read-only. Approving a decision, queueing and dispatching a follow-up, accepting a reply into the forecast and closing an item still happen through the existing services and their exact-approval gates.
- The forecast is a package-dependency calculation, not a full critical path or an approved plan. Prior forecasts are stored revisions ("Previously recorded forecast"); pier#55's recalculated comparison is not shown as history.
- No price, comparison across counterparties or public-source evidence is recorded, so none is displayed. The only date outside the forecast is the request's return-by date; it is not a delivery date, an award or a commitment.
- Browser coverage: `tests/e2e/gc-mvp-path.spec.ts` drives intake to registered forecast, the register CSV, the reply clock and the closed live gate in one run at 1280px and 390px. Focused checks: `npm test -- tests/unit/gc-reply-clock.test.ts tests/unit/gc-workspace-alternatives.test.ts tests/unit/gc-workspace-summary.test.ts tests/integration/gc-workspace.test.ts` against a disposable local database, plus `npm run typecheck`, `npm run lint` and `npm run build`.

## Live Gmail pilot bridge

`/projects/[projectId]/gc/live` renders the same workspace from the dedicated Gmail pilot store (`pier_gmail_local`, migrations 0025–0031) through a second `GcWorkspaceAdapter`. It shows the exact initial inquiry, the reviewed reply and forecast revision, the follow-up draft, the live send receipt, the matched reply and any closure, plus an **Expired** state once the ≤168-hour pilot rows lapse.

**Bridge choice: pilot-backed adapter, not promotion.** The pilot store is the retention boundary: rows expire, cascade and are swept, and the reviewed text is invented but still private pilot evidence. Copying it into the canonical project tables would either outlive that retention or need a second retention regime and a new audit trail. The adapter reads the pilot rows in place, reports `transport: "live"` and `expiresAt`, and after expiry shows no forecast rather than a stale canonical copy. Nothing is written to the canonical tables. This is the seam a later slice can widen if King decides to promote reviewed results under an equivalent retention rule.

**Gates.** The page and both actions require the local-only configuration: `PIER_MODE=local`, the database named `pier_gmail_local`, `PIER_GMAIL_ORG_ID`/`PIER_GMAIL_BINDING_ID`/`PIER_GMAIL_MAILBOX_ADDRESS` matching the signed-in admin's org, plus the pilot token/client variables. Approval additionally requires `PIER_GMAIL_LOCAL_ENABLE=1` and `PIER_GMAIL_LIVE_TEST=1`; a live send also requires `PIER_GMAIL_READ_ENABLE=1`, `PIER_GMAIL_SEND_ENABLE=1` and `PIER_GMAIL_TEST_RECIPIENT`. Without them the buttons are disabled and the reason is shown.

**Read suppression.** The live adapter reads the retention lease (`gc_gmail_retention_health`) with the workspace and treats a lease older than 90 seconds, or a row past `expires_at`, as unreadable. For those packages it drops the forecast, revisions, evidence, decision payload, inquiry envelope, recipient and receipt in the read model itself — not just in a cell — because the sweeper runs on its own cycle and the pilot rows may already be gone. The package keeps its identity and status **Expired** and reads "Source evidence expired"; when the lease is unhealthy the whole workspace label says content is withheld. Live rows are never covered by the canonical CSV export.

**Copy follows the transport mode.** The workspace banner states what the transport actually does: live means a real email to the founder-controlled test address only, sent solely by the separate send step; the local adapter keeps "no email is delivered". A follow-through with no attempt reads "Attempt: none yet" and a draft send stage is not marked queued.

**Actions.** Approval and send are separate. "Review exact inquiry / follow-up" shows the exact recipient, subject, body, no attachments, the pinned basis and the live transport mode; approving writes the exact digest and sends nothing. "Approve and send live" opens a second confirmation and calls the existing `sendLiveInquiry` / `sendLiveFollowup` with the allowed recipient: each rechecks the digest, recipient, thread, pinned revision, retention lease and the durable send attempt. `uncertain` or a different thread is terminal in the screen — no resend button. The UI cannot change recipients, edit the body, or approve a stale digest.

**Live body-only intake.** The same page records one project message from the retained pilot store and holds the operator's exact create/link/reject decision. The operator pastes a Gmail message ID, the page reads the retained body behind the read gate and shows it with its digest, and the operator attests that exact body before recording; the body is the message's own single inline plain part, taken from a bare `text/plain`, a `multipart/alternative` or a `multipart/mixed` that wraps one alternative beside its files — never from a named part, a forwarded message or an attachment, and a message with no plain body or more than one fails closed; recording then runs **one** project-mode interpretation against the durable $6 ledger behind the model gate. The record keeps the message headers, the body digest, the interpreted facts with their quotes and the exact proposal digest; it keeps **no attachment** and fetches none. The packages shown under the facts come from a deterministic scan of the body only: the exact `package_code,project_name,job_reference,scope,need_by_week,depends_on` header, then consecutive rows with a valid package token and a whole number of weeks. No model proposes a package code, and no header, malformed row, duplicate code or dependency loop is guessed at — the card then says "packages not read from this message". Provisional packages here are unverified labels, never a forecast input.

The decision pins the proposal digest the operator reviewed: `create` writes a project after checking that no project already matches the name or job reference, `link` requires the existing project, `reject` records why. A rejected intake belongs to no project, so it leaves the intake list; the page keeps one audit line per reject (message, actor, time, reason) above a sentence saying what the expiring store still holds, so a reject never disappears without a trace. One canonical write is possible and only one: a **create** decision inserts a project row in `projects`, so the project outlives the pilot store; the message evidence, the interpreted facts, the package read and the decision itself stay only in `gc_gmail_live_intakes` and are deleted when the row expires (168 hours, swept by the pilot retention purge and counted by its health check). Nothing else is promoted — no intake record, no attachment, no forecast input — so this is an intake rehearsal against a real message, not a canonical intake record. No attachment is read, nothing is sent, and no forecast, decision draft or follow-up can be built from this row.

**Attachments.** With `PIER_GMAIL_ATTACHMENT_ENABLE=1` on top of the read gate, an intake also reads the attachment parts of the message it already attested: at most five files, none above 2 MiB, and only their text. A `text/plain`, `text/csv`, `text/markdown` or `text/tab-separated-values` file is read as written; a PDF is read page by page up to 32 768 characters; a workbook's first worksheet is read from its shared strings and cell values. Any other type is recorded as unsupported, and a file whose text cannot be read is recorded as unreadable, both with the file's name, type, size and digest. A file past the 32 768-character bound keeps the text up to the bound and says so; a message with more than five attachments records the count it declared and says how many were read. With the flag off the card says attachments are not read at all. Because a message carrying a file arrives as `multipart/mixed`, the body projection above is what lets the intake read such a message at all: the body comes from the inline plain part and the file is listed separately. **No original bytes are stored**, the model still interprets the message body only, and the deterministic package-table scan runs over the body and every readable attachment, citing `Message body · line N` or `Attachment <name> · line N`. Two artifacts carrying a table is reported as "more than one artifact carries a package table" rather than picking one. The intake row pins one digest over its ordered attachment digests, so a later read cannot substitute a file, and the text expires with the row.

The Google grant does not change: `gmail.readonly` already covers reading attachment parts and their bytes. What changes is Pier's own request allowlist, which now admits exactly the attachment-part listing for one message and `users.messages.attachments.get` for one part of that message, plus the explicit enablement flag above.

**Guarded pilot steps.** Three further CLI steps are also available in the browser, under the same live-test gate, because they write only the expiring pilot store from evidence that is already recorded: draft the follow-up from the reviewed register and current accepted revision, accept the reviewed reply as the next forecast revision (inquiry or follow-up), and close the follow-up. Each is a form whose hidden fields carry the exact digest the operator attests (`forecastRevisionId`, `registerSha256` / `reviewedSha256`, or the stored assessment digest and revision), the server pins the prior revision and re-derives the forecast, and the same project, org, binding and lease checks apply. The read model only offers a step whose stored digests still match, so a stale page fails closed.

**Recording and reviewing a reply.** The correlated reply can now be recorded and reviewed in the browser, behind two gates beyond the live-test gate: the read gate for the retained text and the model gate (`PIER_GMAIL_MODEL_ENABLE=1` with `PIER_ANTHROPIC_PRICING_CONFIRMED` equal to the pinned Anthropic line and an API key) for the single interpretation. The operator enters the Gmail message ID, inspects the retained body and its digest, and attests the counterpart's Sent Message-ID against that digest; the server then rechecks thread, sender, recipient, references, labels and the exact body before it interprets once. The interpretation reserves against the durable $6 ledger, so an exhausted or halted ledger refuses the record instead of overspending. Reviewing is a separate step that attests the recorded digest; until then the facts stay unreviewed and feed no forecast.

**Not included:** proposing the initial inquiry from the browser (it is derived from a retained message plus the same model call) stays a guarded CLI step. Reading the screen itself triggers no provider, model or spend call, and no step here sends mail.
