/**
 * Lot formation and supplier routing. Pure and deterministic: the same
 * PlanningInput always produces byte-identical output, whatever order the
 * facts arrive in. No database, clock or model is consulted here.
 */
import { createHash } from "node:crypto";
import type { DeliveryBasis } from "../packages/options";
import { clipText } from "../text";

/** Bump when classification, lot or routing rules change. Pinned on every run. */
export const PLANNER_VERSION = "planner-2";

export interface RoutingPolicy {
  version: string;
  /** Fewer eligible suppliers than this marks the lot as thin coverage. */
  minCompetitors: number;
  /** At most this many suppliers are invited per lot. */
  maxCompetitors: number;
}

export const DEFAULT_ROUTING_POLICY: RoutingPolicy = { version: "route-1", minCompetitors: 2, maxCompetitors: 4 };

export interface PlanningLine {
  id: string;
  position: number;
  sourceRowNumber: number | null;
  itemRef: string | null;
  description: string;
  spec: string | null;
  quantity: string;
  unit: string;
}

/** A line left out of scope at import (missing or unreadable values). */
export interface ExcludedLine {
  id: string;
  position: number;
  sourceRowNumber: number | null;
  issues: string[];
}

export interface PlanningCategory {
  id: string;
  code: string;
  name: string;
  terms: string[];
}

export interface PlanningContact {
  id: string;
  name: string;
  email: string;
  rfqDefault: boolean;
}

export interface PlanningSupplier {
  id: string;
  name: string;
  capabilities: { categoryId: string; excludedTerms: string[] }[];
  servicePostalPrefixes: string[];
  preferences: { categoryId: string | null; preference: "preferred" | "do_not_use"; reason: string }[];
  contacts: PlanningContact[];
}

export interface PlanningInput {
  plannerVersion: string;
  policy: RoutingPolicy;
  job: {
    currency: string;
    needBy: string;
    deliveryBasis: DeliveryBasis;
    deliveryLocation: string | null;
    deliveryPostalCode: string | null;
    responseDue: string | null;
  };
  lines: PlanningLine[];
  excludedLines: ExcludedLine[];
  /** Groups of two or more line ids that look the same. Repeats are kept, never merged. */
  lookAlikes: string[][];
  categories: PlanningCategory[];
  suppliers: PlanningSupplier[];
}

/** Why a supplier was or was not invited to a lot. Codes are stable; messages are for people. */
export type ReasonCode =
  | "qualified_for_category"
  | "serves_delivery_area"
  | "pickup_no_area_check"
  | "designated_rfq_contact"
  | "only_active_contact"
  | "contractor_preferred"
  | "contractor_do_not_use"
  | "cannot_supply_lines"
  | "outside_service_area"
  | "service_area_unknown"
  | "no_delivery_postal_code"
  | "no_active_contact"
  | "rfq_contact_not_designated"
  | "within_competitor_limit"
  | "over_competitor_limit";

export type Decision = "invited" | "eligible_not_invited" | "excluded";

export interface CandidatePlan {
  supplierId: string;
  supplierName: string;
  decision: Decision;
  /** 1 = first choice. Only eligible suppliers are ranked. */
  rank: number | null;
  reasons: ReasonCode[];
  contact: { id: string; name: string; email: string } | null;
  detail: {
    unsuppliableLineIds?: string[];
    matchedServicePrefix?: string;
    preferenceReason?: string;
    doNotUseReason?: string;
    tieBreakKey?: string;
  };
}

export type LotCoverage = "ready" | "thin" | "no_eligible_supplier";

export interface LotPlan {
  lotNo: number;
  categoryId: string;
  categoryCode: string;
  categoryName: string;
  lines: { lineId: string; position: number; matchedTerms: string[] }[];
  coverage: LotCoverage;
  eligibleCount: number;
  invitedCount: number;
  candidates: CandidatePlan[];
}

export type ExceptionKind =
  | "incomplete_line"
  | "unclassified_line"
  | "ambiguous_category"
  | "no_eligible_supplier"
  | "thin_coverage"
  | "look_alike_lines";

export interface PlanException {
  kind: ExceptionKind;
  severity: "blocking" | "warning";
  lineId: string | null;
  lotNo: number | null;
  message: string;
  detail: Record<string, unknown>;
}

export interface ProposedRequest {
  supplierId: string;
  supplierName: string;
  contact: { id: string; name: string; email: string };
  lotNos: number[];
  lineIds: string[];
}

/** Who a plan asks for what: a directory edit that leaves this unchanged does not need a new plan. */
export function routingOf(output: PlanningOutput) {
  const contact = (c: { id: string; name: string; email: string } | null) => (c ? { id: c.id, name: c.name, email: c.email } : null);
  return {
    lots: output.lots.map((l) => ({
      categoryId: l.categoryId,
      lineIds: l.lines.map((x) => x.lineId),
      eligible: l.candidates
        .filter((c) => c.decision !== "excluded")
        .map((c) => ({ supplierId: c.supplierId, decision: c.decision, rank: c.rank, contact: contact(c.contact) })),
    })),
    requests: output.proposedRequests.map((r) => ({
      supplierId: r.supplierId,
      contact: contact(r.contact),
      lotNos: r.lotNos,
      lineIds: r.lineIds,
    })),
  };
}

export interface PlanningOutput {
  plannerVersion: string;
  policyVersion: string;
  lots: LotPlan[];
  proposedRequests: ProposedRequest[];
  exceptions: PlanException[];
  summary: {
    linesInScope: number;
    linesInLots: number;
    linesNeedingAttention: number;
    lots: number;
    readyLots: number;
    thinLots: number;
    blockedLots: number;
    suppliersInvited: number;
  };
}

/** Lower-case letters and digits, accents removed, separated by single spaces. Used for both lines and terms. */
export function normalizeText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const containsTerm = (text: string, term: string) => term !== "" && ` ${text} `.includes(` ${term} `);
const lineText = (line: PlanningLine) => normalizeText(`${line.description} ${line.spec ?? ""}`);
const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export type Classification =
  | { kind: "classified"; categoryId: string; matchedTerms: string[] }
  | { kind: "unclassified" }
  | { kind: "ambiguous"; matches: { categoryId: string; code: string; terms: string[] }[] };

/**
 * A line belongs to the category whose matching term is most specific (most
 * words). If two categories tie, or nothing matches, the line is an exception:
 * Pier never guesses a category.
 */
export function classifyLine(line: PlanningLine, categories: PlanningCategory[]): Classification {
  const text = lineText(line);
  const matches = categories
    .map((c) => {
      const terms = c.terms.map(normalizeText).filter((t) => containsTerm(text, t));
      const specificity = Math.max(0, ...terms.map((t) => t.split(" ").length));
      return { categoryId: c.id, code: c.code, terms: [...new Set(terms)].sort(byString), specificity };
    })
    .filter((m) => m.terms.length > 0);
  if (matches.length === 0) return { kind: "unclassified" };
  const best = Math.max(...matches.map((m) => m.specificity));
  const top = matches.filter((m) => m.specificity === best).sort((a, b) => byString(a.code, b.code));
  if (top.length > 1) return { kind: "ambiguous", matches: top.map(({ categoryId, code, terms }) => ({ categoryId, code, terms })) };
  return { kind: "classified", categoryId: top[0]!.categoryId, matchedTerms: top[0]!.terms };
}

/** Which contact an RFQ would go to. The designated one, or the only active one; otherwise none. */
export function chooseContact(contacts: PlanningContact[]): { contact: PlanningContact; reason: ReasonCode } | { reason: ReasonCode } {
  const designated = contacts.filter((c) => c.rfqDefault);
  if (designated.length === 1) return { contact: designated[0]!, reason: "designated_rfq_contact" };
  if (contacts.length === 1) return { contact: contacts[0]!, reason: "only_active_contact" };
  return { reason: contacts.length === 0 ? "no_active_contact" : "rfq_contact_not_designated" };
}

/**
 * Stable tie-break between equally ranked suppliers: a hash of the category
 * and supplier, so the order is reproducible but does not favour names early
 * in the alphabet.
 */
export function tieBreakKey(categoryCode: string, supplierId: string): string {
  return createHash("sha256").update(`${PLANNER_VERSION}:${categoryCode}:${supplierId}`).digest("hex").slice(0, 16);
}

function routeLot(
  category: PlanningCategory,
  lines: PlanningLine[],
  input: PlanningInput,
): { candidates: CandidatePlan[]; eligibleCount: number; invitedCount: number } {
  const { job, policy } = input;
  const evaluated: (CandidatePlan & { preferenceRank: number })[] = [];
  for (const supplier of input.suppliers) {
    const capability = supplier.capabilities.find((c) => c.categoryId === category.id);
    if (!capability) continue;
    const pass: ReasonCode[] = ["qualified_for_category"];
    const fail: ReasonCode[] = [];
    const detail: CandidatePlan["detail"] = {};

    const doNotUse =
      supplier.preferences.find((p) => p.preference === "do_not_use" && p.categoryId === category.id) ??
      supplier.preferences.find((p) => p.preference === "do_not_use" && p.categoryId === null);
    if (doNotUse) {
      fail.push("contractor_do_not_use");
      detail.doNotUseReason = doNotUse.reason;
    }

    const excluded = capability.excludedTerms.map(normalizeText).filter((t) => t !== "");
    const unsuppliable = lines.filter((l) => excluded.some((t) => containsTerm(lineText(l), t))).map((l) => l.id);
    if (unsuppliable.length > 0) {
      // Like-for-like bids: every invited supplier must be able to quote the whole lot.
      fail.push("cannot_supply_lines");
      detail.unsuppliableLineIds = unsuppliable;
    }

    if (job.deliveryBasis === "supplier_pickup") {
      pass.push("pickup_no_area_check");
    } else if (!job.deliveryPostalCode) {
      fail.push("no_delivery_postal_code");
    } else if (supplier.servicePostalPrefixes.length === 0) {
      fail.push("service_area_unknown");
    } else {
      const prefix = [...supplier.servicePostalPrefixes]
        .sort((a, b) => b.length - a.length || byString(a, b))
        .find((p) => job.deliveryPostalCode!.startsWith(p));
      if (prefix) {
        pass.push("serves_delivery_area");
        detail.matchedServicePrefix = prefix;
      } else {
        fail.push("outside_service_area");
      }
    }

    const contactChoice = chooseContact(supplier.contacts);
    if ("contact" in contactChoice) pass.push(contactChoice.reason);
    else fail.push(contactChoice.reason);

    const preferred =
      supplier.preferences.find((p) => p.preference === "preferred" && p.categoryId === category.id) ??
      supplier.preferences.find((p) => p.preference === "preferred" && p.categoryId === null);
    if (preferred) {
      pass.push("contractor_preferred");
      detail.preferenceReason = preferred.reason;
    }
    const eligible = fail.length === 0;
    if (eligible) detail.tieBreakKey = tieBreakKey(category.code, supplier.id);
    evaluated.push({
      supplierId: supplier.id,
      supplierName: supplier.name,
      decision: eligible ? "eligible_not_invited" : "excluded",
      rank: null,
      reasons: eligible ? pass : fail,
      contact:
        eligible && "contact" in contactChoice
          ? { id: contactChoice.contact.id, name: contactChoice.contact.name, email: contactChoice.contact.email }
          : null,
      detail,
      preferenceRank: preferred ? (preferred.categoryId === null ? 1 : 0) : 2,
    });
  }

  const eligible = evaluated
    .filter((c) => c.decision !== "excluded")
    .sort(
      (a, b) =>
        a.preferenceRank - b.preferenceRank ||
        byString(a.detail.tieBreakKey!, b.detail.tieBreakKey!) ||
        byString(a.supplierId, b.supplierId),
    );
  eligible.forEach((c, index) => {
    c.rank = index + 1;
    if (index < policy.maxCompetitors) {
      c.decision = "invited";
      c.reasons.push("within_competitor_limit");
    } else {
      c.reasons.push("over_competitor_limit");
    }
  });
  const excluded = evaluated
    .filter((c) => c.decision === "excluded")
    .sort((a, b) => byString(a.supplierName.toLowerCase(), b.supplierName.toLowerCase()) || byString(a.supplierId, b.supplierId));
  const candidates: CandidatePlan[] = [...eligible, ...excluded].map((c) => {
    const { preferenceRank, ...rest } = c;
    void preferenceRank;
    return rest;
  });
  return {
    candidates,
    eligibleCount: eligible.length,
    invitedCount: Math.min(eligible.length, policy.maxCompetitors),
  };
}

/** Stored exception messages are capped at 1000 characters; values from the file are quoted short. */
const MESSAGE_MAX = 1000;
const QUOTE_MAX = 120;
const LISTED_POSITIONS = 10;
const quoted = (value: string) => `"${clipText(value, QUOTE_MAX)}"`;
const capped = (message: string) => clipText(message, MESSAGE_MAX);

const rowLabel = (l: { position: number; sourceRowNumber: number | null }) =>
  l.sourceRowNumber === null ? `Line ${l.position}` : `Line ${l.position} (source row ${l.sourceRowNumber})`;

export function planSourcing(input: PlanningInput): PlanningOutput {
  if (input.plannerVersion !== PLANNER_VERSION) {
    throw new Error(`Planning input was pinned for ${input.plannerVersion}; this planner is ${PLANNER_VERSION}`);
  }
  const { policy } = input;
  if (!(policy.minCompetitors >= 1 && policy.maxCompetitors >= policy.minCompetitors)) {
    throw new Error("Routing policy needs 1 <= minCompetitors <= maxCompetitors");
  }
  const lines = [...input.lines].sort((a, b) => a.position - b.position);
  const categories = [...input.categories].sort((a, b) => byString(a.code, b.code));
  const exceptions: PlanException[] = [];

  for (const line of [...input.excludedLines].sort((a, b) => a.position - b.position)) {
    exceptions.push({
      kind: "incomplete_line",
      severity: "blocking",
      lineId: line.id,
      lotNo: null,
      message: `${rowLabel(line)} was not sourced: ${line.issues.join("; ")}.`,
      detail: { issues: line.issues },
    });
  }

  const byCategory = new Map<string, { line: PlanningLine; matchedTerms: string[] }[]>();
  for (const line of lines) {
    const result = classifyLine(line, categories);
    if (result.kind === "classified") {
      const list = byCategory.get(result.categoryId) ?? [];
      list.push({ line, matchedTerms: result.matchedTerms });
      byCategory.set(result.categoryId, list);
    } else if (result.kind === "unclassified") {
      exceptions.push({
        kind: "unclassified_line",
        severity: "blocking",
        lineId: line.id,
        lotNo: null,
        message: `${rowLabel(line)} ${quoted(line.description)} matches no material category, so no supplier was chosen for it.`,
        detail: {},
      });
    } else {
      exceptions.push({
        kind: "ambiguous_category",
        severity: "blocking",
        lineId: line.id,
        lotNo: null,
        message: `${rowLabel(line)} ${quoted(line.description)} matches more than one category equally (${result.matches
          .map((m) => m.code)
          .join(", ")}), so Pier did not pick one.`,
        detail: { matches: result.matches },
      });
    }
  }

  const lots: LotPlan[] = [];
  for (const category of categories) {
    const members = byCategory.get(category.id);
    if (!members) continue;
    const lotNo = lots.length + 1;
    const routed = routeLot(category, members.map((m) => m.line), input);
    const coverage: LotCoverage =
      routed.invitedCount === 0 ? "no_eligible_supplier" : routed.eligibleCount < policy.minCompetitors ? "thin" : "ready";
    lots.push({
      lotNo,
      categoryId: category.id,
      categoryCode: category.code,
      categoryName: category.name,
      lines: members.map((m) => ({ lineId: m.line.id, position: m.line.position, matchedTerms: m.matchedTerms })),
      coverage,
      eligibleCount: routed.eligibleCount,
      invitedCount: routed.invitedCount,
      candidates: routed.candidates,
    });
    if (coverage === "no_eligible_supplier") {
      exceptions.push({
        kind: "no_eligible_supplier",
        severity: "blocking",
        lineId: null,
        lotNo,
        message: `Lot ${lotNo} (${category.name}) has no eligible supplier. Add or fix a supplier for this category to source it.`,
        detail: { candidatesConsidered: routed.candidates.length },
      });
    } else if (coverage === "thin") {
      exceptions.push({
        kind: "thin_coverage",
        severity: "warning",
        lineId: null,
        lotNo,
        message: `Lot ${lotNo} (${category.name}) has ${routed.eligibleCount} eligible supplier${
          routed.eligibleCount === 1 ? "" : "s"
        }; the policy aims for at least ${policy.minCompetitors}. Prices will have little or no competition.`,
        detail: { eligible: routed.eligibleCount, target: policy.minCompetitors },
      });
    }
  }

  const positionById = new Map(lines.map((l) => [l.id, l.position]));
  const lookAlikeGroups = input.lookAlikes
    .map((ids) => ids.filter((id) => positionById.has(id)).sort((a, b) => positionById.get(a)! - positionById.get(b)!))
    .filter((group) => group.length > 1)
    .sort((a, b) => positionById.get(a[0]!)! - positionById.get(b[0]!)!);
  for (const group of lookAlikeGroups) {
    const positions = group.map((id) => positionById.get(id)!);
    const shown = positions.slice(0, LISTED_POSITIONS).join(", ");
    const rest = positions.length - LISTED_POSITIONS;
    exceptions.push({
      kind: "look_alike_lines",
      severity: "warning",
      lineId: group[0]!,
      lotNo: null,
      message: `${rest > 0 ? `${positions.length} lines (${shown} and ${rest} more)` : `Lines ${shown}`} look the same. All are requested as separate quantities; check this is intended.`,
      detail: { lineIds: group },
    });
  }

  const requests = new Map<string, ProposedRequest>();
  for (const lot of lots) {
    for (const c of lot.candidates) {
      if (c.decision !== "invited") continue;
      const request = requests.get(c.supplierId) ?? {
        supplierId: c.supplierId,
        supplierName: c.supplierName,
        contact: c.contact!,
        lotNos: [],
        lineIds: [],
      };
      request.lotNos.push(lot.lotNo);
      request.lineIds.push(...lot.lines.map((l) => l.lineId));
      requests.set(c.supplierId, request);
    }
  }
  const proposedRequests = [...requests.values()]
    .map((r) => ({ ...r, lineIds: [...r.lineIds].sort((a, b) => positionById.get(a)! - positionById.get(b)!) }))
    .sort((a, b) => byString(a.supplierName.toLowerCase(), b.supplierName.toLowerCase()) || byString(a.supplierId, b.supplierId));

  const linesInLots = lots.reduce((n, l) => n + l.lines.length, 0);
  return {
    plannerVersion: PLANNER_VERSION,
    policyVersion: policy.version,
    lots,
    proposedRequests,
    exceptions: exceptions.map((e) => ({ ...e, message: capped(e.message) })),
    summary: {
      linesInScope: lines.length,
      linesInLots,
      linesNeedingAttention: lines.length - linesInLots + input.excludedLines.length,
      lots: lots.length,
      readyLots: lots.filter((l) => l.coverage === "ready").length,
      thinLots: lots.filter((l) => l.coverage === "thin").length,
      blockedLots: lots.filter((l) => l.coverage === "no_eligible_supplier").length,
      suppliersInvited: proposedRequests.length,
    },
  };
}
