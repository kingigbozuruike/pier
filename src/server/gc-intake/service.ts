import { createHash } from "node:crypto";
import { z } from "zod";
import { requireProject, type ProjectRef } from "../access";
import type { Actor } from "../actor";
import { storeArtifact } from "../artifacts/service";
import { recordAudit } from "../audit";
import { getConfig } from "../config";
import { getPool, isUuid, withTx, type Db } from "../db/pool";
import { conflict, invalid, notFound, stale } from "../errors";
import { createProjectInTx } from "../projects/service";
import { canonicalHash } from "../sourcing/canonical";
import type { ObjectStore } from "../storage/object-store";
import { originalArtifactId } from "./original";
import { interpretFixture, normalizeIdentity, type IntakeProposal, type ProjectCandidate,
  type ProjectIdentity, type ProjectMatch, type ProvisionalFact } from "./proposal";

const sourceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/);
const bytes = (max: number, min = 0) => z.custom<Buffer>((value) =>
  Buffer.isBuffer(value) && value.length >= min && value.length <= max);
const original = z.strictObject({
  providerSourceId: sourceId,
  filename: z.string().trim().min(1).max(200),
  bytes: bytes(512 * 1024),
});
const fixtureSchema = z.strictObject({
  source: z.literal("synthetic_fixture_v1"),
  providerEnvelopeId: sourceId,
  providerThreadId: sourceId,
  senderAddress: z.string().trim().toLowerCase().max(254).pipe(z.email()).refine((address) => address.endsWith(".invalid")),
  priorProviderEnvelopeId: sourceId.nullable(),
  receivedAt: z.iso.datetime(),
  email: original.extend({ bytes: bytes(1024 * 1024, 1) }),
  packageSheet: original,
  drawing: original,
}).refine((value) => Date.parse(value.receivedAt) >= 0
  && new Set([value.email.providerSourceId, value.packageSheet.providerSourceId, value.drawing.providerSourceId]).size === 3);

export type SyntheticMailboxFixture = z.infer<typeof fixtureSchema>;
type RevisionIssue = "unmatched_revision" | "revision_conflict" | "sender_mismatch";
type SourceRole = "email" | "package_sheet" | "drawing";
interface IntakeSource {
  role: SourceRole;
  providerSourceId: string;
  artifactId: string;
  sha256: string;
  filename: string;
  byteSize: number;
  contentType: string;
}

export type IntakeDecision = {
  reason: string;
  decidedBy: string;
  decidedByName: string;
  decidedAt: Date;
} & ({ kind: "reject"; projectId: null } | { kind: "create" | "link"; projectId: string });

export interface IntakeReview {
  id: string;
  mailboxId: string;
  source: "synthetic_fixture_v1";
  providerEnvelopeId: string;
  providerThreadId: string;
  senderAddress: string;
  receivedAt: Date;
  revision: {
    priorProviderEnvelopeId: string | null;
    priorIntakeId: string | null;
    issue: RevisionIssue | null;
    supersededByIntakeId: string | null;
    linkedSuccessorId: string | null;
  };
  sources: IntakeSource[];
  proposal: IntakeProposal;
  proposalSha256: string;
  status: "pending" | "quarantined" | "confirmed" | "linked" | "rejected";
  decision: IntakeDecision | null;
}

interface IntakeRow {
  id: string;
  mailbox_id: string;
  source: IntakeReview["source"];
  provider_envelope_id: string;
  provider_thread_id: string;
  sender_address: string;
  received_at: Date;
  prior_provider_envelope_id: string | null;
  prior_intake_id: string | null;
  revision_issue: RevisionIssue | null;
  envelope_sha256: string;
  proposal: IntakeProposal;
  proposal_sha256: string;
  decision: (Omit<IntakeDecision, "decidedAt"> & { decidedAt: string }) | null;
  superseded_by_intake_id: string | null;
  linked_successor_id: string | null;
}

export async function requireFixtureOperator(db: Db, actor: Actor) {
  if (getConfig().mode !== "local" || actor.role !== "admin") throw notFound("Intake");
  const result = await db.query(
    `select 1 from memberships m join users u on u.id = m.user_id
      where m.org_id = $1 and m.user_id = $2 and m.role = 'admin' and u.is_synthetic`,
    [actor.orgId, actor.userId],
  );
  if (!result.rowCount) throw notFound("Intake");
}

export const lockIntakeWrites = (db: Db, actor: Actor) =>
  db.query(`select pg_advisory_xact_lock(hashtext('gc_intake'), hashtext($1))`, [actor.orgId]);

async function matchProject(db: Db, actor: Actor, identity: ProjectIdentity): Promise<ProjectMatch> {
  const values = (fact: ProvisionalFact<string>) => (fact.state === "found" ? [fact.value]
    : fact.state === "conflicting" ? fact.alternatives.map((item) => item.value) : []).map(normalizeIdentity);
  const names = values(identity.name);
  const references = values(identity.jobReference);
  const { rows } = await db.query<ProjectRef>(
    `select id, name, job_reference as "jobReference" from projects
      where org_id = $1 and (lower(btrim(name)) = any($2) or lower(btrim(job_reference)) = any($3))
      order by id`,
    [actor.orgId, names, references],
  );
  const candidates = rows.map((project): ProjectCandidate => ({
    ...project,
    matches: [
      ...(names.includes(normalizeIdentity(project.name)) ? ["name" as const] : []),
      ...(project.jobReference && references.includes(normalizeIdentity(project.jobReference)) ? ["jobReference" as const] : []),
    ],
  }));
  if (identity.name.state === "conflicting" || identity.jobReference.state === "conflicting")
    return { state: "ambiguous", reason: "identity_conflict", candidates };
  if (names.length !== 1 || references.length !== 1)
    return { state: "ambiguous", reason: "identity_incomplete", candidates };
  const [candidate] = candidates;
  if (!candidate) return { state: "proposed_new" };
  if (candidates.length === 1 && candidate.matches.length === 2) return { state: "proposed_link", candidate };
  return { state: "ambiguous", reason: "identity_conflict", candidates };
}

async function readRow(db: Db, actor: Actor, id: string): Promise<IntakeRow> {
  if (!isUuid(id)) throw notFound("Intake");
  const { rows: [row] } = await db.query<IntakeRow>(
    `select i.*,
            case when d.kind is not null then jsonb_build_object('kind', d.kind, 'projectId', d.project_id,
                 'reason', d.reason, 'decidedBy', d.decided_by, 'decidedByName', u.display_name, 'decidedAt', d.decided_at) end as decision,
            next.id as superseded_by_intake_id, nd.intake_id as linked_successor_id
       from gc_intakes i
       left join gc_intake_decisions d on d.org_id = i.org_id and d.intake_id = i.id
       left join users u on u.id = d.decided_by
       left join gc_intakes next on next.org_id = i.org_id and next.prior_intake_id = i.id and next.revision_issue is null
       left join gc_intake_decisions nd on nd.org_id = next.org_id and nd.intake_id = next.id and nd.kind = 'link'
      where i.org_id = $1 and i.id = $2`,
    [actor.orgId, id],
  );
  if (!row) throw notFound("Intake");
  return row;
}

async function readReview(db: Db, actor: Actor, id: string): Promise<IntakeReview> {
  const row = await readRow(db, actor, id);
  const { rows: sources } = await db.query<IntakeSource>(
    `select s.role, s.provider_source_id as "providerSourceId", s.artifact_id as "artifactId", a.sha256,
            a.original_filename as filename, a.byte_size::int as "byteSize", a.content_type as "contentType"
       from gc_intake_sources s join artifacts a on a.org_id = s.org_id and a.id = s.artifact_id
      where s.org_id = $1 and s.intake_id = $2 order by s.role`,
    [actor.orgId, id],
  );
  const decision: IntakeReview["decision"] = row.decision?.kind === "reject"
    ? { ...row.decision, kind: "reject", projectId: null, decidedAt: new Date(row.decision.decidedAt) }
    : row.decision?.projectId ? { ...row.decision, kind: row.decision.kind, projectId: row.decision.projectId,
      decidedAt: new Date(row.decision.decidedAt) } : null;
  return {
    id, mailboxId: row.mailbox_id, source: row.source, sources,
    providerEnvelopeId: row.provider_envelope_id, providerThreadId: row.provider_thread_id,
    senderAddress: row.sender_address, receivedAt: row.received_at,
    revision: { priorProviderEnvelopeId: row.prior_provider_envelope_id, priorIntakeId: row.prior_intake_id,
      issue: row.revision_issue, supersededByIntakeId: row.superseded_by_intake_id, linkedSuccessorId: row.linked_successor_id },
    proposal: row.proposal, proposalSha256: row.proposal_sha256, decision,
    status: decision?.kind === "create" ? "confirmed" : decision?.kind === "link" ? "linked"
      : decision?.kind === "reject" ? "rejected"
      : row.revision_issue || row.proposal.match.state === "ambiguous" ? "quarantined" : "pending",
  };
}

export async function getIntakeReview(actor: Actor, id: string, db: Db = getPool()): Promise<IntakeReview> {
  await requireFixtureOperator(db, actor);
  return readReview(db, actor, id);
}

const hashBytes = (value: Buffer) => createHash("sha256").update(value).digest("hex");

function sameIdentity(left: ProjectIdentity, right: ProjectIdentity) {
  return (["name", "jobReference"] as const).every((key) => {
    const a = left[key];
    const b = right[key];
    return a.state === "found" && b.state === "found" && normalizeIdentity(a.value) === normalizeIdentity(b.value);
  });
}

async function findRevision(db: Db, actor: Actor, mailboxId: string, fixture: SyntheticMailboxFixture, identity: ProjectIdentity):
  Promise<{ priorIntakeId: string | null; issue: RevisionIssue | null }> {
  const { rows: [tip] } = await db.query<Pick<IntakeRow, "id" | "proposal" | "provider_envelope_id" | "sender_address">>(
    `select i.id, i.proposal, i.provider_envelope_id, i.sender_address from gc_intakes i
      where i.org_id = $1 and i.mailbox_id = $2 and i.provider_thread_id = $3 and i.revision_issue is null
        and not exists (select 1 from gc_intakes n where n.org_id = i.org_id and n.prior_intake_id = i.id
                          and n.revision_issue is null)`,
    [actor.orgId, mailboxId, fixture.providerThreadId],
  );
  const prior = fixture.priorProviderEnvelopeId;
  if (!prior) return { priorIntakeId: null, issue: tip ? "revision_conflict" : null };
  if (prior === tip?.provider_envelope_id) {
    if (fixture.senderAddress !== tip.sender_address) return { priorIntakeId: tip.id, issue: "sender_mismatch" };
    return { priorIntakeId: tip.id, issue: sameIdentity(tip.proposal.identity, identity) ? null : "revision_conflict" };
  }
  const { rows: [parent] } = await db.query<Pick<IntakeRow, "id">>(
    `select id from gc_intakes where org_id = $1 and mailbox_id = $2 and provider_thread_id = $3 and provider_envelope_id = $4`,
    [actor.orgId, mailboxId, fixture.providerThreadId, prior],
  );
  return { priorIntakeId: parent?.id ?? null, issue: parent ? "revision_conflict" : "unmatched_revision" };
}

export async function ingestSyntheticFixture(store: ObjectStore, actor: Actor, mailboxId: string, input: SyntheticMailboxFixture):
  Promise<{ created: boolean; review: IntakeReview }> {
  if (!isUuid(mailboxId)) throw notFound("Mailbox");
  const parsed = fixtureSchema.safeParse(input);
  if (!parsed.success) throw invalid("Expected a bounded synthetic mailbox fixture");
  const fixture = parsed.data;
  const originals = ([
    ["email", fixture.email], ["package_sheet", fixture.packageSheet], ["drawing", fixture.drawing],
  ] as const).map(([role, original]) => ({ role, ...original, bytes: Buffer.from(original.bytes) }));
  const receivedAt = new Date(fixture.receivedAt).toISOString();
  const envelopeSha = canonicalHash({
    source: fixture.source, providerEnvelopeId: fixture.providerEnvelopeId, providerThreadId: fixture.providerThreadId,
    senderAddress: fixture.senderAddress, priorProviderEnvelopeId: fixture.priorProviderEnvelopeId, receivedAt,
    originals: originals.map(({ bytes, ...source }) => ({ ...source, sha256: hashBytes(bytes) })),
  });
  return withTx(async (tx) => {
    await requireFixtureOperator(tx, actor);
    await lockIntakeWrites(tx, actor);
    const { rows: [mailbox] } = await tx.query<{ id: string }>(
      `select id from sourcing_mailboxes where org_id = $1 and id = $2 and enabled and provider = 'synthetic' for share`,
      [actor.orgId, mailboxId],
    );
    if (!mailbox) throw notFound("Mailbox");
    const { rows: [existing] } = await tx.query<Pick<IntakeRow, "id" | "envelope_sha256">>(
      `select id, envelope_sha256 from gc_intakes where org_id = $1 and mailbox_id = $2 and provider_envelope_id = $3`,
      [actor.orgId, mailbox.id, fixture.providerEnvelopeId],
    );
    if (existing) {
      if (existing.envelope_sha256 !== envelopeSha) throw conflict("Envelope ID already belongs to different evidence");
      return { created: false, review: await readReview(tx, actor, existing.id) };
    }

    const sources: Omit<IntakeSource, "byteSize" | "contentType">[] = [];
    for (const original of originals) {
      const artifactId = originalArtifactId("gc-intake-source-v1", actor.orgId, mailbox.id, fixture.providerEnvelopeId, original.providerSourceId);
      const artifact = await storeArtifact(tx, store, actor, {
        projectId: null, kind: original.role === "email" ? "inbound_email" : "inbound_attachment",
        filename: original.filename, bytes: original.bytes,
      }, artifactId);
      sources.push({ role: original.role, providerSourceId: original.providerSourceId, artifactId, sha256: artifact.sha256,
        filename: artifact.originalFilename });
    }
    const interpreted = interpretFixture({ ...sources[1]!, bytes: originals[1]!.bytes }, sources[2]!);
    const revision = await findRevision(tx, actor, mailbox.id, fixture, interpreted.identity);
    const proposal: IntakeProposal = { ...interpreted, match: await matchProject(tx, actor, interpreted.identity) };
    const digest = canonicalHash({ envelopeSha, proposal, sources, revision });
    const { rows } = await tx.query<{ id: string }>(
      `insert into gc_intakes
         (org_id, mailbox_id, provider_envelope_id, provider_thread_id, sender_address, prior_provider_envelope_id, prior_intake_id,
          revision_issue, received_at, source, envelope_sha256, proposal, proposal_sha256)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
      [actor.orgId, mailbox.id, fixture.providerEnvelopeId, fixture.providerThreadId, fixture.senderAddress, fixture.priorProviderEnvelopeId,
        revision.priorIntakeId, revision.issue, receivedAt, fixture.source, envelopeSha, JSON.stringify(proposal), digest],
    );
    const { id } = rows[0]!;
    for (const source of sources) {
      await tx.query(
        `insert into gc_intake_sources (org_id, intake_id, provider_source_id, role, artifact_id) values ($1, $2, $3, $4, $5)`,
        [actor.orgId, id, source.providerSourceId, source.role, source.artifactId],
      );
    }
    const quarantined = revision.issue ?? (proposal.match.state === "ambiguous" ? proposal.match.reason : null);
    await recordAudit(tx, actor, { eventType: quarantined ? "gc_intake.quarantined" : "gc_intake.proposed",
      entityType: "gc_intake", entityId: id, metadata: { proposalSha256: digest, reason: quarantined, mailboxId: mailbox.id } });
    return { created: true, review: await readReview(tx, actor, id) };
  });
}

const decisionFields = {
  proposalSha256: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().min(1).max(500),
};
const decisionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...decisionFields, kind: z.literal("create"), name: z.string().trim().min(1).max(200),
    jobReference: z.string().trim().min(1).max(100) }),
  z.strictObject({ ...decisionFields, kind: z.literal("link"), projectId: z.string().refine(isUuid) }),
  z.strictObject({ ...decisionFields, kind: z.literal("reject") }),
]);
export type IntakeDecisionInput = z.infer<typeof decisionSchema>;

export async function decideIntake(actor: Actor, id: string, input: IntakeDecisionInput): Promise<IntakeReview> {
  const parsed = decisionSchema.safeParse(input);
  if (!parsed.success) throw invalid("An explicit decision, reviewed proposal digest and reason are required");
  const decision = parsed.data;
  return withTx(async (tx) => {
    await requireFixtureOperator(tx, actor);
    await lockIntakeWrites(tx, actor);
    const row = await readRow(tx, actor, id);
    if (row.proposal_sha256 !== decision.proposalSha256) throw stale("Intake proposal");
    if (row.decision) throw conflict("Intake already has a final decision");
    let projectId: string | null = null;
    if (decision.kind !== "reject") {
      if (row.revision_issue) throw conflict("This revision is quarantined and cannot be attached to a project");
      if (row.prior_intake_id) {
        const parent = await readRow(tx, actor, row.prior_intake_id);
        if (decision.kind !== "link" || !parent.decision?.projectId || decision.projectId.toLowerCase() !== parent.decision.projectId)
          throw conflict("An update can only be linked to the project confirmed on its prior revision");
      }
      if (decision.kind === "link") {
        projectId = (await requireProject(tx, actor, decision.projectId)).id;
      } else {
        const { rows } = await tx.query(
          `select id from projects where org_id = $1 and (lower(btrim(name)) = lower($2)
            or lower(btrim(job_reference)) = lower($3)) limit 1`,
          [actor.orgId, decision.name, decision.jobReference],
        );
        if (rows.length) throw conflict("A project already matches that name or job reference. Review before linking.");
        projectId = (await createProjectInTx(tx, actor, { name: decision.name, jobReference: decision.jobReference })).id;
      }
    }
    if (projectId) {
      // The message and its attachments are the project's source documents, whether Pier created
      // the project here or linked to an existing one. They arrive unread, like an uploaded set.
      await tx.query(
        `insert into gc_project_documents (org_id, project_id, artifact_id, source, created_by, received_at)
         select $1, $2, s.artifact_id, 'email', $3,
                now() + make_interval(secs => case s.role when 'email' then 0 when 'package_sheet' then 0.001 else 0.002 end)
           from gc_intake_sources s
          where s.org_id = $1 and s.intake_id = $4
         on conflict (org_id, artifact_id) do nothing`,
        [actor.orgId, projectId, actor.userId, id],
      );
    }
    await tx.query(
      `insert into gc_intake_decisions (org_id, intake_id, kind, project_id, reason, proposal_sha256, decided_by)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [actor.orgId, id, decision.kind, projectId, decision.reason, decision.proposalSha256, actor.userId],
    );
    await recordAudit(tx, actor, { eventType: `gc_intake.${decision.kind}`, entityType: "gc_intake", entityId: id,
      projectId, metadata: { proposalSha256: decision.proposalSha256 } });
    return readReview(tx, actor, id);
  });
}
