import { csvCell } from "../gc-intake/register-export";
import { formatCalendarDate, pilotCopy } from "./copy";
import type { PilotOffer, PilotWork } from "./register";

/**
 * The register as a person keeps it: one row for each firm that was asked, grouped by package, in the words
 * the screen uses, with the firm's own lead time, the week it puts the package on site and the exposure
 * against the need. Every cell is something the screen shows; ids, digests, approvals and rule versions are
 * a separate technical record that nobody opening this in a spreadsheet is asked to read.
 */
export const pilotRegisterHeader = ["Package", "Firm", "Status", "Need-by week", "Lead time (weeks)", "Forecast week",
  "Against the need", "Stated as", "Not confirmed", "Reply asked by", "Reply received", "Next action"] as const;

export const pilotRowStatus = {
  declined: "Declined", late: "Late", onTime: "On time", waitsOnAnother: "Waiting on another package",
  noWeekYet: "No week yet", noLead: "No lead time given", waitingForAnswer: "Waiting for an answer", unclear: "Send not confirmed",
  replyUnread: "Reply arrived, not read yet",
} as const;

const day = (value: string | Date | null | undefined) =>
  value ? formatCalendarDate(typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10)) : "";

function statusOf(offer: PilotOffer) {
  if (offer.declined) return pilotRowStatus.declined;
  if (offer.week !== null) return (offer.exposureWeeks ?? 0) > 0 ? pilotRowStatus.late : pilotRowStatus.onTime;
  // The status is the schedule's own state for this firm, so it cannot say one thing while the sentence beside it says another.
  return offer.scheduleState === "dependency" ? pilotRowStatus.waitsOnAnother
    : offer.leadWeeks === null ? pilotRowStatus.noLead : pilotRowStatus.noWeekYet;
}

function nextAction(offer: PilotOffer, company: string) {
  if (offer.declined) return "Nothing to chase: the firm declined";
  if (offer.question === "unread") return "Open the reply in the mailbox";
  if (offer.question === "asked") return `Wait for ${company}'s answer to our question`;
  if (offer.question === "prepared") return `Approve and send the question to ${company}`;
  if (offer.week === null) {
    if (offer.scheduleState === "dependency") return "Wait: the plan starts this after another package";
    return offer.leadWeeks === null ? `Ask ${company} for a lead time` : "Wait: nothing places this on the schedule yet";
  }
  if ((offer.exposureWeeks ?? 0) === 0) return "Nothing needed now";
  return offer.condition ? `Ask ${company} to confirm the condition in writing` : "Decide what to ask next";
}

/** One line of cells for each firm that has been sent a request, in the order the schedule needs the packages. */
export function pilotRegisterRows(work: PilotWork) {
  const needBy = new Map(work.schedule.map((line) => [line.packageCode, line.needByWeek] as const));
  const offers = new Map(work.answers.flatMap((pkg) => pkg.offers.map((offer) => [offer.inquiryId, offer] as const)));
  return work.inquiries.filter((card) => card.status !== "prepared")
    .sort((left, right) => (needBy.get(left.packageCode) ?? 999) - (needBy.get(right.packageCode) ?? 999)
      || left.label.localeCompare(right.label) || left.company.localeCompare(right.company))
    .map((card) => {
      const offer = offers.get(card.id) ?? null;
      const need = needBy.get(card.packageCode) ?? null;
      if (!offer && card.replyArrivedOn) {
        return [card.label, card.company, pilotRowStatus.replyUnread, need ?? "", "", "", "", "", pilotCopy.work.replyArrivedNote,
          day(card.returnBy), day(card.replyArrivedOn), "Open the reply in the mailbox"];
      }
      if (!offer) {
        const unclear = card.status === "unclear";
        return [card.label, card.company, unclear ? pilotRowStatus.unclear : pilotRowStatus.waitingForAnswer, need ?? "", "", "",
          unclear ? pilotCopy.work.unclear : "No answer yet.", "", "", day(card.returnBy), "",
          unclear ? "Check Sent mail to see whether it went" : `Wait for ${card.company}'s answer`];
      }
      return [card.label, card.company, statusOf(offer), need ?? "", offer.leadWeeks ?? "", offer.week ?? "",
        offer.scheduleNote,
        offer.declined ? "" : offer.certainty === "commitment" ? "Commitment" : offer.certainty === "estimate" ? "Estimate" : "", offer.declined ? "" : offer.condition ?? "",
        day(card.returnBy), day(card.answeredOn),
        card.replyArrivedOn && !offer.declined ? "Open the reply in the mailbox" : nextAction(offer, card.company)];
    });
}

/** The register the pilot screen offers, as a download: the same firms and the same words as the screen. */
export function exportPilotRegisterCsv(work: PilotWork) {
  return [pilotRegisterHeader.join(","), ...pilotRegisterRows(work).map((cells) => cells.map(csvCell).join(","))]
    .join("\r\n") + "\r\n";
}
