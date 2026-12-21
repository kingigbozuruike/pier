# Summit Office Development: MVP demo runbook

One scripted operator run of the GC procurement loop against the dedicated Gmail pilot mailbox, from a project email to a register CSV and the audit history. It is a **runbook, not authorization**: it makes real provider, model and send calls, so each live step needs the approval noted for it, and nothing here is permission to run against a customer mailbox.

**Pinned at:** `main` `f658e744` plus this branch (counterparties from the approved trade directory). Migration set applied through `0038_gc_gmail_trade_counterparties.sql`.

**Superseded in one respect.** This page is the narrative version; [the live run kit](gc-live-run-kit.md) is the
current script. The architect's email is now plain prose with no package table in it, and the packages come from
the attached program and schedule read by the document reader. Where the steps below say "body table", read the
document readings as the source.

**Demo run.** The project is Summit Office Development. Every counterparty is an approved trade directory contact whose address is an explicit pilot allowlist entry — for one operator inbox those are plus-addressed variants of the founder-controlled test recipient, each mapped to a distinct trade. The only durable writes outside the expiring pilot store are a `projects` row from a `create` intake decision.

## What this run proves, and what it does not

| Stages | Path |
| --- | --- |
| Project email → live intake → provisional packages | Live Gmail text read, one metered interpretation, deterministic body scan |
| Exact inquiry approval → live send → reply record/review | Live Gmail transport, durable $6 interpretation ledger |
| A second trade for the same package → like-for-like comparison | Two approved directory contacts, two exact sends, two reviewed replies |
| Baseline → forecast revision (34 → 40 weeks ⇒ week 56 behind a week-48 need) | Deterministic forecast over stored facts; no model |
| Options/assessment → follow-up approval/send → reply → closure | Live Gmail transport, pure option assessment |
| Register CSV → audit history | The live screen's own export (`/gc/live/register`), or the guarded CLI |

Not built, and therefore not in this run: any comparison across packages (the comparison is one package across approved directory contacts). Public-source research is reachable from `/gc/live` behind its own gate; run it only if King opens that gate. See [what remains unbuilt](#what-remains-unbuilt).

## Preconditions (once per machine)

| Step | Command | Gate |
| --- | --- | --- |
| Pilot database | `docker run -d --rm --name pier-pilot-pg -p 54329:5432 -e POSTGRES_USER=pier -e POSTGRES_PASSWORD=pier_local_only -e POSTGRES_DB=pier_dev postgres:16-alpine` | none; it is a disposable loopback database |
| Schema | `DATABASE_URL=postgres://pier:pier_local_only@127.0.0.1:54329/pier_gmail_local npm run db:migrate` | none |
| App | `npm ci && npm run dev` | none |
| Mailbox consent | `npm run gc-gmail:local -- connect` | `PIER_GMAIL_LOCAL_ENABLE=1`, plus `PIER_GMAIL_CLIENT_ID`, `PIER_GMAIL_CLIENT_SECRET`, `PIER_GMAIL_TOKEN_ENCRYPTION_KEY`, `PIER_GMAIL_ORG_ID`, `PIER_GMAIL_OPERATOR_ID`, `PIER_GMAIL_BINDING_ID`, `PIER_GMAIL_MAILBOX_ADDRESS`. Opens the browser for Google consent; read-only scope. |
| Retention worker | `PIER_GMAIL_RETENTION_ENABLE=1 npm run gc-gmail:retention -- watch` | `PIER_GMAIL_DATABASE_URL`; foreground process, keep it running for the whole demo. Without a fresh lease (≤90 s) every live screen and step refuses to read. |

**Environment for the workspace and the CLI.** The page needs `PIER_MODE=local`, `DATABASE_URL` naming `pier_gmail_local`, `PIER_GMAIL_ORG_ID` / `PIER_GMAIL_BINDING_ID` / `PIER_GMAIL_MAILBOX_ADDRESS` matching the signed-in admin's org, plus `PIER_GMAIL_CLIENT_ID`, `PIER_GMAIL_CLIENT_SECRET` and a 32-byte base64 `PIER_GMAIL_TOKEN_ENCRYPTION_KEY`. The CLI additionally needs `PIER_GMAIL_DATABASE_URL` and `PIER_GMAIL_OPERATOR_ID`. Both the CLI and the page need the same mode-`0600` `PIER_GMAIL_POLICY_FILE`: it names the project, its job IDs and subject phrases, and the approved trade directory that every inquiry recipient comes from.

| Flag | Opens | Steps |
| --- | --- | --- |
| `PIER_GMAIL_LOCAL_ENABLE=1` | the pilot CLI at all | every CLI step |
| `PIER_GMAIL_LIVE_TEST=1` | live-test transport, the workspace approve/send and the pilot write steps | 1–14 |
| `PIER_GMAIL_READ_ENABLE=1` | retained text reads and Sent-copy read-back | 2, 4, 6, 7, 11 |
| `PIER_GMAIL_MODEL_ENABLE=1` **and** `PIER_ANTHROPIC_PRICING_CONFIRMED` equal to the pinned Anthropic line **and** `ANTHROPIC_API_KEY` | the one metered interpretation per message | 2, 4, 6, 7, 11 |
| `PIER_GMAIL_ATTACHMENT_ENABLE=1` (on top of the read gate) | reading the attachments of the attested message: text only, five files, 2 MiB each | 2 |
| `PIER_GMAIL_SEND_ENABLE=1` **and** `PIER_GMAIL_POLICY_FILE` naming the approved directory | any send, and only to an approved directory contact's address | 5, 10 |
| `PIER_GMAIL_RETENTION_ENABLE=1` | the expiry sweep | the whole run |

**Ledger.** One durable $6.00 cap (`interpretationCapMicros`) covers every metered call in this run: the intake, one drafting call per prepared inquiry (the steel package's two trades are two drafts), the reply, and the follow-up reply. Each call reserves its worst case before the provider call and refuses rather than overspending, so check the remaining balance in the intake card's ledger line before starting and expect eight charges: the intake, two inquiry drafts, two replies, the follow-up reply and the follow-up drafting call.

**The approved directory.** Before the run, the operator's protected policy file names the projects and the directory artifact — `{"projects": [...], "directoryFile": "docs/demo/summit/trade-directory.csv"}`. The [directory](demo/summit/trade-directory.csv) is the one the GC imported: seven firms keyed by `trade_code`, six `approved` and one `pending`, each on a plus-addressed alias of the founder-controlled inbox, so two approved steel firms (`steel-a` Kestrel Iron Works, `steel-b` Ridgeline Steel) can answer the same package from one real mailbox. `status` is the eligibility rule and the approved addresses are the whole send allowlist. Because Gmail cannot send from a `+` alias, a reply from `kingparamount101@gmail.com` on the thread of an inquiry sent to `kingparamount101+steel-a@gmail.com` is that contact's reply — the thread, the references and the attested Sent-copy Message-ID still decide, and a reply from any other tag, mailbox or domain is quarantined. Both the CLI and the browser read that one policy and artifact; see [the live test doc](gc-gmail-live-test.md#counterparties-and-the-approved-trade-directory).

**Retention clock.** Every pilot row expires 168 hours after it is written, so a run started on 2026-12-19 is gone on 2026-12-26 unless King approves a longer retention. Expiry is enforced on read even if the sweeper is down, and a lapsed row makes the retention lease unhealthy, which blocks the next live step. Finish and export evidence in the same week.

## The run

Each step names where it happens, what it needs, what a correct result looks like, and when to stop.

### 1. The project message arrives — live read

- **Where:** terminal, then `/projects/<projectId>/gc/live` in the browser.
- **Do:** the counterpart sends the Summit Office package email (subject naming the job, body holding the `package_code,project_name,job_reference,scope,need_by_week,depends_on` table) to the connected pilot mailbox. Then `npm run gc-gmail:local -- poll` (metadata only) and confirm the message is retained. The exact email body, its five attachments and every reply a participant sends are in [the demonstration set](demo/summit/participant-playbook.md).
- **Gates:** live-test, read for the body in step 2.
- **Expected:** `Gmail supervised metadata poll: advanced`. The message appears as retained evidence, with no body read yet and nothing written to the project.
- **Abort if:** the poll reports anything but `advanced`, the lease is stale, or the message lands outside the policy's project/subject phrases — a message the policy does not admit cannot start the demo.
- **Live.** Spends nothing.

### 2. Live intake — one interpretation, one decision

- **Where:** `/projects/<projectId>/gc/live`, the **Live intake** card.
- **Do:** in the **Project inbox**, press **Check mail** (Pier checks the mailbox itself on the button, when the page opens and once a minute while it stays open) and press **Review this message** on the message card. The review reads the retained body behind the read gate and shows From, Subject, the exact body and its digest; tick the confirmation and press **Record intake**. No message id is shown, copied or typed anywhere on this path.
- **Gates:** live-test, read, model.
- **Expected:** the card shows the ledger line with the remaining balance before recording; after recording, the interpreted facts (project name, job reference) with their quotes and `artifact · location`, the packages read from the body table (or from a readable attachment, located `Attachment <name> · line N`), any attachments with their type, size, digest and the text read from them, and the three digests under "Show full digests". The decision then offers **Create a project** (name and job reference prefilled from the interpretation and editable), **Link an existing project** (a project picker by name and job reference) and **Reject**; each needs a reason and the exact-digest attestation.
- **Abort if:** the digest shown is not the digest attested, the ledger refuses the call, or the model returns facts the body does not carry — stop and keep the row undecided rather than approving a guess.
- **Live.** One charge against the $6 cap. A `create` decision is the only canonical write in the whole run; a `reject` leaves an audit line and nothing else.

### 3. Provisional packages

- **Where:** the same card, "Packages from the body".
- **Do:** read the rows and their `Body line N` locations.
- **Expected:** the sheet's own tokens (`steel`, `cooling`, `switchgear`, `roofing`) with scope, need-by week and dependencies, labelled "Provisional: read from the body table, not verified against a drawing or sheet". A body without the exact header, with a malformed row, a duplicate code, an unreadable week or a dependency loop shows "No explicit package table in the message body" instead of a guess.
- **Abort if:** a package appears that the body table does not contain.
- **Live data, deterministic read.** Spends nothing.

### 4. Prepare the inquiries, then approve them exactly

- **Where:** **Prepare trade inquiries** on `/gc/live` — the button beside **Live pilot** — then the workspace.

The screen reads the project's own register, which its documents built: one row per cited package with the scope
line, the document line it came from, the required-on-site date, the design maturity and what the documents leave
open. Beside each package are the approved directory contacts that may be invited on it, preferred first, with
the recommended one already ticked. On steel both approved firms are offered — `steel-a` preferred and `steel-b`
the alternate — because two independent answers are what makes a like-for-like comparison possible; `rebar` is
`pending` and never appears as a choice. Ticking contacts and pressing **Prepare inquiries** drafts one inquiry
per contact: a model-written opening grounded in the cited scope, need-by and maturity, the facts it rests on,
the five one-line questions and the return-by date. Nothing is sent, and each draft still needs its own approval.

- **Gates:** live-test, model (one drafting call per inquiry), the protected directory.
- **Expected:** one draft per ticked contact, each naming its package, its contact and the documents it carries,
  with a subject like `Summit Office Development (SUM-104) - Structural steel framing: preliminary lead time and
  budget`. The workspace then shows each draft with **Review exact inquiry**.
- **Then:** **Review exact inquiry** → read the recipient, subject, body and attachments → tick the attestation →
  **Approve exact inquiry**. Nothing is sent; approval writes the digest.
- **Abort if:** a package appears that the documents do not cite, a contact appears that the directory does not
  approve for that package, the draft invented a figure, or the page shows a stale digest — approving a stale
  digest is refused by design and is a stop signal, not a retry.
- **Live.** One metered drafting call per inquiry against the same $6 cap.

- **Recovery path:** the CLI writes the same draft from the message's own body table instead of the register —
  `npm run gc-gmail:local -- propose <messageId> <projectId> <packageCode> <contactId> <bodySha256>` — for a run
  whose documents were not read.

### 4a. Earlier projects: an inquiry from the message's body table

A project whose intake ran without the document reader has no cited scope, so the prepare screen falls back to
the package table in the message body. Everything after the draft is identical: the same approval, the same send,
the same digest. This is the only path that needs the CLI, and only when the screen has no cited package to offer.

### 5. Live send

- **Where:** the workspace, **Approve and send live** (a second confirmation).
- **Gates:** live-test, read, send, the protected directory.
- **Expected:** Gmail accepts once; the Sent-copy read-back stores the RFC Message-ID and provider thread; the card shows the receipt. A rejected or `uncertain` outcome is terminal in the screen — there is no resend button. Repeat for the second steel contact's draft only after the first send's receipt is on screen.
- **Abort if:** the send result is `uncertain`, the thread differs from the stored one, or the recipient differs: stop the run and record the state, never retry blindly.
- **Live.** Sends a real email to that approved directory contact's address (an allowlisted, founder-controlled test inbox). Spends nothing from the model ledger.

### 6. The reply is recorded and reviewed

- **Where:** the workspace reply form.
- **Do:** the counterpart replies in the same thread; **Check mail** in the **Project inbox** detects the reply and lists it under that inquiry, and **Review reply** shows the sender header, the Message-ID read from the reply itself and Gmail's authentication result for the sender beside the exact body and its digest. The operator confirms once and records. Gmail will not send from a `+` alias without a verified Send-mail-as, so the pilot trades answer from the plain base mailbox; the reply is attributed to the directory contact whose inquiry thread it answers, never by sender alone. Reviewing is a separate step that attests the recorded digest.
- **Gates:** live-test, read, model.
- **Expected:** the correlated reply keeps the cited lead, basis, certainty and exclusions with their quotes, and stays unreviewed — feeding no forecast — until the review step is accepted.
- **Abort if:** the reply is quarantined (wrong thread, a sender that is neither the contact's address nor its base mailbox, or wrong references), the reply cites no lead figure, or the attestation digest does not match. An uncited acknowledgement cannot consume the reply slot.
- **Live.** One charge against the $6 cap.

### 7. Both steel trades reply, and the package is compared

- **Where:** the workspace, one reply form per inquiry.
- **Do:** for the **second** steel inquiry, the counterpart replies in its own thread; record and review that reply exactly as in step 6. A reply is accepted only from the address of the contact that inquiry was sent to.
- **Expected:** once both replies are reviewed and each states an amount, a currency and a basis, the package shows **Prices across counterparties** with the contact's company and trade beside each figure, the lowest stated amount, the spread, and the note "Supplier statements, unverified and not a commitment. No currency is converted, no unit is inferred and nothing here is an award." The two contacts may share one inbox domain; that changes nothing.
- **Abort if:** the set reads incomparable — one trade, a different currency or basis, different exclusions, or a counterparty that is not an approved contact. That is the honest answer, not a prompt to normalise or to invent a conversion.
- **Live.** One charge against the $6 cap, for the second reply.

### 8. Baseline and forecast

- **Where:** the package card on `/gc/live` → **Record the forecast baseline**, then **Accept the reviewed reply
  as a forecast revision**. The step prefills the need-by week and the cited lead time and leaves the release
  assumptions to the operator; the package and the lead-time basis are read from the record, never typed.

```sh
npm run gc-gmail:local -- forecast-baseline <inquiryId> <registerSha256> baseline.json
npm run gc-gmail:local -- forecast-accept  <inquiryId> <registerSha256> none "Assumed 34-week lead from the sheet"
```

`baseline.json` carries `packageCode`, `timeBasis` (`project_week` plus its origin), `startWeek`, `requiredWeek`, `originalLeadWeeks`, a `dependency` (`sequential`, `overlap` with weeks, or `unknown`) and a `reason`.

- **Expected:** with `startWeek` 16, `originalLeadWeeks` 34 and `requiredWeek` 48, the register reads **week 50, two weeks past the need-by week** for a package-dependency scope only. Accepting the reviewed reply's 40-week fact as the next revision moves it to **week 56, eight weeks past the week-48 need, +6 weeks against the previous revision**, and the earlier revision stays as "Previously recorded forecast".
- **The basis rule:** a revised lead applies when the reply's lead-time trigger matches the baseline's by its **leading clause** — lowercase, whitespace collapsed, everything before the first comma. The Summit reply says "from release of approved shop drawings and mill order placement" where the baseline adds ", not from award"; that is the same trigger and the revision applies. A genuinely different trigger ("from contract execution") leaves the forecast **Unknown** with both clauses named, which is the honest answer, not a prompt to edit the baseline.
- **Abort if:** the revision is offered from a stale register digest, the reply's lead is `conflicting`, or the current forecast cannot be calculated — the screen must then read **Unknown** with the missing fact named, and no date is shown. That unknown is the correct honest outcome, not a retry prompt.
- **Live data, deterministic calculation.** Spends nothing.

### 9. Options and assessment

- **Where:** CLI `followup-assess` (and the workspace assessment panel).

```sh
npm run gc-gmail:local -- followup-assess <inquiryId>
```

- **Expected:** options compare only supplier statements already accepted into forecast revisions, each labelled "Not a commitment", with compliance, capacity, specification, approval and cost all `unknown`. The recommendation is a specific question to the counterpart, never an award.
- **Abort if:** an option implies a comparison across counterparties or a price — neither is recorded, so it cannot be shown honestly.
- **Deterministic.** Spends nothing.

### 10. Follow-up drafting, approval and send

- **Where:** the workspace follow-up card → **Draft the follow-up** (objective, next question and an editable
  body), then **Review exact follow-up** → **Approve exact follow-up** → **Send live now**. The CLI still writes
  the same draft from a file for recovery:
  `npm run gc-gmail:local -- followup-draft <inquiryId> <forecastRevisionId> "<objective>" "<selection>" body.txt`.

- **Gates:** live-test for the draft, then approve (nothing sent) and **Approve and send live** for the one threaded send with `PIER_GMAIL_SEND_ENABLE=1`.
- **Expected:** the draft pins the prior revision and the current accepted revision; approval writes the exact digest; the send goes once into the existing thread and the receipt is stored. The clock reads "Follow-up: nothing sent" until that send is accepted. **One inquiry holds one open follow-up at a time**: once this one is sent, a second, narrower question can be drafted on the same inquiry (the alternate-mill challenge), and the screen shows the newest; two unsent drafts can never exist together.
- **Abort if:** the thread or recipient differs, the revision moved after approval, or the outcome is `uncertain`.
- **Live.** One real send to the test address.

### 11. Follow-up reply, revised forecast and reassessment

- **Where:** the workspace.

```sh
npm run gc-gmail:local -- followup-reply <followupId> <reviewedRegisterSha> <counterpartSentMessageId> <bodySha256>
npm run gc-gmail:local -- followup-review <followupId> <reviewedSha256>
npm run gc-gmail:local -- followup-forecast <followupId> <reviewedSha256> <priorRevisionId> "<reason>"
```

- **Gates:** live-test, read, model for the reply; the rest is live-test only.
- **Expected:** the reply is interpreted once, reviewed, accepted as the next revision, and the assessment is recomputed from the historical responses. The objective stays open unless the evidence meets it.
- **Abort if:** the reply cannot be correlated, the revision is refused, or the assessment would need a fact the reply does not carry.
- **Live.** One charge against the $6 cap.

### 12. Closure

- **Where:** the workspace closure form.

```sh
npm run gc-gmail:local -- followup-close <followupId> <forecastRevisionId> <assessmentSha256> resolved|unresolved "<note>"
```

- **Expected:** a `resolved` closure reads "Objective resolved; …"; an `unresolved` closure reads "Closed unresolved; objective still open" and keeps carrying its clock, so open work never loses its deadline. Sending is never treated as closing.
- **Abort if:** the showcased outcome is only reachable with an unresolved closure — say so on camera rather than marking it resolved.
- **Live write to the pilot store only.**

### 13. Register CSV and audit history

- **Where:** **Export CSV** on `/gc/live` for the project's register, and **Export this follow-up evidence CSV**
  on the package card for one follow-up's reply, revision, assessment and closure. Both are one click; the CLI
  (`forecast-export <inquiryId>`, `followup-export <followupId>`) writes the same tables for recovery.

- **Expected:** **Export CSV** on `/gc/live` downloads `/projects/<projectId>/gc/live/register`, built from the same read model the screen renders, so every row and column matches what was on screen — `package_code`, `baseline_lead_weeks`, `need_by_week`, `current_forecast_week`, `variance_to_need`, `reply_clock`, `transport` and the rest. The CLI exports carry the same values for one inquiry and include `reply_received_at` only when a reply actually answered the request the clock reads, and `days_before_return_by` as a signed number. On the live pilot screen, **Audit history** lists the recorded actions with actor and time, across every follow-up attempt.
- **Honest limit:** the CSV is a file, not a pilot row: it does not expire with the store, so protecting and deleting it is the operator's job. The canonical `/gc/register` still exports only canonical rows.
- **Abort if:** the CSV rows disagree with the screen — that is a defect, not a demo.

### 14. Restart check, then closeout

- **Restart check:** stop and start `npm run dev`, reload `/projects/<projectId>/gc/live`. The pilot rows, digests, revisions and closure must return unchanged; the lease must be re-established by the running retention worker.
- **Closeout, in this order:**
  1. Export and store the evidence: register CSVs, digests, revision IDs, closure note.
  2. `npm run gc-gmail:local -- disconnect` — deletes the account, cursor, admission markers and pilot data atomically, then the Google grant.
  3. Stop the retention worker (Ctrl-C) and the dev server.
  4. `docker stop pier-pilot-pg` and delete its volume; the pilot database is disposable and must not outlive the demo.
  5. Confirm the mailbox holds no Pier-stored copy: the pilot tables are gone and the only surviving artifact is the `projects` row a `create` decision wrote.

## What remains unbuilt

| Item | State | What the demo says instead |
| --- | --- | --- |
| Attachments | Text only, on the attested message: five files, 2 MiB each, no original bytes stored, and the model does not interpret them — only the deterministic package scan does. Attachments are not read when proposing an inquiry, which needs the package table in the message body. | Say that the file's text was read and that no attachment reached the model. |
| Third counterparty, or a comparison across packages | Not built. The comparison is one package across the approved directory contacts that answered it. | Say that the pilot runs two trades on steel and that no package is ranked against another. |
| Public-source research | Built and gated: one metered run over the operator's own questions on `/gc` and `/gc/live`; each finding is a dated note with its source, kept only if you accept it, and it feeds no forecast. | Run it only if the gate is open; otherwise state that no public evidence was retrieved. |
| Verified package codes | A package code is a source token from the body table; nothing verifies it against a drawing or sheet. | Packages stay "Provisional". |
| Canonical intake record | A live intake row is a rehearsal in the expiring store; only a `create` decision outlives it. | Show the expiry and the audit line. |
| Browser CI | Playwright e2e runs the full browser suite, including the continuous GC path spec (`tests/e2e/gc-mvp-path.spec.ts`). The live demo steps are outside CI because they need the Gmail and model gates. | Record the manual screens at 1280 and 390. |

## Evidence to keep per run

The `main` SHA and migration set, the ledger balance before and after, the message IDs and body digests, the proposal and package-table digests, the approved inquiry and follow-up digests, every forecast revision ID with its week, the assessment digest, the closure note, both CSVs, screenshots at 1280 and 390 of each screen state, and the list of human touches — which should be approvals and decisions only, never a typed fact that the evidence did not carry.
