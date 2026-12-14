import { afterAll, describe, expect, it } from "vitest";
import { getArtifact, getArtifactMeta, storeArtifact } from "../../src/server/artifacts/service";
import { closePool, getPool } from "../../src/server/db/pool";
import { createProject, getProject, listProjects } from "../../src/server/projects/service";
import { ORG_A, ORG_B, PROJECT_A, PROJECT_B, avery, expectAppError, jordan, sam, tempStore, unknownId } from "./helpers";

afterAll(closePool);

const csv = Buffer.from("item,qty\nwidget,1\n", "utf8");
const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from("synthetic quote")]);

describe("project isolation", () => {
  it("lists only the actor's own org", async () => {
    const a = await listProjects(avery);
    const b = await listProjects(sam);
    expect(a.map((p) => p.id)).toContain(PROJECT_A);
    expect(a.map((p) => p.id)).not.toContain(PROJECT_B);
    expect(b.map((p) => p.id)).toContain(PROJECT_B);
    expect(b.map((p) => p.id)).not.toContain(PROJECT_A);
  });

  it("reports another org's project as not found, including by guessed ID", async () => {
    await expectAppError(getProject(sam, PROJECT_A), "not_found");
    await expectAppError(getProject(avery, PROJECT_B), "not_found");
    await expectAppError(getProject(avery, unknownId()), "not_found");
    await expectAppError(getProject(avery, "not-a-uuid"), "not_found");
  });

  it("requires project membership within an org unless the actor is an org admin", async () => {
    await expectAppError(getProject(jordan, PROJECT_A), "not_found");
    expect((await listProjects(jordan)).map((p) => p.id)).not.toContain(PROJECT_A);
    const own = await createProject(jordan, { name: "Jordan's synthetic job" });
    expect((await getProject(jordan, own.id)).name).toBe("Jordan's synthetic job");
    // Avery is an org admin and can see it without being a member.
    expect((await getProject(avery, own.id)).id).toBe(own.id);
    await expectAppError(getProject(sam, own.id), "not_found");
  });

  it("validates project input with field errors", async () => {
    await expect(createProject(avery, { name: "  " })).rejects.toMatchObject({
      code: "validation",
      fieldErrors: { name: expect.any(String) },
    });
  });
});

describe("artifact isolation", () => {
  it("stores privately and only serves the owning org's project members", async () => {
    const store = await tempStore();
    const db = getPool();
    const meta = await storeArtifact(db, store, avery, {
      projectId: PROJECT_A,
      kind: "takeoff_csv",
      filename: "takeoff.csv",
      bytes: csv,
    });
    expect(meta.contentType).toBe("text/csv");
    const own = await getArtifact(store, avery, meta.id);
    expect(own.bytes.equals(csv)).toBe(true);

    await expectAppError(getArtifact(store, sam, meta.id), "not_found");
    await expectAppError(getArtifactMeta(db, sam, meta.id), "not_found");
    await expectAppError(getArtifact(store, jordan, meta.id), "not_found");
    await expectAppError(getArtifact(store, avery, unknownId()), "not_found");
  });

  it("refuses to store into another org's project", async () => {
    const store = await tempStore();
    await expectAppError(
      storeArtifact(getPool(), store, sam, { projectId: PROJECT_A, kind: "takeoff_csv", filename: "x.csv", bytes: csv }),
      "not_found",
    );
  });

  it("rejects empty, oversized, disallowed and mismatched files", async () => {
    const store = await tempStore();
    const db = getPool();
    const put = (kind: "takeoff_csv" | "quote_evidence", filename: string, bytes: Buffer) =>
      storeArtifact(db, store, avery, { projectId: PROJECT_A, kind, filename, bytes });
    await expectAppError(put("takeoff_csv", "a.csv", Buffer.alloc(0)), "validation");
    await expectAppError(put("takeoff_csv", "a.csv", Buffer.alloc(2 * 1024 * 1024 + 1, "a")), "validation");
    // A PDF renamed to .csv, and a CSV presented as evidence.
    await expectAppError(put("takeoff_csv", "a.csv", pdf), "validation");
    await expectAppError(put("quote_evidence", "a.pdf", csv), "validation");
    // Contents are a PDF but the name claims an image.
    await expectAppError(put("quote_evidence", "a.png", pdf), "validation");
    // Binary junk is not an allowed type at all.
    await expectAppError(put("quote_evidence", "a.pdf", Buffer.from([0, 1, 2, 3, 0, 9])), "validation");
    const ok = await put("quote_evidence", "../../etc/quote (1).pdf", pdf);
    expect(ok.originalFilename).toBe("quote (1).pdf");
  });
});

describe("database guards", () => {
  it("rejects rows that point across orgs", async () => {
    const db = getPool();
    // Org B row pointing at an org A project.
    await expect(
      db.query(
        `insert into artifacts (org_id, project_id, kind, storage_key, sha256, byte_size, content_type, original_filename, uploaded_by)
         values ($1, $2, 'takeoff_csv', 'k1', repeat('a', 64), 1, 'text/csv', 'a.csv', $3)`,
        [ORG_B, PROJECT_A, sam.userId],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    // Org A row whose actor belongs to org B.
    await expect(
      db.query(`insert into projects (org_id, name, created_by) values ($1, 'x', $2)`, [ORG_A, sam.userId]),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      db.query(`insert into project_members (org_id, project_id, user_id) values ($1, $2, $3)`, [ORG_B, PROJECT_A, sam.userId]),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("keeps the audit trail and stored artifacts append-only", async () => {
    const db = getPool();
    const { rows } = await db.query(`select id from audit_events where org_id = $1 limit 1`, [ORG_A]);
    expect(rows.length).toBe(1);
    await expect(db.query(`update audit_events set event_type = 'x' where id = $1`, [rows[0].id])).rejects.toThrow(/immutable/);
    await expect(db.query(`delete from audit_events where id = $1`, [rows[0].id])).rejects.toThrow(/immutable/);
    await expect(db.query(`delete from artifacts where org_id = $1`, [ORG_A])).rejects.toThrow(/immutable/);
  });

  it("records audit events scoped to the acting org", async () => {
    const project = await createProject(sam, { name: "Audit check (synthetic)" });
    const { rows } = await getPool().query(
      `select org_id, actor_user_id, event_type from audit_events where entity_id = $1`,
      [project.id],
    );
    expect(rows).toEqual([{ org_id: ORG_B, actor_user_id: sam.userId, event_type: "project.created" }]);
  });
});
