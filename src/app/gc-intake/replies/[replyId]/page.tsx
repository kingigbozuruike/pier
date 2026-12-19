import Link from "next/link";
import { Callout, Card, CardHeader, formatDateTime } from "@/components/ui";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { AppError } from "@/server/errors";
import { getTradeReply, type QuarantineReason } from "@/server/gc-intake/trade-replies";
import { nativeNotFound } from "@/server/not-found";

export const metadata = { title: "Reply evidence" };

const reasons: Record<QuarantineReason, string> = {
  thread_mismatch: "The thread does not identify an accepted simulator receipt in this mailbox.",
  sender_mismatch: "The sender differs from the exact approved trade recipient.",
  recipient_mismatch: "The reply was not addressed to the mailbox pinned on the inquiry.",
  reference_mismatch: "The reply does not cite the exact outbound receipt or inquiry.",
  source_superseded: "A newer intake source has superseded the source pinned on the inquiry.",
  revision_mismatch: "The previous reply is missing from this inquiry or is not its latest matched revision.",
};

export default async function TradeReplyPage({ params }: { params: Promise<{ replyId: string }> }) {
  if (getConfig().mode !== "local") nativeNotFound();
  const actor = await getSessionProvider().getActor();
  if (!actor || actor.role !== "admin") nativeNotFound();
  const { replyId } = await params;
  const { reply, sources } = await getTradeReply(actor, replyId).catch((error: unknown) => {
    if (error instanceof AppError && error.code === "not_found") nativeNotFound();
    throw error;
  });
  return <article className="mx-auto max-w-3xl space-y-4">
    <Link href={reply.intake_id ? `/gc-intake/${reply.intake_id}/inquiry` : "/gc-intake"} className="btn btn-secondary">
      {reply.intake_id ? "Back to inquiry" : "Back to intake"}
    </Link>
    <h1 className="text-2xl font-semibold tracking-tight">Reply evidence</h1>
    {reply.quarantine_reason ? <Callout tone="warning" title="Reply not linked">
      {reasons[reply.quarantine_reason]} Originals are retained in this tenant’s private evidence. No project or package facts changed.
    </Callout> : <Callout tone="success" title="Reply matched">The original evidence is immutable. This reply came through the local inbox, not connected mail.</Callout>}
    <Card>
      <CardHeader title="Received envelope" />
      <dl className="grid gap-3 p-4 text-sm sm:grid-cols-2">
        {[["From", reply.sender_address], ["To", reply.recipient_address], ["Mailbox ID", reply.mailbox_id],
          ["Received", formatDateTime(reply.received_at)], ["Provider message", reply.provider_message_id],
          ["Thread", reply.provider_thread_id], ["In reply to", reply.in_reply_to]].map(([label, value]) => <div key={label}>
          <dt className="font-semibold">{label}</dt>
          <dd className="wrap-anywhere text-muted">{value ?? "Not provided"}</dd>
        </div>)}
      </dl>
    </Card>
    <Card>
      <CardHeader title="Private originals" />
      <ul className="divide-y divide-divider px-4">
        {sources.map((item) => <li key={item.artifactId} className="py-2 text-sm">
          <a href={`/artifacts/${item.artifactId}`} className="inline-flex min-h-8 items-center wrap-anywhere text-link underline pointer-coarse:min-h-11">
            {item.role === "email" ? `Original reply · ${item.filename}` : item.filename}
          </a>
          <p className="text-xs text-muted">{item.byteSize} bytes · SHA-256 <code className="break-all">{item.sha256}</code></p>
        </li>)}
      </ul>
    </Card>
  </article>;
}
