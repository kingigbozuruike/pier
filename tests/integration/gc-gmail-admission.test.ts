import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { admitGmailBatch, purgeExpiredGmailAdmissionMarkers, type GmailMetadata } from "../../src/server/gc-intake/gmail-admission";
import { getPool } from "../../src/server/db/pool";
import { ORG_A, ORG_B, PROJECT_A, PROJECT_B } from "./helpers";

const trade = "trade@example.invalid";
const estimator = "estimator@example.invalid";
const mailbox = "pier@example.invalid";
const policy = {
  mailboxAddress: mailbox,
  knownThreads: [{ projectId: PROJECT_A, threadId: "known", sender: trade, referenceIds: ["<approved@example.invalid>"] }],
  projects: [
    { projectId: PROJECT_A, jobIds: ["GC-123"], expectedSenders: [trade], subjectPhrases: ["Harbor steel", "GC-123"] },
    { projectId: PROJECT_B, jobIds: ["GC-456"], expectedSenders: [estimator] },
  ],
  excludedLabels: ["SPAM"],
};
const opts = { retentionMinutes: 30, allowCandidateExcerpts: true };

const header = (subject: string, overrides: Partial<GmailMetadata> = {}): GmailMetadata => ({
  from: trade, authenticatedSender: trade, to: [mailbox], subject, ...overrides,
});

const fixture = (headers: Record<string, GmailMetadata>) => ({
  getHeaders: vi.fn(async (id: string) => {
    const found = headers[id];
    if (!found) throw new Error("Unexpected metadata request");
    return found;
  }),
  getCandidateExcerpt: vi.fn<(id: string, maxBytes: number) => Promise<Buffer>>(async () => Buffer.from("Fixture excerpt")),
  getBody: vi.fn(() => { throw new Error("Unexpected full body fetch"); }),
  getAttachments: vi.fn(() => { throw new Error("Unexpected attachment fetch"); }),
  interpretWithModel: vi.fn(() => { throw new Error("Unexpected model call"); }),
});

describe("offline Gmail admission", () => {
  it("continues exact unlabeled replies and does not fall back to discovery for spoofed, mismatched or conflicting threads", async () => {
    const direct = { inReplyTo: "<approved@example.invalid>" };
    const headers = {
      good: header("See attached", direct),
      spoof: header("GC-123 Harbor steel", { ...direct, authenticatedSender: "spoof@example.invalid" }),
      mismatch: header("GC-123 Harbor steel", { ...direct, from: estimator, authenticatedSender: estimator }),
      wrongTo: header("GC-123", { ...direct, to: [mailbox, estimator] }),
      conflict: header("GC-123", { ...direct, references: ["<other@example.invalid>"] }),
      wrongThread: header("GC-123", direct),
    };
    const fixtures = fixture(headers);
    const results = await admitGmailBatch(getPool(), { orgId: ORG_A, bindingId: randomUUID() }, fixtures,
      Object.keys(headers)
        .map((messageId) => ({ messageId, threadId: messageId === "wrongThread" ? "other" : "known" })), policy, opts);
    expect(results.map(({ decision }) => decision.reason)).toEqual([
      "known_reply", "unverified_sender", "participant_mismatch", "participant_mismatch", "reference_mismatch", "reference_mismatch",
    ]);
    expect(results[0]?.decision).toEqual({ tier: "known", reason: "known_reply", projectId: PROJECT_A });
    expect(fixtures.getCandidateExcerpt).not.toHaveBeenCalled();
  });

  it("treats the base mailbox as the plus-addressed directory contact whose thread it answers", async () => {
    const aliased = { ...policy, knownThreads: [{ projectId: PROJECT_A, threadId: "known",
      sender: "kingparamount101+steel-a@gmail.com", referenceIds: ["<approved@example.invalid>"] }] };
    const base = "kingparamount101@gmail.com";
    const headers = {
      baseSender: header("See attached", { inReplyTo: "<approved@example.invalid>", from: base, authenticatedSender: base }),
      otherTag: header("See attached", { inReplyTo: "<approved@example.invalid>", from: "kingparamount101+steel-b@gmail.com",
        authenticatedSender: "kingparamount101+steel-b@gmail.com" }),
      otherDomain: header("See attached", { inReplyTo: "<approved@example.invalid>", from: "king@example.invalid",
        authenticatedSender: "king@example.invalid" }),
    };
    const results = await admitGmailBatch(getPool(), { orgId: ORG_A, bindingId: randomUUID() }, fixture(headers),
      Object.keys(headers).map((messageId) => ({ messageId, threadId: "known" })), aliased, opts);
    expect(results.map(({ decision }) => decision.reason)).toEqual(["known_reply", "participant_mismatch", "participant_mismatch"]);
  });

  it("uses independent project signals, bounds candidate excerpts and persists only expiring disposition markers", async () => {
    const headers = {
      first: header("GC-123 initial request"),
      phrase: header("GC-123 Harbor steel", { from: estimator, authenticatedSender: estimator }),
      third: header("GC-123 further detail"),
      fourth: header("GC-123 after budget"),
      multiple: header("GC-123 and GC-456"),
      vague: header("Re: update"),
      attachmentOnly: header(""),
      misleading: header("GC-1234 package"),
      unrelated: header("Private lunch from the same sender"),
      domain: header("GC-123 estimates", { from: "other@example.invalid", authenticatedSender: "other@example.invalid" }),
      insufficient: header("GC-456 estimates"),
      unknownCandidate: header("GC-123 Harbor steel", { from: "unknown@example.invalid", authenticatedSender: undefined }),
    };
    const fixtures = fixture(headers);
    const db = getPool();
    const binding = { orgId: ORG_A, bindingId: randomUUID() };
    const listings = [
      ...Object.keys(headers).map((messageId) => ({ messageId, threadId: `thread_${messageId}` })),
      { messageId: "blocked", threadId: "thread_blocked", labelIds: ["SPAM"] },
    ];
    const result = await admitGmailBatch(db, binding, fixtures, listings, policy, opts);
    expect(result.map(({ decision }) => decision.reason)).toEqual([
      "project_candidate", "project_candidate", "project_candidate", "project_candidate", "multiple_projects",
      "insufficient_signals", "insufficient_signals", "unrelated", "unrelated", "insufficient_signals",
      "insufficient_signals", "project_candidate", "excluded_label",
    ]);
    expect(result[0]?.decision).toEqual({ tier: "candidate", reason: "project_candidate", suggestedProjectId: PROJECT_A });
    expect(fixtures.getCandidateExcerpt.mock.calls).toEqual([["first", 4096], ["phrase", 4096], ["third", 4096]]);
    expect(fixtures.getHeaders).not.toHaveBeenCalledWith("blocked");
    expect(fixtures.getBody).not.toHaveBeenCalled();
    expect(fixtures.getAttachments).not.toHaveBeenCalled();
    expect(fixtures.interpretWithModel).not.toHaveBeenCalled();
    const { rows } = await db.query(
      `select * from gc_gmail_admission_markers where org_id = $1 and binding_id = $2`, [binding.orgId, binding.bindingId],
    );
    expect(rows).toHaveLength(listings.length);
    expect(rows.filter((row) => ["unrelated", "excluded_label"].includes(row.reason))
      .every((row) => row.review_message_id === null && /^[0-9a-f]{64}$/.test(row.message_key))).toBe(true);
    expect(rows.some((row) => row.review_message_id === "multiple")).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/Private lunch|example\.invalid|Fixture excerpt|thread_/);
  });

  it("claims candidate content once across concurrent passes and restart, scopes dedup and purges only expired markers", async () => {
    const id = "same";
    const binding = { orgId: ORG_A, bindingId: randomUUID() };
    const db = getPool();
    const items = [{ messageId: id, threadId: "new" }];
    const first = fixture({ same: header("GC-123 estimate") });
    const next = fixture({ same: header("GC-123 estimate") });
    const execute = (source: typeof first) => admitGmailBatch(db, binding, source, items, policy, opts);
    const racing = await Promise.all([execute(first), execute(next)]);
    expect(racing.flat()).toHaveLength(1);
    expect(first.getCandidateExcerpt.mock.calls.length + next.getCandidateExcerpt.mock.calls.length).toBe(1);
    const restart = fixture({});
    expect(await execute(restart)).toEqual([]);
    expect(restart.getHeaders).not.toHaveBeenCalled();
    const otherScope = { ...binding, orgId: ORG_B };
    const readOnly = await admitGmailBatch(db, otherScope, next, items, policy, { retentionMinutes: 30 });
    expect(readOnly).toHaveLength(1);
    expect(readOnly[0]?.excerpt).toBeUndefined();
    await db.query(`update gc_gmail_admission_markers set expires_at = now()
      where org_id = $1 and binding_id = $2`, [binding.orgId, binding.bindingId]);
    await purgeExpiredGmailAdmissionMarkers(db, binding);
    const { rows } = await db.query("select org_id from gc_gmail_admission_markers where binding_id = $1", [binding.bindingId]);
    expect(rows).toEqual([{ org_id: ORG_B }]);
  });

  it("discards oversized candidate excerpts and refuses an oversized listing batch before calls", async () => {
    const db = getPool();
    const binding = { orgId: ORG_A, bindingId: randomUUID() };
    const fixtures = fixture({ good: header("GC-123 estimate") });
    fixtures.getCandidateExcerpt.mockResolvedValueOnce(Buffer.alloc(4097));
    const item = { messageId: "good", threadId: "new" };
    await expect(admitGmailBatch(db, binding, fixtures, Array(51).fill(item), policy, opts)).rejects.toThrow("limit");
    expect(fixtures.getHeaders).not.toHaveBeenCalled();
    const [result] = await admitGmailBatch(db, binding, fixtures, [item], policy, opts);
    expect(result?.excerptUnavailable).toBe(true);
    expect(result?.excerpt).toBeUndefined();
  });

  it("fails closed on a metadata error without leaking its upstream diagnostic or claiming the message", async () => {
    const db = getPool();
    const binding = { orgId: ORG_A, bindingId: randomUUID() };
    const fixtures = fixture({ first: header("GC-123 estimate"), second: header("GC-123 follow-up") });
    fixtures.getHeaders.mockImplementationOnce(async () => header("GC-123 estimate"))
      .mockRejectedValueOnce(new Error("Private original subject"));
    const items = ["first", "second"].map((messageId) => ({ messageId, threadId: `new_${messageId}` }));
    await expect(admitGmailBatch(db, binding, fixtures, items, policy, opts))
      .rejects.toThrow(/^Gmail admission metadata unavailable$/);
    expect(fixtures.getCandidateExcerpt).not.toHaveBeenCalled();
    const { rows } = await db.query("select 1 from gc_gmail_admission_markers where org_id = $1 and binding_id = $2",
      [binding.orgId, binding.bindingId]);
    expect(rows).toHaveLength(0);
    expect((await admitGmailBatch(db, binding, fixtures, items, policy, opts)).map(({ messageId }) => messageId))
      .toEqual(["first", "second"]);
  });
});
