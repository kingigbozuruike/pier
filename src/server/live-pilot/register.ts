import type { LiveContext } from "../gc-intake/gmail-live-test";
import { comparePackage } from "../gc-intake/live-comparison";
import { pilotCopy } from "./copy";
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
  sentOn: Date | null;
  answeredOn: Date | null;
}

export interface PilotOffer {
  inquiryId: string;
  company: string;
  receivedOn: Date | null;
  leadWeeks: number | null;
  /** The lead time this firm gave before its latest answer, when it has revised it. */
  previousWeeks: number | null;
  basis: string | null;
  certainty: string | null;
  price: { amount: string; currency: string; basis: string } | null;
  exclusions: string | null;
  /** The condition the trade put on its lead time, when it gave one: the figure is then unconfirmed. */
  condition: string | null;
  gaps: string[];
}

export interface PilotPackageAnswers {
  packageCode: string;
  label: string;
  offers: PilotOffer[];
  comparison: "none" | "one" | "comparable" | "not_like_for_like";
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
  state: "forecast" | "waiting" | "dependency";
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
  state: "open" | "answered";
  askedOn: Date | null;
  answeredOn: Date | null;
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

const conditionOf = (note: string | undefined) => (note?.trim() ? oneLine(note) : null);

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
    sentOn: inquiry.approved_at,
    answeredOn: inquiry.register_reviewed_at,
  };
}

/**
 * One firm's answer as the trade stated it: the lead time and the week it lands in, the price with the
 * basis it was stated on, what it excludes, and the facts it did not give. A gap is listed, never
 * filled in.
 */
function offerOf(inquiry: InquiryRow): PilotOffer {
  const facts = inquiry.register?.proposal.facts ?? [];
  const lead = provisional(facts, "lead_weeks");
  const basis = provisional(facts, "lead_basis");
  const certainty = provisional(facts, "certainty");
  const exclusions = provisional(facts, "exclusions");
  const amount = provisional(facts, "unit_price");
  const currency = provisional(facts, "price_currency");
  const priceBasis = provisional(facts, "price_basis");
  const tip = tipOf(inquiry);
  const previous = inquiry.forecast_revisions.find((item) => item.id === tip?.priorRevisionId) ?? null;
  const previousLead = previous ? found(previous.evidence.leadWeeks) : null;
  // The figure the trade stands behind now is the one the accepted revision carries, not the first answer
  // the register was written from: otherwise this line states one lead time and the schedule another.
  const leadWeeks = (tip ? found(tip.evidence.leadWeeks) : null) ?? weeks(lead);
  return {
    inquiryId: inquiry.id,
    company: inquiry.envelope.counterparty?.company ?? inquiry.envelope.to,
    receivedOn: inquiry.approved_at,
    leadWeeks,
    previousWeeks: previousLead !== null && previousLead !== leadWeeks ? previousLead : null,
    basis,
    certainty,
    price: amount !== null && currency !== null && priceBasis !== null
      ? { amount, currency, basis: priceBasis } : null,
    exclusions,
    condition: conditionOf(tip?.qualifications?.leadWeeks
      ?? facts.find((item) => item.field === "lead_weeks" && item.state === "provisional")?.qualification),
    gaps: [
      ...(leadWeeks === null ? [pilotCopy.work.gapLead] : []),
      ...(basis === null ? [pilotCopy.work.gapBasis] : []),
      ...(certainty === null ? [pilotCopy.work.gapCertainty] : []),
      ...(exclusions === null ? [pilotCopy.work.gapExclusions] : []),
      ...(amount === null || currency === null || priceBasis === null ? [pilotCopy.work.gapPrice] : []),
    ],
  };
}

/** One package's answers, compared only where the register would compare them. */
function answersFor(packageCode: string, label: string, inquiries: InquiryRow[]): PilotPackageAnswers {
  const offers = inquiries.map(offerOf);
  const compared = comparePackage(inquiries.map((inquiry) => ({
    id: inquiry.id,
    counterparty: inquiry.envelope.counterparty
      ? { ...inquiry.envelope.counterparty, approved: !!inquiry.contact_id } : null,
    recipient: inquiry.envelope.to,
    reviewed: !!inquiry.register_reviewed_by,
    facts: inquiry.register?.proposal.facts ?? [],
  })));
  const state = compared.state === "comparable" ? "comparable" as const
    : compared.state === "single" ? "one" as const
      : compared.state === "incomparable" ? "not_like_for_like" as const : "none" as const;
  return { packageCode, label, offers, comparison: state, comparisonNote: pilotCopy.work.comparison[state] };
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
  const lead = found(tip?.evidence.leadWeeks as PilotReplyFact<number> | undefined) ?? null;
  const dependencyKind = baseline?.dependency.kind ?? null;
  const dependencyLabel = pkg?.dependsOn ? labels.get(pkg.dependsOn) ?? pkg.dependsOn : null;
  const base = { packageCode: inquiry.package_code ?? "", label, needByWeek, leadWeeks: lead,
    company: inquiry.envelope.counterparty?.company ?? null, certainty: found(tip?.evidence.certainty as
      PilotReplyFact<string> | undefined) ?? null, conditional: tip?.conditionalLead === true };
  if (!inquiry.forecast_baseline) {
    return { ...base, week: null, exposureWeeks: null,
      state: dependencyLabel ? "dependency" : "waiting",
      note: dependencyLabel ? pilotCopy.work.waitingOn(dependencyLabel) : pilotCopy.work.waitingLead };
  }
  if (dependencyKind === "unknown" || !forecast) {
    return { ...base, week: null, exposureWeeks: null, state: "dependency",
      note: dependencyLabel ? pilotCopy.work.waitingOn(dependencyLabel) : pilotCopy.work.waitingLead };
  }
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
  const answered = inquiries.filter((inquiry) => inquiry.register_reviewed_by);
  const answersByPackage: PilotPackageAnswers[] = [...new Set(answered.map((inquiry) => inquiry.package_code ?? ""))]
    .map((code) => answersFor(code, label(code), answered.filter((inquiry) => (inquiry.package_code ?? "") === code)));
  const byPackage = new Map<string, PilotScheduleLine>();
  for (const inquiry of answered) {
    if (!inquiry.package_code) continue;
    const line = scheduleFor(inquiry, label(inquiry.package_code), packages.get(inquiry.package_code), labels);
    const existing = byPackage.get(line.packageCode);
    if (!existing || (existing.week === null && line.week !== null)) byPackage.set(line.packageCode, line);
  }
  // A draft is only on the screen while it is written against the week the record states now.
  const current = new Map(inquiries.map((inquiry) => [inquiry.id, tipOf(inquiry)?.id ?? null]));
  const liveDrafts = followups.filter((followup) => followup.status === "draft" &&
    followup.forecast_revision_id === current.get(followup.inquiry_id));
  const prepared = new Map(liveDrafts.map((followup) => [followup.inquiry_id,
    { id: followup.id, bodyText: followup.envelope.bodyText }]));
  // What each trade said most recently, so a card names the condition the trade itself attached.
  const { rows: said } = await ctx.db.query<{ inquiry_id: string; facts: PilotFact[] }>(
    `select f.inquiry_id, v.reviewed_register->'proposal'->'facts' as facts
       from gc_gmail_followup_replies r join gc_gmail_test_followups f on f.id = r.followup_id
       join gc_gmail_followup_reviews v on v.reply_id = r.id
       join gc_gmail_test_inquiries i on i.id = f.inquiry_id
      where (f.org_id,f.binding_id) = ($1,$2) and i.project_id = $3
      order by r.created_at, r.id`, [...bindingScope(ctx), projectId]);
  const newestFacts = new Map<string, PilotFact[]>();
  for (const row of said) newestFacts.set(row.inquiry_id, row.facts);
  let change: PilotChange | null = null;
  for (const inquiry of inquiries) {
    const question = prepared.get(inquiry.id);
    if (!question) continue;
    const candidate = changeFor(inquiry, label(inquiry.package_code), question,
      newestFacts.get(inquiry.id) ?? inquiry.register?.proposal.facts ?? []);
    if (candidate && (!change || (candidate.toWeek ?? 0) > (change.toWeek ?? 0))) change = candidate;
  }
  const items = followups.map((followup): PilotItem => {
    const inquiry = inquiries.find((row) => row.id === followup.inquiry_id);
    const answer = answers.find((row) => row.followup_id === followup.id) ?? null;
    return {
      id: followup.id,
      text: [label(inquiry?.package_code ?? null), oneLine(followup.envelope.selection ?? "").replace(/^./,
        (first) => first === first.toUpperCase() && first !== first.toLowerCase() ? first.toLowerCase() : first)]
        .filter(Boolean).join(" · "),
      who: inquiry?.envelope.counterparty?.company ?? "",
      state: answer ? "answered" : "open",
      askedOn: followup.approved_at ?? followup.created_at,
      answeredOn: answer?.created_at ?? null,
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
