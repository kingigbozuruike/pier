# Live Gmail test run (Scope 2)

One opt-in local path runs the whole Scope 2 loop against real Gmail and Anthropic with fictional data: retained candidate → bounded plain text → Anthropic proposal → exact human-approved inquiry → Gmail send → exact-reference reply → source-backed register entry. Everything is off unless the operator sets each gate below. Production has no route to it.

Code: [live flow](../src/server/gc-intake/gmail-live-test.ts), [Anthropic adapter](../src/server/model/anthropic.ts), [interpretation](../src/server/gc-intake/model-interpretation.ts), [Gmail connector](../src/server/mail/gmail-readonly.ts), [CLI](../scripts/gc-gmail-local.ts), [migration 0025](../db/migrations/0025_gc_gmail_test_inquiries.sql). Wiring test: [gc-gmail-live-test](../tests/integration/gc-gmail-live-test.test.ts) (fixture transports only).

## Gates

| Variable | Unlocks |
| --- | --- |
| `PIER_GMAIL_LOCAL_ENABLE=1` | Any local Gmail command (macOS only, loopback `pier_gmail_local` DB only). |
| `PIER_GMAIL_LIVE_TEST=1` | `propose`, `approve`, `send`, `reply`, `show`; requests `gmail.send` at consent and requires it on every grant; uses the live-test transport allowlist. |
| `PIER_GMAIL_READ_ENABLE=1` | `poll`, `propose`, `reply` (Gmail reads). |
| `PIER_GMAIL_MODEL_ENABLE=1` + `ANTHROPIC_API_KEY` | `propose`, `reply` (Anthropic calls). |
| `PIER_GMAIL_SEND_ENABLE=1` + `PIER_GMAIL_TEST_RECIPIENT` | `send`, only to that exact recipient, which must equal the approved envelope's `to`. |

The live-test transport allows only: the existing metadata calls, `messages/{id}?format=full` with the fixed text field mask, and `POST messages/send` with a `{"raw"}` body. No attachment, modify, label or settings calls.

## Operator sequence

1. Start and verify the retention watcher (fresh lease, zero overdue rows) and keep it running until the last inquiry expires (≤168h).
2. `connect` with `PIER_GMAIL_LIVE_TEST=1` (fresh consent including `gmail.send`).
3. Send the fictional intake email to the mailbox, then `poll`. Find the retained candidate's message id.
4. `propose <messageId> <projectId>` → prints the draft id, proposal, exact envelope (`to` = `PIER_GMAIL_TEST_RECIPIENT`) and its SHA-256. Requires a provisional `job_reference` matching the policy job ids and at least one source-backed `scope`.
5. Review the envelope, then `approve <draftId> <sha256>`. Nothing is sent.
6. `send <draftId>` → one Gmail send. A thrown or ambiguous provider result marks the row `uncertain`; never resend, check Sent mail.
7. Reply from the counterpart in the same thread, then `poll` (known-thread context comes from accepted sends with a read-back Message-ID), then `reply <draftId> <messageId>`.
8. `show <draftId>` prints status, sent identifiers and the register entry.

## Correlation and identifiers

Pier generates the RFC `Message-ID` in the MIME it sends and stores three distinct values: Gmail message id, Gmail thread id, and the RFC Message-ID **read back** from the sent copy (must carry the `SENT` label, same thread, exactly one Message-ID). Without a read-back Message-ID the inquiry cannot accept a reply. A reply is recorded only when it is a retained message on that exact thread, from exactly the approved counterpart, to exactly the mailbox, with `In-Reply-To` equal to and `References` containing the read-back Message-ID, and no excluded label; otherwise `Reply quarantined: <reason>` and nothing is stored. Admission still treats replies as unauthenticated (`ambiguous`, 24h).

## Model call and $3 cap

Model `claude-sonnet-4-6`, `max_tokens` 1024, no tools, no streaming, 60 s timeout, 64 KiB response cap. Each call first reserves 615,360 µ$ (200k input tokens at $3/MTok + 1,024 output at $15/MTok, Sonnet 4.6 list pricing checked on platform.claude.com) against the one append-only $3 ledger in the pilot database; reservations are never refunded. The response is projected to `id`, `model`, `stop_reason`, `content` and `usage` before strict validation. Actual cost from `usage` (cache writes at 1.25×, reads at 0.1× input) is recorded as `gc_interpretation.usage` alongside the reservation, before proposal validation, and a call whose usage exceeds its reservation fails closed. Five calls exhaust the cap.

## Storage and residual limits

Inquiries, envelopes, proposals and the register live only in `gc_gmail_test_inquiries` (cascade on binding delete, ≤168h, swept by the retention watcher). No `.pier-data` artifacts, attachments or raw headers are stored; candidate text is held in memory only. Run the pilot only against the dedicated pilot database. Residual limits: deleted rows and WAL are not physically erased; host APFS snapshots and any backup outside the excluded pilot volumes are out of Pier's control.

## Not verified

No real Gmail read, send or Anthropic call has run on this code. Whether Gmail preserves the client-supplied Message-ID is handled by read-back, not assumed. Acceptance is one operator-run end-to-end pass with fictional data.
