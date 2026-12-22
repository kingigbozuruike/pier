import { describe, expect, it } from "vitest";
import { buildMessage, safeFilename } from "../../src/server/gc-intake/inquiry-mime";
import { composeInquiryBody, validateInquiryOpening, type InquiryGrounding } from "../../src/server/gc-intake/inquiry-draft";

const grounding: InquiryGrounding = {
  projectName: "Summit Office Development", jobReference: "SUM-104",
  packageLabel: "Structural steel framing", packageCode: "steel",
  scope: "Structural steel framing for levels 1-9, Phase 1 delivery at week 48", scopeSource: "architect-schematic-design.pdf · line 12",
  needBy: "week 48 (2027-11-29)", readiness: "schematic", dependsOn: null,
  informationNeeded: ["Structural steel framing: the documents state no quantity."],
  counterpart: { company: "Kestrel Iron Works LLC", contactName: "Dale Brannigan", trade: "Structural steel" },
  documentNames: ["architect-schematic-design.pdf"], returnBy: "2027-01-15",
};

const answer = (opening: string) => ({
  stop_reason: "end_turn" as const,
  content: [{ type: "text" as const, text: JSON.stringify({ opening }) }],
});
const grounded = "Thank you for taking a look at the structural steel framing for Summit Office Development. "
  + "The drawings are at schematic stage, so this is a preliminary conversation about lead time and budget rather than a bid.";

describe("the inquiry draft is held to the facts it was given", () => {
  it("accepts an opening that quotes the cited scope and adds no figure", () => {
    expect(validateInquiryOpening(answer(grounded), grounding)).toBe(grounded);
  });

  it("refuses an opening that states a figure the documents do not", () => {
    expect(() => validateInquiryOpening(answer(`${grounded} We expect 40 weeks of mill time.`), grounding))
      .toThrow("stated a figure the documents do not");
  });

  it("accepts a figure the scope itself cites", () => {
    const withWeek = `${grounded} The delivery we are planning around is week 48.`;
    expect(validateInquiryOpening(answer(withWeek), grounding)).toContain("week 48");
  });

  it("refuses an opening that never names the package scope", () => {
    expect(() => validateInquiryOpening(answer("Thank you for taking a look at this package for Summit Office Development. "
      + "The drawings are at schematic stage, so this is a preliminary conversation about lead time rather than a bid."), grounding))
      .toThrow("does not quote the cited package scope");
  });

  it("refuses a link, non-ASCII text, an over-long opening and a short one", () => {
    expect(() => validateInquiryOpening(answer(`${grounded} See https://example.invalid for the drawings.`), grounding))
      .toThrow("carried a link");
    expect(() => validateInquiryOpening(answer(`${grounded} \u2192 Dale`), grounding)).toThrow("cannot be sent");
    expect(() => validateInquiryOpening(answer(`${grounded} ${"steel ".repeat(300)}`), grounding))
      .toThrow("outside the reviewable length");
    expect(() => validateInquiryOpening(answer("Structural steel framing?"), grounding)).toThrow("outside the reviewable length");
  });

  it("writes typographic punctuation as the plain characters it stands for instead of refusing the opening", () => {
    const typographic = grounded.replace(/\.$/, "") + " \u2014 as the \u201cscope\u201d states\u2026 it\u2019s open\u00a0still.";
    const clean = validateInquiryOpening(answer(typographic), grounding);
    expect(clean).toContain(' - as the "scope" states... it\'s open still.');
    expect(clean).toMatch(/^[\x20-\x7e\n]+$/);
  });

  it("composes the exact body with the cited facts and the questions the reply reader can read back", () => {
    const body = composeInquiryBody(grounded, grounding);
    expect(body).toContain("Scope per the documents: Structural steel framing for levels 1-9");
    expect(body).toContain("Required on site: week 48 (2027-11-29)");
    expect(body).toContain("Design maturity: schematic design");
    expect(body).toContain("Attached for reference: architect-schematic-design.pdf");
    expect(body).toContain("Please reply in this thread by 2027-01-15");
    expect(body).toContain("Lead weeks: <number>");
    expect(body).toContain("This is a preliminary lead-time and budget inquiry, not an RFQ, order or authorization to proceed.");
    expect(body).not.toMatch(/(?<!\r)\n/);
  });
});

describe("the exact message", () => {
  const base = { from: "pilot@example.invalid", to: "trade@example.invalid", subject: "Summit SUM-104 - steel",
    rfcMessageId: "<pier-1@pier.local>", bodyText: "Line one.\nLine two." };

  it("is a plain text message when nothing is attached", () => {
    const raw = Buffer.from(buildMessage({ ...base, attachments: [] }), "base64url").toString();
    expect(raw).toContain("Content-Type: text/plain; charset=UTF-8");
    expect(raw).toContain("Line one.\r\nLine two.");
    expect(raw).not.toContain("multipart");
  });

  it("carries each approved document as its own named part", () => {
    const raw = Buffer.from(buildMessage({ ...base, attachments: [{ filename: "architect-schematic-design.pdf",
      contentType: "application/pdf", sha256: "a".repeat(64), bytes: Buffer.from("%PDF-1.7 test") }] }), "base64url").toString();
    expect(raw).toContain("Content-Type: multipart/mixed; boundary=\"pier-");
    expect(raw).toContain("Content-Type: application/pdf; name=\"architect-schematic-design.pdf\"");
    expect(raw).toContain("Content-Disposition: attachment; filename=\"architect-schematic-design.pdf\"");
    expect(raw).toContain(Buffer.from("%PDF-1.7 test").toString("base64"));
    expect(raw).toContain("Line one.");
  });

  it("reads back as the parts it claims to be", () => {
    const pdf = Buffer.from("%PDF-1.7 summit schematic, second revision");
    const csv = Buffer.from("row_type,id\nmilestone,M-03\n");
    const raw = Buffer.from(buildMessage({ ...base, attachments: [
      { filename: "architect-schematic-design.pdf", contentType: "application/pdf", sha256: "a".repeat(64), bytes: pdf },
      { filename: "milestone-schedule.csv", contentType: "text/csv", sha256: "b".repeat(64), bytes: csv },
    ] }), "base64url").toString();
    // Split the way a mail client does: headers, then each boundary-delimited part with its own headers.
    const body = raw.slice(raw.indexOf("\r\n\r\n") + 4);
    const boundary = /boundary="([^"]+)"/.exec(raw)![1]!;
    const parts = body.split(`--${boundary}`).slice(1, -1).map((part) => {
      const [head, ...rest] = part.replace(/^\r\n/, "").split("\r\n\r\n");
      const headers = Object.fromEntries(head!.split("\r\n").map((line) => {
        const separator = line.indexOf(":");
        return [line.slice(0, separator).toLowerCase(), line.slice(separator + 1).trim()];
      }));
      return { headers, payload: rest.join("\r\n\r\n").replace(/\r\n$/, "") };
    });
    expect(parts.map((part) => part.headers["content-type"])).toEqual([
      "text/plain; charset=UTF-8", 'application/pdf; name="architect-schematic-design.pdf"',
      'text/csv; name="milestone-schedule.csv"']);
    expect(parts[0]!.payload).toContain("Line one.");
    expect(Buffer.from(parts[1]!.payload, "base64")).toEqual(pdf);
    expect(Buffer.from(parts[2]!.payload, "base64")).toEqual(csv);
    expect(parts[1]!.headers["content-disposition"]).toBe('attachment; filename="architect-schematic-design.pdf"');
    expect(parts.every((part) => part.headers["content-transfer-encoding"] === "base64" || part === parts[0])).toBe(true);
  });

  it("keeps a filename that would break a header inside quotes", () => {
    expect(safeFilename('plan "rev B"/site:2.pdf')).toBe("plan _rev B__site_2.pdf");
    expect(safeFilename("")).toBe("document");
  });
});
