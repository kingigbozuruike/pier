import type { LiveContext } from "../gc-intake/gmail-live-test";
import { comparePackage } from "../gc-intake/live-comparison";
import { clipSentences, plainCondition } from "../gc-intake/sentences";
import { pilotCopy } from "./copy";
import { listPilotMailbox } from "./mailbox";
import {
  answerRows, followupRows, inquiryRows, packageSchedule, type InquiryRow, type PilotFact, type PilotReplyFact,
} from "./work";

/**
 * What the project's own rows say, in the shape the one screen draws.
 *
 * Everything here is a read: the inquiries Pier prepared, what each trade answered, how the answers
 * compare, what week each package now lands in and what is still waiting on a reply. The wording is
 * derived from the record and rendered through the copy module, so nothing on this screen is written
 * for one project and nothing names the machinery that produced it.
 */
export interface PilotInquiryCard {
  id: string;
  packageCode: string;
  label: string;
  company: string;
  address: string;
  asked: string[];
  returnBy: string | null;
  status: "prepared" | "sent" | "answered" | "unclear";
  bodyText: string;
  attachments: string[];
  /** The reason the firm gave for declining, when its answer is a decline. */
  declined: string | null;
  sentOn: Date | null;
  answeredOn: Date | null;
  /** A reply to this request is in the mailbox and Pier has not been able to read it yet: when it arrived. */
  replyArrivedOn: Date | null;
}

export interface PilotPrice {
  amount: string; currency: string; basis: string;
  /** The condition the trade put on this price, when it gave one: the figure is then unconfirmed. */
  condition: string | null;
  /** The price this firm stated before its latest one, when the latest differs from it. */
  previous: { amount: string; currency: string; basis: string } | null;
}

export interface PilotOffer {
  inquiryId: string;
  company: string;
  leadWeeks: number | null;
  /** This firm's own forecast: the week its lead time lands in and the weeks past the need, when it has one. */
  week: number | null;
  exposureWeeks: number | null;
  /** What this firm's answer does to the schedule, in the schedule's own words. */
  scheduleState: PilotScheduleLine["state"];
  scheduleNote: string;
  /** Whether a question to this firm is asked and unanswered, or drafted and waiting for approval. */
  question: "asked" | "prepared" | "unread" | null;
  /** The lead time this firm gave before its latest answer, when it has revised it. */
  previousWeeks: number | null;
  basis: string | null;
  certainty: string | null;
  price: PilotPrice | null;
  exclusions: string | null;
  /** What a later answer leaves out that the standing list does not say, such as the alternate route's. */
  laterExclusions: string | null;
  /** The condition the trade put on its lead time, when it gave one: the figure is then unconfirmed. */
  condition: string | null;
  /** The firm declined to quote: the reason it gave, in short. A decline has no lead time or price to ask for. */
  declined: { reason: string } | null;
  gaps: string[];
}

export interface PilotPackageAnswers {
  packageCode: string;
  label: string;
  offers: PilotOffer[];
  comparison: "none" | "unpriced" | "declined" | "one" | "comparable" | "not_like_for_like";
  comparisonNote: string;
}

export interface PilotScheduleLine {
  packageCode: string;
  label: string;
  needByWeek: number | null;
  leadWeeks: number | null;
  week: number | null;
  exposureWeeks: number | null;
  company: string | null;
  certainty: string | null;
  state: "forecast" | "waiting" | "dependency" | "declined";
  note: string;
  /** The lead time behind this week was stated with a condition, so the week is not firm. */
  conditional: boolean;
}

export interface PilotChange {
  followupId: string;
  packageCode: string;
  label: string;
  company: string;
  toWeek: number | null;
  whatChanged: string;
  means: string;
  unknown: string;
  recommends: string;
  question: string;
}

/** A question Pier has drafted and not sent: the one thing a person approves before it goes. */
export interface PilotQuestion {
  id: string;
  who: string;
  label: string;
  bodyText: string;
}

export interface PilotItem {
  id: string;
  text: string;
  who: string;
  /** The package it is about, and what it asks, each on its own for a line that names them in a sentence. */
  label: string;
  subject: string;
  state: "open" | "answered";
  askedOn: Date | null;
  answeredOn: Date | null;
  /** The firm's reply to this question is in the mailbox and Pier has not been able to read it yet. */
  replyArrivedOn: Date | null;
}

/** What every prepared inquiry asks, when they ask the same thing; a card states its own when it differs. */
export interface PilotAsk {
  asks: string[];
  returnBy: string | null;
  attachments: string[];
}

export interface PilotWork {
  inquiries: PilotInquiryCard[];
  /** The shared ask of the prepared inquiries, rendered once above their cards. */
  preparedAsk: PilotAsk | null;
  questions: PilotQuestion[];
  answers: PilotPackageAnswers[];
  schedule: PilotScheduleLine[];
  change: PilotChange | null;
  items: PilotItem[];
}

const bindingScope = (ctx: LiveContext) => [ctx.binding.orgId, ctx.binding.bindingId] as const;

const found = <T>(fact: PilotReplyFact<T> | undefined): T | null =>
  fact && fact.state === "found" ? fact.value : null;

const provisional = (facts: PilotFact[] | null | undefined, field: string) => {
  const fact = facts?.find((item) => item.field === field);
  if (!fact || fact.state !== "provisional" || !fact.evidence.length) return null;
  const value = fact.evidence[0]?.value;
  return value === undefined || value === null ? null : String(value);
};

const conditionOf = (note: string | undefined) => (note?.trim() ? plainCondition(note) || null : null);

const weeks = (value: string | null) => (value !== null && /^\d{1,3}$/.test(value) ? Number(value) : null);

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

function tipOf(inquiry: InquiryRow) {
  const version = inquiry.baseline_version ?? 1;
  return inquiry.forecast_revisions.filter((item) =>
    ((item as { baselineVersion?: number }).baselineVersion ?? 1) === version).at(-1) ?? null;
}

/**
 * An inquiry is on the screen as prepared until it is actually dispatched: a draft, and an approval that
 * never reached a provider, are both the message in front of the person and are both still theirs to send.
 * Once an attempt is claimed the outcome may be unknown, which the screen says rather than claiming a send.
 */
const statusOf = (inquiry: InquiryRow): PilotInquiryCard["status"] =>
  inquiry.status === "draft" || (inquiry.status === "approved" && inquiry.attempt_id === null) ? "prepared"
    : inquiry.status === "provider_accepted" && inquiry.register ? "answered"
      : inquiry.status === "uncertain" || inquiry.status === "sending" ? "unclear" : "sent";

/** The questions a prepared inquiry asks, said the way the reply reader reads them back. */
function askedOf(bodyText: string) {
  const asks: string[] = [];
  if (/Lead weeks:/i.test(bodyText)) asks.push(pilotCopy.work.askLead);
  if (/Lead basis:/i.test(bodyText)) asks.push(pilotCopy.work.askBasis);
  if (/Certainty:/i.test(bodyText)) asks.push(pilotCopy.work.askCertainty);
  if (/Exclusions:/i.test(bodyText)) asks.push(pilotCopy.work.askExclusions);
  if (/Price \(optional/i.test(bodyText)) asks.push(pilotCopy.work.askPrice);
  return asks;
}

function inquiryCard(inquiry: InquiryRow, labels: Map<string, string>): PilotInquiryCard {
  const code = inquiry.package_code ?? inquiry.envelope.package?.code ?? "";
  return {
    id: inquiry.id,
    packageCode: code,
    label: labels.get(code) ?? oneLine(inquiry.envelope.package?.scope ?? code),
    company: inquiry.envelope.counterparty?.company ?? inquiry.envelope.to,
    address: inquiry.envelope.to,
    asked: askedOf(inquiry.envelope.bodyText),
    returnBy: inquiry.envelope.returnBy ?? null,
    status: statusOf(inquiry),
    bodyText: inquiry.envelope.bodyText,
    attachments: (inquiry.envelope.attachments ?? []).map((item) => item.filename),
    declined: null,
    sentOn: inquiry.approved_at,
    answeredOn: inquiry.register_reviewed_at,
    replyArrivedOn: null,
  };
}

const declining = /\bdeclin(?:e|es|ed|ing)\b|\b(?:(?:will|do|does|can|could|would) not|cannot) (?:be able to )?(?:quot(?:e|ing)|bid(?:ding)?|pric(?:e|ing)|commit)\b|\bunable to (?:quote|price|bid|commit)\b|\bno[- ]bid\b/i;

/**
 * A reply that states no lead time and no price and says the firm is declining or will not quote is a
 * decline, whatever else the model made of it. The words come from what the reading stored — the
 * qualification it attached to a fact and the sentence it cited — so an answer read before this rule
 * existed is recognised without reading it again.
 */
export function declineOf(facts: PilotFact[], offered: { lead: number | null; price: boolean }) {
  if (offered.lead !== null || offered.price) return null;
  for (const fact of facts) {
    const note = [fact.qualification, ...fact.evidence.map((item) => item.quote)]
      .find((text): text is string => typeof text === "string" && declining.test(text));
    if (note) return { reason: clipSentences(plainCondition(note), 160) };
  }
  return null;
}

/**
 * What a firm said about why it has given no figure and has not refused: the condition the reading stored on
 * its lead time or certainty first, then on any other fact. It is the part of the answer a person can act on.
 */
function statedReason(facts: PilotFact[]) {
  const noted = facts.filter((fact) => fact.state !== "unknown" && fact.qualification?.trim());
  return (noted.find((fact) => fact.field === "lead_weeks") ?? noted.find((fact) => fact.field === "certainty") ?? noted[0])
    ?.qualification;
}

const priceFields = ["unit_price", "price_currency", "price_basis"];

/**
 * What a firm has said so far, newest word first: its first answer, then each reviewed reply to a later
 * question. A later reply replaces a fact it states and leaves the others as they were, so a firm that
 * revises its lead time and says nothing of its price still has the price it gave. A price is one fact in
 * three parts and moves as a whole: a reply that states a new unit price brings its own currency and basis.
 */
export function currentFacts(initial: PilotFact[], later: PilotFact[][]) {
  const merged = new Map<string, PilotFact>(initial.map((fact) => [fact.field, fact]));
  const prices: { amount: string; currency: string; basis: string }[] = [];
  const stated = (facts: PilotFact[]) => {
    const amount = provisional(facts, "unit_price");
    const currency = provisional(facts, "price_currency");
    const basis = provisional(facts, "price_basis");
    return amount !== null && currency !== null && basis !== null ? { amount, currency, basis } : null;
  };
  const first = stated(initial);
  if (first) prices.push(first);
  let laterExclusions: string | null = null;
  for (const facts of later) {
    for (const fact of facts) {
      if (fact.state !== "provisional" || priceFields.includes(fact.field)) continue;
      // What a firm leaves out stands: a later reply may state what a different route leaves out (the
      // alternate mill's), and that is added beside the standing list, never in place of it.
      if (fact.field === "exclusions" && merged.get("exclusions")?.state === "provisional") {
        const said = String(fact.evidence[0]?.value ?? "").trim();
        const standing = String(merged.get("exclusions")!.evidence[0]?.value ?? "").trim();
        if (said && said.toLowerCase() !== standing.toLowerCase()) laterExclusions = said;
        continue;
      }
      merged.set(fact.field, fact);
    }
    const next = stated(facts);
    if (next) {
      for (const field of priceFields) merged.set(field, facts.find((fact) => fact.field === field)!);
      prices.push(next);
    }
  }
  const same = (left: { amount: string; currency: string; basis: string }, right: typeof left) =>
    left.amount === right.amount && left.currency === right.currency && left.basis === right.basis;
  const current = prices.at(-1) ?? null;
  const previous = current ? [...prices].reverse().find((price) => !same(price, current)) ?? null : null;
  return { facts: [...merged.values()], previousPrice: previous, laterExclusions };
}

/**
 * One firm's answer as the trade stated it: the lead time and the week it lands in, the price with the
 * basis it was stated on, what it excludes, and the facts it did not give. The answer is the firm's newest
 * word on each point, with the earlier price beside a changed one; a gap is listed, never filled in.
 */
function offerOf(inquiry: InquiryRow, later: PilotFact[][]): PilotOffer {
  const { facts, previousPrice, laterExclusions } = currentFacts(inquiry.register?.proposal.facts ?? [], later);
  const lead = provisional(facts, "lead_weeks");
  const tip = tipOf(inquiry);
  const basis = (tip ? found(tip.evidence.basis) : null) ?? provisional(facts, "lead_basis");
  const certainty = (tip ? found(tip.evidence.certainty) : null) ?? provisional(facts, "certainty");
  const exclusions = provisional(facts, "exclusions");
  const amount = provisional(facts, "unit_price");
  const currency = provisional(facts, "price_currency");
  const priceBasis = provisional(facts, "price_basis");
  const previous = inquiry.forecast_revisions.find((item) => item.id === tip?.priorRevisionId) ?? null;
  const previousLead = previous ? found(previous.evidence.leadWeeks) : null;
  const declined = declineOf(facts, { lead: (tip ? found(tip.evidence.leadWeeks) : null) ?? weeks(lead),
    price: amount !== null && currency !== null && priceBasis !== null });
  // The figure the trade stands behind now is the one the accepted revision carries, not the first answer
  // the register was written from: otherwise this line states one lead time and the schedule another.
  const leadWeeks = (tip ? found(tip.evidence.leadWeeks) : null) ?? weeks(lead);
  return {
    inquiryId: inquiry.id,
    company: inquiry.envelope.counterparty?.company ?? inquiry.envelope.to,
    leadWeeks,
    week: null,
    exposureWeeks: null,
    scheduleState: "waiting",
    scheduleNote: pilotCopy.work.waitingLead,
    question: null,
    previousWeeks: previousLead !== null && previousLead !== leadWeeks ? previousLead : null,
    basis,
    certainty,
    price: amount !== null && currency !== null && priceBasis !== null
      ? { amount, currency, basis: priceBasis,
        condition: conditionOf(facts.find((item) => item.field === "unit_price")?.qualification), previous: previousPrice } : null,
    exclusions,
    laterExclusions,
    condition: conditionOf(tip?.qualifications?.leadWeeks
      ?? facts.find((item) => item.field === "lead_weeks" && item.state === "provisional")?.qualification
      ?? (leadWeeks === null && !declined && !(amount !== null && currency !== null && priceBasis !== null)
        ? statedReason(facts) : undefined)),
    declined,
    gaps: declined ? [] : [
      ...(leadWeeks === null ? [pilotCopy.work.gapLead] : []),
      ...(basis === null ? [pilotCopy.work.gapBasis] : []),
      ...(certainty === null ? [pilotCopy.work.gapCertainty] : []),
      ...(exclusions === null ? [pilotCopy.work.gapExclusions] : []),
      ...(amount === null || currency === null || priceBasis === null ? [pilotCopy.work.gapPrice] : []),
    ],
  };
}

/** One package's answers, compared only where the register would compare them. */
export function answersFor(packageCode: string, label: string, inquiries: InquiryRow[],
  later: Map<string, PilotFact[][]>): PilotPackageAnswers {
  const offers = inquiries.map((inquiry) => offerOf(inquiry, later.get(inquiry.id) ?? []));
  const compared = comparePackage(inquiries.map((inquiry) => ({
    id: inquiry.id,
    counterparty: inquiry.envelope.counterparty
      ? { ...inquiry.envelope.counterparty, approved: !!inquiry.contact_id } : null,
    recipient: inquiry.envelope.to,
    reviewed: !!inquiry.register_reviewed_by,
    facts: currentFacts(inquiry.register?.proposal.facts ?? [], later.get(inquiry.id) ?? []).facts,
  })));
  // "none" from the comparison means no firm stated a price. Nobody has answered only when nobody has.
  const state = compared.state === "comparable" ? "comparable" as const
    : compared.state === "single" ? "one" as const
      : compared.state === "incomparable" ? "not_like_for_like" as const
        : !offers.length ? "none" as const
          : offers.every((offer) => offer.declined) ? "declined" as const : "unpriced" as const;
  return { packageCode, label, offers, comparison: state,
    comparisonNote: state === "declined" ? pilotCopy.work.allDeclined(offers.length) : pilotCopy.work.comparison[state] };
}

/**
 * The schedule: for each package the week it is needed, the lead time the trade stated and the week
 * those two put the material on site. A package whose release waits on another package gets no week,
 * because the schedule does not say how much of its lead overlaps that release.
 */
function scheduleFor(inquiry: InquiryRow, label: string, pkg: { needByWeek: number | null;
  dependsOn: string | null } | undefined, labels: Map<string, string>): PilotScheduleLine {
  const tip = tipOf(inquiry);
  const forecast = tip?.result.forecast ?? null;
  const baseline = inquiry.forecast_baseline?.baseline ?? null;
  const needByWeek = baseline?.requiredWeek.value ?? pkg?.needByWeek ?? null;
  // The figure the firm gave is on the line even before the plan can place it: a package that waits on
  // another still has the lead time its trade stated.
  const lead = found(tip?.evidence.leadWeeks as PilotReplyFact<number> | undefined)
    ?? weeks(provisional(inquiry.register?.proposal.facts, "lead_weeks"));
  const dependencyKind = baseline?.dependency.kind ?? null;
  const dependencyLabel = pkg?.dependsOn ? labels.get(pkg.dependsOn) ?? pkg.dependsOn : null;
  const base = { packageCode: inquiry.package_code ?? "", label, needByWeek, leadWeeks: lead,
    company: inquiry.envelope.counterparty?.company ?? null, certainty: found(tip?.evidence.certainty as
      PilotReplyFact<string> | undefined) ?? null, conditional: tip?.conditionalLead === true };
  // A package with no week is waiting on a lead time, or has one and waits on another package, or has one
  // and nothing yet to place it on: the state and the sentence say the same one of the three.
  const unplaced = (): PilotScheduleLine => lead === null
    ? { ...base, week: null, exposureWeeks: null, state: "waiting", note: pilotCopy.work.waitingLead }
    : dependencyLabel
      ? { ...base, week: null, exposureWeeks: null, state: "dependency", note: pilotCopy.work.waitingOn(dependencyLabel) }
      : { ...base, week: null, exposureWeeks: null, state: "waiting", note: pilotCopy.work.noWeekYet };
  if (!inquiry.forecast_baseline || dependencyKind === "unknown" || !forecast) return unplaced();
  return { ...base, week: forecast.week, exposureWeeks: forecast.weeksBeyondNeed, state: "forecast",
    note: forecast.weeksBeyondNeed === 0 ? pilotCopy.work.onTime(forecast.week)
      : pilotCopy.work.late(forecast.week, forecast.weeksBeyondNeed, needByWeek ?? 0) };
}

const claimOf = (facts: PilotFact[]) => {
  const stated = facts.filter((item) => ["supplier_capacity_assertion", "supplier_schedule_assertion"].includes(item.field)
    && item.state !== "unknown" && item.evidence.length > 0);
  const fact = stated.find((item) => item.field === "supplier_capacity_assertion") ?? stated.at(-1);
  const words = fact?.evidence[0]?.value ?? fact?.evidence[0]?.quote;
  return words ? oneLine(String(words)) : null;
};

/**
 * The one change a person has to act on: the newest answer that moved a package's week, on a request
 * Pier has already prepared the next question for. It says what changed, what it means, what is still
 * unknown and what would settle it.
 */
function changeFor(inquiry: InquiryRow, label: string, question: { id: string; bodyText: string } | null,
  facts: PilotFact[]): PilotChange | null {
  if (!question || !inquiry.forecast_baseline) return null;
  const tip = tipOf(inquiry);
  if (!tip) return null;
  const previous = inquiry.forecast_revisions.find((item) => item.id === tip.priorRevisionId) ?? null;
  const fromLead = found(previous?.evidence.leadWeeks) ?? null;
  const toLead = found(tip.evidence.leadWeeks) ?? null;
  const forecast = tip.result.forecast;
  if (!forecast || fromLead === null || toLead === null || fromLead === toLead) return null;
  const company = inquiry.envelope.counterparty?.company ?? "";
  const certainty = found(tip.evidence.certainty);
  const claim = claimOf(facts);
  return {
    followupId: question.id,
    packageCode: inquiry.package_code ?? "",
    label,
    company,
    toWeek: forecast.week,
    whatChanged: pilotCopy.work.changed(company, fromLead, toLead, previous?.result.forecast?.week ?? null, forecast.week),
    means: pilotCopy.work.means(label, forecast.week, inquiry.forecast_baseline.baseline.requiredWeek.value,
      forecast.weeksBeyondNeed),
    unknown: claim ? pilotCopy.work.unknownClaim(certainty, claim) : pilotCopy.work.unknownEstimate(certainty),
    recommends: claim ? pilotCopy.work.recommendClaim(company) : pilotCopy.work.recommendEstimate(company),
    question: question.bodyText.trim(),
  };
}

/**
 * Everything the project's own rows say about the work in flight, read in one pass. The prepared
 * inquiries, the answers, the schedule, the one change and what waits on a reply all come from the
 * same read, so two of them can never disagree.
 */
export async function loadPilotWork(ctx: LiveContext, projectId: string): Promise<PilotWork> {
  const [inquiries, packages, followups, answers] = await Promise.all([
    inquiryRows(ctx, projectId), packageSchedule(ctx, projectId), followupRows(ctx, projectId),
    answerRows(ctx, projectId),
  ]);
  const labels = new Map([...packages.values()].map((pkg) => [pkg.code, pkg.label]));
  const label = (code: string | null) => labels.get(code ?? "") ?? code ?? "this package";
  const cards = inquiries.map((inquiry) => inquiryCard(inquiry, labels));
  // A reply that is in the mailbox and not recorded has arrived: whatever the screen says about that firm, it
  // must not say nothing came back, and an earlier answer does not hide a later reply Pier has not read.
  const unread = new Map<string, Date[]>();
  for (const item of (await listPilotMailbox(ctx)).items) {
    if (item.kind === "inquiry_reply" && item.inquiryId && !item.recorded) {
      unread.set(item.inquiryId, [...(unread.get(item.inquiryId) ?? []), item.receivedAt ?? new Date()]);
    }
  }
  // A question's reply is one that arrived after the question was asked, within a minute of clock difference
  // between Gmail and this machine; an earlier one answers the request.
  const unreadSince = (inquiryId: string, since: Date | null) => {
    const dates = (unread.get(inquiryId) ?? []).filter((date) => since === null || date.getTime() >= since.getTime() - 60_000);
    return dates.length ? new Date(Math.min(...dates.map((date) => date.getTime()))) : null;
  };
  for (const card of cards) {
    if (card.status !== "prepared") card.replyArrivedOn = unreadSince(card.id, null);
  }
  const answered = inquiries.filter((inquiry) => inquiry.register_reviewed_by);
  // What each trade said later, in order, so an answer is a firm's newest word on each point.
  const { rows: said } = await ctx.db.query<{ inquiry_id: string; facts: PilotFact[] }>(
    `select f.inquiry_id, v.reviewed_register->'proposal'->'facts' as facts
       from gc_gmail_followup_replies r join gc_gmail_test_followups f on f.id = r.followup_id
       join gc_gmail_followup_reviews v on v.reply_id = r.id
       join gc_gmail_test_inquiries i on i.id = f.inquiry_id
      where (f.org_id,f.binding_id) = ($1,$2) and i.project_id = $3
      order by r.created_at, r.id`, [...bindingScope(ctx), projectId]);
  const later = new Map<string, PilotFact[][]>();
  for (const row of said) later.set(row.inquiry_id, [...later.get(row.inquiry_id) ?? [], row.facts]);
  const answersByPackage: PilotPackageAnswers[] = [...new Set(answered.map((inquiry) => inquiry.package_code ?? ""))]
    .map((code) => answersFor(code, label(code), answered.filter((inquiry) => (inquiry.package_code ?? "") === code), later));
  const byPackage = new Map<string, PilotScheduleLine>();
  const lineOf = new Map<string, PilotScheduleLine>();
  for (const inquiry of answered) {
    if (!inquiry.package_code) continue;
    const line = scheduleFor(inquiry, label(inquiry.package_code), packages.get(inquiry.package_code), labels);
    lineOf.set(inquiry.id, line);
    const existing = byPackage.get(line.packageCode);
    if (!existing || (existing.week === null && line.week !== null)) byPackage.set(line.packageCode, { ...line });
  }
  // A package every answering firm declined has no schedule to wait for: say so, on the card and the line.
  const declinedBy = new Map(answersByPackage.flatMap((pkg) => pkg.offers.map((offer) => [offer.inquiryId, offer.declined] as const)));
  for (const card of cards) card.declined = declinedBy.get(card.id)?.reason ?? null;
  for (const pkg of answersByPackage) {
    const line = byPackage.get(pkg.packageCode);
    if (line && pkg.offers.length && pkg.offers.every((offer) => offer.declined)) {
      line.state = "declined";
      line.company = pkg.offers.length === 1 ? pkg.offers[0]!.company : null;
      line.note = pilotCopy.work.declinedNote(line.company);
    }
  }
  // Each firm's own place on the schedule, so an answer is never read against another firm's week.
  const asked = new Map(followups.filter((followup) => followup.approved_at !== null && followup.status !== "draft" &&
    !answers.some((row) => row.followup_id === followup.id)).map((followup) => [followup.inquiry_id, followup.approved_at!]));
  const drafted = new Set(followups.filter((followup) => followup.status === "draft" && followup.approved_at === null &&
    followup.forecast_revision_id === (inquiries.find((row) => row.id === followup.inquiry_id) && tipOf(inquiries.find((row) => row.id === followup.inquiry_id)!)?.id))
    .map((followup) => followup.inquiry_id));
  for (const pkg of answersByPackage) {
    for (const offer of pkg.offers) {
      const line = lineOf.get(offer.inquiryId);
      if (!line) continue;
      offer.week = line.week;
      offer.exposureWeeks = line.exposureWeeks;
      offer.scheduleState = offer.declined ? "declined" : line.state;
      offer.scheduleNote = offer.declined ? pilotCopy.work.declinedNote(offer.company) : line.note;
      offer.question = asked.has(offer.inquiryId)
        ? (unreadSince(offer.inquiryId, asked.get(offer.inquiryId)!) ? "unread" : "asked")
        : drafted.has(offer.inquiryId) ? "prepared" : null;
    }
  }
  // A draft is only on the screen while it is written against the week the record states now.
  const current = new Map(inquiries.map((inquiry) => [inquiry.id, tipOf(inquiry)?.id ?? null]));
  const liveDrafts = followups.filter((followup) => followup.status === "draft" &&
    followup.forecast_revision_id === current.get(followup.inquiry_id));
  const prepared = new Map(liveDrafts.map((followup) => [followup.inquiry_id,
    { id: followup.id, bodyText: followup.envelope.bodyText }]));
  // The newest reply is what a card names the condition from.
  const newestFacts = new Map([...later].map(([id, replies]) => [id, replies.at(-1)!]));
  let change: PilotChange | null = null;
  for (const inquiry of inquiries) {
    const question = prepared.get(inquiry.id);
    if (!question) continue;
    const candidate = changeFor(inquiry, label(inquiry.package_code), question,
      newestFacts.get(inquiry.id) ?? inquiry.register?.proposal.facts ?? []);
    if (candidate && (!change || (candidate.toWeek ?? 0) > (change.toWeek ?? 0))) change = candidate;
  }
  // A draft nobody approved has asked nothing yet, so it has no date it was asked and is not waiting on anyone.
  const items = followups.map((followup): PilotItem => {
    const inquiry = inquiries.find((row) => row.id === followup.inquiry_id);
    const answer = answers.find((row) => row.followup_id === followup.id) ?? null;
    return {
      id: followup.id,
      text: [label(inquiry?.package_code ?? null), oneLine(followup.envelope.selection ?? "").replace(/^./,
        (first) => first === first.toUpperCase() && first !== first.toLowerCase() ? first.toLowerCase() : first)]
        .filter(Boolean).join(" · "),
      who: inquiry?.envelope.counterparty?.company ?? "",
      label: label(inquiry?.package_code ?? null),
      subject: oneLine(followup.envelope.selection ?? "").replace(/^./,
        (first) => first === first.toUpperCase() && first !== first.toLowerCase() ? first.toLowerCase() : first),
      state: answer ? "answered" : "open",
      askedOn: followup.approved_at,
      answeredOn: answer?.created_at ?? null,
      replyArrivedOn: !answer && followup.approved_at !== null ? unreadSince(followup.inquiry_id, followup.approved_at) : null,
    };
  });
  const preparedCards = cards.filter((card) => card.status === "prepared");
  const first = preparedCards[0] ?? null;
  return {
    inquiries: cards,
    preparedAsk: first ? { asks: first.asked, returnBy: first.returnBy, attachments: first.attachments } : null,
    questions: liveDrafts.map((followup) => {
      const inquiry = inquiries.find((row) => row.id === followup.inquiry_id);
      return { id: followup.id, who: inquiry?.envelope.counterparty?.company ?? "",
        label: label(inquiry?.package_code ?? null), bodyText: followup.envelope.bodyText };
    }),
    answers: answersByPackage,
    schedule: [...byPackage.values()].sort((left, right) => (left.needByWeek ?? 999) - (right.needByWeek ?? 999)),
    change,
    items,
  };
}
