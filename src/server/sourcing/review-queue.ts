/**
 * Read model for the contractor Review Queue and Search Workbench. Reads only: it never prepares,
 * edits or approves a batch. Supplier facts come from the run's pinned planning input, so evidence
 * shows the directory as planned, including detail the planner output keeps only for eligible suppliers.
 */
import type { Actor } from "../actor";
import { getPool } from "../db/pool";
import { chooseContact, type CandidatePlan, type PlanningInput } from "./planner";
import { getSourcingRun, type RunView } from "./service";

type RunException = RunView["exceptions"][number];
export type QueueException = Omit<RunException, "lotId"> & { lotNo: number | null };
export type LotState = "blocked" | "review" | "ready";

export interface PlannedSupplier {
  supplierId: string;
  name: string;
  categoryIds: string[];
  servicePostalPrefixes: string[];
  preferences: { categoryId: string | null; preference: "preferred" | "do_not_use"; reason: string }[];
  /** The contact an RFQ would use under the planning rules, or null when none qualifies. */
  rfqContact: { id: string; name: string; email: string } | null;
}

export interface QueueCandidate extends CandidatePlan {
  servicePostalPrefixes: string[];
  preference: { preference: "preferred" | "do_not_use"; reason: string } | null;
  /** `contact` for eligible suppliers; for excluded ones, the contact planning would have chosen. */
  plannedContact: { id: string; name: string; email: string } | null;
}

export interface QueueLot {
  lotNo: number;
  lotId: string | null;
  categoryId: string;
  categoryCode: string;
  categoryName: string;
  coverage: "ready" | "thin" | "no_eligible_supplier";
  eligibleCount: number;
  invitedCount: number;
  state: LotState;
  lines: (RunView["lines"][number] & { matchedTerms: string[] })[];
  exceptions: QueueException[];
  candidates: QueueCandidate[];
}

export interface QueueBatchItem {
  supplierId: string;
  supplierName: string;
  contactName: string;
  contactEmail: string;
  rfqReference: string;
  subject: string;
  bodyText: string;
  lineCount: number;
  lotNos: number[];
}

export interface QueueBatch {
  id: string;
  version: number;
  sha256: string;
  status: string;
  mailbox: { id: string; provider: string; address: string; displayName: string };
  items: QueueBatchItem[];
}

export interface SourcingReview {
  run: RunView;
  lots: QueueLot[];
  /** Exceptions not tied to a lot, such as unrecognised or incomplete takeoff rows. */
  scopeExceptions: QueueException[];
  /** Thin-coverage warnings the approver must accept with the batch; empty adds no step. */
  coverageWarnings: { id: string; lotNo: number; message: string }[];
  initialLotNo: number | null;
  batch: QueueBatch | null;
  directory: { plannedAt: Date | null; suppliers: PlannedSupplier[] };
}

const rfqContactOf = (contacts: PlanningInput["suppliers"][number]["contacts"]) => {
  const chosen = chooseContact(contacts);
  if (!("contact" in chosen)) return null;
  const { id, name, email } = chosen.contact;
  return { id, name, email };
};

const preferenceFor = (s: PlanningInput["suppliers"][number], categoryId: string) => {
  const p = s.preferences.find((x) => x.preference === "do_not_use" && x.categoryId === categoryId)
    ?? s.preferences.find((x) => x.preference === "do_not_use" && x.categoryId === null)
    ?? s.preferences.find((x) => x.categoryId === categoryId)
    ?? s.preferences.find((x) => x.categoryId === null);
  return p ? { preference: p.preference, reason: p.reason } : null;
};

export function lotState(exceptions: { severity: string }[]): LotState {
  if (exceptions.some((e) => e.severity === "blocking")) return "blocked";
  if (exceptions.length) return "review";
  return "ready";
}

/** First lot with a blocking exception, else the first with a warning, else lot 1. */
export function initialLot(lots: { lotNo: number; state: LotState }[]): number | null {
  return (lots.find((l) => l.state === "blocked") ?? lots.find((l) => l.state === "review") ?? lots[0])?.lotNo ?? null;
}

export async function getSourcingReview(actor: Actor, runId: string): Promise<SourcingReview> {
  const run = await getSourcingRun(actor, runId);
  const db = getPool();
  const [inputRows, lotRows, batchRows] = await Promise.all([
    db.query<{ input: PlanningInput | null }>("select input from sourcing_runs where org_id = $1 and id = $2", [actor.orgId, runId]),
    db.query<{ id: string; lot_no: number }>("select id, lot_no from sourcing_lots where org_id = $1 and run_id = $2", [actor.orgId, runId]),
    db.query<{
      id: string; batch_version: number; batch_sha256: string; status: string; mailbox_id: string;
      mailbox_snapshot: { id: string; provider: string; address: string; displayName: string };
      items: { supplier_id: string; supplier_name: string; contact_name: string; contact_email: string; rfq_reference: string;
        subject: string; body_text: string; line_count: number; lot_nos: number[] }[];
    }>(
      `select b.id, b.batch_version, b.batch_sha256, b.status, b.mailbox_id, b.mailbox_snapshot,
         coalesce((select json_agg(json_build_object('supplier_id', i.supplier_id, 'supplier_name', s.name,
           'contact_name', i.contact_name, 'contact_email', i.contact_email, 'rfq_reference', i.rfq_reference,
           'subject', i.subject, 'body_text', i.body_text, 'line_count', cardinality(i.takeoff_line_ids),
           'lot_nos', (select coalesce(array_agg(l.lot_no order by l.lot_no), '{}') from sourcing_lots l
                        where l.org_id = i.org_id and l.id = any(i.lot_ids))) order by s.name, i.supplier_id)
           from sourcing_batch_items i join suppliers s on s.org_id = i.org_id and s.id = i.supplier_id
          where i.org_id = b.org_id and i.approval_id = b.id), '[]') as items
         from sourcing_batch_approvals b where b.org_id = $1 and b.run_id = $2 and b.status <> 'invalidated'
        order by b.batch_version desc limit 1`,
      [actor.orgId, runId],
    ),
  ]);
  const input = inputRows.rows[0]?.input ?? null;
  const lotNoById = new Map(lotRows.rows.map((l) => [l.id, l.lot_no]));
  const lotIdByNo = new Map(lotRows.rows.map((l) => [l.lot_no, l.id]));
  const suppliers = new Map((input?.suppliers ?? []).map((s) => [s.id, s]));
  const lineById = new Map(run.lines.map((l) => [l.id, l]));
  const active: QueueException[] = run.exceptions
    .filter((e) => !e.resolution)
    .map(({ lotId, ...e }) => ({ ...e, lotNo: lotId ? lotNoById.get(lotId) ?? null : null }));

  const lots: QueueLot[] = (run.plan?.lots ?? []).map((lot) => {
    const exceptions = active.filter((e) => e.lotNo === lot.lotNo);
    return {
      lotNo: lot.lotNo, lotId: lotIdByNo.get(lot.lotNo) ?? null, categoryId: lot.categoryId, categoryCode: lot.categoryCode,
      categoryName: lot.categoryName, coverage: lot.coverage, eligibleCount: lot.eligibleCount, invitedCount: lot.invitedCount,
      state: lotState(exceptions), exceptions,
      lines: lot.lines.flatMap((l) => { const line = lineById.get(l.lineId); return line ? [{ ...line, matchedTerms: l.matchedTerms }] : []; }),
      candidates: lot.candidates.map((c) => {
        const s = suppliers.get(c.supplierId);
        return {
          ...c,
          servicePostalPrefixes: s ? [...s.servicePostalPrefixes].sort() : [],
          preference: s ? preferenceFor(s, lot.categoryId) : null,
          plannedContact: c.contact ?? (s ? rfqContactOf(s.contacts) : null),
        };
      }),
    };
  });
  const lotted = new Set(lots.map((l) => l.lotNo));
  const batch = batchRows.rows[0];
  return {
    run,
    lots,
    scopeExceptions: active.filter((e) => e.lotNo === null || !lotted.has(e.lotNo)),
    coverageWarnings: active.flatMap((e) => (e.kind === "thin_coverage" && e.lotNo !== null ? [{ id: e.id, lotNo: e.lotNo, message: e.message }] : [])),
    initialLotNo: initialLot(lots),
    batch: batch ? {
      id: batch.id, version: batch.batch_version, sha256: batch.batch_sha256, status: batch.status,
      mailbox: { ...batch.mailbox_snapshot, id: batch.mailbox_id },
      items: batch.items.map((i) => ({
        supplierId: i.supplier_id, supplierName: i.supplier_name, contactName: i.contact_name, contactEmail: i.contact_email,
        rfqReference: i.rfq_reference, subject: i.subject, bodyText: i.body_text, lineCount: i.line_count, lotNos: i.lot_nos,
      })),
    } : null,
    directory: {
      plannedAt: run.plannedAt,
      suppliers: (input?.suppliers ?? []).map((s) => {
        return {
          supplierId: s.id, name: s.name, categoryIds: s.capabilities.map((c) => c.categoryId),
          servicePostalPrefixes: [...s.servicePostalPrefixes].sort(), preferences: s.preferences,
          rfqContact: rfqContactOf(s.contacts),
        };
      }).sort((a, b) => a.name.localeCompare(b.name) || a.supplierId.localeCompare(b.supplierId)),
    },
  };
}
