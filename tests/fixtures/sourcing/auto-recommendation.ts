import assert from "node:assert/strict";
import type { Actor } from "../../../src/server/actor";
import { getPool } from "../../../src/server/db/pool";
import type { Mailbox, RawInboundMessage } from "../../../src/server/mail/adapter";
import { approveBatch, prepareApprovalBatch } from "../../../src/server/sourcing/approval";
import { startSourcingFromTakeoff } from "../../../src/server/sourcing/service";
import type { runSourcingWorkerCycle } from "../../../src/server/sourcing/worker";
import type { ObjectStore } from "../../../src/server/storage/object-store";
import { electricalJob } from "./harness";
import { quoteText } from "./quote-evidence";

export const day = (now: Date, days: number) => new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);

export async function openSyntheticRecommendationRun(input: {
  actor: Actor; store: ObjectStore; mailbox: Mailbox; jobReference: string; now: Date; dueInDays: number;
  cycle: () => ReturnType<typeof runSourcingWorkerCycle>;
  twoLots?: boolean; minimum?: number; unresolvedScope?: boolean;
}) {
  const { actor, store, mailbox, now, cycle } = input;
  const { runId, packageId } = await startSourcingFromTakeoff(
    store, actor, electricalJob({
      jobReference: input.jobReference, needBy: day(now, 40), responseDue: day(now, input.dueInDays),
      minComparableOffersPerLot: input.minimum,
    }),
    { filename: "synthetic-takeoff.csv", bytes: Buffer.from(
      "Item,Description,Spec,Qty,UOM,Notes\nW-01,THHN copper building wire,UL 83,10,FT,\n" +
      (input.twoLots ? "L-01,LED troffer 2x4,4000K,10,EA,\n" : "") +
      (input.unresolvedScope ? "X-01,Unclassified widget,Unknown,2,EA,\n" : ""),
    ) },
  );
  await cycle();
  const batch = await prepareApprovalBatch(actor, runId, { mailboxId: mailbox.id });
  await approveBatch(actor, runId, { approvalId: batch.approvalId, expectedBatchSha256: batch.batchSha256, mailboxId: mailbox.id, acknowledgedWarningIds: batch.coverageWarningIds });
  await cycle();
  const { rows: sent } = await getPool().query<{
    id: string; rfq_reference: string; provider_thread_id: string; provider_message_id: string;
    recipient_email: string; subject: string; lines: { quantity: string; unit: string }[];
  }>(
    `select o.id, o.rfq_reference, o.provider_thread_id, o.provider_message_id, o.recipient_email, o.subject,
            (select json_agg(json_build_object('quantity', l.quantity::text, 'unit', l.unit) order by l.position)
               from rfq_lines l where l.org_id = o.org_id and l.rfq_revision_id = o.rfq_revision_id) as lines
       from outbound_messages o where o.org_id = $1 and o.run_id = $2 order by o.recipient_email`,
    [actor.orgId, runId],
  );
  assert.ok(sent.length >= 2, "The synthetic directory should produce at least two RFQs");
  return {
    runId, packageId, sent,
    quote(message: (typeof sent)[number], price: number, receivedAt = now): RawInboundMessage {
      return {
        providerMessageId: `synthetic-quote-${message.id}-${price}`, providerThreadId: message.provider_thread_id,
        inReplyTo: message.provider_message_id, senderEmail: message.recipient_email, recipientEmail: mailbox.address,
        subject: "Re: " + message.subject, receivedAt,
        bodyText: quoteText({
          reference: message.rfq_reference, through: day(now, 21), deliveryBy: day(now, 30), price, freight: 1,
          total: message.lines.reduce((sum, line) => sum + Number(line.quantity) * price, 1), lines: message.lines,
        }),
      };
    },
  };
}
