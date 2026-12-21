import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getPool } from "../../src/server/db/pool";
import { GmailReadOnlyPilot } from "../../src/server/gc-intake/gmail-readonly-pilot";
import { googleGmailMetadataTransport } from "../../src/server/mail/gmail-google-transport";
import { requireGmailRetentionHealthy, runGmailPilotRetention } from "../../src/server/mail/gmail-pilot-retention";
import { gmailRedirectUri, type GmailProviderRequest } from "../../src/server/mail/gmail-readonly";
import { PostgresGmailVault } from "../../src/server/mail/gmail-vault";
import { avery, ORG_A, PROJECT_A } from "./helpers";

const operator = { userId: avery.userId, sessionId: "supervised-fixture" };
const grant = {
  access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer",
  scope: "openid email https://www.googleapis.com/auth/gmail.readonly",
};

async function fixture() {
  const db = getPool();
  const bindingId = randomUUID();
  const mailbox = `fixture-${bindingId}@example.invalid`;
  const binding = { orgId: ORG_A, bindingId, email: mailbox };
  const config = { binding, operator, clientId: "fixture-client", clientSecret: "fixture-secret", encryptionKey: randomBytes(32) };
  const policy = {
    mailboxAddress: mailbox, excludedLabels: ["SPAM"],
    projects: [{ projectId: PROJECT_A, jobIds: ["SITE-77"], expectedSenders: [], subjectPhrases: ["Harbor steel"] }],
    knownThreads: [{ projectId: PROJECT_A, threadId: "existing", sender: "trade@example.invalid", referenceIds: ["<approved@example.invalid>"] }],
  };
  const setup = vi.fn<GmailProviderRequest>()
    .mockResolvedValueOnce(Response.json(grant))
    .mockResolvedValueOnce(Response.json({ sub: "fixture-subject", email: mailbox, email_verified: true }))
    .mockResolvedValueOnce(Response.json({ emailAddress: mailbox, historyId: "100" }));
  const account = new GmailReadOnlyPilot(db, config, policy, setup);
  const state = account.begin(operator).searchParams.get("state");
  expect((await account.callback(operator, new Request(`${gmailRedirectUri}?state=${state}&code=fixture`))).status).toBe(200);
  const http = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("Unexpected fixture request"));
  const worker = new GmailReadOnlyPilot(db, config, policy, googleGmailMetadataTransport(http, () => requireGmailRetentionHealthy(db)));
  const vault = new PostgresGmailVault(db, operator.userId);
  const cursor = async () => (await vault.get(binding))?.cursor;
  const rows = () => db.query(`select disposition,review_message_id,sealed_evidence from gc_gmail_pilot_items
    where (org_id,binding_id) = ($1,$2) order by disposition`, [binding.orgId, bindingId]);
  const response = (id: string, threadId: string, subject: string, sender = "trade@example.invalid") => Response.json({
    id, threadId, raw: "unsolicited private content", payload: {
      headers: [
        { name: "From", value: sender }, { name: "To", value: mailbox }, { name: "Subject", value: subject },
        { name: "Authentication-Results", value: "inbound unverified data" },
        { name: "In-Reply-To", value: "<approved@example.invalid>" },
      ].filter(({ name }) => name !== "In-Reply-To" || threadId === "existing"),
    },
  });
  const history = (ids: [string, string][], cursor = "150") => Response.json({
    historyId: cursor,
    history: ids.length ? [{ id: cursor, messagesAdded: ids.map(([id, threadId]) => ({ message: { id, threadId } })) }] : [],
  });
  return { db, binding, worker, account, setup, http, rows, cursor, response, history };
}

async function supervise(db: ReturnType<typeof getPool>) {
  const controller = new AbortController();
  let ready: () => void = () => undefined;
  const published = new Promise<void>((resolve) => { ready = resolve; });
  const task = runGmailPilotRetention(db, controller.signal, (_, signal) => new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
    ready();
  }));
  await Promise.race([published, task.then(() => { throw new Error("Retention did not start"); })]);
  return async () => {
    controller.abort();
    await task;
  };
}

describe("supervised Gmail metadata poll through mocked REST transport", () => {
  it("requires a live cleanup worker, stores only dispositions and releases the lease on shutdown", async () => {
    const f = await fixture();
    await expect(f.worker.pollRetained(operator)).rejects.toThrow("retention is not healthy");
    expect(f.http).not.toHaveBeenCalled();
    const stop = await supervise(f.db);
    try {
      f.http.mockResolvedValueOnce(Response.json(grant))
        .mockResolvedValueOnce(f.history([["candidate", "new"], ["mismatch", "existing"], ["excluded", "other"]]))
        .mockResolvedValueOnce(f.response("candidate", "new", "SITE-77 Harbor steel", "unknown@example.invalid"))
        .mockResolvedValueOnce(f.response("mismatch", "existing", "See attached"))
        .mockResolvedValueOnce(f.response("excluded", "other", "Private dinner"));
      await expect(f.worker.pollRetained(operator)).resolves.toBe("advanced");
      expect(await f.cursor()).toEqual({ historyId: "150" });
      expect((await f.rows()).rows).toEqual([
        { disposition: "ambiguous", review_message_id: "mismatch", sealed_evidence: null },
        { disposition: "candidate", review_message_id: "candidate", sealed_evidence: null },
        { disposition: "excluded", review_message_id: null, sealed_evidence: null },
      ]);
      const requests = f.http.mock.calls.map(([target]) => new URL(String(target)));
      expect(requests.map((url) => url.pathname)).toEqual([
        "/token", "/gmail/v1/users/me/history", "/gmail/v1/users/me/messages/candidate",
        "/gmail/v1/users/me/messages/mismatch", "/gmail/v1/users/me/messages/excluded",
      ]);
      expect(requests[1]?.searchParams.get("startHistoryId")).toBe("100");
      expect(requests[1]?.searchParams.get("historyTypes")).toBe("messageAdded");
      expect(requests.slice(2).every((url) => url.searchParams.get("format") === "metadata")).toBe(true);
      expect(requests[4]?.searchParams.get("fields")).toBe("id,threadId,labelIds,internalDate,payload(headers)");
      const before = (await f.rows()).rows;
      f.http.mockResolvedValueOnce(Response.json(grant)).mockResolvedValueOnce(f.history([], "150"));
      await expect(f.worker.pollRetained(operator)).resolves.toBe("advanced");
      expect((await f.rows()).rows).toEqual(before);
    } finally {
      await stop();
    }
    f.http.mockClear();
    await expect(f.worker.pollRetained(operator)).rejects.toThrow("retention is not healthy");
    expect(f.http).not.toHaveBeenCalled();
    f.setup.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await expect(f.account.disconnect(operator)).resolves.toBe("revoked");
    expect((await f.rows()).rowCount).toBe(0);
  });

  it("does not checkpoint a provider failure or loss of the retention lease mid-page", async () => {
    const f = await fixture();
    const stop = await supervise(f.db);
    try {
      f.http.mockResolvedValueOnce(Response.json(grant))
        .mockResolvedValueOnce(f.history([["candidate", "new"], ["other", "other"]]))
        .mockResolvedValueOnce(f.response("candidate", "new", "SITE-77 Harbor steel"))
        .mockResolvedValueOnce(new Response("private transient provider error", { status: 503 }));
      await expect(f.worker.pollRetained(operator)).rejects.toThrow(/^Gmail provider response rejected$/);
      expect(await f.cursor()).toEqual({ historyId: "100" });
      expect((await f.rows()).rowCount).toBe(0);

      f.http.mockResolvedValueOnce(Response.json(grant))
        .mockResolvedValueOnce(f.history([["candidate", "new"]]))
        .mockImplementationOnce(async () => {
          await f.db.query("delete from gc_gmail_retention_health");
          return f.response("candidate", "new", "SITE-77 Harbor steel");
        });
      await expect(f.worker.pollRetained(operator)).rejects.toThrow(/^Gmail pilot page not committed$/);
      expect(await f.cursor()).toEqual({ historyId: "100" });
      expect((await f.rows()).rowCount).toBe(0);
    } finally {
      await stop();
    }
    const restart = await supervise(f.db);
    try {
      f.http.mockResolvedValueOnce(Response.json(grant))
        .mockResolvedValueOnce(f.history([["candidate", "new"]]))
        .mockResolvedValueOnce(f.response("candidate", "new", "SITE-77 Harbor steel"));
      await expect(f.worker.pollRetained(operator)).resolves.toBe("advanced");
      expect(await f.cursor()).toEqual({ historyId: "150" });
      expect((await f.rows()).rowCount).toBe(1);
    } finally {
      await restart();
    }
  });

  it("rolls back when the lease or a retained row expires during the disposition transaction", async () => {
    const f = await fixture();
    const stop = await supervise(f.db);
    try {
      for (const expire of [
        () => f.db.query("update gc_gmail_retention_health set healthy_at = clock_timestamp() - interval '89 seconds'"),
        () => f.db.query(`insert into gc_gmail_admission_markers (org_id,binding_id,message_key,reason,expires_at)
          values ($1,$2,$3,'unrelated',clock_timestamp() + interval '1 second')`,
        [f.binding.orgId, f.binding.bindingId, "e".repeat(64)]),
      ]) {
        let released: Promise<void> = Promise.resolve();
        f.http.mockResolvedValueOnce(Response.json(grant))
          .mockResolvedValueOnce(f.history([["candidate", "new"]]))
          .mockImplementationOnce(async () => {
            await expire();
            const blocker = await f.db.connect();
            await blocker.query("begin");
            await blocker.query("select 1 from gc_gmail_readonly_accounts where binding_id = $1 for update", [f.binding.bindingId]);
            released = new Promise<void>((resolve) => setTimeout(resolve, 1500))
              .then(() => blocker.query("rollback")).then(() => blocker.release());
            return f.response("candidate", "new", "SITE-77 Harbor steel");
          });
        await expect(f.worker.pollRetained(operator)).rejects.toThrow(/^Gmail pilot page not committed$/);
        await released;
        expect(await f.cursor()).toEqual({ historyId: "100" });
        expect((await f.rows()).rowCount).toBe(0);
        await f.db.query("delete from gc_gmail_admission_markers where binding_id = $1", [f.binding.bindingId]);
        await f.db.query("update gc_gmail_retention_health set healthy_at = clock_timestamp()");
      }
    } finally {
      await stop();
    }
  });

  it("halts for revoked authorization, expired history, or an overdue or stale retention worker", async () => {
    const f = await fixture();
    const stop = await supervise(f.db);
    try {
      f.http.mockResolvedValueOnce(new Response("private auth body", { status: 401 }));
      await expect(f.worker.pollRetained(operator)).rejects.toThrow(/^Gmail provider response rejected$/);
      expect(f.http).toHaveBeenCalledTimes(1);
      f.http.mockResolvedValueOnce(Response.json(grant)).mockResolvedValueOnce(new Response(null, { status: 404 }));
      await expect(f.worker.pollRetained(operator)).resolves.toBe("rebaseline_required");
      expect(f.http).toHaveBeenCalledTimes(3);
      expect(await f.cursor()).toEqual({ historyId: "100" });
      expect((await f.rows()).rowCount).toBe(0);
      await f.db.query(`insert into gc_gmail_admission_markers (org_id,binding_id,message_key,reason,expires_at)
        values ($1,$2,$3,'unrelated',now() - interval '1 minute')`,
      [f.binding.orgId, f.binding.bindingId, "d".repeat(64)]);
      await expect(f.worker.pollRetained(operator)).rejects.toThrow("retention is not healthy");
      expect(f.http).toHaveBeenCalledTimes(3);
      await f.db.query("delete from gc_gmail_admission_markers where binding_id = $1", [f.binding.bindingId]);
      await f.db.query("update gc_gmail_retention_health set healthy_at = now() - interval '91 seconds'");
      await expect(f.worker.pollRetained(operator)).rejects.toThrow("retention is not healthy");
      expect(f.http).toHaveBeenCalledTimes(3);
    } finally {
      await stop();
    }
  });
});
