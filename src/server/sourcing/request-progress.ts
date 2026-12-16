/** Where each approved request stands, so a send problem is never counted as a supplier reply. */
export type RequestState = "replied" | "waiting" | "overdue" | "send_failed" | "send_uncertain";

const REPLIED = new Set(["quote_received", "no_bid", "needs_review"]);

export function requestState(message: { status: string; reply_status: string | null }): RequestState {
  if (message.reply_status && REPLIED.has(message.reply_status)) return "replied";
  if (message.status === "uncertain" || message.reply_status === "uncertain") return "send_uncertain";
  if (["failed", "bounced"].includes(message.status) || ["failed", "bounced"].includes(message.reply_status ?? "")) return "send_failed";
  if (message.reply_status === "overdue") return "overdue";
  return "waiting";
}

export function summarizeRequests<T extends { status: string; reply_status: string | null }>(messages: T[]) {
  const states = messages.map((message) => ({ message, state: requestState(message) }));
  const count = (state: RequestState) => states.filter((s) => s.state === state).length;
  return {
    total: messages.length,
    replied: count("replied"),
    waiting: count("waiting"),
    overdue: count("overdue"),
    sendProblems: states.filter((s) => s.state === "send_failed" || s.state === "send_uncertain"),
  };
}
import type { Db } from "../db/pool";

export const SCOPE_BLOCKER_KINDS = ["incomplete_line", "unclassified_line", "ambiguous_category", "no_eligible_supplier"];

export async function canCloseUnresolvedScope(db: Db, orgId: string, runId: string): Promise<boolean> {
  const { rows: [row] } = await db.query<{ ready: boolean }>(
    `select exists (
       select 1 from sourcing_run_exceptions e
        where e.org_id = $1 and e.run_id = $2 and e.severity = 'blocking' and e.kind = any($3::text[])
     ) and exists (
       select 1 from outbound_messages o where o.org_id = $1 and o.run_id = $2
     ) and not exists (
       select 1 from outbound_messages o
       left join sourcing_rfq_tracking t on t.org_id = o.org_id and t.run_id = o.run_id and t.rfq_id = o.rfq_id
        where o.org_id = $1 and o.run_id = $2 and (
          o.provider <> 'synthetic' or o.status in ('queued', 'sending', 'uncertain')
          or t.status is null or t.status not in ('quote_received', 'no_bid', 'needs_review', 'bounced', 'failed')
        )
     ) and not exists (
       select 1 from inbound_delivery_failures f where f.org_id = $1 and f.correlated_run_id = $2
     ) as ready`,
    [orgId, runId, SCOPE_BLOCKER_KINDS],
  );
  return row!.ready;
}
