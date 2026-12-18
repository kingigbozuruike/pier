import type { Actor } from "../actor";
import { readArtifactOriginal } from "../artifacts/service";
import { getPool } from "../db/pool";
import { getObjectStore } from "../storage/object-store";
import { getIntakeReview, requireFixtureOperator, type IntakeReview } from "./service";

export type InboxStatus = "Quarantined" | "Revision pending" | "Proposed link" | "Proposed new" | "Created new" | "Linked" | "Rejected";

export interface InboxItem {
  id: string;
  senderAddress: string;
  receivedAt: Date;
  status: InboxStatus;
  subject: string;
}

type InboxRow = Omit<InboxItem, "subject" | "status"> & {
  emailId: string | null;
  decision: "create" | "link" | "reject" | null;
  revisionIssue: string | null;
  predecessor: string | null;
  match: IntakeReview["proposal"]["match"]["state"];
};

export interface FixtureEmail {
  subject: string;
  to: string | null;
  body: string | null;
}

async function readFixtureEmail(actor: Actor, artifactId: string | null): Promise<FixtureEmail> {
  const fallback = { subject: "Project email", to: null, body: null };
  if (!artifactId) return fallback;
  try {
    const { meta, bytes } = await readArtifactOriginal(getObjectStore(), actor, artifactId);
    if (meta.kind !== "inbound_email" || meta.projectId !== null) return fallback;
    const message = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replaceAll("\r\n", "\n");
    const separator = message.indexOf("\n\n");
    if (separator < 0 || separator > 8192) return fallback;
    const headers = message.slice(0, separator);
    const read = (field: string) => headers.match(new RegExp(`^${field}: *([^\\n]+)$`, "im"))?.[1]?.trim().slice(0, 320) || null;
    const type = read("Content-Type");
    const body = !type || /^text\/plain(?:;|$)/i.test(type) ? message.slice(separator + 2, separator + 2 + 4000).trim() : "";
    return { subject: read("Subject") ?? fallback.subject, to: read("To"), body: body || null };
  } catch {
    return fallback;
  }
}

const statusFor = (item: Pick<InboxRow, "decision" | "revisionIssue" | "predecessor" | "match">): InboxStatus => item.decision === "create" ? "Created new"
  : item.decision === "link" ? "Linked" : item.decision === "reject" ? "Rejected"
  : item.revisionIssue ? "Quarantined" : item.match === "ambiguous" && !item.predecessor ? "Quarantined"
  : item.predecessor ? "Revision pending" : item.match === "proposed_link" ? "Proposed link" : "Proposed new";

export const intakeStatus = (review: IntakeReview): InboxStatus => statusFor({
  decision: review.decision?.kind ?? null, revisionIssue: review.revision.issue,
  predecessor: review.revision.priorIntakeId, match: review.proposal.match.state,
});

export const isResolved = (status: InboxStatus) => status === "Created new" || status === "Linked" || status === "Rejected";

export async function hasIntakeReceipts(actor: Actor): Promise<boolean> {
  const db = getPool();
  await requireFixtureOperator(db, actor);
  const { rows } = await db.query<{ present: boolean }>(
    `select exists (select 1 from gc_intakes where org_id = $1) as present`,
    [actor.orgId],
  );
  return rows[0]?.present ?? false;
}

export async function listIntakeInbox(actor: Actor): Promise<InboxItem[]> {
  const db = getPool();
  await requireFixtureOperator(db, actor);
  const { rows } = await db.query<InboxRow>(
    `select i.id, i.sender_address as "senderAddress", i.received_at as "receivedAt", s.artifact_id as "emailId",
            d.kind as decision, i.revision_issue as "revisionIssue", i.prior_intake_id as predecessor,
            i.proposal->'match'->>'state' as match
       from gc_intakes i
       left join gc_intake_sources s on s.org_id = i.org_id and s.intake_id = i.id and s.role = 'email'
       left join gc_intake_decisions d on d.org_id = i.org_id and d.intake_id = i.id
      where i.org_id = $1 order by i.received_at desc, i.id`,
    [actor.orgId],
  );
  return Promise.all(rows.map(async (row) => ({
    id: row.id, senderAddress: row.senderAddress, receivedAt: row.receivedAt,
    subject: (await readFixtureEmail(actor, row.emailId)).subject, status: statusFor(row),
  })));
}

export async function getIntakeWorkspace(actor: Actor, id: string) {
  const review = await getIntakeReview(actor, id);
  const [email, predecessor] = await Promise.all([
    readFixtureEmail(actor, review.sources.find((source) => source.role === "email")?.artifactId ?? null),
    review.revision.priorIntakeId ? getIntakeReview(actor, review.revision.priorIntakeId) : null,
  ]);
  return { review, email, predecessor };
}
