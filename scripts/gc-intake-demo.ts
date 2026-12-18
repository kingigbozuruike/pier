import type { Actor } from "../src/server/actor";
import { getConfig } from "../src/server/config";
import { closePool, withTx } from "../src/server/db/pool";
import { decideIntake, ingestSyntheticFixture, type SyntheticMailboxFixture } from "../src/server/gc-intake/service";
import { getObjectStore } from "../src/server/storage/object-store";
import { loadLocalEnv } from "./env";
import { pathToFileURL } from "node:url";

export const intakeDemoActor: Actor = {
  orgId: "d9c48387-bdc2-4629-b66d-e0d6222cb505",
  userId: "4674172d-7125-4d8a-a373-1c6ed64ec1ed",
  role: "admin",
  displayName: "Morgan Ellis",
  orgName: "Breakwater GC (synthetic)",
};
const mailbox = "31e8fc00-2baa-4aa0-b049-e29d9f15fb63";
const harbor = "ba9992a9-6bfb-401d-aaac-8a62dc605063";
const annex = "690587cf-9ceb-478e-a049-a7c1c55d9389";
const inboxAddress = "intake@breakwater.example.invalid";
const senderAddress = "design@studio.example.invalid";

function fixture(id: string, subject: string, name: string, reference: string, options: {
  deckReference?: string; thread?: string; prior?: string; week?: number; sender?: string; time?: string;
} = {}): SyntheticMailboxFixture {
  const sender = options.sender ?? senderAddress;
  return {
    source: "synthetic_fixture_v1",
    providerEnvelopeId: `demo-${id}`,
    providerThreadId: options.thread ?? `thread-${id}`,
    priorProviderEnvelopeId: options.prior ?? null,
    senderAddress: sender,
    receivedAt: options.time ?? "2027-01-06T15:00:00Z",
    email: {
      providerSourceId: "original-message", filename: "project-intake.eml",
      bytes: Buffer.from(`From: ${sender}\r\nTo: ${inboxAddress}\r\nSubject: ${subject}\r\n\r\nAttached are the provisional structural steel and metal deck details for ${name}. The drawing specification is not readable in this fictional fixture.\r\n`),
    },
    packageSheet: {
      providerSourceId: "package-sheet", filename: "packages.csv",
      bytes: Buffer.from(`package_code,project_name,job_reference,scope,need_by_week,depends_on\nsteel,${name},${reference},Structural steel framing,${options.week ?? 48},\nmetal_deck,${name},${options.deckReference ?? reference},,TBD,steel\n`),
    },
    drawing: { providerSourceId: "drawing", filename: "steel-drawing.pdf", bytes: Buffer.from([0xff, 0x00, 0x8a]) },
  };
}

export function requireLocalIntakeDemo() {
  const config = getConfig();
  const database = new URL(config.databaseUrl);
  if (config.mode !== "local" || !["localhost", "127.0.0.1"].includes(database.hostname) || database.search) {
    throw new Error("GC intake demo requires PIER_MODE=local and a disposable loopback database URL without options");
  }
}

export async function seedIntakeDemo(prefix = "review") {
  requireLocalIntakeDemo();
  if (!/^[a-z0-9-]{1,30}$/.test(prefix)) throw new Error("Invalid fixture prefix");
  const actor = intakeDemoActor;
  await withTx(async (tx) => {
    await tx.query(`insert into orgs (id, name) values ($1, $2) on conflict (id) do nothing`, [actor.orgId, actor.orgName]);
    await tx.query(
      `insert into users (id, email, display_name, is_synthetic) values ($1, 'morgan@breakwater.example.invalid', $2, true)
       on conflict (id) do nothing`, [actor.userId, actor.displayName],
    );
    await tx.query(`insert into memberships (org_id, user_id, role) values ($1, $2, 'admin') on conflict do nothing`, [actor.orgId, actor.userId]);
    await tx.query(
      `insert into sourcing_mailboxes (id, org_id, provider, address, display_name, enabled, created_by)
       values ($1, $2, 'synthetic', $3, 'GC demo inbox', true, $4) on conflict (id) do nothing`,
      [mailbox, actor.orgId, inboxAddress, actor.userId],
    );
    await tx.query(
      `insert into projects (id, org_id, name, job_reference, created_by)
       values ($1, $3, 'Harbor Market Hall', 'BW-210', $4), ($2, $3, 'Juniper Library Annex', 'BW-220', $4)
       on conflict (id) do nothing`, [harbor, annex, actor.orgId, actor.userId],
    );
  });

  const ingest = (input: SyntheticMailboxFixture) => ingestSyntheticFixture(getObjectStore(), actor, mailbox, input).then((item) => item.review);
  const thread = `thread-${prefix}-harbor`;
  const base = fixture(`${prefix}-harbor-original`, "Harbor Market Hall · original package sheet", "Harbor Market Hall", "BW-210", {
    thread, time: "2027-01-04T10:00:00Z",
  });
  const original = await ingest(base);
  if (!original.decision) await decideIntake(actor, original.id, {
    kind: "link", projectId: harbor, reason: "Synthetic baseline: project name and job reference match.", proposalSha256: original.proposalSha256,
  });
  const pending = await ingest(fixture(`${prefix}-harbor-update`, "Harbor Market Hall · revised package sheet", "Harbor Market Hall", "BW-210", {
    thread, prior: base.providerEnvelopeId, week: 50, time: "2027-01-06T15:20:00Z",
  }));
  const unmatched = await ingest(fixture(`${prefix}-unmatched`, "Cypress Pavilion · revision without predecessor", "Cypress Pavilion", "BW-330", {
    prior: `demo-${prefix}-missing`, time: "2027-01-07T12:00:00Z",
  }));
  const ambiguous = await ingest(fixture(`${prefix}-ambiguous`, "Juniper Library Annex · conflicting job references", "Juniper Library Annex", "BW-220", {
    deckReference: "BW-210", time: "2027-01-07T14:00:00Z",
  }));
  const proposed = await ingest(fixture(`${prefix}-new`, "Waterline Arts Center · bid invitation", "Waterline Arts Center", "BW-410"));
  const link = await ingest(fixture(`${prefix}-link`, "Juniper Library Annex · bid documents", "Juniper Library Annex", "BW-220", {
    time: "2027-01-05T10:00:00Z",
  }));
  const earlier = fixture(`${prefix}-locked-base`, "Canal House · original package sheet", "Canal House", "BW-510", {
    time: "2027-01-06T13:00:00Z",
  });
  await ingest(earlier);
  const locked = await ingest(fixture(`${prefix}-locked-update`, "Canal House · revised package sheet", "Canal House", "BW-510", {
    thread: earlier.providerThreadId, prior: earlier.providerEnvelopeId, time: "2027-01-06T14:00:00Z", week: 52,
  }));
  return { original: original.id, pending: pending.id, unmatched: unmatched.id, ambiguous: ambiguous.id,
    proposed: proposed.id, link: link.id, locked: locked.id };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadLocalEnv();
  try {
    await seedIntakeDemo();
    console.log(`Seeded fictional GC intake in ${intakeDemoActor.orgName}. Choose ${intakeDemoActor.displayName} and open Intake review.`);
  } finally {
    await closePool();
  }
}
