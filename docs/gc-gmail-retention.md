# Gmail pilot: deletable evidence and independent retention

The deletable store and independent cleanup are on main through pier#47. The [supervised metadata candidate](gc-gmail-readonly.md#supervised-live-check-only-after-exact-head-review-and-separate-enablement) adds one explicit metadata poll with an independently refreshed retention health lease. Account setup still uses the separate transport that rejects history and message endpoints. No live polling, body evidence capture, model call, send scope or background service is installed or exercised here.

## Data and authority

Migration 0023 adds a separate **deletable** pilot table owned by the existing tenant/Gmail binding. The store is restricted to the exact authorized admin, tenant, binding and mailbox. Existing immutable GC intake, inquiry, supplier and synthetic mail records are neither reused nor modified. The pilot stores no project mutation or action authority.

| Disposition | Records | Maximum logical lifetime |
| --- | --- | --- |
| Excluded | Hashed message ID and disposition only; no pointer, headers or content | 1 hour |
| Candidate or ambiguous | Minimal provider message pointer and disposition; no raw headers or body | 24 hours |
| Matched test evidence | Bounded fixture byte capture encrypted at rest; no raw provider ID | 168 hours (7 days) |

A live intake may keep the text it read from its message's attachment parts in `gc_gmail_live_intake_attachments`: no original bytes, a digest over the exact bytes read, and the same 168-hour expiry as its intake row, which cascades on delete. An overdue attachment row blocks live reads and is swept like any other pilot row.

Evidence uses a key separated from the vault encryption key by derivation, with per-record authenticated encryption tied to tenant, owner, binding, mailbox, message hash and expiry. Replay checks use a keyed digest and never extend retention. A future transport must separately establish the exact expected participant/reference chain and address-level sender provenance before allowing matched evidence. An arbitrary new sender may qualify for review from independent project signals, not as a verified reply or a project association. A fixture byte capture is not evidence of production MIME/attachment handling.

The store accepts up to 50 dispositions, at most 2 MiB per matched byte capture and 8 MiB per page. It checks cursor compare-and-set and commits records and checkpoint together in one transaction. A failure rolls back both; a retry after committed success cannot advance the old checkpoint. Repeated identical items preserve their first expiry; contradictory replay rolls back the entire page. An expired Gmail history cursor does not trigger a backfill. Explicit rebaseline is still a separate operator decision.

## Independent cleanup (not installed)

The CLI has no OAuth credential, model or HTTP dependency. Once authorized on the isolated loopback `pier_gmail_local` database, `PIER_GMAIL_RETENTION_ENABLE=1 npm run gc-gmail:retention -- once` runs one bounded sweep; use `watch` for an independent foreground worker. Each transaction removes at most 100 rows from each table, skips row locks, and sets a short PostgreSQL statement and lock timeout. The worker starts with a sweep, yields and checks shutdown between full batches, then waits a minute when no full batch remains. Locked rows are retried rather than delaying shutdown. Only `PIER_GMAIL_DATABASE_URL` is needed; never point it at the preview database. Disconnect deletes the account/cursor, old admission markers and new pilot data atomically, before Google revocation. An authorized binding owner may also delete a specific pilot item; other users and tenants cannot read, delete or advance its cursor.

Expired rows are immediately ineligible to read, even when the cleanup process is down. On restart the worker purges expired rows without using the connector or decrypting evidence. The supervised poll requires `watch`'s fresh lease and no overdue records before it can request or commit metadata, judged by wall-clock time at the moment of each check, including the final check before commit; `once` never renews the lease. A normal exit clears the lease, but a crash may leave it valid until it expires (at most 90 seconds after renewal). Physical deletion from the live database can lag expiry until the next successful sweep, including after machine sleep. PostgreSQL deletion is not proof that old WAL, snapshots or backups were erased. Before real polling, independently supervise cleanup and approve a separate database/WAL/backup policy consistent with the privacy promise. If those requirements cannot be met, leave message access disabled. The worker does not delete Gmail messages or immutable synthetic documents.

Exact-head verification belongs in the candidate PR. Focused fixture command on disposable PostgreSQL: `npm test -- tests/integration/gc-gmail-pilot-retention.test.ts tests/integration/migrations.test.ts`.
