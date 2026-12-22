import { describe, expect, it } from "vitest";
import { buildMessage, documentContentType, safeFilename } from "../../src/server/gc-intake/inquiry-mime";
import {
  composeInquiryBody, distinctOpenItems, longDate, needByLabel, type InquiryGrounding,
} from "../../src/server/gc-intake/inquiry-draft";
import { pickScope } from "../../src/server/gc-intake/inquiry-plan";

const grounding: InquiryGrounding = {
  projectName: "Summit Office Development", jobReference: "SUM-104",
  packageLabel: "Structural steel framing", packageCode: "steel",
  scope: "Structural steel framing and steel deck",
  needBy: "week 48 (2027-11-29)", readiness: "schematic", dependsOn: null,
  informationNeeded: ["ST-02 Column and beam sizing and mill order list, owed by Structural engineer in project week 12",
    "ST-03 Connection design criteria, owed by Structural engineer in project week 16"],
  counterpart: { company: "Kestrel Iron Works LLC", contactName: "Dale Brannigan", trade: "Structural steel" },
  documentNames: ["owner-program.pdf", "milestone-schedule.csv"], returnBy: "2027-01-15",
};

describe("the inquiry body states each fact once, in the trade's own terms", () => {
  const body = composeInquiryBody(grounding);
  const text = body.replaceAll("\r\n", "\n");
  const count = (pattern: RegExp) => (text.match(pattern) ?? []).length;

  it("says who we are, the job, the package, what is open, what is needed and by when", () => {
    expect(text).toContain("Hello Dale,");
    expect(text).toContain("We are the general contractor on Summit Office Development (SUM-104). "
      + "We are asking Kestrel Iron Works LLC for a preliminary lead time and an indicative budget for the Structural steel framing package, "
      + "and the project documents are attached.");
    expect(text).toContain("Scope: Structural steel framing and steel deck\n");
    expect(text).toContain("Required on site: Project week 48 (29 November 2027)");
    expect(text).toContain("Design status: schematic design");
    expect(text).toContain("Please reply in this thread by 15 January 2027, or say if you cannot, with one line for each item:");
  });

  it("names no file, no line, no source reconciliation and no placeholder", () => {
    expect(text).not.toMatch(/\.(pdf|csv|xlsx|txt)\b/i);
    expect(text).not.toMatch(/\bline \d+/i);
    expect(text).not.toMatch(/conflict|disagree|reconcil|documents currently|per the documents/i);
    expect(text).not.toMatch(/[<>]/);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("states the scope, the maturity, the date and the not-an-RFQ note once each", () => {
    expect(count(/structural steel framing and steel deck/gi)).toBe(1);
    expect(count(/schematic/gi)).toBe(1);
    expect(count(/week 48/gi)).toBe(1);
    expect(count(/RFQ/g)).toBe(1);
    expect(count(/preliminary/gi)).toBe(2);
  });

  it("keeps the short list of items to answer, in plain words", () => {
    for (const label of ["Lead weeks:", "Lead basis:", "Certainty:", "Exclusions:", "Price (optional, indicative only):"]) {
      expect(text).toContain(`\n${label} `);
    }
    expect(text).toContain("Certainty: estimate or commitment");
    expect(body).not.toMatch(/(?<!\r)\n/);
  });

  it("lists an open item once however many places named it", () => {
    const repeated = composeInquiryBody({ ...grounding, informationNeeded: [
      "ST-02 Column and beam sizing and mill order list, owed by Structural engineer in project week 12",
      "ST-02 Column and beam sizing, owed by Structural engineer", "Structural steel framing: the documents state no quantity.",
      "Structural steel framing: the documents state no quantity"] }).replaceAll("\r\n", "\n");
    expect(repeated.match(/ST-02/g)).toHaveLength(1);
    expect(repeated.match(/state no quantity/g)).toHaveLength(1);
    expect(distinctOpenItems(["A-1 one", "A-1 two", "plain", "plain"])).toEqual(["A-1 one", "plain"]);
  });

  it("leaves out what it has not got and adds no work the documents do not state", () => {
    const bare = composeInquiryBody({ ...grounding, needBy: null, readiness: null, informationNeeded: [], documentNames: [] })
      .replaceAll("\r\n", "\n");
    expect(bare).not.toMatch(/Required on site|Design status|Still open|attached/);
    expect(text).not.toMatch(/erect|install/i);
    expect(composeInquiryBody({ ...grounding, dependsOn: "steel" })).toContain("Depends on: steel being released first");
  });

  it("ends with the sender's signature only when there is one", () => {
    expect(text.trimEnd().endsWith("authorization to proceed.")).toBe(true);
    const signed = composeInquiryBody({ ...grounding, signature: ["Morgan Ellis", "Breakwater Construction Group"] }).replaceAll("\r\n", "\n");
    expect(signed).toMatch(/proceed\.\n\nThank you,\nMorgan Ellis\nBreakwater Construction Group$/);
  });

  it("writes dates the way a person reads them", () => {
    expect(needByLabel("week 48 (2027-11-29)")).toBe("Project week 48 (29 November 2027)");
    expect(needByLabel("week 54")).toBe("Project week 54");
    expect(needByLabel("2028-01-10")).toBe("10 January 2028");
    expect(longDate("2026-12-29")).toBe("29 December 2026");
    expect(longDate("soon")).toBe("soon");
  });
});

describe("the type a document goes out as", () => {
  it("keeps a stored type and reads an unknown one from the name and the first bytes", () => {
    expect(documentContentType("a.pdf", "application/pdf")).toBe("application/pdf");
    expect(documentContentType("owner-program.pdf", "application/octet-stream", Buffer.from("%PDF-1.7 x"))).toBe("application/pdf");
    expect(documentContentType("owner-program.PDF", "application/octet-stream")).toBe("application/pdf");
    expect(documentContentType("milestone-schedule.csv", "application/octet-stream")).toBe("text/csv");
    expect(documentContentType("notes.pdf", "application/octet-stream", Buffer.from("not a pdf"))).toBe("application/octet-stream");
    expect(documentContentType("blob.bin", "")).toBe("application/octet-stream");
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

describe("the scope an inquiry quotes", () => {
  const wording = (text: string) => ({ value: { text }, evidence: [] });
  it("is a wording that names the package in full and states no figure, else the fullest name", () => {
    const steel = ["Structural steel", "Structural steel framing"];
    expect(pickScope([wording("tower above Level 1"), wording("Structural steel framing and steel deck")], steel).text)
      .toBe("Structural steel framing and steel deck");
    expect(pickScope([wording("Mill order and fabrication follow the column sizes on the structural mill order list")], steel).text)
      .toBe("Structural steel framing");
    expect(pickScope([wording("The continuous bus rating waits for the utility letter")], ["Switchgear", "Electrical switchgear"]).text)
      .toBe("Electrical switchgear");
    expect(pickScope([wording("Roof assembly to meet a 30-year manufacturer warranty with a 20-year guarantee")], ["Roofing", "Roof assembly"]).text)
      .toBe("Roof assembly");
    expect(pickScope([wording("Curtain wall solar heat gain coefficient 0.28 maximum")], ["Glazing", "Curtain wall and glazing"]).text)
      .toBe("Curtain wall and glazing");
    expect(pickScope([], ["Cooling"]).text).toBe("Cooling");
  });
});
