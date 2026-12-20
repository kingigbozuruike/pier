# Live Gmail test run (Scope 2)

One opt-in local path runs the whole Scope 2 loop against real Gmail and Anthropic with fictional data: retained candidate → bounded plain text → Anthropic proposal → exact human-approved inquiry → Gmail send → exact-reference reply → source-backed register entry. Everything is off unless the operator sets each gate below. Production has no route to it.

Code: [live flow](../src/server/gc-intake/gmail-live-test.ts), [Anthropic adapter](../src/server/model/anthropic.ts), [interpretation](../src/server/gc-intake/model-interpretation.ts), [Gmail connector](../src/server/mail/gmail-readonly.ts), [CLI](../scripts/gc-gmail-local.ts), [migration 0025](../db/migrations/0025_gc_gmail_test_inquiries.sql). Wiring test: [gc-gmail-live-test](../tests/integration/gc-gmail-live-test.test.ts) (fixture transports only).

## Gates

| Variable | Unlocks |
| --- | --- |
| `PIER_GMAIL_LOCAL_ENABLE=1` | Any local Gmail command (macOS only, loopback `pier_gmail_local` DB only). |
| `PIER_GMAIL_LIVE_TEST=1` | `inspect`, `propose`, `approve`, `send`, `reply`, `review`, `show`; requests `gmail.send` at consent and requires it on every grant; uses the live-test transport allowlist. |
| `PIER_GMAIL_READ_ENABLE=1` | `poll`, `inspect`, `propose`, `send` (Sent read-back), `reply`, `followup-send`, `followup-reply`. |
| `PIER_GMAIL_MODEL_ENABLE=1`, `ANTHROPIC_API_KEY`, `PIER_ANTHROPIC_PRICING_CONFIRMED` | `propose`, `reply`, `followup-reply`. The confirmation must equal `anthropicPricing` in [interpretation](../src/server/gc-intake/model-interpretation.ts) exactly, after the operator rechecks the official pricing page. |
| `PIER_GMAIL_SEND_ENABLE=1` + `PIER_GMAIL_POLICY_FILE` | `send` and `followup-send`, only to an approved trade directory contact's address, which must equal the approved envelope's `to` and its pinned contact. |

The live-test transport allows only: the existing metadata calls, `messages/{id}?format=full` with the fixed text field mask, and `POST messages/send` with a `{"raw"}` body or `{"raw","threadId"}` with a validated thread ID. No attachment, modify, label or settings calls.

## Operator sequence

1. Start and verify the retention watcher (fresh lease, zero overdue rows) and keep it running until the last inquiry expires (≤168h).
2. `connect` with `PIER_GMAIL_LIVE_TEST=1` (fresh consent including `gmail.send`).
3. Send the fictional intake email to the mailbox, then `poll`.
4. `inspect <messageId>` prints binding, message, thread, From/Subject, Message-ID, the body text and its normalized SHA-256. No model call. Confirm that it is the exact fictional intake.
5. `propose <messageId> <projectId> <packageCode> <contactId> <bodySha256>`: one package and one approved directory contact. The body digest must match before Anthropic is called. It prints the draft id, proposal, exact envelope and SHA-256. Drafting requires one resolved labelled `Job reference:` line matching the policy, the package row in the message's own body table (its scope and need-by week are copied from that row, never from the model), and a contact the directory approves for that package. One inquiry exists per package per contact for a source message, so a second contact for the same package is a separate inquiry with its own exact approval.
6. Review the envelope, then `approve <draftId> <sha256>`. Nothing is sent.
7. `send <draftId>`. A failure before submission (lease, token refresh, or the dispatch check) returns the draft to `approved` and sends nothing. A provider error after submission, or a missing acceptance write, means `uncertain`: never resend, and check Sent mail. If the Sent-copy read-back failed, running `send` again only retries the read-back.
8. Reply from the counterpart account in the same thread, then `poll` and `inspect <replyId>`. In the **counterpart's own Sent copy**, open "Show original", then compare its Message-ID and body with the inspect output.
9. `reply <draftId> <replyId> <counterpartSentMessageId> <bodySha256>`. Free-form facts come back `unresolved`.
10. Check each quote against its source line, then `review <draftId> <registerSha256>` promotes the exact reviewed register. `show <draftId>` prints its state.

## Live forecast (Scope 3, step 1)

After `review`, three database-only commands (no Gmail read, send or model call; they need `PIER_GMAIL_LIVE_TEST=1` and a healthy retention lease) record the Scope 3 forecast **on the same inquiry row**, so it expires, cascades and is swept with the register and is never copied into the canonical register tables:

- `forecast-baseline <draftId> <registerSha256> <planJsonFile>`: one immutable baseline of explicit assumptions (project-week unit/origin, start, need-by, original lead weeks, dependency kind and rationale, `packageCode`, `reason`). Its lead-time basis is copied from the reviewed register's single cited basis fact.
- `forecast-accept <draftId> <registerSha256> <priorRevisionId|none> <reason>`: appends one revision pinned to the exact reviewed register digest and reply message. It rejects a stale prior, a duplicate digest and an unreviewed or changed register. A basis that differs from the baseline — compared by its **leading clause**: lowercase, whitespace collapsed, everything before the first comma, trailing punctuation dropped — or any missing, conflicting or uncertain fact, leaves the forecast unknown with its reason. A supplier re-quoting the same trigger with different conditions after the comma therefore still revises the forecast, while a genuinely different trigger ("from contract execution" against "from release of approved shop drawings and mill order placement") stays Unknown and names both clauses. Qualifications such as "subject to demand volatility" are kept verbatim beside the facts and an estimate is never promoted to a commitment.
- `forecast-show <draftId>` and `forecast-export <draftId>` (one CSV row with source message, span, digest and expiry).

A database trigger makes the baseline immutable and the revision array append-only.

## Live follow-up (Scope 3, step 2)

One threaded follow-up per inquiry, to the same approved counterpart only. Migration 0030 stores it in `gc_gmail_test_followups`, which cascades with the inquiry row and so shares its expiry and retention sweep. Commands (all need `PIER_GMAIL_LIVE_TEST=1`):

- `followup-draft <draftId> <forecastRevisionId> <objective> <selection> <bodyFile>`: no Gmail call. One inquiry may hold one **unresolved** follow-up (`draft`, `approved`, `sending` or `uncertain`) at a time; once an attempt is sent, a further draft asks the next narrower question, and each attempt has its own exact approval, digest and single send. Requires a reviewed register and the **current** accepted forecast revision. The envelope is exact: from the mailbox, to the original approved recipient, `Re:` subject, a fresh Message-ID, `In-Reply-To`/`References` set to the stored inquiry Message-ID, plain ASCII body (no attachments), pinned revision, register digest and operator (owner). Prints the id and SHA-256.
- `followup-approve <followupId> <sha256>`: exact digest only; refused if the forecast has a newer revision. Sends nothing.
- `followup-send <followupId>` (needs read and send gates and the protected directory, and the envelope's `to` must be an approved contact address): rechecks digest, recipient, thread, reference and that the pinned revision is still the tip, again just before submission with the lease. It sends Gmail the pinned `threadId` along with the MIME references. Failure before submission returns the draft to `approved`; a provider error or missing acceptance write is `uncertain` and is never resent. A provider response on a different thread is recorded as `thread_mismatch` and never resent; the Sent copy must also confirm the inquiry thread and one Message-ID.
- `followup-show <followupId>`.

## Follow-up reply and closeout (migration 0031)

These commands are on main but the complete follow-up closeout has not been verified on the live pilot. None authorizes a send, order, award, design approval or spend. The pre-existing separate approval for the exact follow-up send and confirmation of participant consent still apply. Confirm the Anthropic workspace limit and model pricing before any model call. Qualitative assertion support is a candidate until its PR is merged and the exact reviewed revision is deployed to the isolated runtime; a further model call also requires the operator's separate authorization.

1. After the exact-approved follow-up was accepted on the original thread and its Sent-copy RFC Message-ID recorded, the participant replies. `poll` includes both the original and follow-up RFC IDs in one known-thread entry. `inspect <replyId>` shows the retained reply text and digest. Compare the **counterpart's Sent copy** Message-ID and body against it.
2. `followup-reply <followupId> <replyId> <counterpartSentMessageId> <bodySha256>` needs the read and model gates and the shared $6 ledger. It verifies the exact accepted follow-up thread, counterpart, recipient, references, excluded labels and attestation before interpretation. The retained item and fresh cleanup lease are checked again atomically when the separate follow-up proposal is saved; the original register is unchanged. An acknowledgement or all-unknown reply without cited decision evidence does not consume the reply slot, so a later substantive reply can be processed; its model reservation may still settle. The candidate also admits cited qualitative schedule or capacity assertions as unverified supplier claims. Mismatched or missing evidence remains quarantined.
3. Inspect every proposed source span with `followup-show <followupId>`, then `followup-review <followupId> <replySha256>` approves that exact proposal. It returns the reviewed digest; uncertain, conflicting and unknown facts remain open.
4. `followup-forecast <followupId> <reviewedSha256> <priorRevisionId> <reason>` appends the reviewed reply revision only if the prior revision is still the one pinned by the approved follow-up. The original baseline and revision are retained.
5. `followup-assess <followupId>` prints the exact assessment digest and revision ID. It compares **two historical responses from the same supplier**, not two independent sourcing alternatives. Separate reviewed lead, basis and certainty evidence appears in each result's `reviewedEvidence`; `evidence.lead.source` identifies the lead-weeks source, while `basisSource` and any basis-mismatch gap identify the basis span. The qualitative candidate also displays reviewed, cited supplier assertions and an open objective. A qualitative schedule statement does not imply a revised duration: absent a cited reviewed number, basis and certainty, the new numeric forecast remains unknown and the previous forecast remains history. Compliance, capacity, specification, approval and cost remain unknown; no selection or commitment is inferred. Additional supplier alternatives and their source-backed facts are not implemented.
6. Review the assessment and `followup-close <followupId> <forecastRevisionId> <assessmentSha256> <resolved|unresolved> <note>`. Only an admin can record this exact, still-current human closure. `resolved` requires a cited, conditionally viable decision assessment with no gaps or blockers and a known forecast; because this candidate leaves option constraints and cost unknown, only `unresolved` is currently available. `followup-export <followupId>` outputs a CSV containing the reply evidence, qualifications, forecast, assessment and explicit closure resolution. Protect and delete the export according to the pilot retention plan; unlike database rows, a CSV file is not automatically swept.

The separate follow-up reply, review and closure rows cascade with the inquiry on expiry. A supervised founder-owned pilot run exercised this path with one real follow-up send, its Sent-copy receipt and a real reply that produced the week-46 accepted revision; the objective was closed `unresolved` because option constraints and cost stayed unknown (see the PIER-45 and PIER-48 reports). A completed `resolved` closure has not been demonstrated.

## Correlation and identifiers

Pier generates the RFC `Message-ID` in the MIME it sends and stores three distinct values: the Gmail message id, the Gmail thread id, and the RFC Message-ID **read back** from the sent copy (it must carry the `SENT` label, be on the same thread, and have exactly one Message-ID). A reply reaches the model only when all of these hold: it is retained, on that exact thread, from the approved counterpart — its exact address, or its base mailbox when the contact address carries a `+` tag — to the mailbox, with matching `In-Reply-To`/`References` and no excluded label, **and** the operator attests the counterpart's Sent-copy Message-ID and the body digest. From/To, thread and references alone are never treated as sender proof. Anything else is `Reply quarantined: <reason>` and nothing is stored. The register write itself rechecks, in the same statement, that the reply is still retained and unexpired and that the cleanup lease is fresh; otherwise nothing is written. Every full-content read first rejects a message whose fresh metadata carries `SPAM`, `TRASH`, `SENT` or `DRAFT`.

## Counterparties and the approved trade directory

A counterparty is a contact in the approved trade directory, not a mail domain. The protected policy file (`PIER_GMAIL_POLICY_FILE`, mode `0600`) names the project policy and the directory artifact both the CLI and the workspace load:

```json
{
  "projects": [{ "projectId": "…", "jobIds": ["SUM-104"], "subjectPhrases": ["Summit Office"] }],
  "directoryFile": "docs/demo/summit/trade-directory.csv"
}
```

The artifact is the demonstration directory the GC imported — [trade-directory.csv](demo/summit/trade-directory.csv), with `trade_code,trade_name,package_codes,company,contact_name,contact_title,email,phone,city,relationship,status,notes`. Its own columns are the rules:

- `trade_code` is the stable contact id and `email` is the one address Pier may write to. The id must be unique and one address may not belong to two firms; a repeated code, a shared address or a repeated package refuses the whole file.
- `package_codes` lists the package tokens that contact may be invited on. Selection is an exact token match, with a `Preferred` relationship ordered first — but nothing is chosen automatically: `propose` takes the contact id, so a human invites the alternate deliberately.
- `status` is the eligibility rule: `approved` may be invited, `pending` may not. A pending firm stays in the directory so a refusal can name it (`Trade directory contact rebar is pending, so it may not be invited`), and its address is not on the allowlist.
- The approved rows' addresses are the whole pilot allowlist — `send` and `followup-send` resolve the envelope's `to` against it and refuse anything else. There is no free-form recipient and no fallback contact.
- Two replies are **independent** when they come from two distinct approved contacts for the same package. A shared domain decides nothing: plus-addressed variants of one pilot inbox are two approved contacts and compare, while one supplier writing from two addresses is still one contact. A row recorded before contacts were pinned is not compared, because Pier cannot prove independence for it.
- **A reply from the base mailbox belongs to the contact whose thread it answers.** Gmail will not send from a `+` alias unless the operator has verified that alias for Send mail as, so a reply to `kingparamount101+steel-a@gmail.com` may arrive from plain `kingparamount101@gmail.com`. The sender check therefore accepts the contact's exact address or, for a plus-addressed contact, its own base mailbox — one specific bare address, never another tag, another mailbox or another domain. Attribution still requires the exact thread, the `In-Reply-To`/`References` chain and the attested Sent-copy Message-ID, and the register keeps the sender header beside the contact it stands for. The metadata poll admits such a reply on a known thread for the same reason.
- The live workspace reads the same policy and artifact, so the page's enabled state and the CLI agree: without a readable policy, approval still works and every send refuses with the reason shown.

## Model call and $6 cap

Model `claude-sonnet-4-6`, `max_tokens` 1024, `service_tier: standard_only`, `inference_geo: global`, no tools, thinking, caching or streaming, a 60 s timeout and a 64 KiB response cap. Official Sonnet 4.6 pricing, rechecked 2026-12-18 on platform.claude.com: $3 input, $15 output, $3.75/$6 cache write, $0.30 cache read per MTok. US-only `inference_geo` would add 1.1×, which is why the request pins `global`. Each call first reserves a tight bound (request bytes at the input price plus 1,024 output tokens, about 19,000–70,000 µ$) in the one append-only **$6** ledger and is settled to its actual cost after the response; there is no call-count limit. The pre-call reservation is the hard cap. See [interpretation](gc-interpretation.md#6-total-ceiling). The response is projected to `id`, `model`, `stop_reason`, `content` and `usage`. If the model differs, usage is missing, input tokens exceed the request byte bound, any cache tokens appear, or cost exceeds the reservation, Pier records a reservation for the whole remaining cap. A call that fails after the reservation without a readable response (timeout, network error, oversized or undecodable body) also halts the ledger because its usage is unknowable; only an HTTP rejection from Anthropic does not. The four earlier 615,360 µ$ reservations stay counted in full (2,461,440 µ$ of the $6). Also set an Anthropic Console spend limit for the key's workspace; Pier cannot verify account-side limits.

## Failure categories

A failed command prints a bracketed, non-sensitive category with no provider content: for example `[output_validation: SyntaxError]`, `[output_validation: Unsupported citation]`, `[recheck_after_model: Candidate changed]`, `[envelope: Proposal has no single resolved scope line]`, `[insert: DatabaseError 23505]`. The model's text may arrive as bare JSON or as one whole ```json fence; anything else is rejected. A `value` echoed on a labelled line is accepted only when it equals the value Pier derives from that line.

## Storage and residual limits

Inquiries, envelopes, proposals and the register live only in `gc_gmail_test_inquiries` (cascade on binding delete, ≤168h, swept by the retention watcher). No `.pier-data` artifacts, attachments or raw headers are stored; candidate text is held in memory only. Run the pilot only against the dedicated pilot database. Residual limits: deleted rows and WAL are not physically erased; host APFS snapshots and any backup outside the excluded pilot volumes are out of Pier's control.

## Not verified

One supervised, founder-owned pilot run with fictional data exercised the live path: real Gmail metadata and body-text reads, one exact-approved send, its Sent-copy read-back, an unscripted reply and Anthropic interpretation under the shared ledger. Not verified: attachments in the live transport (the allowlist has no attachment call), a `resolved` follow-up closeout, any behavior after the 168-hour pilot expiry, and a two-contact comparison driven by two real sends and two real replies (the comparison itself is covered only by stub-transport tests). Gmail's preservation of the client-supplied Message-ID is checked by read-back, not assumed. Acceptance remains one clean operator-run end-to-end pass with fictional data on an authorized account.
