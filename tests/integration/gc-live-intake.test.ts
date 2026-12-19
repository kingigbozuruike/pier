import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import { readBodyPackageTable } from "../../src/server/gc-intake/body-packages";
import { decideLiveIntake, listLiveIntakes, listRejectedLiveIntakes } from "../../src/server/gc-intake/gmail-live-intake";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { canonicalHash } from "../../src/server/sourcing/canonical";
import { avery, ORG_A } from "./helpers";

const bindingOf = (bindingId: string) => ({ bindingId, orgId: ORG_A, email: `pilot-${bindingId}@example.invalid` });
const body = [
  "Fictional project note for Summit Office Development.",
  "",
  "package_code,project_name,job_reference,scope,need_by_week,depends_on",
  "steel,Summit Office Development,SUM-104,Structural steel framing,48,",
  "cooling,Summit Office Development,SUM-104,Chilled water plant,,steel",
].join("\n");

afterEach(async () => {
  // A lapsed intake row poisons the shared retention lease for every later suite, so clean up.
  await getPool().query("delete from gc_gmail_live_intakes where expires_at <= clock_timestamp()");
  await getPool().query("delete from gc_gmail_retention_health");
});

async function scenario() {
  const db = getPool();
  const binding = bindingOf(randomUUID());
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`,
    [ORG_A, binding.bindingId, avery.userId, binding.email, "x".repeat(64)]);
  await db.query("insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())", [randomUUID()]);
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,job_reference,created_by) values ($1,$2,'Live Intake Project','LIP-1',$3)",
    [projectId, ORG_A, avery.userId]);
  const ctx = { db, pilot: {} as never, operator: { userId: avery.userId, sessionId: "intake" }, binding,
    actor: avery, policy: { projects: [{ projectId, jobIds: [], expectedSenders: [], subjectPhrases: [] }] },
    ready: async () => undefined } as unknown as LiveContext;
  const insert = async (options: { expiresAt?: string } = {}) => {
    const proposal = { messageId: randomUUID(), proposal: { facts: [
      { field: "project_name", state: "provisional", evidence: [{ value: "Summit Office Development",
        quote: "Summit Office Development", source: { artifactId: "gmail:body", providerSourceId: "msg", location: "line 1" } }] },
      { field: "job_reference", state: "provisional", evidence: [{ value: "SUM-104", quote: "SUM-104",
        source: { artifactId: "gmail:body", providerSourceId: "msg", location: "line 1" } }] },
    ] } };
    const proposalSha256 = canonicalHash(proposal);
    const packages = readBodyPackageTable(body);
    const packagesSha256 = canonicalHash(packages);
    const { rows } = await db.query<{ id: string }>(
      `insert into gc_gmail_live_intakes
         (org_id,binding_id,source_message_key,source_message_id,headers,body_sha256,proposal,proposal_sha256,
          packages,packages_sha256,created_by,expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, $12::timestamptz) returning id`,
      [ORG_A, binding.bindingId, canonicalHash(randomUUID()), "msg-1",
        { from: "planner@design.example.invalid", subject: "Summit package sheet", messageId: "msg-1", threadId: "thread-1" },
        "b".repeat(64), proposal, proposalSha256, packages, packagesSha256, avery.userId,
        options.expiresAt ?? new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString()]);
    return { id: rows[0]!.id, proposalSha256, packagesSha256, projectId };
  };
  return { ctx, binding, projectId, insert };
}

it("decides a live intake against its exact proposal digest and keeps the evidence immutable", async () => {
  const x = await scenario();
  const intake = await x.insert();

  await expect(decideLiveIntake(x.ctx, intake.id, { kind: "reject", proposalSha256: "0".repeat(64),
    packagesSha256: intake.packagesSha256, reason: "Wrong digest" })).rejects.toThrow(/proposal is stale/);
  await expect(decideLiveIntake(x.ctx, intake.id, { kind: "reject", proposalSha256: intake.proposalSha256,
    packagesSha256: intake.packagesSha256, reason: "Not our project" })).resolves.toMatchObject({ kind: "reject", projectId: null });
  await expect(decideLiveIntake(x.ctx, intake.id, { kind: "reject", proposalSha256: intake.proposalSha256,
    packagesSha256: intake.packagesSha256, reason: "Again" })).rejects.toThrow(/already has a decision/);
  await expect(getPool().query("update gc_gmail_live_intakes set body_sha256 = $2 where id = $1",
    [intake.id, "c".repeat(64)])).rejects.toThrow(/immutable/);

  // A unique identity: the shared test database also holds the demo's Summit project.
  const created = await x.insert();
  const name = `Live Intake ${randomUUID().slice(0, 8)}`;
  const decision = await decideLiveIntake(x.ctx, created.id, { kind: "create", proposalSha256: created.proposalSha256,
    packagesSha256: created.packagesSha256, name, jobReference: `LI-${randomUUID().slice(0, 6)}`,
    reason: "Identity matches the message" });
  expect(decision.projectId).toMatch(/^[0-9a-f-]{36}$/);
  const project = await getPool().query("select name from projects where id = $1", [decision.projectId]);
  expect(project.rows[0]).toMatchObject({ name });

  const linked = await x.insert();
  await expect(decideLiveIntake(x.ctx, linked.id, { kind: "link", proposalSha256: linked.proposalSha256,
    packagesSha256: linked.packagesSha256, projectId: x.projectId, reason: "Confirmed by the job reference" })).resolves.toMatchObject({ kind: "link", projectId: x.projectId });

  const expired = await x.insert({ expiresAt: "2020-01-01T00:00:00Z" });
  await expect(decideLiveIntake(x.ctx, expired.id, { kind: "reject", proposalSha256: expired.proposalSha256,
    packagesSha256: expired.packagesSha256, reason: "Expired" })).rejects.toThrow(/retention is not healthy/);
  await getPool().query("delete from gc_gmail_live_intakes where id = $1", [expired.id]);
});

it("lists undecided intakes and the ones linked to this project, never another project's", async () => {
  const x = await scenario();
  const undecided = await x.insert();
  const linked = await x.insert();
  await decideLiveIntake(x.ctx, linked.id, { kind: "link", proposalSha256: linked.proposalSha256,
    packagesSha256: linked.packagesSha256, projectId: x.projectId, reason: "Confirmed" });
  const rejected = await x.insert();
  await decideLiveIntake(x.ctx, rejected.id, { kind: "reject", proposalSha256: rejected.proposalSha256,
    packagesSha256: rejected.packagesSha256, reason: "No" });
  const elsewhere = await x.insert();
  const other = randomUUID();
  await getPool().query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Other Project',$3)",
    [other, ORG_A, avery.userId]);
  await decideLiveIntake(x.ctx, elsewhere.id, { kind: "link", proposalSha256: elsewhere.proposalSha256,
    packagesSha256: elsewhere.packagesSha256, projectId: other, reason: "Other project" });

  const listed = await listLiveIntakes(x.ctx, x.projectId);
  expect(listed.map((row) => row.id).sort()).toEqual([undecided.id, linked.id].sort());
  expect(listed.find((row) => row.id === linked.id)!.decision).toBe("link");
  await closePool();
});

it("keeps one audit line per rejected intake with its actor, time and reason", async () => {
  const x = await scenario();
  const undecided = await x.insert();
  const linked = await x.insert();
  await decideLiveIntake(x.ctx, linked.id, { kind: "link", proposalSha256: linked.proposalSha256,
    packagesSha256: linked.packagesSha256, projectId: x.projectId, reason: "Confirmed" });
  const rejected = await x.insert();
  await decideLiveIntake(x.ctx, rejected.id, { kind: "reject", proposalSha256: rejected.proposalSha256,
    packagesSha256: rejected.packagesSha256, reason: "Duplicate package sheet" });
  const expired = await x.insert({ expiresAt: "2020-01-01T00:00:00Z" });
  await getPool().query("update gc_gmail_live_intakes set decision = 'reject', decision_reason = 'Lapsed',"
    + " decision_sha256 = proposal_sha256, decision_packages_sha256 = packages_sha256,"
    + " decided_by = $2, decided_at = now() where id = $1", [expired.id, avery.userId]);

  const kept = await listRejectedLiveIntakes(x.ctx);
  expect(kept.map((row) => row.id)).toEqual([rejected.id]);
  expect(kept[0]).toMatchObject({ decision: "reject", source_message_id: "msg-1",
    decision_reason: "Duplicate package sheet", decided_by_name: avery.displayName });
  expect(kept[0]!.decided_at).toBeInstanceOf(Date);
  // A reject belongs to no project, so it never appears in a project's intake list.
  expect((await listLiveIntakes(x.ctx, x.projectId)).map((row) => row.id)).not.toContain(rejected.id);
  expect(undecided.id).not.toBe(rejected.id);
  await closePool();
});
