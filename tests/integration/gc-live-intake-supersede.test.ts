import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import { readBodyPackageTable } from "../../src/server/gc-intake/body-packages";
import { decideLiveIntake, listLiveIntakes } from "../../src/server/gc-intake/gmail-live-intake";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { loadGcWorkspace } from "../../src/server/gc-intake/workspace-read-model";
import { createLiveWorkspaceAdapter } from "../../src/server/gc-intake/workspace-live";
import { purgeExpiredGmailPilotData } from "../../src/server/mail/gmail-pilot-retention";
import { canonicalHash } from "../../src/server/sourcing/canonical";
import { avery, ORG_A } from "./helpers";

const body = ["Fictional project note for Summit Office Development.", "",
  "package_code,project_name,job_reference,scope,need_by_week,depends_on",
  "steel,Summit Office Development,SUM-104,Structural steel framing,48,,"].join("\n");

afterEach(async () => {
  await getPool().query("delete from gc_gmail_live_intakes where expires_at <= clock_timestamp()");
  await getPool().query("delete from gc_gmail_retention_health");
});

async function scenario() {
  const db = getPool();
  const binding = { orgId: ORG_A, bindingId: randomUUID(), email: `pilot-${randomUUID()}@example.invalid` };
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`,
    [ORG_A, binding.bindingId, avery.userId, binding.email, "x".repeat(64)]);
  await db.query("insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())",
    [randomUUID()]);
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,job_reference,created_by) values ($1,$2,'Supersede Project','SUP-1',$3)",
    [projectId, ORG_A, avery.userId]);
  const ctx = { db, pilot: {} as never, operator: { userId: avery.userId, sessionId: "supersede" }, binding,
    actor: avery, policy: { projects: [] }, ready: async () => undefined } as unknown as LiveContext;
  const insert = async (threadId: string, subject: string, expiresIn = "6 hours") => {
    const proposal = { facts: [
      { field: "project_name", state: "provisional", evidence: [{ value: "Summit Office Development",
        quote: "Summit Office Development", source: { artifactId: "gmail:body", providerSourceId: "msg", location: "line 1" } }] },
      { field: "job_reference", state: "provisional", evidence: [{ value: "SUM-104", quote: "SUM-104",
        source: { artifactId: "gmail:body", providerSourceId: "msg", location: "line 1" } }] },
    ] };
    const packages = readBodyPackageTable(body);
    const { rows } = await db.query<{ id: string }>(
      `insert into gc_gmail_live_intakes
         (org_id,binding_id,source_message_key,source_message_id,headers,body_sha256,proposal,proposal_sha256,
          packages,packages_sha256,created_by,expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now() + $12::interval) returning id`,
      [ORG_A, binding.bindingId, canonicalHash(randomUUID()), `msg-${randomUUID().slice(0, 8)}`,
        { from: "planner@design.example.invalid", subject, messageId: "msg", threadId },
        "b".repeat(64), proposal, canonicalHash(proposal), packages, canonicalHash(packages), avery.userId, expiresIn]);
    return { id: rows[0]!.id, proposalSha256: canonicalHash(proposal), packagesSha256: canonicalHash(packages) };
  };
  const link = (intake: Awaited<ReturnType<typeof insert>>, supersedesIntakeId?: string) =>
    decideLiveIntake(ctx, intake.id, { kind: "link", proposalSha256: intake.proposalSha256,
      packagesSha256: intake.packagesSha256, projectId, reason: "Same job, revised sheet", ...(supersedesIntakeId
        ? { supersedesIntakeId } : {}) });
  const workspace = () => loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db, binding }));
  return { ctx, projectId, insert, link, workspace };
}

it("lets an intake supersede the earlier intake on its own Gmail thread, and shows both directions", async () => {
  const x = await scenario();
  const first = await x.insert("thread-shop", "Summit package sheet v1");
  await expect(x.link(first)).resolves.toMatchObject({ kind: "link", supersedes: null });

  const second = await x.insert("thread-shop", "Summit package sheet v2");
  await expect(x.link(second, first.id)).resolves.toMatchObject({ kind: "link", supersedes: first.id });

  const views = await listLiveIntakes(x.ctx, x.projectId);
  expect(views.find((intake) => intake.id === second.id)?.prior_intake_id).toBe(first.id);
  expect(views.find((intake) => intake.id === first.id)).toBeDefined();
  const stored2 = await getPool().query<{ prior_intake_id: string }>(
    "select prior_intake_id from gc_gmail_live_intakes where id = $1", [second.id]);
  expect(stored2.rows[0]?.prior_intake_id).toBe(first.id);
  // The evidence itself never moves, only the recorded decision names its predecessor.
  const stored = await getPool().query("select prior_intake_id, body_sha256 from gc_gmail_live_intakes where id = $1",
    [second.id]);
  expect(stored.rows[0]).toMatchObject({ prior_intake_id: first.id, body_sha256: "b".repeat(64) });
});

it("refuses a supersession that crosses a thread, a project, or an intake already replaced", async () => {
  const x = await scenario();
  const first = await x.insert("thread-a", "Summit package sheet v1");
  await x.link(first);
  const other = await x.insert("thread-b", "Different thread");
  await expect(x.link(other, first.id)).rejects.toThrow(/same Gmail thread/);

  const second = await x.insert("thread-a", "Summit package sheet v2");
  await x.link(second, first.id);
  const third = await x.insert("thread-a", "Summit package sheet v3");
  await expect(x.link(third, first.id)).rejects.toThrow(/already superseded/);
  await expect(x.link(third, second.id)).resolves.toMatchObject({ supersedes: second.id });

  const undecided = await x.insert("thread-a", "Summit package sheet v4");
  const pending = await x.insert("thread-a", "Summit package sheet v5");
  await expect(x.link(pending, undecided.id)).rejects.toThrow(/already linked to this project/);

  const foreignProject = randomUUID();
  await getPool().query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Other Project',$3)",
    [foreignProject, ORG_A, avery.userId]);
  const elsewhere = await x.insert("thread-a", "Summit package sheet, other project");
  await decideLiveIntake(x.ctx, elsewhere.id, { kind: "link", proposalSha256: elsewhere.proposalSha256,
    packagesSha256: elsewhere.packagesSha256, projectId: foreignProject, reason: "This project" });
  const crossProject = await x.insert("thread-a", "Summit package sheet, back again");
  await expect(x.link(crossProject, elsewhere.id)).rejects.toThrow(/belongs to another project/);

  // A create cannot supersede: a new project has no earlier record of its own.
  const fresh = await x.insert("thread-a", "Summit package sheet, new job");
  await expect(decideLiveIntake(x.ctx, fresh.id, { kind: "create", proposalSha256: fresh.proposalSha256,
    packagesSha256: fresh.packagesSha256, name: `Supersede ${randomUUID().slice(0, 6)}`,
    jobReference: `NEW-${randomUUID().slice(0, 6)}`, reason: "New job", supersedesIntakeId: first.id }))
    .rejects.toThrow(/cannot supersede an earlier intake/);

  const rejected = await x.insert("thread-a", "Not our message");
  await expect(decideLiveIntake(x.ctx, rejected.id, { kind: "reject", proposalSha256: rejected.proposalSha256,
    packagesSha256: rejected.packagesSha256, reason: "Not ours", supersedesIntakeId: first.id } as never))
    .rejects.toThrow();
});

it("lets the retention sweep purge a superseded intake without wedging on the cleared link", async () => {
  const x = await scenario();
  // The earlier intake lapses before the newer one, exactly as a week of the pilot will leave it.
  const first = await x.insert("thread-sweep", "Summit package sheet v1", "1 second");
  await x.link(first);
  const second = await x.insert("thread-sweep", "Summit package sheet v2");
  await x.link(second, first.id);
  const swept = await purgeExpiredGmailPilotData(getPool(), new Date(Date.now() + 60_000));
  expect(typeof swept).toBe("boolean");
  const gone = await getPool().query("select id from gc_gmail_live_intakes where id = $1", [first.id]);
  expect(gone.rowCount).toBe(0);
  const successor = await getPool().query("select prior_intake_id, decision from gc_gmail_live_intakes where id = $1",
    [second.id]);
  expect(successor.rows[0]).toMatchObject({ prior_intake_id: null, decision: "link" });
  // A second sweep finds nothing left to do and stays healthy.
  await expect(purgeExpiredGmailPilotData(getPool(), new Date(Date.now() + 60_000))).resolves.toBe(false);
});

it("keeps one successor per intake in the database itself", async () => {
  const x = await scenario();
  const first = await x.insert("thread-guard", "Summit package sheet v1");
  await x.link(first);
  const second = await x.insert("thread-guard", "Summit package sheet v2");
  await x.link(second, first.id);
  await expect(getPool().query(
    "update gc_gmail_live_intakes set decision = 'reject' where id = $1", [second.id]))
    .rejects.toThrow(/immutable/);
  await closePool();
});
