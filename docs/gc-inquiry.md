# GC inquiry and simulator outbox

This is the first PR for packet 02: a confirmed GC intake association → read-only provisional scope → exact inquiry approval → durable synthetic dispatch status. It is not connected mail and does not implement a reply register. The inbox, source artifacts, decision rules, and awarded-job supplier sourcing remain unchanged.

## Try it locally

On a **disposable loopback** database in `PIER_MODE=local`, apply migrations and run `npm run gc-intake:demo`. In the local browser select **Morgan Ellis · Breakwater GC (synthetic)**. Open Harbor Market Hall's revised package sheet and explicitly link it to the predecessor's project. Choose **Review trade inquiry**, inspect the recipient, full text, attachment list and pinned source scope, then **Approve and queue simulation**. Closing the review queues nothing. The fictional recipient is a single exact `.invalid` address configured in code; there is no free-form recipient and no attachment forwarding in this cut. The empty attachment list is part of the approval digest.

Run `npm run gc-inquiry:dispatch` as the local demo worker, then refresh the inquiry. One invocation consumes at most one ready attempt for that demo tenant. The browser cannot dispatch it. **Accepted by simulator — no email delivered** is a receipt, not transport acceptance or completion. A definite simulated failure stays distinct from an unknown outcome. There is no retry, resend, resolution override, deadline or outreach in this cut.

## Invariants

- The approval and the one queued attempt are the same atomic database write, with actor, time, canonical envelope digest and an audit event. A duplicate submission for the same digest returns the same attempt. The frozen envelope includes mailbox identity, exact recipient and message, no attachments, project association, typed steel and metal deck facts, their source pointers and the current intake proposal digest.
- A later valid source revision makes the older inquiry ineligible to approve or dispatch even before the later project decision; a quarantined source does not replace the pinned lineage. A revised or revoked mailbox and a revoked approver are checked at dispatch. The tenant intake lock prevents an interleaving source update during the authorization and synthetic adapter call. Inbox facts remain provisional.
- The worker commits a `sending` checkpoint before calling the synthetic adapter. It revalidates the approved digest, current source, mailbox, approver and exact fictional address under locks. If a worker stops without a recorded outcome, an expired checkpoint becomes terminal `uncertain`, never another adapter call. An unknown or in-flight outcome blocks a new inquiry on the same intake thread; no automatic certainty is inferred from the simulator.
- A subsequent reply slice can use only the persisted simulator message/thread receipt and the exact approved recipient identity. It must retain originals, match mailbox + sender + thread, dedupe by provider envelope, and keep mismatch evidence in tenant-authorized review without associating it to a package. No received reply, quarantine screen, register facts or real transport/model acceptance is implemented here.

## Verification and rollback

Use `npm test -- tests/integration/gc-inquiry.test.ts tests/integration/migrations.test.ts tests/integration/comparison.test.ts` for exact approval, restart, isolation and the no-live-mail guard, and `npm run test:e2e -- tests/e2e/gc-inquiry.spec.ts` for the browser slice. The full app checks use the normal [CI commands](../AGENTS.md). The focused browser test covers full review and queueing at 1280px/390px plus stale review and cross-tenant denial. See the PR for exact-head results.

To stop using the slice, stop invoking the isolated simulator worker and remove the browser inquiry entry point. Leave immutable approval and outcome evidence intact. There is no migration rollback and no impact to the legacy sourcing jobs/outbox.
