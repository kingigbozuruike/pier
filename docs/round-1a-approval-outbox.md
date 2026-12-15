# Round 1A: synthetic approval and RFQ delivery

With local PostgreSQL running (see the root README) and `.env.local` copied from `.env.example`, run:

```sh
npm test -- tests/integration/outbox-ingestion.test.ts tests/unit/outbox-ingestion.test.ts
```

Vitest rebuilds the dedicated test database and uses synthetic directory and takeoff fixtures. The golden path checks this trace:

1. Plan the electrical takeoff, review the exact supplier-specific requests, then edit the first batch. The old approval hash is rejected. No mail is queued or sent until the current batch is approved.
2. Approve the current batch once. The run moves to `dispatching`, and the worker checkpoints each message before invoking the synthetic adapter. Accepted messages move the run to `awaiting_quotes`. Acceptance is not delivery confirmation.
3. Poll the same synthetic adapter for a reply with an attachment. Verify private evidence, tenant and project access, replay suppression, quarantine, no-bid, overdue tracking, and a late revision that leaves the original reply unchanged.

The failure tests simulate a dropped worker lease, a provider bounce, definitive failure, an uncertain result and revoked mailbox authorization. An interrupted `sending` message becomes `uncertain`; another worker does not resend it. This intentionally favors avoiding duplicate RFQs over guessing whether a provider accepted a message.

This slice is headless. Synthetic polling is invoked explicitly by the harness through the adapter contract. No live provider is configured and no real email is sent or ingested. Quote normalization, recommendation, and approval UI are separate slices. Live use requires a separately approved provider, account, recipient scope, data handling and retention, and pilot.
