import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { getPool } from "../../src/server/db/pool";
import { reviewGmailCandidateText } from "../../src/server/gc-intake/gmail-candidate-text";
import { GmailReadOnlyPilot } from "../../src/server/gc-intake/gmail-readonly-pilot";
import { googleGmailMetadataTransport } from "../../src/server/mail/gmail-google-transport";
import { gmailRedirectUri, type GmailBinding, type GmailProviderRequest } from "../../src/server/mail/gmail-readonly";
import { avery, ORG_A, ORG_B, sam } from "./helpers";

const operator = { userId: avery.userId, sessionId: "fictional-candidate-text" };
const grant = {
  access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer",
  scope: "openid email https://www.googleapis.com/auth/gmail.readonly",
};
const unavailable = "Gmail candidate text unavailable";

async function fixture() {
  const db = getPool();
  const bindingId = randomUUID();
  const email = `${bindingId}@example.invalid`;
  const binding: GmailBinding = { orgId: ORG_A, bindingId, email };
  const projectId = randomUUID();
  const secondProjectId = randomUUID();
  const otherTenantProject = randomUUID();
  await db.query(`insert into projects (id,org_id,name,created_by) values
    ($1,$2,'Fictional Harbor Steel',$3),($4,$2,'Fictional Park Glass',$3),($5,$6,'Unrelated Tenant',$7)`,
  [projectId, ORG_A, avery.userId, secondProjectId, otherTenantProject, ORG_B, sam.userId]);
  const policy = {
    mailboxAddress: email, knownThreads: [{ threadId: "known", projectId, sender: "trade@example.invalid",
      referenceIds: ["<approved@example.invalid>"] }],
    projects: [
      { projectId, jobIds: ["SITE-77"], expectedSenders: [], subjectPhrases: ["Harbor steel"] },
      { projectId: secondProjectId, jobIds: ["SITE-99"], expectedSenders: [], subjectPhrases: ["Park glass"] },
      { projectId: otherTenantProject, jobIds: ["SITE-88"], expectedSenders: [], subjectPhrases: ["Wrong tenant"] },
    ],
  };
  const metadata = (messageId: string, threadId = "new", subject = "SITE-77 Harbor steel", labelIds: string[] = []) => ({
    messageId, threadId, labelIds, headers: [
      { name: "From", value: "trade@example.invalid" },
      { name: "To", value: email },
      { name: "Subject", value: subject },
      ...(threadId === "known" ? [{ name: "In-Reply-To", value: "<approved@example.invalid>" }] : []),
    ],
  });
  const config = { binding, operator, clientId: "fixture-client", clientSecret: "fixture-secret", encryptionKey: randomBytes(32) };
  const setup = vi.fn<GmailProviderRequest>().mockResolvedValueOnce(Response.json(grant))
    .mockResolvedValueOnce(Response.json({ sub: "fixture-subject", email, email_verified: true }))
    .mockResolvedValueOnce(Response.json({ emailAddress: email, historyId: "100" }));
  const account = new GmailReadOnlyPilot(db, config, policy, setup);
  const state = account.begin(operator).searchParams.get("state");
  expect((await account.callback(operator, new Request(`${gmailRedirectUri}?state=${state}&code=fixture`))).status).toBe(200);

  await db.query("insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())", [randomUUID()]);
  const fixtures = [
    metadata("candidate"), metadata("excluded", "other", "Private personal mail"),
    metadata("reply", "known"), metadata("ambiguous", "other", "SITE-77 alone"),
  ];
  const http = vi.fn<GmailProviderRequest>().mockResolvedValueOnce(Response.json(grant))
    .mockResolvedValueOnce(Response.json({ historyId: "110", history: [{ id: "110", messagesAdded: fixtures.map((item) => ({
      message: { id: item.messageId, threadId: item.threadId },
    })) }] }));
  for (const item of fixtures) http.mockResolvedValueOnce(Response.json({
    id: item.messageId, threadId: item.threadId, labelIds: item.labelIds, payload: { headers: item.headers },
  }));
  await expect(new GmailReadOnlyPilot(db, config, policy, http).pollRetained(operator)).resolves.toBe("advanced");
  const snapshot = async () => {
    const items = await db.query(`select disposition, review_message_id, sealed_evidence, recorded_at, expires_at
       from gc_gmail_pilot_items where binding_id=$1 order by message_key`, [bindingId]);
    const checkpoint = await db.query("select history_id,page_token,resume_count from gc_gmail_readonly_accounts where binding_id=$1", [bindingId]);
    return { items: items.rows, checkpoint: checkpoint.rows };
  };
  const text = (value: string | Buffer = "Fictional project line") => {
    const bytes = Buffer.from(value);
    return { id: "candidate", threadId: "new", labelIds: [], payload: {
      mimeType: "text/plain", body: { size: bytes.length, data: bytes.toString("base64url") },
    } };
  };
  const source = {
    kind: "gmail-candidate-text" as const,
    metadata: vi.fn().mockImplementation(async () => metadata("candidate")),
    plainText: vi.fn().mockImplementation(async () => text()),
  };
  const target = { messageId: "candidate", projectId };
  const review = () => reviewGmailCandidateText(db, binding, avery.userId, target, policy, { enabled: true, source });
  return { db, binding, bindingId, policy, source, target, review, text, metadata, secondProjectId, otherTenantProject, snapshot };
}

afterEach(async () => {
  await getPool().query("delete from gc_gmail_retention_health");
});

it("reads only a retained candidate, reclassifies the exact project and returns text without changing storage or checkpoint", async () => {
  const f = await fixture();
  const before = await f.snapshot();
  expect(before.items.map((item) => item.disposition).sort()).toEqual(["ambiguous", "ambiguous", "candidate", "excluded"]);
  await expect(f.review()).resolves.toEqual({ text: "Fictional project line" });
  const request = { orgId: ORG_A, bindingId: f.bindingId, userId: avery.userId, messageId: "candidate" };
  expect(f.source.metadata).toHaveBeenCalledExactlyOnceWith(request);
  expect(f.source.plainText).toHaveBeenCalledExactlyOnceWith({ ...request, threadId: "new", maxDecodedBytes: 4096 }, expect.any(Function));
  expect(await f.snapshot()).toEqual(before);
  const fetch = vi.fn();
  const liveMetadataOnly = googleGmailMetadataTransport(fetch, async () => undefined);
  await expect(liveMetadataOnly(new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages/candidate?format=full"), {
    method: "GET",
  })).rejects.toThrow("outside the metadata boundary");
  expect(fetch).not.toHaveBeenCalled();
});

it("never asks the mock for excluded, ambiguous, expired, unbound, unapproved or foreign-tenant messages", async () => {
  const f = await fixture();
  const run = (binding = f.binding, userId = avery.userId, target = f.target, enabled = true) =>
    reviewGmailCandidateText(f.db, binding, userId, target, f.policy, { enabled, source: f.source });
  await expect(run(f.binding, avery.userId, f.target, false)).rejects.toThrow("disabled");
  for (const messageId of ["excluded", "ambiguous", "reply", "missing"]) {
    await expect(run(f.binding, avery.userId, { ...f.target, messageId })).rejects.toThrow(unavailable);
  }
  await expect(run({ ...f.binding, bindingId: randomUUID() })).rejects.toThrow(unavailable);
  await expect(run({ ...f.binding, orgId: ORG_B }, sam.userId)).rejects.toThrow(unavailable);
  await expect(run({ ...f.binding, email: "wrong@example.invalid" })).rejects.toThrow(unavailable);
  await expect(run({ ...f.binding, subject: "wrong-subject" })).rejects.toThrow(unavailable);
  await expect(run(f.binding, sam.userId)).rejects.toThrow(unavailable);
  await expect(run(f.binding, avery.userId, { ...f.target, projectId: f.otherTenantProject })).rejects.toThrow(unavailable);
  await f.db.query(`update gc_gmail_pilot_items
    set recorded_at = statement_timestamp() - interval '25 hours', expires_at = statement_timestamp() - interval '1 hour'
    where binding_id=$1 and disposition='candidate'`, [f.bindingId]);
  try {
    await expect(f.review()).rejects.toThrow(unavailable);
  } finally {
    await f.db.query("delete from gc_gmail_pilot_items where binding_id=$1 and disposition='candidate'", [f.bindingId]);
  }
  expect(f.source.metadata).not.toHaveBeenCalled();
  expect(f.source.plainText).not.toHaveBeenCalled();
});

it("rejects project drift, replies, newly excluded labels and candidate removal before requesting text", async () => {
  const f = await fixture();
  f.source.metadata.mockResolvedValueOnce(f.metadata("candidate", "new", "SITE-99 Park glass"))
    .mockResolvedValueOnce(f.metadata("wrong"))
    .mockResolvedValueOnce(f.metadata("candidate", "known"))
    .mockResolvedValueOnce(f.metadata("candidate", "new", "Re: SITE-77 Harbor steel"))
    .mockResolvedValueOnce(f.metadata("candidate", "new", "SITE-77 Harbor steel", ["SENT"]))
    .mockImplementationOnce(async () => {
      await f.db.query("delete from gc_gmail_pilot_items where binding_id=$1 and disposition='candidate'", [f.bindingId]);
      return f.metadata("candidate");
    });
  for (let i = 0; i < 6; i++) await expect(f.review()).rejects.toThrow(unavailable);
  expect(f.source.plainText).not.toHaveBeenCalled();
});

it.each([
  ["IN-REPLY-TO", ""],
  ["references", " \t "],
  ["In-Reply-To", "malformed-parent"],
  ["ReFeReNcEs", "malformed-parent"],
])("blocks text when %s is present with value %j", async (name, value) => {
  const f = await fixture();
  const metadata = f.metadata("candidate");
  metadata.headers.push({ name, value });
  f.source.metadata.mockResolvedValueOnce(metadata);
  await expect(f.review()).rejects.toThrow(unavailable);
  expect(f.source.plainText).not.toHaveBeenCalled();
});

it.each([
  { gate: 1, metadataCalls: 0, textCalls: 0 },
  { gate: 2, metadataCalls: 1, textCalls: 0 },
  { gate: 3, metadataCalls: 1, textCalls: 1 },
])("rejects gate $gate when the lease expires during eligibility lookup", async ({ gate, metadataCalls, textCalls }) => {
  const f = await fixture();
  const query = f.db.query.bind(f.db);
  let lookups = 0;
  const wrapped = vi.spyOn(f.db, "query").mockImplementation((async (sql: string, values?: unknown[]) => {
    if (sql.includes("select a.provider_subject") && ++lookups === gate) {
      await query("update gc_gmail_retention_health set healthy_at = clock_timestamp() - interval '89.9 seconds'");
      sql = sql.replace("select a.provider_subject,", "select pg_sleep(0.15) as test_delay, a.provider_subject,");
    }
    return query(sql, values);
  }) as typeof f.db.query);
  try {
    await expect(f.review()).rejects.toThrow(unavailable);
    expect(lookups).toBe(gate);
    expect(f.source.metadata).toHaveBeenCalledTimes(metadataCalls);
    expect(f.source.plainText).toHaveBeenCalledTimes(textCalls);
  } finally {
    wrapped.mockRestore();
  }
});

it("fails closed when a candidate deletion races the final eligibility gate", async () => {
  const f = await fixture();
  const deleting = await f.db.connect();
  const query = f.db.query.bind(f.db);
  let final = false;
  let started = false;
  let committed = false;
  f.source.plainText.mockImplementationOnce(async () => {
    final = true;
    return f.text();
  });
  const wrapped = vi.spyOn(f.db, "query").mockImplementation((async (sql: string, values?: unknown[]) => {
    if (final && sql.includes("select a.provider_subject") && !started) {
      await deleting.query("begin");
      await deleting.query("delete from gc_gmail_pilot_items where binding_id=$1 and disposition='candidate'", [f.bindingId]);
      started = true;
    } else if (started && !committed && sql.includes("gc_gmail_retention_health")) {
      await deleting.query("commit");
      committed = true;
    }
    return query(sql, values);
  }) as typeof f.db.query);
  try {
    await expect(f.review()).rejects.toThrow(unavailable);
    expect(started).toBe(true);
    expect(f.source.plainText).toHaveBeenCalledTimes(1);
  } finally {
    wrapped.mockRestore();
    if (started && !committed) await deleting.query("commit");
    deleting.release();
  }
});

it("drops mismatched, non-plain, attached, malformed, oversized or no-longer-eligible results", async () => {
  const f = await fixture();
  const body = f.text();
  const invalid = [
    { ...body, id: "other" }, { ...body, threadId: "wrong" }, { ...body, labelIds: ["TRASH"] },
    { ...body, payload: { ...body.payload, mimeType: "text/html" } },
    { ...body, payload: { ...body.payload, mimeType: "multipart/mixed", parts: [body.payload] } },
    { ...body, payload: { ...body.payload, body: { ...body.payload.body, attachmentId: "fetch-me" } } },
    { ...body, payload: { ...body.payload, body: { ...body.payload.body, size: 1 } } },
    { ...body, payload: { ...body.payload, body: { ...body.payload.body, data: "YQ==" } } },
    f.text("🦺".repeat(1025)), f.text(Buffer.from([0xff])), f.text("text\0control"),
  ];
  for (const value of invalid) {
    f.source.plainText.mockResolvedValueOnce(value);
    await expect(f.review()).rejects.toThrow(unavailable);
  }
  f.source.plainText.mockImplementationOnce(async () => {
    await f.db.query("delete from gc_gmail_retention_health");
    return body;
  });
  await expect(f.review()).rejects.toThrow(unavailable);
  expect(f.source.plainText).toHaveBeenCalledTimes(invalid.length + 1);
});

it("does not release text if the original retained candidate is removed in flight", async () => {
  const f = await fixture();
  f.source.plainText.mockImplementationOnce(async () => {
    await f.db.query("delete from gc_gmail_pilot_items where binding_id=$1 and disposition='candidate'", [f.bindingId]);
    return f.text();
  });
  await expect(f.review()).rejects.toThrow(unavailable);
  expect(f.source.plainText).toHaveBeenCalledTimes(1);
});
