# MVP acceptance audit: handoff §9 to §11

**Audited revision:** `main` `b4789b29` (includes pier#84 and the pier#86 copy sweep, migrations through
`0038_gc_gmail_trade_counterparties.sql`).
**Method:** read-only. Every row below names the route or module that holds the behaviour and the automated
test that covers it. Coverage is named, not re-run in this pass; the last recorded green runs for these files
are in [project state](project-state.md#validation).

Three evidence levels are used, and they are not interchangeable:

- **Automated** — a unit, integration or Playwright test drives this code path at this revision.
- **Stub transport** — the integration test drives the real live-pilot code against a fake Google transport,
  so the logic is proven and the wire is not.
- **Live-pending** — needs the real pilot mailbox, the real model or a real send. The last live proof of the
  Scope 2 loop predates pier#73 and pier#84; nothing live has been run since.

Two implementations exist and must not be confused:

| Path | Data | Entry | Transport |
|---|---|---|---|
| Canonical / fixture | `gc_*` product tables, immutable artifacts | `/gc-intake`, `/projects/<id>/gc`, `/projects/<id>/gc/register` | simulator (`src/server/mail/synthetic.ts`) |
| Live pilot | expiring `gc_gmail_*` store, ≤168 h | `/projects/<id>/gc/live`, `npm run gc-gmail:local` | real Gmail (`src/server/mail/gmail-google-transport.ts`) |

## §11 Technical acceptance checklist

| # | Requirement | Where it lives | Covered by | Level | Residual gap |
|---|---|---|---|---|---|
| 1 | Connected inbox receives a real owner/architect message and attachments; creates or associates the project, preserves sources, identifies unresolved fields | `src/server/gc-intake/gmail-live-intake.ts:57` (`recordLiveIntake`), `:145` (`decideLiveIntake`), `src/server/gc-intake/live-attachments.ts`, route `/projects/[projectId]/gc/live` | `tests/integration/gc-live-intake.test.ts` (3), `tests/unit/gc-live-intake-body.test.ts`, `tests/unit/gc-live-intake-attachments.test.ts`, `tests/unit/gc-gmail-attachment-boundary.test.ts`, `tests/e2e/gc-intake.spec.ts` | Stub transport | No "information needed to begin planning" list (§5.2.6). Attachment **text** only, ≤5 files × 2 MiB, never shown to the model. |
| 2 | Candidate packages and approved trade contacts from ingested inputs, ambiguities flagged | `src/server/gc-intake/body-packages.ts`, `src/server/gc-intake/trade-directory.ts`, `docs/demo/summit/trade-directory.csv` | `tests/unit/gc-live-intake-body.test.ts`, `tests/unit/gc-package-model.test.ts`, `tests/unit/gc-trade-directory.test.ts`, `tests/unit/gc-gmail-mixed-body.test.ts` | Automated | Pier does not *propose* the package→contact mapping; the operator names both in `propose`. Ambiguity is refused, not surfaced as a suggested match. |
| 3 | Human reviews a scope-grounded inquiry and approves a real send with correct recipients | `src/server/gc-intake/gmail-live-test.ts:222` (`proposeLiveInquiry`), `:272` (`approveLiveInquiry`), `:312` (`sendLiveInquiry`); UI `src/components/gc-intake/live-actions.tsx` | `tests/integration/gc-gmail-live-test.test.ts`, `tests/integration/gc-live-workspace.test.ts`, `tests/e2e/gc-inquiry.spec.ts` | Stub transport | **No attachments are sent** (envelope pins none, `mime()` is `text/plain`). Inquiry body is a fixed template, not model-drafted (deterministic by design). |
| 4 | Replies received and linked to the request, with terms, lead-time basis, conditions and scope gaps retained | `gmail-live-test.ts:383` (`recordLiveReply`), `:453` (`reviewLiveRegister`), `src/server/gc-intake/model-interpretation.ts` (citation anchoring), `src/server/gc-intake/gmail-live-forecast.ts:86` (`liveReplyFacts`) | `tests/integration/gc-gmail-live-test.test.ts`, `tests/integration/gc-live-counterparty-replies.test.ts`, `tests/integration/gc-trade-replies.test.ts` | Stub transport | One reply slot per inquiry; a later correction is only reachable through the single follow-up. |
| 5 | Compares responses without inventing missing prices or equating incomparable scope | `src/server/gc-intake/supplier-comparison.ts`, `src/server/gc-intake/live-comparison.ts` | `tests/unit/gc-supplier-comparison.test.ts` (10), `tests/integration/gc-live-counterparty-replies.test.ts` | Automated (deterministic) | Both playbook steel replies **do** state prices (USD 1240 and USD 1380 per ton), and the comparison deliberately reads `incomparable` because their bases and exclusions differ. What has not happened is a price comparison driven by two real sent inquiries and two real replies. |
| 6 | Register evolves from source information into a traceable schedule and can be exported | `src/server/gc-intake/procurement-forecast.ts`, `src/server/gc-intake/gmail-live-forecast.ts:101,131`, `:364`, `:383`, `src/server/gc-intake/workspace-export.ts`, `src/app/projects/[projectId]/gc/register/route.ts` | `tests/unit/gc-procurement-forecast.test.ts`, `tests/integration/gc-gmail-live-test.test.ts` (CSV rows), `tests/e2e/gc-mvp-path.spec.ts` (canonical CSV) | Automated / stub | **Live rows cannot be exported from the UI.** `Export CSV` is hidden whenever `workspace.transport === "live"` (`src/components/gc-intake/gc-workspace.tsx:237`) and `/gc/register` reads the canonical adapter. The live CSV exists only as `forecast-export` / `followup-export` per inquiry. |
| 7 | Deterministic material dates and dependencies match supplied expectations and avoid unjustified project-level claims | `src/server/gc-intake/procurement-forecast.ts` (`deriveProcurementForecast`, `ruleVersion: package-week-v1`, `scope: package_dependency_only`) | `tests/unit/gc-procurement-forecast.test.ts` (5), `tests/e2e/gc-mvp-path.spec.ts` (week 50 → 56 behind a week-48 need) | Automated | Start week and dependency overlap are operator assumptions; there is no float / latest-feasible-release calculation. |
| 8 | Unexpected information starts an investigation with evidence, missing questions and rationale; at least one comparison changes | `src/server/gc-intake/option-assessment.ts`, `src/server/gc-intake/gmail-live-forecast.ts:201,285,307` (follow-up revision, assessment, closure), `src/server/gc-intake/gmail-live-followup.ts:82` | `tests/unit/gc-option-assessment.test.ts` (5), `tests/integration/gc-gmail-live-test.test.ts`, `tests/e2e/gc-mvp-path.spec.ts` | Automated / stub | The *question* Pier asks is typed by the operator; the model proposes no clarification. Missing facts surface as `unknowns`, not as a proposed next question. A revised lead only applies when its basis matches the baseline — see G0. |
| 9 | Real public-source research is evidenced and qualified when used | `src/server/gc-intake/web-research.ts`, route `/projects/[projectId]/gc` (`research-actions.ts`) | `tests/unit/gc-web-research.test.ts` (8), `tests/unit/gc-research-copy.test.ts`, `tests/integration/gc-research-notes.test.ts` | Automated (never run live) | Reachable only on the **canonical** workspace, whose adapter holds no pilot rows. It cannot be used on the live run, so the honest claim is "no public evidence was retrieved". Each finding is stored with state `unverified` and is never a fact, a forecast input or a price; since pier#86 the card shows its dated source and one limits line rather than an "Unverified" badge. |
| 10 | Real approvals, sends, replies and follow-up outcomes recorded; outstanding work not closed by a send | `gmail-live-test.ts:312,383`, `src/server/gc-intake/reply-clock.ts`, `src/server/gc-intake/workspace-summary.ts` (`nextAction`), `gmail-live-forecast.ts:307` | `tests/unit/gc-reply-clock.test.ts` (5), `tests/integration/gc-live-workspace.test.ts:172`, `tests/unit/gc-workspace-summary.test.ts` | Automated / stub | A follow-up can only be closed once (`unique (followup_id)`), and only one follow-up exists per inquiry. |
| 11 | Duplicates, stale approvals, failed sends and unauthorized recipients are handled safely | `src/server/mail/gmail-pilot-store.ts:60` (replay conflict), `gmail-live-test.ts:312` (attempt/uncertain), `:272,453` (digest staleness), `src/server/gc-intake/trade-directory.ts` (`approvedRecipient`, `replySenderMatches`), `gmail-live-intake.ts:145` | `tests/integration/gc-gmail-live-test.test.ts`, `tests/integration/gc-gmail-pilot-retention.test.ts`, `tests/unit/gc-trade-directory.test.ts`, `tests/e2e/gc-inquiry.spec.ts:79` | Stub transport | A duplicate *reply* email is refused (one slot), which is correct but leaves no "already received" line for the operator. |
| 12 | Restarting preserves project, directory, pending requests, source history and state | Postgres only; `src/server/mail/gmail-pilot-retention.ts` re-establishes the lease | `tests/integration/gc-inquiry.test.ts:37`, `tests/integration/gc-gmail-pilot-retention.test.ts:96`, `tests/e2e/gc-mvp-path.spec.ts` (reload) | Automated | A restart also needs the retention worker back within 90 s or every live screen withholds content. |

## §10 Must-have scope

| Must-have | State | Where |
|---|---|---|
| Real inbound email and attachments | Built, stub-tested, live-pending | live intake, attachment text reader |
| Discover/confirm new project | Built | `decideLiveIntake` create/link/reject with exact digests |
| Persistent source records and package context | Built, 168 h expiry | `gc_gmail_live_intakes` + attachments table |
| One-time trade directory setup | **Partial** — a CSV artifact named by the protected policy file; no in-app import, no table | `docs/demo/summit/trade-directory.csv`, `src/server/gc-intake/pilot-policy.ts` |
| Generate, approve and send actual trade inquiries | Built, stub-tested | `proposeLiveInquiry` → `approveLiveInquiry` → `sendLiveInquiry` |
| Process real replies | Built, stub-tested | `recordLiveReply` + review |
| Compare scope/lead time/price when supplied | Built, deterministic | `compareOffers` over reviewed facts |
| Track unresolved work and approvals | Built | reply clock, `nextAction`, decision states |
| Deterministic schedule analysis | Built | `deriveProcurementForecast` |
| Evidence-grounded investigation and adaptive action planning | **Partial** — options are assessed and gaps named, but the action text is operator-authored | `option-assessment.ts`, `draftLiveFollowup` |
| Real source retrieval when used | Built, unreachable from the live pilot | `web-research.ts` |
| Approved live follow-through | Built, one follow-up per inquiry | `gmail-live-followup.ts` |
| Exportable procurement register | Built for canonical rows, **CLI-only for live rows** | gap G1 |
| Exportable audit history | **Not built** — audit history is on screen only | gap G9 |

Should-have items from §10: connected shared folder (not built), basic document revision detection (fixture
path only, gap G3), user correction (only the create/link/reject decision — no field-level edit of a stored
fact), internal decision and approval requests (gap G7), project Q&A (gap G11), stale-evidence monitoring
(partly: the retention lease and the reply clock).

## §9 Unscripted challenges

| Challenge | Actual behaviour | Verdict |
|---|---|---|
| Ambiguous project identifier | Canonical: `matchProject` quarantines `identity_incomplete` / `identity_conflict`; live: `create` refuses when a project already matches name or job reference and says "Review before linking" | Handled |
| New document revision | Canonical fixture path correlates revisions by mailbox, thread, predecessor and sender. Live: an intake has no predecessor link, so a revised package table becomes an independent undecided intake with no "supersedes" line | **Gap G3** |
| Two responses with incomparable scope or missing inclusions | `compareOffers` returns `incomparable` with the differing basis/currency/exclusions named, and lists each stated figure untouched | Handled |
| Conflicting lead-time estimate | `mapFact` marks the fact `conflicting`; the forecast reads unknown with the reason named and the previous revision preserved | Handled |
| Unsupported alternate supplier | Only an approved directory contact can be invited or compared; `counterpartyOf` marks an unpinned row unapproved and the comparison refuses | Handled |
| Changed required installation date or design constraint | The baseline and its `requiredWeek` are immutable once written ("A forecast baseline already exists for this inquiry"), so an owner date change cannot be re-baselined | **Gap G3** |
| Nonresponse | Reply clock reads `overdue by N days` and the next action reads "Chase the counterpart reply"; nothing drafts the chase | **Gap G4** |
| Duplicate inbound event | Pilot store replay conflict on the message key; a second reply to the same inquiry is refused by the single reply slot | Handled |
| Stale approval | Digest-pinned approval and send; a moved forecast makes a decision `stale`; an approval expires 10 minutes before the row | Handled |
| Unauthorized recipient | `approvedRecipient` against the directory's approved addresses; a non-directory contact cannot be invited at all | Handled |
| Inaccessible external research | Research refuses with "Research returned no sources" or records the gap; on the live pilot it is not reachable | Handled by refusal, but see gap G6 |

## §5.8 Execution authority, as implemented

| Action | Boundary required by the handoff | Implemented |
|---|---|---|
| Ingest mail, classify, calculate dates | Automatic with evidence | Automatic after the operator attests the exact retained body; every fact carries `artifact · location` |
| Propose packages, contacts, requests | Automatic proposal, review ambiguities | Package table is deterministic; the contact is named by the operator, not chosen by Pier |
| Read authorized data and public sources | Permitted sources only | Gmail gates per step; research restricted to the operator's own questions |
| Draft an inquiry / clarification | Automatic drafting grounded in scope | Deterministic envelope from the body table row; the follow-up body is operator-authored |
| Deliver outbound communication | Explicit human approval, allowlist, actual tool result | `approveLiveInquiry` (digest) then `sendLiveInquiry` (allowlist, lease, attempt id, Sent-copy read-back) |
| Update forecasts and comparisons | Automatic with traceability | Append-only revisions pinned to the reviewed register digest |
| Propose an award, alternative or schedule response | Recommendation only | `assessProcurementOptions` returns `selection: null`, `commitment: false` |
| Award, commit, approve engineering, issue POs | Not permitted | No code path exists; nothing in the pilot writes a price, award or PO |

## What a live run must still prove

1. The real Gmail read of the project message and its attachments through the current intake code.
2. One real send per steel contact, with the Sent-copy Message-ID read-back, from the current head.
3. Two real replies attributed to two directory contacts and one real comparison.
4. A real follow-up send into the existing thread and a real reply that moves week 50 to week 56.
5. Restart of the dev server with the pilot store intact and the lease re-established.
6. That the ledger charges land where the runbook predicts (six charges against the $6 cap).

## Gap list, ordered by impact

Each gap names the smallest fix that closes it. "Live" means it changes what the Summit run can honestly show.

| # | Gap | Impact | Smallest fix |
|---|---|---|---|
| G0 | A revised supplier lead cannot move the forecast unless the new reply repeats the baseline's lead-time basis **verbatim**: `deriveProcurementForecast` compares `basis.trim() !== baseline.leadTimeBasis.trim()` and returns Unknown | §11.7 and §11.8's central number. The playbook's 34 → 40-week revision says "from release of approved shop drawings and mill order placement" while its first reply said "…, not from award", so the Summit run's week-56 revision is unreachable as written | Compare the basis by its leading clause, normalised (lowercase, collapsed whitespace, text before the first comma). "from release of approved shop drawings and mill order placement" then matches its own quoted revision, while a genuinely different trigger ("from contract execution") still reads Unknown with the reason named. One pure function + its unit cases |
| G1 | Live register rows cannot be exported from the UI: `Export CSV` is hidden for `transport: "live"` and `/gc/register` reads the canonical adapter | §11.6, §9 stage 7, §10 must-have. The run ends "export the register" in a terminal | Add `GET /projects/[projectId]/gc/live/register` that calls `exportWorkspaceRegisterCsv(await loadGcWorkspace(actor, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding })))` behind `canViewGcWorkspace` + `liveWorkspaceConfigured()`; pass a `registerHref` into `GcWorkspaceView` so the button renders for live rows. One integration assertion per live column |
| G2 | No release-readiness record | §5.5 and §9 stage 7 ("produce a release-readiness record") have no artifact | Pure `releaseReadiness({ baseline, revision, decision, followup, clock, assessment })` returning per-gate status (design readiness, bid status, approval, release milestone, forecast vs need) from stored facts, rendered in the decision card and added as CSV columns. Derived, no migration |
| G3 | No way to supersede an intake or re-baseline a changed required date | §5.2.4, §9 challenges 1 and 4 both fail on the live path | (a) link an intake to the earlier intake on the same Gmail thread and show "supersedes"/"superseded by"; (b) append a second baseline revision (mirror `forecast-history.ts`) instead of refusing when one exists, keeping v1 as history |
| G4 | Nonresponse produces a label, not a proposed action | §5.4.4 "decide when a clarification or follow-up is useful" | Offer the existing draft-follow-up step when the clock is `overdue` and no follow-up exists, prefilling objective and question from the unanswered request and the assessment's `mostConsequentialGap` |
| G5 | Inquiries carry no attachment | §5.4.2 "include only authorized documents" | Either send one already-retained, attested attachment as `multipart/mixed` (sha256 pinned in the envelope digest), or keep the current limit and state it as a run limitation |
| G6 | Public-source research is unreachable from the live workspace | §11.9 can only be answered "not used" | Let the research action build its context from the live adapter and render `ResearchNotes` on `/gc/live` |
| G7 | No internal confirmation or approval request | §5.3 last bullet, §10 should-have | One `gc_internal_requests` row (package, question, assignee from project members, due) written by a "Request confirmation" action and listed in the attention filter; no email |
| G8 | One follow-up per inquiry (unique `inquiry_id`), so a second clarification cannot be asked | §5.4.7, and the playbook's alternate-mill challenge cannot be run | Replace the unique constraint with a partial unique index on open states (`draft`, `approved`, `sending`) and key follow-up replies to the newest follow-up |
| G9 | Audit history is not exportable | §10 "exportable … audit history" | Second CSV from `workspace.audit` on the same route as G1 |
| G10 | Trade directory setup is a file plus an env var, not an in-app import | §5.1 "import a provided directory once" | Parse-on-upload into a directory table with an `approved` flag, and read the policy's contact list from that table |
| G11 | Project Q&A is absent | §10 should-have, §7 optional | Defer: state it as absent rather than build a chat surface for the MVP run |

Two documentation defects found against the code, fixed in the run kit rather than left to mislead an operator:

- `docs/gc-demo-runbook.md` step 9 runs `followup-assess <inquiryId>`; the CLI argument is a **follow-up** id
  (`scripts/gc-gmail-local.ts:187` → `showLiveFollowupAssessment`).
- The same runbook's step 11 labels `followup-reply`'s second argument a reviewed register digest; it is the
  reply's Gmail **message id** (`gmail-live-test.ts:505`).
