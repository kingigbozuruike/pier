# Summit live run kit: the exact operator run

One authorised live run of the GC procurement loop against the dedicated Gmail pilot mailbox, from the
architect's project email to a register CSV, a closure and the audit history. Every stage is a control on
`/projects/<id>/gc/live` (or the prepare screen it links to); the CLI still exists for recovery and for the steps
that write a file, but no stage needs it. It is written from the code as merged after pier#93 and pier#95, not
from the older prose, and it is **a script, not authorisation**: every live step below needs the specific
approval named in [§2](#2-approvals-king-must-give-before-any-live-step).

Companion documents: [the presenter's script](demo/summit/demo-script.md) (the same run as clicks, for an
audience), [participant playbook](demo/summit/participant-playbook.md) (what the humans send),
[demo runbook](gc-demo-runbook.md) (the narrative version, with two argument defects this kit corrects),
[acceptance audit](gc-mvp-acceptance-audit.md) (what is and is not built).

## 1. What this run proves

| Stage | Real path | Spend | Final state |
|---|---|---|---|
| Architect's project email → live intake → provisional packages | Gmail text read, one metered interpretation, deterministic body-table scan | 1 interpretation | One `projects` row (the only canonical write) |
| Prepare inquiries → exact approval → live send, twice | Body composed by code from the cited facts, then Gmail transport, allowlist from the approved directory | — | Two `gc_gmail_test_inquiries` rows, each pinning its documents, with Sent-copy Message-IDs |
| Two steel replies recorded and reviewed | Gmail text read, one interpretation each | 2 interpretations | Two reviewed registers |
| Comparison of the two steel offers | Deterministic over reviewed facts | — | An honest `incomparable` or `comparable` result |
| Baseline → revision 1 → follow-up → reply → revision 2 | Deterministic forecast; one threaded send; one interpretation | 1 interpretation | Week 50 then week 56, or a named unknown |
| Assessment, closure, CSV export, audit | Read model and one-click exports | — | Closure row, two CSVs |

Six interpretations maximum, all inside one $6.00 ledger; preparing an inquiry makes no model call.

## 2. Approvals King must give before any live step

Each is a separate gate. An approval for one is not an approval for the next, and none of them authorises a
merge, an award or a PO. A second follow-up is its own draft with its own exact approval and its own single
send, never a second send under the first one's approval.

| # | Approval | Unlocks | Blast radius |
|---|---|---|---|
| A1 | Fresh Gmail consent for the pilot mailbox with the live-test send grant | `gc-gmail:local connect`, every live step | Read and send on `kingparamount101@gmail.com` |
| A2 | One metered interpretation of the architect's message and its attachment text | `Record intake` | ≤ ~$0.04 reserved, ledger-bounded |
| A3 | Approval of **two** exact inquiry envelopes and **two** live sends (steel-a, steel-b) | `Approve exact inquiry` + `Send live now`, twice | Two real emails to `kingparamount101+steel-a@` and `+steel-b@` |
| A4 | Two reply interpretations (steel-a, steel-b) | `Record and interpret this reply`, twice | ≤ ~$0.04 each, ledger-bounded |
| A5 | Approval of the follow-up draft and its live send | `Record the exact draft` → approve → `Send live now` | One real email into the existing steel-a thread |
| A6 | One follow-up reply interpretation | `Record and interpret this reply` | ≤ ~$0.04, ledger-bounded |
| A7 | Confirmation that the ledger stays at the $6.00 cap and that **no** research call is made | — | No spend outside the six interpretations |
| A8 | Approval of closeout: `disconnect` deletes the pilot data and then the Google grant, and the pilot volume is destroyed | Closeout | **Irreversible** loss of the run's only stored evidence — export first |

If any live step is to be skipped, say which one before the run rather than mid-run; a partial run is still a
result, but it must be reported as partial.

## 3. Gates

The page and the CLI read the same flags. Set them for the dev-server process **and** for each CLI shell.

| Flag | Value | Opens |
|---|---|---|
| `PIER_MODE` | `local` | the workspace at all (`canViewGcWorkspace`) |
| `DATABASE_URL` | `postgres://pier:pier_local_only@127.0.0.1:54329/pier_gmail_local` | the app must point at the pilot database, not the product one |
| `PIER_GMAIL_DATABASE_URL` | the same URL | the CLI and the retention worker |
| `PIER_GMAIL_LOCAL_ENABLE` | `1` | the pilot CLI |
| `PIER_GMAIL_LIVE_TEST` | `1` | live-test transport, workspace approve and send, every CLI live step |
| `PIER_GMAIL_READ_ENABLE` | `1` | retained-text reads: `poll`, `inspect`, `propose`, `send`, `reply`, `followup-reply`, and the workspace's **Check mail** and **Review this message** |
| `PIER_GMAIL_MODEL_ENABLE` | `1` | one metered interpretation per message |
| `PIER_ANTHROPIC_PRICING_CONFIRMED` | `claude-sonnet-4-6 input=3 output=15 cache_write_5m=3.75 cache_write_1h=6 cache_read=0.30 USD/MTok inference_geo=global service_tier=standard_only` | exact match required, byte for byte |
| `ANTHROPIC_API_KEY` | set | the provider call |
| `PIER_GMAIL_ATTACHMENT_ENABLE` | `1` | reading the attested message's attachment **text** (≤5 files, 2 MiB each) |
| `PIER_GMAIL_SEND_ENABLE` | `1` | any send |
| `PIER_GMAIL_POLICY_FILE` | absolute path, mode `0600` | the approved directory, which is the whole allowlist |
| `PIER_GMAIL_RETENTION_ENABLE` | `1` | the expiry sweep and the lease |
| `PIER_GMAIL_ORG_ID` / `PIER_GMAIL_OPERATOR_ID` / `PIER_GMAIL_BINDING_ID` / `PIER_GMAIL_MAILBOX_ADDRESS` | from the existing binding | tenant scope; the operator must be the signed-in admin |
| `PIER_GMAIL_CLIENT_ID` / `PIER_GMAIL_CLIENT_SECRET` / `PIER_GMAIL_TOKEN_ENCRYPTION_KEY` | existing | OAuth and the vault key (32 bytes base64) |

Per-stage gates, as the code enforces them:

| Stage | live-test | read | model | send | attachments | retention |
|---|---|---|---|---|---|---|
| 1 **Check mail** (or `poll`) | | ✓ | | | ✓ (attachment names) | ✓ |
| 2 **Review this message** → **Record intake** (UI) | ✓ | ✓ | ✓ | | ✓ (for attachment text) | ✓ |
| 4 **Prepare trade inquiries** (drafts) | ✓ | | ✓ | | | ✓ |
| 4 `propose` (CLI recovery) | ✓ | ✓ | ✓ | | | ✓ |
| 5 approve (UI) | ✓ | | | | | ✓ |
| 5 `send` / `Send live now` | ✓ | ✓ | | ✓ | | ✓ |
| 6 reply record | ✓ | ✓ | ✓ | | | ✓ |
| 6 reply review | ✓ | | | | | ✓ |
| 8 **Record the forecast baseline** / **Accept the reviewed reply** | ✓ | | | | | ✓ |
| 9 `followup-draft` | ✓ | | | | | ✓ |
| 9 follow-up approve / `Send live now` | ✓ | ✓ (send) | | ✓ | | ✓ |
| 10 `followup-reply` | ✓ | ✓ | ✓ | | | ✓ |
| 10 `followup-review` / `-forecast` | ✓ | | | | | ✓ |
| 11 `followup-assess` | ✓ | | | | | ✓ |
| 12 `followup-close` | ✓ | | | | | ✓ |
| 13 `forecast-export` / `followup-export` | ✓ | | | | | ✓ |

Two notes on this matrix:

- The mailbox check does **not** need the live-test gate: it is a metadata read. **Check mail** on the live
  page and `poll` on the CLI run the same poll, and the page's check also loads the inquiry threads Pier has
  sent on, so a reply already in one of them is filed under that inquiry as a detected reply. The CLI's `poll`
  does that only with `PIER_GMAIL_LIVE_TEST=1`; leave it on for the run so both paths agree.
- `followup-assess` takes a **follow-up** id, not an inquiry id.

## 4. Preconditions, once per run

1. **Disposable database.**
   ```sh
   docker run -d --rm --name pier-pilot-pg -p 54329:5432 \
     -e POSTGRES_USER=pier -e POSTGRES_PASSWORD=pier_local_only -e POSTGRES_DB=pier_dev postgres:16-alpine
   docker exec pier-pilot-pg psql -U pier -d postgres -c 'create database pier_gmail_local'
   DATABASE_URL=postgres://pier:pier_local_only@127.0.0.1:54329/pier_gmail_local npm run db:migrate
   DATABASE_URL=postgres://pier:pier_local_only@127.0.0.1:54329/pier_gmail_local PIER_MODE=local npm run db:seed
   ```
   Migrations must reach `0038_gc_gmail_trade_counterparties.sql`. The seed gives the synthetic orgs and users
   the run signs in as: the admin operator is `Avery Chen`, user
   `00000000-0000-4000-b000-000000000001`, org `00000000-0000-4000-a000-000000000001`
   (`Northbank Builders`). `PIER_GMAIL_ORG_ID` and `PIER_GMAIL_OPERATOR_ID` must be those two ids,
   and `PIER_GMAIL_BINDING_ID` is the binding `connect` creates for this mailbox (capture it once and reuse it;
   the same id must be in the CLI and the app environment).
2. **A bootstrap project.** `/gc/live` is a project route, so an existing project is needed before the
   architect's message has one (the seed's own projects work too). Create one on the app's home page
   (`http://127.0.0.1:3202/`, **Create project**) and keep its id from the project page URL. Give it a job
   reference that is **not** `SUM-104`: the intake's `create` decision refuses when any project already
   matches the name or job reference it read, so a bootstrap row carrying `SUM-104` would block stage 2.
3. **The protected policy file** — `~/.pier/gmail-policy.json`, `chmod 600`, **outside the repo**:
   ```json
   {
     "projects": [
       { "projectId": "<bootstrap project id>", "jobIds": ["SUM-104"],
         "subjectPhrases": ["schematic design package"] }
     ],
     "directoryFile": "/absolute/path/to/pier/docs/demo/summit/trade-directory.csv"
   }
   ```
   Two rules decide whether the run can start at all, and a new project message needs **both**:
   - the subject must contain a `jobIds` entry (`SUM-104`), which is how the message is routed to the project;
     a subject without it lands `exclude unrelated` and never reaches the intake card;
   - the subject must also carry either an expected sender or an **independent** phrase from `subjectPhrases`
     — independent meaning the phrase itself contains no job id, which is why the policy's phrase is
     `schematic design package` rather than the whole title. The adapter builds no expected-sender list, so
     without the phrase a job-id subject lands `ambiguous insufficient_signals`.
   The playbook subject therefore carries both: `Summit Office Development SUM-104: schematic design package for procurement`.
   - `jobIds` must contain the job reference the interpretation reads (`SUM-104`), or `propose` refuses with
     "Proposal does not confirm the project job reference".
   After stage 2 creates the Summit project, add a second entry for its id (same `jobIds`, same phrase) and
   keep the bootstrap entry — `propose` resolves the target project from this list.
4. **Connect the mailbox** (needs A1):
   ```sh
   npm run gc-gmail:local -- connect
   ```
   Expected: `Gmail test mailbox connected. No message metadata was read.`
5. **Retention worker**, foreground, in its own terminal for the whole run:
   ```sh
   PIER_GMAIL_RETENTION_ENABLE=1 npm run gc-gmail:retention -- watch
   ```
   Without a lease younger than 90 s every live screen withholds content and every step refuses.
6. **The app, on 3202, with the pilot environment.** Start (or restart) only this port; the previews on 3200,
   3100 and 3101 must stay up, and never `pkill` a `next dev` you did not start:
   ```sh
   DATABASE_URL=… PIER_MODE=local PIER_GMAIL_… npm run dev -- --port 3202
   ```
7. **Sign in** as the admin whose id is `PIER_GMAIL_OPERATOR_ID` in that org — with the seed above, choose
   `Avery Chen` in the local identity switcher. If the switcher is not available, issue a pairing code
   (`npm run pilot:pair`, pier#82) and type it at the pilot sign-in. The live page renders only when
   `actor.orgId` equals the binding's org and the role is admin.
8. **Check the gates on screen.** Open `/projects/<bootstrap id>/gc/live`. The page must read
   "Live Gmail test pilot (expires ≤168h)", not the "content withheld" variant.

## 5. The run

Every stage lists: where it happens, the exact controls, the gates, what a correct result looks like, what is
spent, and when to stop.

### Stage 1 — the architect's project email arrives

- **Who sends:** Dana Whitfield, from `kingparamount101+architect@gmail.com`, to `kingparamount101@gmail.com`.
  The message is [`project-email.txt`](demo/summit/project-email.txt) as it stands — line one is the subject,
  everything after the first blank line is the body — with the five attachments exactly as in
  [`docs/demo/summit`](demo/summit/README.md). No cover note. The `SUM-104` in the subject is what routes the
  message to this job; a subject without it is excluded as unrelated.
- **Shape of the message:** plain prose from an architect. It names the project and the job reference, says
  what the owner is asking for, names the three documents and what each one holds, gives the milestone dates
  in sentences and asks the two questions, with a reply-by date. It carries **no** package table and no
  machine-readable block: the packages are read from the attached program and schedule.
- **Do:** on `/projects/<bootstrap id>/gc/live`, press **Check mail** in the **Project inbox**. The page also
  checks by itself when it opens and once a minute while it stays open, so the CLI's
  `npm run gc-gmail:local -- poll` is no longer a step in this run — it reads the same mailbox and records the
  same dispositions if you prefer it.
- **Expected:** the inbox lists the message as a card with the sender, the subject, its received time, the
  five attachment names and types, and how long it stays listed. Nothing has been read beyond headers: the
  body and the attachments are read in stage 2. Nothing is written outside the pilot store.
- **Spend:** none.
- **Abort if:** the card shows a different sender or subject; or the message is not listed at all, which means
  admission excluded it. An inbox row lives 24 hours — review it in stage 2 inside that window or re-send.

### Stage 2 — live intake in the UI

- **Where:** `/projects/<bootstrap id>/gc/live` → **Project inbox** → the message card → **Review this
  message**.
- **Do:** **Review this message** → **Read this message** → read the From line, the subject, the five
  attachment names and types and the exact body → tick "I read this exact body and these attachments…" →
  **Record intake**. There is no message id to find, copy or type: the card is the message.
- **Gates:** live-test, read, model, attachments (for text).
- **Expected before spending:** the card's notice reads `…against the pilot ledger — $6 cap, $X left`.
  After recording: `Record intake` resolves to a message naming the package count and attachments read; the
  card shows `Project name` / `Job reference` with quotes and `artifact · location`, **Packages found**
  read from the attachments (`steel` 48, `roofing` 52 depends on steel, `cooling` 54, `switchgear` 56 depends
  on cooling, `glazing` 58 depends on steel, each citing the program or schedule row it came from), five
  attachments with type, size and digest, and **Show full digests**.
- **Then decide:** radio **Create a project**, name `Summit Office Development`, job reference `SUM-104`
  (both prefilled from the interpretation), reason, tick the decision sentence, **Record decision**.
- **Expected:** badge `Created and linked`; a `projects` row is the only canonical write in the whole run.
- **Spend:** one interpretation (~$0.002–0.04 reserved, settled to actual).
- **Abort if:** the shown digest is not the one you attested; the ledger refuses; a package appears that the
  attached documents do not state; the interpretation names a project the body does not.
- **Then:** add the new project id to the policy file (§4.3) before stage 4.

### Stage 3 — read the provisional packages

- **Where:** the same card, **Packages found**.
- **Expected:** the five rows above, each citing the document and the line it was read from, under the
  provisional caveat the card shows. Nothing on this row is verified against a drawing or a vendor document.
- **Spend:** none. **Abort if** a row is missing or invented.

### Stage 4 — prepare the two steel inquiries in the UI

- **Where:** `/projects/<summitProjectId>/gc/live` → **Prepare trade inquiries**.
- **What the screen reads:** the project's own register, built from the documents the intake read — one row per
  cited package with the scope line and the document line it came from, the required-on-site date, the design
  maturity and what the documents leave open — and the approved trade directory, preferred contacts first.
- **Do:** on the steel card, leave **Kestrel Iron Works LLC** (`steel-a`, preferred) ticked, tick **Ridgeline
  Steel Fabricators** (`steel-b`, approved alternate) so the run has a like-for-like pair, and tick
  "I reviewed the packages, the recipients and the documents each inquiry carries" → **Prepare 2 inquiries**.
- **Gates:** live-test, model, and the protected directory. No read gate, no
  send gate: preparing writes drafts only.
- **Expected:** `2 inquiries drafted and waiting for exact approval. Nothing was sent.` Two
  `gc_gmail_test_inquiries` rows, each naming its package, its approved contact and the documents it carries.
  The card for each draft reads the exact subject
  (`Summit Office Development (SUM-104) - Structural steel framing: preliminary lead time and budget`), the body
  it will send, and `Attached: <document names>`.
- **What the draft says:** composed by code, each statement once: who we are and the job, the package and its
  scope as the owner program words it, the required-on-site date as `Project week 48 (29 November 2027)`, the
  design status, what is still open for that package (one line per reference), then the five one-line
  questions (lead weeks, what the lead time runs from, estimate or commitment, exclusions, indicative price)
  and the return-by date that the reply reader expects, and one line that it is not an RFQ. It names no file
  or line and says nothing about how Pier read the documents.
- **Spend:** none. Preparing an inquiry makes no model call.
- **Abort if:** a package appears that the documents do not cite; a contact appears that the directory does not
  approve for that package; the recipient is not an approved address; a second inquiry for the same package and
  contact is offered (`rebar` is `pending` and must never appear as a choice).

### Stage 5 — approve, then send, one firm at a time

- **Where:** the live workspace, the inquiry card for each package.
- **Do:** **Review exact inquiry** → read recipient, subject, body, the attachments list (the documents the
  draft pinned, or "None" for a text-only inquiry), pinned basis, "Live — real email", tick the attestation →
  **Approve exact inquiry**. Nothing is sent.
- **Then:** the card offers **Send live now** and, without the send gate, a neutral `Approved — not sent`
  badge. Tick the attestation → **Send live now**.
- **Expected:** badge `Sent and recorded` and `Receipt <provider id>`; the reply clock changes from "No
  return-by date: nothing sent" to `Initial inquiry: awaiting reply · return by <date>`.
- **Order:** finish steel-a's receipt before starting steel-b's send. Both goes to distinct approved
  addresses; the run needs both.
- **Spend:** none from the model ledger. Two real emails.
- **Abort if:** the result is `uncertain`; Gmail accepted on a different thread; the recipient differs from the
  approved contact. Never retry a send; record the state and continue only if the run is still meaningful.

### Stage 6 — the two steel replies

- **Who sends:** Dale (`kingparamount101+steel-a@gmail.com`) replies to the steel-a inquiry with
  [`replies/steel-a-initial.txt`](demo/summit/replies/steel-a-initial.txt); Priya (`…+steel-b@`) replies to the
  steel-b inquiry with [`replies/steel-b-initial.txt`](demo/summit/replies/steel-b-initial.txt). **Reply** from
  the alias that received the mail if `Send mail as` is configured; otherwise reply from the base mailbox — the
  code accepts a plus-addressed contact's own base address, and the thread, references and attested Sent-copy
  Message-ID still decide. Nothing else is accepted.
- **Do, per reply:** press **Check mail** in the **Project inbox** so the reply is detected, then on that
  package's card under **Replies to this inquiry** → **Review reply** → **Read this reply** → check the From
  header, the Message-ID read from the message and **Gmail authentication** → read the exact body → tick →
  **Record and interpret this reply**. Then **Review this reply** → tick → **Mark this reply reviewed**.
  Nothing is pasted: the Message-ID is read from the reply itself and the record re-derives the thread, sender,
  recipient and reference match before it writes. A reply Gmail did not authenticate is shown with a warning
  and is still recordable on that match alone — the warning is part of the evidence.
- **Gates:** record = live-test + read + model; review = live-test only.
- **Expected:** the register gains cited `Lead weeks`, `Lead basis`, `Certainty`, `Exclusions`, `Unit price`,
  `Price currency`, `Price basis` with quotes and `Body lines N–M`; the reply stays unreviewed — feeding
  nothing — until the review step.
- **Spend:** one interpretation per reply (two).
- **Abort if:** `Reply quarantined: thread_mismatch | sender_mismatch | recipient_mismatch |
  reference_mismatch | counterpart_unattested`; the reply cites no lead figure; the digest differs.
  Expect steel-a (`34`, "from release of approved shop drawings and mill order placement") and steel-b (`32`,
  "from contract execution, on the rolling slot we are holding to week 20"). The revision at stage 10 restates
  the steel-a basis word for word, so the forecast has one basis string to follow.

### Stage 7 — the comparison

- **Where:** the package card, **Prices across counterparties**.
- **Expected, and this is the honest answer at this revision:** `incomparable`. Both replies state a price
  (USD 1240 and USD 1380, per ton) but their bases and exclusions differ ("from release…" against "from
  contract execution…"; erection excluded against included), so the screen names the reason and lists each
  figure untouched, with the note "Supplier statements, unverified and not a commitment. No currency is
  converted, no unit is inferred and nothing here is an award." **That is a pass.** Do not normalise it,
  convert it or average it on camera.
- **Spend:** none.

### Stage 8 — baseline and first forecast revision

- **Where:** the steel-a package card on `/gc/live` → **Record the forecast baseline**.
- **Do:** the step opens with the cited lead time prefilled and the rest as the operator's stated assumptions:
  what week 1 is (`Project week 1, the owner's notice to proceed`), the release week (16), the need-by week (48,
  prefilled from the inquiry's own package), the lead weeks the reply cites (34, prefilled from the reviewed
  reply), how release and lead relate (sequential), and why. Tick the attestation and press
  **Record the baseline**.
- **Then, on the same card:** **Accept the reviewed reply as a forecast revision** with a reason.
- **Gates:** live-test only. The package is read from the inquiry row, and the lead-time basis comes from the
  reviewed digest, so neither is typed here.
- **Expected:** the register reads **week 50, two weeks past the week-48 need**, with baseline and current
  forecast kept separate. Recording the baseline alone accepts nothing into the forecast: the revision is still
  the separate acceptance.
- **Spend:** none.
- **Abort if:** the digest is not the reviewed one; the baseline is refused ("Reviewed register has no single
  lead-time basis to copy" means the reply's basis was not a single cited value); or a baseline already exists.
- **The CLI remains for recovery:** `npm run gc-gmail:local -- forecast-baseline <inquiryId> <reviewedSha256>
  baseline.json` writes the same row from a file, and `forecast-accept` the same revision.

### Stage 9 — the follow-up, drafted, approved and sent from the UI

- **Where:** the steel-a package card on `/gc/live` → **Draft the follow-up**.
- **Do:** the draft step opens with the objective, the next question and an editable body. Write the objective
  (`Establish whether the 40-week mill position can be replaced by the alternate mill route, and on what terms`)
  and the question (`Ask Kestrel to confirm the alternate mill's rolling position, its ex-works conditions and
  the added cost`), then **Record the exact draft**. The code appends "Please reply by <return-by date>…" and
  the subject becomes `Re: <inquiry subject>`.
- **Then:** **Review exact follow-up** → **Approve exact follow-up** → **Send live now**, each a separate step.
- **Expected:** receipt on the inquiry thread; the clock reads `Follow-up: awaiting reply · return by <date>`.
- **Spend:** none for the draft; one real email for the send.
- **Abort if:** the thread or recipient differs, the forecast revision moved after approval, or the outcome is
  `uncertain`.
- **Second follow-up:** an inquiry holds one **unresolved** follow-up at a time (migration 0042 replaces
  `unique (inquiry_id)` with a partial unique index over `draft`, `approved`, `sending` and `uncertain`). Once
  this send is accepted and Dale's reply is recorded against it, Stage 9 can be run again with a narrower
  question — the alternate-mill challenge in §6 — and the card then shows the newest attempt while the audit
  keeps both. Two unsent drafts can never coexist, and an `uncertain` send keeps the slot shut rather than
  allowing a second draft behind a message whose delivery is unknown.
- **The CLI remains for recovery:** `npm run gc-gmail:local -- followup-draft <inquiryId> <revisionId>
  "<objective>" "<question>" body.txt` writes the same draft from a file.

### Stage 10 — the revised lead comes back

- **Who sends:** Dale, replying **to the follow-up message** (not to the original), with
  [`replies/steel-a-revised-lead.txt`](demo/summit/replies/steel-a-revised-lead.txt). The inquiry's reply slot
  is already used; the revision is recorded against the follow-up.

```sh
npm run gc-gmail:local -- followup-reply <followupId> <replyGmailMessageId> <counterpartSentMessageId> <replyBodySha256>
npm run gc-gmail:local -- followup-review <followupId> <replySha256>
npm run gc-gmail:local -- followup-forecast <followupId> <reviewedSha256> <priorRevisionId> "Accept the 40-week mill position"
```

The same three steps are available in the UI (**Record the follow-up reply** → review → **Accept the
reviewed follow-up reply as a forecast revision**).

- **Expected:** the package's **What changed** card reads `week 50 → week 56 · 8 weeks past need · +6 weeks
  later than before`, and the earlier revision stays in the record (its week is what the left-hand side of that
  line, and the CSV's `prior_forecast_week`, come from).
- **Basis rule:** a revised lead applies when the reply's trigger matches the baseline's by its **leading
  clause** — lowercased, whitespace collapsed, everything before the first comma. The playbook's revision
  restates the first reply's basis, so the arithmetic holds on the day: **week 56, eight weeks past the
  week-48 need**. A genuinely different trigger (for example "from contract execution") leaves the forecast
  **Unknown** with both clauses named; show that and the missing fact rather than editing Pier's rows.
- **Spend:** one interpretation.
- **Abort if:** the reply cannot be correlated (quarantine reasons above), the revision is refused as stale, or
  the assessment would need a fact the reply does not carry.

### Stage 11 — assessment

```sh
npm run gc-gmail:local -- followup-assess <followupId>
```

The assessment only becomes computable once the follow-up reply has been **reviewed**: it compares the revision
the follow-up was pinned to against the revision the reply produced. Run it before any closure.

- **Expected:** two options — "Earlier supplier response" and "Follow-up supplier response" — each labelled
  "Not a commitment", with compliance, capacity, specification, approval and cost `unknown`, a `gapPriority`
  naming what would decide the question, the `objective` still `open`, and an `assessmentSha256`.
- **Spend:** none.
- **Abort if:** it refuses with "Follow-up has no exact reviewed reply" (the review step was skipped) or
  "Follow-up has no current forecast revision for the reviewed reply" (the revision was not accepted).

### Stage 12 — closure

```sh
npm run gc-gmail:local -- followup-close <followupId> <latestRevisionId> <assessmentSha256> unresolved \
  "The 40-week mill position is recorded; the alternate mill route and its cost are unconfirmed"
```

The UI equivalent is **Close the follow-up** with the resolution the screen offers.

- **Expected:** `Closed unresolved; objective still open` and the clock keeps running, because a send is never
  a close.
- **Abort if:** the showcase only reads well as "resolved" — say "closed unresolved" on camera instead of
  marking it resolved.

### Stage 13 — export and audit

- **Where:** `/projects/<summitProjectId>/gc/live` → **Export CSV** downloads the live register for this project
  (`gc-live-register-<projectId>.csv`); the package card's **Export this follow-up evidence CSV** downloads that
  follow-up's reply, revision, assessment and closure
  (`gc-live-followup-<followupId>.csv`). Both are ordinary links: no CLI, no file argument.
- **Expected:** the CSV values match the screen for the same facts: `forecast_week`, `exposure`,
  `weeks_beyond_need`, `change_from_previous_weeks`, `unknowns`, the reply `accepted_at`, and `expires_at`.
  **Audit history** on the screen lists each recorded action with actor and time.
- **Honest limit:** the files are the operator's evidence, not a durable store — the pilot rows still expire
  under the 168-hour retention, and the export is what survives them. Protect the files accordingly.
- **Abort if:** the CSV disagrees with the screen — that is a defect, not a demo.
- **The CLI remains for recovery:** `npm run gc-gmail:local -- forecast-export <inquiryId>` and
  `followup-export <followupId>` write the same two tables to stdout.

### Stage 14 — restart proof

Stop and restart only the 3202 dev server, reload `/projects/<summitProjectId>/gc/live`. The intake, digests,
inquiries, receipts, reviews, revisions, assessment and closure must return unchanged, and the lease must be
fresh again from the running retention worker. Under 168 hours, nothing else may have vanished.

## 6. Participant messages, in order

| # | From | To | Subject / body | When |
|---|---|---|---|---|
| 1 | `+architect` (Dana Whitfield) | base mailbox | `Summit Office Development SUM-104: schematic design package for procurement` + [`project-email.txt`](demo/summit/project-email.txt) + five files | before stage 1 |
| 2 | `+owner` (Cordelia Vance) | base mailbox | optional program confirmation, [`participant-playbook.md` §Step 2](demo/summit/participant-playbook.md) | optional, after stage 1 |
| 3 | `+steel-a` (Dale) | base mailbox | [`replies/steel-a-initial.txt`](demo/summit/replies/steel-a-initial.txt), as a **Reply** to the steel-a inquiry | after stage 5 |
| 4 | `+steel-b` (Priya) | base mailbox | [`replies/steel-b-initial.txt`](demo/summit/replies/steel-b-initial.txt), as a **Reply** to the steel-b inquiry | after stage 5 |
| 5 | `+steel-a` (Dale) | base mailbox | [`replies/steel-a-revised-lead.txt`](demo/summit/replies/steel-a-revised-lead.txt), as a **Reply to the follow-up** | after stage 10 |
| 6 | `+steel-a` (Dale) | base mailbox | [`replies/steel-a-alternate-mill.txt`](demo/summit/replies/steel-a-alternate-mill.txt), only if asked | a second follow-up on the steel-a inquiry, drafted only after the Stage 9 send is accepted and its reply recorded (migration 0042) |

Optional challenges, only if the run is too smooth: silence (leave one inquiry past its return-by date),
a duplicate reply, a changed owner date (Cordelia), a conflicting lead (Priya). A changed required date cannot
be applied at this revision — the baseline is immutable — so record it as a finding, not as a Pier action.
Other traders (`+mech`, `+elec`, `+roof`, `+glaze`) are not used in this run: no cooling, switchgear, roofing
or glazing inquiry is proposed.

## 7. Ledger at the $6.00 cap

One durable ledger (`interpretationCapMicros = 6_000_000`) covers everything. Each call reserves its bounded
worst case before the provider call and settles to actual on success; a failed call keeps its reservation.

| Charge | Stage | Reservation ceiling (approx.) |
|---|---|---|
| Intake | 2 | body + attachments + prompt ≈ $0.02–0.04 |
| Inquiry proposal ×2 | 4 | ≈ $0.02 each |
| Reply ×2 | 6 | ≈ $0.02 each |
| Follow-up reply | 10 | ≈ $0.02 each |
| **Total ceiling** | | **< $0.20 of $6.00** |

Where to read the balance: the intake card's notice ("$6 cap, $X left") and the record-reply dialog
(`interpretRecord`). A refusal reads `Interpretation budget exhausted`; a bad usage envelope halts the ledger
and every later call refuses until it is examined. Check the balance before stage 2 and again before stage 10,
and write both numbers into the evidence sheet. No research run: `PIER_RESEARCH_ENABLE` stays unset (A7).

## 8. Abort criteria

Global — stop the run and record the state, without retrying:

- Any `uncertain` send, any `thread_mismatch`, or a send whose recipient differs from the approved contact.
- A digest shown on screen that differs from the one being attested, or "stale" anywhere.
- `Reply quarantined:` for a reason the playbook cannot explain (wrong thread, wrong sender, wrong references,
  unattested Message-ID).
- A retention lease error, "content withheld", or an "Expired" row inside the run window.
- The ledger refusing, halting, or reporting a usage mismatch.
- An interpretation that names a fact the message does not carry.
- A CSV row that disagrees with the screen.
- Anything that would require editing a stored row, a frozen recipient, a payload or an approved digest.

Local to a stage: as listed per stage above. In every case the correct next move is to keep the evidence, say
what happened, and report the run as partial.

## 9. Evidence to keep

1. `git rev-parse HEAD` and the migration set (`0038`).
2. Ledger balance before stage 2 and before stage 10 (from the card's line).
3. The architect's message id, thread id and body digest; the proposal and package-table digests.
4. The two inquiry ids, their envelope digests, approved-at times, provider message ids and Sent-copy
   Message-IDs; the return-by dates frozen into each envelope.
5. Both replies' Gmail ids, counterpart Sent Message-IDs, body digests and register digests; the two review
   digests.
6. Every forecast revision id with its week, `weeksBeyondNeed`, `changeFromPreviousWeeks` and `unknowns`.
7. The follow-up id, its envelope digest, receipt and thread; the follow-up reply digest; the assessment digest
   and the closure note.
8. `register-steel-a.csv`, `followup-steel-a.csv`, and a screenshot of **Audit history**.
9. Screenshots at 1280 and 390 of: the intake card after recording, the exact-inquiry dialog, the sent receipt,
   the reviewed reply, the comparison result, the register, the closure, and — after stage 14 — the reloaded
   workspace.
10. The record sheet from the playbook, including every deviation and every message expected but not received.

## 10. Closeout

1. Export and store everything in §9 **before** anything is deleted.
2. `npm run gc-gmail:local -- disconnect` — deletes the account, cursor, admission markers and pilot data
   atomically, then the Google grant (A8).
3. Stop the retention worker and the 3202 dev server — only the processes you started.
4. `docker stop pier-pilot-pg` and delete its volume; the pilot database must not outlive the run.
5. Confirm the only surviving artifact is the `projects` row the `create` decision wrote.

## 11. Corrections to `docs/gc-demo-runbook.md`

| Runbook says | The code does |
|---|---|
| `followup-assess <inquiryId>` | takes a **follow-up** id (`scripts/gc-gmail-local.ts:187` → `showLiveFollowupAssessment`) |
| `followup-reply <followupId> <reviewedRegisterSha> …` | the second argument is the reply's **Gmail message id** (`gmail-live-test.ts:505`) |
| Step 5 button "Approve and send live" | two separate controls: **Approve exact inquiry**, then **Send live now** (`src/components/gc-intake/live-actions.tsx`) |
| "Public-source research: not built" | built and merged (`src/server/gc-intake/web-research.ts`), but reachable only on the canonical workspace, so still unusable live |
| Comparison may show a lowest price | with the two playbook replies it reads **incomparable**: bases and exclusions differ |
