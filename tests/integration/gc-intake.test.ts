import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, beforeAll } from "vitest";
import { getArtifact, getArtifactMeta } from "../../src/server/artifacts/service";
import { closePool, getPool } from "../../src/server/db/pool";
import { decideIntake, getIntakeReview, ingestSyntheticFixture, type IntakeReview } from "../../src/server/gc-intake/service";
import type { ObjectStore } from "../../src/server/storage/object-store";
import { gcFixture, packageSheet } from "../fixtures/gc-intake/mailbox";
import { avery, jordan, sam, PROJECT_A, PROJECT_B, expectAppError, tempStore } from "./helpers";

let aMailbox: string;
let bMailbox: string;
let store: ObjectStore;
const digest = (review: IntakeReview) => ({ proposalSha256: review.proposalSha256, reason: "Verified fixture disposition" });
const create = (review: IntakeReview) => ({ ...digest(review), kind: "create" as const,
  name: "Juniper Civic Annex", jobReference: "GC-1701" });
const reject = (review: IntakeReview) => ({ ...digest(review), kind: "reject" as const });
const link = (review: IntakeReview, projectId: string) => ({ ...digest(review), kind: "link" as const, projectId });

async function createMailbox(actor: typeof avery, enabled: boolean, provider = "synthetic") {
  const id = randomUUID();
  await getPool().query(
    `insert into sourcing_mailboxes (id, org_id, provider, address, display_name, enabled, created_by)
     values ($1, $2, $3, $4, 'GC test intake', $5, $6)`,
    [id, actor.orgId, provider, `${id}@example.invalid`, enabled, actor.userId],
  );
  return id;
}

beforeAll(async () => {
  aMailbox = await createMailbox(avery, true);
  bMailbox = await createMailbox(sam, true);
  store = await tempStore();
});

describe("synthetic GC intake", () => {
  it("retains byte-for-byte originals and one proposal across concurrent delivery and a pool restart", async () => {
    const fixture = gcFixture("original");
    const deliveries = await Promise.all([1, 2].map(() => ingestSyntheticFixture(store, avery, aMailbox, fixture)));
    expect(deliveries.filter((delivery) => delivery.created)).toHaveLength(1);
    const { review } = deliveries[0]!;
    expect(deliveries[1]?.review).toEqual(review);
    expect(review.status).toBe("pending");
    expect(review.proposal.match).toEqual({ state: "proposed_new" });
    expect(review.decision).toBeNull();
    expect(review.receivedAt.toISOString()).toBe("2027-01-06T15:20:00.000Z");
    expect(review.proposal.packages).toMatchObject([
      { code: "steel", state: "provisional", needByWeek: { state: "found", value: 48, certainty: "estimate",
        origin: "source", source: { providerSourceId: "attachment-sheet", location: "Row 2, need_by_week" } },
      drawingSpec: { state: "unreadable", source: { providerSourceId: "attachment-drawing" } } },
      { code: "metal_deck", state: "provisional", scope: { state: "missing" }, needByWeek: { state: "unreadable" },
        dependsOn: { state: "found", value: "steel", source: { location: "Row 3, depends_on" } } },
    ]);
    await closePool();
    expect(await ingestSyntheticFixture(store, avery, aMailbox, gcFixture("original"))).toEqual({ created: false, review });
    expect(await getIntakeReview(avery, review.id)).toEqual(review);
    const row = (await getPool().query(`select count(*)::int as n from gc_intake_sources where intake_id = $1`, [review.id])).rows[0];
    expect(row.n).toBe(3);
    const originals = new Map([fixture.email, fixture.packageSheet, fixture.drawing].map((item) => [item.providerSourceId, item.bytes]));
    for (const source of review.sources) {
      const original = originals.get(source.providerSourceId)!;
      const originalSha = createHash("sha256").update(original).digest("hex");
      const stored = await getArtifact(store, avery, source.artifactId);
      expect(stored.bytes).toEqual(original);
      expect(stored.meta).toMatchObject({ sha256: originalSha, projectId: null });
      expect(source.sha256).toBe(originalSha);
    }
    await expectAppError(ingestSyntheticFixture(store, avery, aMailbox, {
      ...fixture, drawing: { ...fixture.drawing, bytes: Buffer.from("changed") },
    }), "conflict");
    const project = await getPool().query(`select id from projects where org_id = $1 and job_reference = 'GC-1701'`, [avery.orgId]);
    expect(project.rowCount).toBe(0);
  });

  it("recovers already-written private objects after a failed transaction without creating extra originals", async () => {
    const objects = new Map<string, Buffer>();
    let stop = true;
    const faultingStore: ObjectStore = {
      kind: "faulting-fixture",
      async put(key, bytes) {
        if (objects.has(key)) throw Object.assign(new Error("Already exists"), { code: "EEXIST" });
        if (stop && objects.size === 1) throw new Error("Interrupted after storing the email");
        objects.set(key, Buffer.from(bytes));
      },
      async get(key) { return objects.get(key)!; },
    };
    const fixture = gcFixture("interrupted");
    await expect(ingestSyntheticFixture(faultingStore, avery, aMailbox, fixture)).rejects.toThrow("Interrupted");
    const result = await getPool().query(`select id from gc_intakes where provider_envelope_id = $1`, [fixture.providerEnvelopeId]);
    expect(result.rowCount).toBe(0);
    await closePool();
    stop = false;
    const { review } = await ingestSyntheticFixture(faultingStore, avery, aMailbox, fixture);
    expect(review.sources).toHaveLength(3);
    expect(objects.size).toBe(3);
    const artifacts = await getPool().query(`select id from artifacts where id = any($1::uuid[])`, [review.sources.map((item) => item.artifactId)]);
    expect(artifacts.rowCount).toBe(3);
  });

  it("requires an enabled synthetic mailbox and authorizes pre-project evidence only for the owning org admin", async () => {
    const fixture = gcFixture("isolated");
    const disabled = await createMailbox(avery, false);
    const live = await createMailbox(avery, true, "live_gated");
    for (const mailbox of [disabled, live, bMailbox]) {
      await expectAppError(ingestSyntheticFixture(store, avery, mailbox, fixture), "not_found");
    }
    await expectAppError(ingestSyntheticFixture(store, jordan, aMailbox, fixture), "not_found");
    await expectAppError(ingestSyntheticFixture(store, avery, aMailbox, {
      ...fixture, drawing: { ...fixture.drawing, bytes: Buffer.alloc(512 * 1024 + 1) },
    }), "validation");
    const { review } = await ingestSyntheticFixture(store, avery, aMailbox, fixture);
    const { review: other } = await ingestSyntheticFixture(store, sam, bMailbox, fixture);
    expect(other.id).not.toBe(review.id);
    const attachment = review.sources.find((source) => source.role === "drawing")!;
    for (const actor of [jordan, sam]) {
      await expectAppError(getIntakeReview(actor, review.id), "not_found");
      await expectAppError(getArtifactMeta(getPool(), actor, attachment.artifactId), "not_found");
      await expectAppError(getArtifact(store, actor, attachment.artifactId), "not_found");
      await expectAppError(decideIntake(actor, review.id, reject(review)), "not_found");
    }
  });

  it("requires exact explicit create/link/reject decisions, records the actor and digest, and rejects cross-tenant links", async () => {
    const fixture = gcFixture("create");
    const { review } = await ingestSyntheticFixture(store, avery, aMailbox, fixture);
    await expectAppError(decideIntake(avery, review.id, { ...create(review), proposalSha256: "0".repeat(64) }), "conflict");
    const created = await decideIntake(avery, review.id, create(review));
    expect(created.status).toBe("confirmed");
    expect(created.decision).toMatchObject({ kind: "create", decidedBy: avery.userId, decidedAt: expect.any(Date) });
    await expectAppError(decideIntake(avery, review.id, reject(review)), "conflict");
    expect((await ingestSyntheticFixture(store, avery, aMailbox, fixture)).review).toEqual(created);

    const next = gcFixture("update", { priorProviderEnvelopeId: fixture.providerEnvelopeId, providerThreadId: fixture.providerThreadId });
    const { review: update } = await ingestSyntheticFixture(store, avery, aMailbox, next);
    expect(update.revision).toMatchObject({ priorIntakeId: review.id, issue: null });
    expect((await getIntakeReview(avery, review.id)).revision.supersededByIntakeId).toBe(update.id);
    expect(update.proposal.match).toMatchObject({ state: "proposed_link", candidate: { id: created.decision!.projectId } });
    await expectAppError(decideIntake(avery, update.id, link(update, PROJECT_A)), "conflict");
    await expectAppError(decideIntake(avery, update.id, create(update)), "conflict");
    const linked = await decideIntake(avery, update.id, link(update, created.decision!.projectId!));
    expect(linked.status).toBe("linked");

    const { review: other } = await ingestSyntheticFixture(store, avery, aMailbox, gcFixture("reject"));
    await expectAppError(decideIntake(avery, other.id, link(other, PROJECT_B)), "not_found");
    await expectAppError(decideIntake(avery, other.id, create(other)), "conflict");
    const rejected = await decideIntake(avery, other.id, reject(other));
    expect(rejected).toMatchObject({ status: "rejected", decision: { kind: "reject", projectId: null } });

    for (const item of [created, linked, rejected]) {
      const { rows } = await getPool().query(
        `select event_type, actor_user_id, project_id, metadata from audit_events
          where org_id = $1 and entity_type = 'gc_intake' and entity_id = $2 and event_type = $3`,
        [avery.orgId, item.id, `gc_intake.${item.decision!.kind}`],
      );
      expect(rows).toEqual([{ event_type: `gc_intake.${item.decision!.kind}`, actor_user_id: avery.userId,
        project_id: item.decision!.projectId, metadata: { proposalSha256: item.proposalSha256 } }]);
    }
    expect((await getArtifactMeta(getPool(), avery, linked.sources[0]!.artifactId)).projectId).toBeNull();
  });

  it("quarantines conflicting identity and permits only an explicit operator disposition", async () => {
    const fixture = gcFixture("ambiguous");
    fixture.packageSheet.bytes = packageSheet("Riverside Medical Office Building", "NB-2611", "OTHER-REF");
    const { review } = await ingestSyntheticFixture(store, avery, aMailbox, fixture);
    expect(review).toMatchObject({ status: "quarantined", decision: null, proposal: {
      identity: { jobReference: { state: "conflicting", alternatives: [
        { value: "NB-2611", source: { location: "Row 2, job_reference" } },
        { value: "OTHER-REF", source: { location: "Row 3, job_reference" } },
      ] } }, match: { state: "ambiguous", candidates: [{ id: PROJECT_A }] },
    } });
    const linked = await decideIntake(avery, review.id, link(review, PROJECT_A));
    expect(linked.status).toBe("linked");
  });

  it("quarantines unknown parents, forks, and revisions whose stated identity changed", async () => {
    const root = gcFixture("revision-root");
    const { review: initial } = await ingestSyntheticFixture(store, avery, aMailbox, root);
    const revision = (suffix: string, prior = root.providerEnvelopeId) => gcFixture(suffix, {
      providerThreadId: root.providerThreadId, priorProviderEnvelopeId: prior,
    });
    const wrongThread = gcFixture("revision-other-thread", { priorProviderEnvelopeId: root.providerEnvelopeId });
    const unmatched = await ingestSyntheticFixture(store, avery, aMailbox, wrongThread);
    expect(unmatched.review).toMatchObject({ status: "quarantined", revision: { priorIntakeId: null, issue: "unmatched_revision" } });
    await expectAppError(decideIntake(avery, unmatched.review.id, link(unmatched.review, PROJECT_A)), "conflict");
    expect((await decideIntake(avery, unmatched.review.id, reject(unmatched.review))).status).toBe("rejected");
    const conflicting = revision("revision-identity");
    conflicting.packageSheet.bytes = packageSheet("Different Project");
    const { review: changed } = await ingestSyntheticFixture(store, avery, aMailbox, conflicting);
    expect(changed.revision).toMatchObject({ priorIntakeId: initial.id, issue: "revision_conflict" });
    await expectAppError(decideIntake(avery, changed.id, create(changed)), "conflict");
    const { review: accepted } = await ingestSyntheticFixture(store, avery, aMailbox, revision("revision-good"));
    expect(accepted.revision).toMatchObject({ priorIntakeId: initial.id, issue: null });
    const { review: fork } = await ingestSyntheticFixture(store, avery, aMailbox, revision("revision-fork"));
    expect(fork).toMatchObject({ status: "quarantined", revision: { priorIntakeId: initial.id, issue: "revision_conflict" } });
    expect((await getIntakeReview(avery, initial.id)).revision.supersededByIntakeId).toBe(accepted.id);
    await expectAppError(decideIntake(avery, accepted.id, link(accepted, PROJECT_A)), "conflict");
  });

  it("binds the fixture sender to replay and rejects a different sender even when all revision evidence matches", async () => {
    const fixture = gcFixture("sender-root", { senderAddress: " Planner@EXAMPLE.invalid " });
    const { review: root } = await ingestSyntheticFixture(store, avery, aMailbox, fixture);
    expect(root.senderAddress).toBe("planner@example.invalid");
    await decideIntake(avery, root.id, link(root, PROJECT_A));
    const matchingSource = {
      ...fixture,
      providerEnvelopeId: "fixture-delivery-sender-update",
      priorProviderEnvelopeId: fixture.providerEnvelopeId,
    };
    const forgedSender = { ...matchingSource, senderAddress: "other@example.invalid" };
    const { review: mismatched } = await ingestSyntheticFixture(store, avery, aMailbox, forgedSender);
    expect(mismatched).toMatchObject({ status: "quarantined", senderAddress: "other@example.invalid",
      revision: { issue: "sender_mismatch", priorIntakeId: root.id } });
    expect(mismatched.sources.map((source) => source.sha256)).toEqual(root.sources.map((source) => source.sha256));
    expect((await getIntakeReview(avery, root.id)).revision.supersededByIntakeId).toBeNull();
    await expectAppError(decideIntake(avery, mismatched.id, link(mismatched, PROJECT_A)), "conflict");
    await expectAppError(decideIntake(avery, mismatched.id, create(mismatched)), "conflict");
    await expectAppError(ingestSyntheticFixture(store, avery, aMailbox, matchingSource), "conflict");
    const valid = { ...matchingSource, providerEnvelopeId: "fixture-delivery-sender-valid", senderAddress: "planner@example.invalid" };
    const { review: matched } = await ingestSyntheticFixture(store, avery, aMailbox, valid);
    expect(matched.revision).toMatchObject({ issue: null, priorIntakeId: root.id });
    expect((await getIntakeReview(avery, root.id)).revision.supersededByIntakeId).toBe(matched.id);
    expect((await ingestSyntheticFixture(store, avery, aMailbox, { ...valid, senderAddress: fixture.senderAddress })).created).toBe(false);
    expect((await decideIntake(avery, matched.id, link(matched, PROJECT_A))).status).toBe("linked");
  });
});
