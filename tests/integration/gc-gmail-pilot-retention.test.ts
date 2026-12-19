import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getPool } from "../../src/server/db/pool";
import { GmailPilotStore } from "../../src/server/mail/gmail-pilot-store";
import { purgeExpiredGmailPilotData, requireGmailRetentionHealthy, runGmailPilotRetention }
  from "../../src/server/mail/gmail-pilot-retention";
import { PostgresGmailVault } from "../../src/server/mail/gmail-vault";
import { avery, jordan, ORG_A, ORG_B, sam } from "./helpers";

const hour = 60 * 60 * 1000;

async function fixture() {
  const db = getPool();
  const id = randomUUID();
  const binding = { orgId: ORG_A, bindingId: id, email: `fixture-${id}@example.invalid` };
  const vault = new PostgresGmailVault(db, avery.userId);
  expect(await vault.insert(binding, {
    subject: `fixture-${id}`, sealedRefreshToken: randomBytes(48).toString("base64"), cursor: { historyId: "100" },
  })).toBe(true);
  const key = randomBytes(32);
  const start = new Date("2025-01-01T00:00:00Z").getTime();
  let clock = start;
  const now = () => new Date(clock);
  const store = () => new GmailPilotStore(db, binding, avery.userId, key, now);
  const setHours = (hours: number) => { clock = start + hours * hour; };
  const rows = () => db.query(`select disposition, review_message_id, sealed_evidence, expires_at
    from gc_gmail_pilot_items where org_id = $1 and binding_id = $2 order by disposition`, [ORG_A, id]);
  return { db, binding, vault, store, key, now, rows, setHours };
}

describe("Gmail pilot retention, with no provider access", () => {
  it("purges an expired live intake and treats its overdue row as unhealthy", async () => {
    const { db, binding, now } = await fixture();
    await db.query(`insert into gc_gmail_live_intakes
      (org_id,binding_id,source_message_key,source_message_id,headers,body_sha256,proposal,proposal_sha256,
       packages,packages_sha256,created_by,expires_at)
      values ($1,$2,$3,'msg-1',$4,$5,$6,$7,$8,$9,$10,$11)`,
    [ORG_A, binding.bindingId, "a".repeat(64), { from: "a@example.invalid", subject: "s", messageId: "msg-1", threadId: "t" },
      "b".repeat(64), { messageId: "msg-1", facts: [] }, "c".repeat(64),
      { state: "not_read", reason: "No explicit package table in the message body" }, "d".repeat(64),
      avery.userId, new Date(Date.now() - hour)]);
    await expect(requireGmailRetentionHealthy(db)).rejects.toThrow(/retention is not healthy/);
    expect(await purgeExpiredGmailPilotData(db, new Date())).toBe(false);
    const { rowCount } = await db.query("select 1 from gc_gmail_live_intakes where (org_id,binding_id) = ($1,$2)",
      [ORG_A, binding.bindingId]);
    expect(rowCount).toBe(0);
    void now;
  });

  it("keeps attachment text inside the same retention window as its intake", async () => {
    const { db, binding } = await fixture();
    const { rows: [intake] } = await db.query<{ id: string }>(`insert into gc_gmail_live_intakes
      (org_id,binding_id,source_message_key,source_message_id,headers,body_sha256,proposal,proposal_sha256,
       packages,packages_sha256,attachment_count,attachments_sha256,attachment_declared_count,created_by,expires_at)
      values ($1,$2,$3,'msg-2',$4,$5,$6,$7,$8,$9,1,$10,1,$11, now() + interval '168 hours') returning id`,
    [ORG_A, binding.bindingId, "e".repeat(64), { from: "a@example.invalid", subject: "s", messageId: "msg-2", threadId: "t" },
      "f".repeat(64), { messageId: "msg-2", facts: [] }, "1".repeat(64),
      { state: "not_read", reason: "No explicit package table in the message body" }, "2".repeat(64),
      "3".repeat(64), avery.userId]);

    const attachment = (expiresAt?: Date) => db.query(`insert into gc_gmail_live_intake_attachments
      (org_id,binding_id,intake_id,position,filename,mime_type,size_bytes,sha256,read_state,text_sha256,
       extracted_text,expires_at)
      values ($1,$2,$3,1,'packages.csv','text/csv',64,$4,'text_read',$5,'package_code', $6)`,
    [ORG_A, binding.bindingId, intake!.id, "4".repeat(64), "5".repeat(64), expiresAt ?? new Date(Date.now() + hour)]);

    await attachment();
    // Evidence is immutable, and it never outlives its intake.
    await expect(db.query("update gc_gmail_live_intake_attachments set extracted_text = 'changed' where intake_id = $1",
      [intake!.id])).rejects.toThrow(/immutable/);
    await db.query("delete from gc_gmail_live_intakes where id = $1", [intake!.id]);
    const { rowCount } = await db.query("select 1 from gc_gmail_live_intake_attachments where intake_id = $1",
      [intake!.id]);
    expect(rowCount).toBe(0);

    // An overdue attachment with no overdue intake still blocks live reads and is swept.
    const { rows: [second] } = await db.query<{ id: string }>(`insert into gc_gmail_live_intakes
      (org_id,binding_id,source_message_key,source_message_id,headers,body_sha256,proposal,proposal_sha256,
       packages,packages_sha256,created_by,expires_at)
      values ($1,$2,$3,'msg-3',$4,$5,$6,$7,$8,$9,$10, now() + interval '168 hours') returning id`,
    [ORG_A, binding.bindingId, "6".repeat(64), { from: "a@example.invalid", subject: "s", messageId: "msg-3", threadId: "t" },
      "7".repeat(64), { messageId: "msg-3", facts: [] }, "8".repeat(64),
      { state: "not_read", reason: "No explicit package table in the message body" }, "9".repeat(64), avery.userId]);
    await db.query(`insert into gc_gmail_live_intake_attachments
      (org_id,binding_id,intake_id,position,filename,mime_type,size_bytes,sha256,read_state,created_at,expires_at)
      values ($1,$2,$3,1,'drawing.pdf','application/pdf',32,$4,'unreadable',
              now() - interval '2 hours', now() - interval '1 hour')`,
    [ORG_A, binding.bindingId, second!.id, "a".repeat(64)]);
    await expect(requireGmailRetentionHealthy(db)).rejects.toThrow(/retention is not healthy/);
    await purgeExpiredGmailPilotData(db, new Date());
    expect((await db.query("select 1 from gc_gmail_live_intake_attachments where intake_id = $1", [second!.id])).rowCount)
      .toBe(0);
    expect((await db.query("select 1 from gc_gmail_live_intakes where id = $1", [second!.id])).rowCount).toBe(1);
  });

  it("expires pointers, evidence and excluded markers across process exit, then purges them on restart", async () => {
    const { db, store, now, setHours, rows, binding } = await fixture();
    const privateBytes = Buffer.from("synthetic matched evidence; not a log line");
    expect(await store().commitPage({ historyId: "100" }, { historyId: "101" }, [
      { disposition: "ambiguous", messageId: "untrusted_first" },
      { disposition: "candidate", messageId: "candidate_first" },
      { disposition: "excluded", messageId: "private_irrelevant" },
      { disposition: "matched_evidence", messageId: "matched_first", bytes: privateBytes },
    ])).toBe("advanced");
    const data = (await rows()).rows;
    expect(data.map(({ disposition }) => disposition)).toEqual(["ambiguous", "candidate", "excluded", "matched_evidence"]);
    expect(data.find(({ disposition }) => disposition === "excluded")).toMatchObject({
      review_message_id: null, sealed_evidence: null,
    });
    const evidence = data.find(({ disposition }) => disposition === "matched_evidence");
    expect(evidence?.sealed_evidence?.includes(privateBytes)).toBe(false);
    expect(await store().get("matched_first")).toEqual({ disposition: "matched_evidence", bytes: privateBytes });
    expect(await store().get("untrusted_first")).toEqual({ disposition: "ambiguous", reviewMessageId: "untrusted_first" });
    expect(await store().get("private_irrelevant")).toBeNull();

    await db.query(`insert into gc_gmail_admission_markers
      (org_id,binding_id,message_key,review_message_id,reason,expires_at)
      values ($1,$2,$3,'old_pointer','insufficient_signals',$4)`,
    [ORG_A, binding.bindingId, "e".repeat(64), new Date(now().getTime() + 24 * hour)]);
    setHours(24);
    expect(await store().get("untrusted_first")).toBeNull();
    expect(await store().get("candidate_first")).toBeNull();
    expect(await store().get("matched_first")).toEqual({ disposition: "matched_evidence", bytes: privateBytes });
    expect((await rows()).rowCount).toBe(4);
    await purgeExpiredGmailPilotData(db, now());
    expect((await rows()).rows.map(({ disposition }) => disposition)).toEqual(["matched_evidence"]);
    expect((await db.query("select 1 from gc_gmail_admission_markers where binding_id = $1", [binding.bindingId])).rowCount).toBe(0);

    setHours(168);
    expect(await store().get("matched_first")).toBeNull();
    const stop = new AbortController();
    await runGmailPilotRetention(db, stop.signal, async () => { stop.abort(); });
    expect((await rows()).rowCount).toBe(0);
  });

  it("keeps writes and cursor atomic on replay conflicts and never refreshes TTL for identical replay", async () => {
    const { vault, binding, store, setHours, rows } = await fixture();
    const initial = { historyId: "100" };
    const committed = { historyId: "130", pageToken: "opaque", resume: { count: 50, prefix: "a".repeat(64) } };
    const next = { historyId: "150" };
    const bytes = Buffer.from("original synthetic evidence");
    expect(await store().commitPage(initial, committed, [
      { disposition: "matched_evidence", messageId: "stable", bytes },
    ])).toBe("advanced");
    const initialRows = (await rows()).rows;
    expect(await store().commitPage(initial, committed, [{ disposition: "ambiguous", messageId: "crash_replay" }]))
      .toBe("cursor_conflict");
    setHours(2);
    await expect(store().commitPage(committed, next, [
      { disposition: "candidate", messageId: "new_first" },
      { disposition: "matched_evidence", messageId: "stable", bytes: Buffer.from("private contradictory data") },
    ])).rejects.toThrow(/^Gmail pilot page not committed$/);
    expect((await vault.get(binding))?.cursor).toEqual(committed);
    expect((await rows()).rows).toEqual(initialRows);
    expect(await store().commitPage(committed, next, [
      { disposition: "candidate", messageId: "new_first" },
      { disposition: "matched_evidence", messageId: "stable", bytes },
    ])).toBe("advanced");
    expect((await vault.get(binding))?.cursor).toEqual(next);
    expect((await rows()).rows.find((row) => row.disposition === "matched_evidence")).toEqual(initialRows[0]);
    await expect(store().commitPage(next, initial, [])).rejects.toThrow("outside limits");
  });

  it("restricts read, removal and cursor changes to the binding owner and cascades on disconnect", async () => {
    const { db, vault, binding, key, store, now, rows } = await fixture();
    expect(await store().commitPage({ historyId: "100" }, { historyId: "101" }, [
      { disposition: "candidate", messageId: "can_remove" },
      { disposition: "matched_evidence", messageId: "cascade", bytes: Buffer.from("synthetic bytes") },
    ])).toBe("advanced");
    for (const foreign of [
      new GmailPilotStore(db, binding, jordan.userId, key, now),
      new GmailPilotStore(db, { ...binding, orgId: ORG_B }, sam.userId, key, now),
      new GmailPilotStore(db, { ...binding, email: "wrong@example.invalid" }, avery.userId, key, now),
    ]) {
      expect(await foreign.get("cascade")).toBeNull();
      expect(await foreign.remove("can_remove")).toBe(false);
      expect(await foreign.commitPage({ historyId: "101" }, { historyId: "102" }, [])).toBe("cursor_conflict");
    }
    expect(await store().remove("can_remove")).toBe(true);
    expect(await store().get("can_remove")).toBeNull();
    expect(await vault.disconnect(binding)).not.toBeNull();
    expect((await rows()).rowCount).toBe(0);
    expect(await store().get("cascade")).toBeNull();
  });

  it("never logs private payloads or upstream cleanup diagnostics", async () => {
    const { db, binding, store, now } = await fixture();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await store().commitPage({ historyId: "100" }, { historyId: "101" }, [
        { disposition: "matched_evidence", messageId: "test_evidence", bytes: Buffer.from("private fixture message") },
      ]);
      const wrongKey = new GmailPilotStore(db, binding, avery.userId, randomBytes(32), now);
      await expect(wrongKey.get("test_evidence")).rejects.toThrow(/^Gmail pilot item unavailable$/);
      const { Pool } = await import("pg");
      const unavailable = new Pool();
      const connect = vi.spyOn(unavailable, "connect").mockRejectedValue(new Error("private store diagnostic"));
      try {
        await expect(purgeExpiredGmailPilotData(unavailable, now())).rejects.toThrow(/^Gmail pilot retention sweep failed$/);
      } finally {
        connect.mockRestore();
        await unavailable.end();
      }
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("discards a disconnected checked-out client and sanitizes the failure before a fresh sweep", async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    const client = await pool.connect();
    const originalQuery = client.query.bind(client);
    const pid = (await originalQuery<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
    let startedQuery: () => void = () => undefined;
    const started = new Promise<void>((resolve) => { startedQuery = resolve; });
    const checkout = vi.spyOn(pool, "connect").mockImplementationOnce((async () => client) as typeof pool.connect);
    const release = vi.spyOn(client, "release");
    const keepQueryOpen = vi.spyOn(client, "query").mockImplementation(((sql: string, values?: unknown[]) => {
      if (!sql.startsWith("with pilot")) return originalQuery(sql, values);
      const active = originalQuery("select pg_sleep(30)");
      startedQuery();
      return active;
    }) as typeof client.query);
    try {
      const failed = expect(purgeExpiredGmailPilotData(pool)).rejects.toThrow(/^Gmail pilot retention sweep failed$/);
      await started;
      expect((await getPool().query<{ terminated: boolean }>(
        "select pg_terminate_backend($1) as terminated", [pid],
      )).rows[0]?.terminated).toBe(true);
      await failed;
      expect(release).toHaveBeenCalledWith(true);
      expect(client.listenerCount("error")).toBeLessThanOrEqual(1);
      await expect(purgeExpiredGmailPilotData(pool)).resolves.toBe(false);
    } finally {
      keepQueryOpen.mockRestore();
      release.mockRestore();
      checkout.mockRestore();
      await pool.end();
    }
  });

  it("skips locked expired rows in both tables and deletes them on the next sweep after release", async () => {
    const { db, binding, rows } = await fixture();
    const values = [binding.orgId, binding.bindingId];
    await db.query(
      `insert into gc_gmail_pilot_items
       (org_id,binding_id,message_key,disposition,recorded_at,expires_at)
       select $1,$2,repeat(id,64),'excluded','2000-01-01T00:00:00Z','2000-01-01T01:00:00Z'
       from unnest(array['a','b']) as id`,
      values,
    );
    await db.query(
      `insert into gc_gmail_admission_markers (org_id,binding_id,message_key,reason,expires_at)
       select $1,$2,repeat(id,64),'unrelated','2000-01-01T01:00:00Z'
       from unnest(array['a','b']) as id`,
      values,
    );
    const legacy = () => db.query("select 1 from gc_gmail_admission_markers where org_id = $1 and binding_id = $2", values);
    const locker = await db.connect();
    try {
      await locker.query("begin");
      await locker.query(
        `select 1 from gc_gmail_pilot_items where (org_id,binding_id,message_key) = ($1,$2,repeat('a',64)) for update`,
        values,
      );
      await locker.query(
        `select 1 from gc_gmail_admission_markers where (org_id,binding_id,message_key) = ($1,$2,repeat('a',64)) for update`,
        values,
      );
      await purgeExpiredGmailPilotData(db);
      expect((await rows()).rowCount).toBe(1);
      expect((await legacy()).rowCount).toBe(1);
    } finally {
      await locker.query("rollback");
      locker.release();
    }
    await purgeExpiredGmailPilotData(db);
    expect((await rows()).rowCount).toBe(0);
    expect((await legacy()).rowCount).toBe(0);
  });

  it("stops during backlog drain after a bounded batch, then a restarted worker removes the remainder", async () => {
    const { db, binding, rows } = await fixture();
    const values = [binding.orgId, binding.bindingId];
    await db.query(
      `insert into gc_gmail_pilot_items (org_id,binding_id,message_key,disposition,recorded_at,expires_at)
       select $1,$2,lpad(to_hex(n),64,'0'),'excluded','2000-01-01T00:00:00Z','2000-01-01T01:00:00Z'
       from generate_series(1,150) as n`,
      values,
    );
    await db.query(
      `insert into gc_gmail_admission_markers (org_id,binding_id,message_key,reason,expires_at)
       select $1,$2,lpad(to_hex(n),64,'0'),'unrelated','2000-01-01T01:00:00Z'
       from generate_series(1,150) as n`,
      values,
    );
    const legacy = () => db.query("select 1 from gc_gmail_admission_markers where org_id = $1 and binding_id = $2", values);
    const first = new AbortController();
    await runGmailPilotRetention(db, first.signal, async (milliseconds) => {
      expect(milliseconds).toBe(25);
      expect((await rows()).rowCount).toBe(50);
      expect((await legacy()).rowCount).toBe(50);
      first.abort();
    });
    expect((await rows()).rowCount).toBe(50);
    expect((await legacy()).rowCount).toBe(50);
    const restarted = new AbortController();
    await runGmailPilotRetention(db, restarted.signal, async (milliseconds) => {
      expect(milliseconds).toBe(60_000);
      restarted.abort();
    });
    expect((await rows()).rowCount).toBe(0);
    expect((await legacy()).rowCount).toBe(0);
  });
});
