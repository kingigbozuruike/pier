/** Explicit local-only fixture worker. Invented replies, never a live transport. */
import assert from "node:assert/strict";
import Decimal from "decimal.js";
import type { Actor } from "../src/server/actor";
import { getConfig } from "../src/server/config";
import { closePool, getPool } from "../src/server/db/pool";
import { SyntheticMailAdapter } from "../src/server/mail/synthetic";
import { configureSourcingMailbox } from "../src/server/sourcing/approval";
import { importSupplierDirectory } from "../src/server/sourcing/directory";
import { preparePendingBatches } from "../src/server/sourcing/prepare-pending";
import { runSourcingWorkerCycle } from "../src/server/sourcing/worker";
import { getObjectStore } from "../src/server/storage/object-store";
import { loadLocalEnv } from "./env";

loadLocalEnv();
assert.equal(getConfig().mode, "local");
const db = getPool();
const { rows: [actor] } = await db.query<Actor>(
  `select u.id as "userId", u.display_name as "displayName", m.org_id as "orgId", m.role, o.name as "orgName"
   from users u join memberships m on m.user_id = u.id join orgs o on o.id = m.org_id
   where u.is_synthetic and u.email = 'avery@northbank.example'`,
);
assert.ok(actor, "Run db:reset to load the synthetic workspace first");
const DEMO_LOTS = [
  { code: "demo.wire", name: "Building wire (synthetic)", term: "demo copper conductor", vendors: ["Cedar", "Maple"] },
  { code: "demo.lighting", name: "Lighting (synthetic)", term: "demo panel luminaire", vendors: ["Aspen", "Willow"] },
  { code: "demo.devices", name: "Wiring devices (synthetic)", term: "demo outlet device", vendors: ["Hazel", "Rowan"] },
];
/** The first vendor in each lot quotes 10 per unit, the second 12. */
const LOWER_PRICED = new Set(DEMO_LOTS.map((lot) => lot.vendors[0]!.toLowerCase()));
await importSupplierDirectory(actor, {
  categories: DEMO_LOTS.map(({ code, name, term }) => ({ code, name, terms: [term] })),
  suppliers: DEMO_LOTS.flatMap((lot) => lot.vendors.map((name) => ({
    name: `${name} Electrical (synthetic)`, contacts: [{ name: `${name} RFQ desk`, email: `rfq@${name.toLowerCase()}-demo.example`, rfqDefault: true }],
    capabilities: [{ category: lot.code }], servicePostalPrefixes: ["787"],
  }))),
});
const { rows: [existing] } = await db.query("select id from sourcing_mailboxes where org_id = $1 and address = 'buyer@sourcing-demo.example'", [actor.orgId]);
const mailbox = await configureSourcingMailbox(actor, { id: existing?.id, address: "buyer@sourcing-demo.example", displayName: "Synthetic sourcing demo", enabled: true });
const adapter = new SyntheticMailAdapter();
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { stopping = true; });
console.log("Synthetic sourcing demo worker ready. Invented replies only; no supplier contact.");
while (!stopping) {
  try {
    await runSourcingWorkerCycle({ store: getObjectStore(), adapter });
    await preparePendingBatches({ orgId: actor.orgId, mailboxId: mailbox.id });
    const { rows: sent } = await db.query<{
      id: string; rfq_reference: string; provider_thread_id: string; provider_message_id: string; recipient_email: string;
      subject: string; accepted_at: Date; need_by: string; currency: string; lines: { quantity: string; unit: string }[];
    }>(
      `select o.*, v.need_by::text, v.currency,
        (select json_agg(json_build_object('quantity', l.quantity::text, 'unit', l.unit) order by l.position)
         from rfq_lines l where l.org_id = o.org_id and l.rfq_revision_id = o.rfq_revision_id) as lines
       from outbound_messages o join sourcing_runs r on r.org_id = o.org_id and r.id = o.run_id
       join package_revisions v on v.org_id = r.org_id and v.id = r.package_revision_id
       join sourcing_rfq_tracking t on t.org_id = o.org_id and t.run_id = o.run_id and t.rfq_id = o.rfq_id
       where o.org_id = $1 and o.mailbox_id = $2 and o.provider = 'synthetic' and o.status = 'provider_accepted'
         and o.accepted_at < now() - interval '6 seconds' and t.reply_count = 0 order by o.recipient_email`, [actor.orgId, mailbox.id],
    );
    for (const message of sent) {
      if (!message.recipient_email.endsWith("-demo.example")) continue;
      const price = LOWER_PRICED.has(message.recipient_email.slice("rfq@".length).split("-demo.")[0]!) ? "10" : "12";
      const total = message.lines.reduce((sum, l) => sum.plus(new Decimal(l.quantity).times(price)), new Decimal(1));
      const bodyText = ["PIER QUOTE 1", `RFQ: ${message.rfq_reference}`, `Currency: ${message.currency}`, "Scope: as requested; no substitutions", "Delivery: as requested",
        ...message.lines.map((l, i) => `Line: ${i + 1} | ${l.quantity} | ${l.unit} | ${price}`), "Freight: 1", "Tax basis: exclusive", "Tax: none", "Fees: none", "Discount: none",
        `Total: ${total.toFixed(2)}`, `Valid until: ${message.need_by}`, `Delivery by: ${message.need_by}`, "Lead time: 1 days after_order"].join("\n");
      adapter.pushInbound(mailbox, { providerMessageId: `demo-reply-${message.id}`, providerThreadId: message.provider_thread_id, inReplyTo: message.provider_message_id,
        senderEmail: message.recipient_email, recipientEmail: mailbox.address, subject: `Re: ${message.subject}`, receivedAt: message.accepted_at, bodyText });
    }
  } catch (error) { console.error(error); }
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
await closePool();
