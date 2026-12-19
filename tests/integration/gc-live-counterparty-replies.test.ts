import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { getPool } from "../../src/server/db/pool";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { recordLiveReply, reviewLiveRegister } from "../../src/server/gc-intake/gmail-live-test";
import { gmailPilotMessageKey } from "../../src/server/mail/gmail-pilot-store";
import { canonicalHash } from "../../src/server/sourcing/canonical";
import { parseTradeDirectory } from "../../src/server/gc-intake/trade-directory";
import { createLiveWorkspaceAdapter } from "../../src/server/gc-intake/workspace-live";
import { loadGcWorkspace } from "../../src/server/gc-intake/workspace-read-model";
import { avery, ORG_A } from "./helpers";

/**
 * Gmail cannot send from a `+` alias unless the operator has verified that alias for Send mail as, so
 * the two approved steel firms answer from the one base mailbox. Each reply must still attribute to
 * the contact whose inquiry thread it answers, and only then may the two offers be compared.
 */

const mailbox = "kingparamount101@gmail.com";
const directory = parseTradeDirectory([
  { id: "steel-a", trade: "Structural steel - mill and fabrication", company: "Kestrel Iron Works LLC",
    address: "kingparamount101+steel-a@gmail.com", packages: ["steel"], status: "approved",
    contactName: "Dale Brannigan", relationship: "Preferred, 6 jobs since 2021" },
  { id: "steel-b", trade: "Structural steel - fabrication and erection", company: "Ridgeline Steel Fabricators",
    address: "kingparamount101+steel-b@gmail.com", packages: ["steel"], status: "approved",
    contactName: "Priya Raman", relationship: "Approved alternate, 2 jobs since 2024" },
]);
const sha = (text: string) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
const operator = { userId: avery.userId, sessionId: "counterparty-replies" };

const replyText = (amount: string, lead: number) => [
  "Lead weeks: " + lead,
  "Lead basis: from subcontract signature",
  "Certainty: estimate",
  "Exclusions: none",
  `Price: ${amount} USD per tonne`,
  "Dale",
].join("\n");

/** The facts the stubbed reader returns for one reply body; the amount is read from the text. */
const facts = (text: string) => {
  const amount = /Price: (\d+\.\d{2}) USD per tonne/.exec(text)?.[1] ?? "";
  const lead = Number(/Lead weeks: (\d+)/.exec(text)![1]);
  // The interpreter returns a cited authored value as unresolved; the review step makes it provisional.
  const fact = (field: string, value: string | number, line: number) => ({
    field, state: "unresolved" as const, value, citations: [{ line }],
    evidence: [{ value, quote: text.split("\n")[line - 1]!, source: { artifactId: "gmail:reply", providerSourceId: field,
      location: `Body line ${line}` } }] });
  return [fact("lead_weeks", lead, 1), fact("lead_basis", "from subcontract signature", 2),
    fact("certainty", "estimate", 3), fact("exclusions", "none", 4), fact("unit_price", amount, 5),
    fact("price_currency", "USD", 5), fact("price_basis", "per tonne", 5)];
};

vi.mock("../../src/server/gc-intake/model-interpretation", async (original) => ({
  ...await original<typeof import("../../src/server/gc-intake/model-interpretation")>(),
  interpretGmailText: async (_actor: unknown, _mode: string, input: { text: string }) =>
    ({ facts: facts(input.text) }),
}));

const reply = (messageId: string, threadId: string, to: string, rfc: string, from: string, text: string) => ({
  messageId, threadId,
  meta: { messageId, threadId, labelIds: ["INBOX"], headers: [{ name: "From", value: from }, { name: "To", value: to },
    { name: "Subject", value: "Re: Pier test inquiry SUM-104 steel" }, { name: "In-Reply-To", value: rfc },
    { name: "References", value: rfc }, { name: "Message-ID", value: `<${messageId}@counterpart.example>` }] },
  text,
});

afterEach(async () => {
  await getPool().query("delete from gc_gmail_retention_health");
});

it("attributes each steel reply to the contact whose thread it answers, then compares the two", async () => {
  const db = getPool();
  const binding = { orgId: ORG_A, bindingId: randomUUID(), email: mailbox };
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Summit Office Development',$3)",
    [projectId, ORG_A, avery.userId]);
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`, [ORG_A, binding.bindingId, avery.userId, mailbox, "x".repeat(64)]);
  await db.query("insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())",
    [randomUUID()]);
  const expiry = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const inquiry = async (contact: (typeof directory)[number], threadId: string, rfcMessageId: string) => {
    const id = randomUUID();
    const envelope = { purpose: "pier_gmail_test_inquiry", from: mailbox, to: contact.address,
      subject: "Pier test inquiry SUM-104 steel: lead time and indicative price", bodyText: "Fictional test inquiry only.",
      returnBy: "2027-01-10", rfcMessageId, projectId, package: { code: "steel", scope: "Structural steel framing", needByWeek: 48 },
      counterparty: { id: contact.id, trade: contact.trade, company: contact.company, address: contact.address },
      source: { messageId: `msg-${contact.id}`, proposalSha256: "a".repeat(64) } };
    await db.query(
      `insert into gc_gmail_test_inquiries
         (id,org_id,binding_id,project_id,source_message_key,package_code,contact_id,proposal,envelope,envelope_sha256,status,
          created_at,expires_at,provider_message_id,provider_thread_id,rfc_message_id,approved_by,approved_at)
       values ($1,$2,$3,$4,$5,'steel',$6,$7,$8,$9,'provider_accepted',clock_timestamp(),$10,$11,$12,$13,$14,clock_timestamp())`,
      [id, ORG_A, binding.bindingId, projectId, canonicalHash(`msg-${contact.id}`), contact.id,
        { messageId: `msg-${contact.id}`, proposal: { facts: [] } }, envelope, canonicalHash(envelope), expiry,
        `message-${contact.id}`, threadId, rfcMessageId, avery.userId]);
    return id;
  };
  const retain = async (messageId: string) => {
    await getPool().query(
      `insert into gc_gmail_pilot_items (org_id,binding_id,message_key,disposition,review_message_id,recorded_at,expires_at)
       values ($1,$2,$3,'candidate',$4,now(),now() + interval '24 hours')`,
      [ORG_A, binding.bindingId, gmailPilotMessageKey(messageId), messageId]);
  };
  const steelA = await inquiry(directory[0]!, "t-steel-a", "<pier-a@pier.local>");
  const steelB = await inquiry(directory[1]!, "t-steel-b", "<pier-b@pier.local>");

  const replies = [
    reply("reply-a", "t-steel-a", mailbox, "<pier-a@pier.local>", mailbox, replyText("1240.50", 34)),
    reply("reply-b", "t-steel-b", mailbox, "<pier-b@pier.local>", mailbox, replyText("1180.00", 30)),
    // A stranger on steel-a's thread, and steel-b's own tag on steel-a's thread, are both refused.
    reply("stranger", "t-steel-a", mailbox, "<pier-a@pier.local>", "someone@elsewhere.example", replyText("900.00", 20)),
    reply("wrong-tag", "t-steel-a", mailbox, "<pier-a@pier.local>", "kingparamount101+steel-b@gmail.com", replyText("900.00", 20)),
  ];
  const byId = new Map(replies.map((item) => [item.messageId, item]));
  const pilot = { liveTest: async <T>(run: (connector: unknown) => Promise<T>) => run({
    inspectTestMessage: async (_operator: unknown, messageId: string) => {
      const item = byId.get(messageId);
      if (!item) throw new Error("Gmail test message unavailable");
      return item.meta;
    },
    readTestText: async (_operator: unknown, selected: { messageId: string }) => {
      await getPool().query("select 1"); // the retention lease stays the real one
      return byId.get(selected.messageId)!.text;
    },
  }) };
  const ctx = { db, pilot, operator, binding, actor: avery, directory, ready: async () => undefined,
    policy: { mailboxAddress: mailbox, knownThreads: [], projects: [{ projectId, jobIds: ["SUM-104"],
      expectedSenders: [], subjectPhrases: ["Summit Office"] }] } } as unknown as LiveContext;
  const options = { enabled: true as const, provider: {} as never };
  const attest = (messageId: string, text: string) =>
    ({ counterpartSentMessageId: `<${messageId}@counterpart.example>`, bodySha256: sha(text) });
  for (const messageId of ["reply-a", "reply-b", "stranger", "wrong-tag"]) await retain(messageId);

  await expect(recordLiveReply(ctx, steelA, "reply-b", attest("reply-b", byId.get("reply-b")!.text), options))
    .rejects.toThrow("Reply quarantined: thread_mismatch");
  await expect(recordLiveReply(ctx, steelA, "stranger", attest("stranger", byId.get("stranger")!.text), options))
    .rejects.toThrow("Reply quarantined: sender_mismatch");
  await expect(recordLiveReply(ctx, steelA, "wrong-tag", attest("wrong-tag", byId.get("wrong-tag")!.text), options))
    .rejects.toThrow("Reply quarantined: sender_mismatch");

  // The plain base mailbox answering its own thread is the contact, not a stranger.
  const first = await recordLiveReply(ctx, steelA, "reply-a", attest("reply-a", byId.get("reply-a")!.text), options);
  expect(first.register).toMatchObject({ from: mailbox, counterparty: { id: "steel-a" } });
  const second = await recordLiveReply(ctx, steelB, "reply-b", attest("reply-b", byId.get("reply-b")!.text), options);
  expect(second.register).toMatchObject({ from: mailbox, counterparty: { id: "steel-b" } });

  await reviewLiveRegister(ctx, steelA, first.sha256);
  await reviewLiveRegister(ctx, steelB, second.sha256);
  // A second reply on one inquiry is refused, so the reply slot cannot be spent twice.
  await expect(recordLiveReply(ctx, steelA, "reply-a", attest("reply-a", byId.get("reply-a")!.text), options))
    .rejects.toThrow("not awaiting a correlated reply");

  const workspace = await loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
  const pkg = workspace.packages.find((item) => item.id === steelA)!;
  expect(pkg.comparison).toMatchObject({ state: "comparable", currency: "USD", basis: "per tonne", spread: "60.50" });
  if (pkg.comparison?.state !== "comparable") throw new Error("expected a comparable set");
  expect(pkg.comparison.offers.map((offer) => offer.counterparty.id)).toEqual(["steel-b", "steel-a"]);
  expect(pkg.comparison.offers.map((offer) => offer.counterparty.company))
    .toEqual(["Ridgeline Steel Fabricators", "Kestrel Iron Works LLC"]);
  expect(pkg.comparison.lowest.amount).toBe("1180.00");
});
