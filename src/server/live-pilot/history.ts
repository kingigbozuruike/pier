import { pilotCopy } from "./copy";
import type { PilotWork } from "./register";

/**
 * What was asked and what came back, one line each, oldest first: a request, the answer to it (or that the
 * firm declined) and each question that followed. A draft nobody has approved has asked nothing yet and is
 * not in it.
 */
export function pilotHistory(work: PilotWork) {
  const entries = work.inquiries.flatMap((inquiry) => [
    ...(inquiry.sentOn ? [{ id: `${inquiry.id}-sent`, when: inquiry.sentOn,
      line: pilotCopy.history.sent(inquiry.company, inquiry.label) }] : []),
    ...(inquiry.replyArrivedOn
      ? [{ id: `${inquiry.id}-unread`, when: inquiry.replyArrivedOn, line: pilotCopy.history.replyUnread(inquiry.company) }] : []),
    ...(inquiry.status === "answered"
      ? [{ id: `${inquiry.id}-answered`, when: inquiry.answeredOn,
        line: inquiry.declined !== null ? pilotCopy.history.declined(inquiry.company) : pilotCopy.history.answered(inquiry.company) }] : []),
  ]).concat(work.items.filter((item) => item.askedOn !== null).flatMap((item) => [
    { id: `${item.id}-asked`, when: item.askedOn, line: pilotCopy.history.questionAsked(item.who, item.label, item.subject) },
    ...(item.state === "answered"
      ? [{ id: `${item.id}-answered`, when: item.answeredOn ?? item.askedOn, line: pilotCopy.history.questionAnswered(item.who, item.label) }]
      : []),
    ...(item.replyArrivedOn
      ? [{ id: `${item.id}-unread`, when: item.replyArrivedOn, line: pilotCopy.history.questionReplyUnread(item.who, item.label) }] : []),
  ]));
  return entries.map((entry, index) => ({ entry, index }))
    .sort((left, right) => (left.entry.when?.getTime() ?? Infinity) - (right.entry.when?.getTime() ?? Infinity) || left.index - right.index)
    .map(({ entry }) => entry);
}
