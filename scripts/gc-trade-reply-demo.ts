import { pathToFileURL } from "node:url";
import { closePool } from "../src/server/db/pool";
import { getInquiryReview } from "../src/server/gc-intake/inquiry";
import { ingestSyntheticTradeReply, type SyntheticTradeReply } from "../src/server/gc-intake/trade-replies";
import { getObjectStore } from "../src/server/storage/object-store";
import { loadLocalEnv } from "./env";
import { intakeDemoActor, requireLocalIntakeDemo } from "./gc-intake-demo";

export function demoTradeReply(inquiry: Awaited<ReturnType<typeof getInquiryReview>>, mismatch = false): SyntheticTradeReply {
  const { receipt, envelope, finishedAt } = inquiry;
  if (!receipt || !envelope || !finishedAt) throw new Error("A simulator-accepted inquiry receipt is required");
  const sender = mismatch ? "wrong-trade@example.invalid" : envelope.recipient.email;
  const recipient = envelope.sender.address;
  return {
    source: "synthetic_trade_reply_v1",
    providerMessageId: `synthetic-reply-${receipt.inquiryId}-${mismatch ? "mismatch" : "1"}`,
    providerThreadId: receipt.threadId, inReplyTo: receipt.messageId, inquiryReference: receipt.inquiryId,
    priorProviderMessageId: null, senderAddress: sender, recipientAddress: recipient,
    receivedAt: new Date(finishedAt.getTime() + 60_000).toISOString(),
    email: { providerSourceId: "trade-email", filename: "fictional-trade-reply.eml", bytes: Buffer.from(
      `From: ${sender}\r\nTo: ${recipient}\r\nIn-Reply-To: ${receipt.messageId}\r\nSubject: Re: Synthetic availability inquiry\r\n\r\nFictional trade reply. See the bounded fixture sheet.\r\n`,
    ) },
    attachments: [
      { providerSourceId: "trade-sheet", filename: "lead-times.csv", bytes: Buffer.from(
        "package_code,lead_weeks,lead_time_basis,certainty,exclusions\n"
        + "steel,12,After approved submittals,estimate,Installation excluded\n"
        + "metal_deck,5,After verified field dimensions,commitment,\n",
      ) },
      { providerSourceId: "trade-note", filename: "fictional-note.txt", bytes: Buffer.from("Synthetic attachment retained as evidence only.\n") },
    ],
    sheetSourceId: "trade-sheet",
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadLocalEnv();
  try {
    requireLocalIntakeDemo();
    const [intakeId, option] = process.argv.slice(2);
    if (!intakeId || (option && option !== "--mismatch")) throw new Error("Use npm run gc-reply:demo -- <intake-id> [--mismatch]");
    const inquiry = await getInquiryReview(intakeDemoActor, intakeId);
    const fixture = demoTradeReply(inquiry, option === "--mismatch");
    const result = await ingestSyntheticTradeReply(getObjectStore(), intakeDemoActor, inquiry.receipt!.mailboxId, fixture);
    console.log(`${result.created ? "Recorded" : "Already recorded"} fictional ${result.quarantineReason ? "quarantined" : "matched"} reply: /gc-intake/replies/${result.id}`);
  } finally {
    await closePool();
  }
}
