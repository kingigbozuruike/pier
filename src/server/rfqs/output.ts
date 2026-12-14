import { DELIVERY_BASES, type DeliveryBasis } from "../packages/options";

export const RFQ_GENERATOR_VERSION = "rfq-text-1";

export interface RfqOutputLine {
  itemRef: string | null;
  description: string;
  spec: string | null;
  quantity: string;
  unit: string;
  notes: string | null;
}

export interface RfqOutputInput {
  reference: string;
  revisionNo: number;
  buyerName: string;
  buyerOrgName: string;
  projectName: string;
  packageName: string;
  currency: string | null;
  supplierName: string;
  recipientName: string | null;
  recipientEmail: string | null;
  needBy: string | null;
  deliveryBasis: DeliveryBasis | null;
  deliveryLocation: string | null;
  deliveryNotes: string | null;
  respondBy: string | null;
  buyerNote: string | null;
  lines: RfqOutputLine[];
}

/** What must be filled in before the RFQ can be finalised, keyed by field. */
export function rfqBlockers(input: RfqOutputInput): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input.recipientName || !input.recipientEmail) out.contactId = "Choose who at the supplier this RFQ goes to";
  if (!input.needBy) out.needBy = "Enter the need-by date";
  if (!input.deliveryBasis) out.deliveryBasis = "Choose the delivery basis";
  else if (input.deliveryBasis !== "supplier_pickup" && !input.deliveryLocation) {
    out.deliveryLocation = "Enter where the materials are delivered";
  }
  if (input.deliveryBasis === "other" && !input.deliveryNotes) {
    out.deliveryNotes = "Describe the delivery basis in the notes";
  }
  if (input.lines.length === 0) out.lines = "Request at least one line from this supplier";
  if (!input.currency) out.currency = "The package has no currency";
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** 2027-02-15 -> "15 Feb 2027": unambiguous for readers who write dates either way round. */
export function longDate(date: string): string {
  const [y, m, d] = date.split("-");
  return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`;
}

/** Supplier-facing text is one line per field: user text must not fake extra lines or sections. */
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/**
 * The exact text the buyer sends. Deterministic: the same inputs always give
 * the same bytes. It contains this supplier's lines only, and nothing about
 * other suppliers, estimates or budgets.
 */
export function renderRfq(input: RfqOutputInput): string {
  const ref = `${input.reference} rev ${input.revisionNo}`;
  const out: string[] = [];
  out.push(`Subject: Request for quote ${ref} - ${oneLine(input.packageName)} - ${oneLine(input.projectName)}`);
  out.push(`To: ${oneLine(input.recipientName ?? "")} <${input.recipientEmail ?? ""}>`);
  out.push("");
  out.push(`Hello ${oneLine(input.recipientName ?? "")},`);
  out.push("");
  out.push(
    `${input.buyerOrgName} is requesting a quote from ${oneLine(input.supplierName)} for the materials below, for ${oneLine(input.projectName)}.`,
  );
  out.push(`Please put the reference ${ref} on your quote and in your reply.`);
  if (input.buyerNote) {
    out.push("");
    out.push(...input.buyerNote.split(/\r?\n/).map((l) => l.trimEnd()));
  }
  out.push("");
  out.push(`REQUESTED MATERIALS (${input.lines.length} ${input.lines.length === 1 ? "line" : "lines"})`);
  input.lines.forEach((line, index) => {
    out.push("");
    out.push(`${index + 1}. ${line.itemRef ? `[${oneLine(line.itemRef)}] ` : ""}${oneLine(line.description)}`);
    out.push(`   Quantity: ${line.quantity} ${oneLine(line.unit)}`);
    if (line.spec) out.push(`   Specification: ${oneLine(line.spec)}`);
    if (line.notes) out.push(`   Note: ${oneLine(line.notes)}`);
  });
  out.push("");
  out.push("DELIVERY");
  out.push(`Needed on site by: ${input.needBy ? longDate(input.needBy) : ""}`);
  out.push(`Delivery basis: ${input.deliveryBasis ? DELIVERY_BASES[input.deliveryBasis] : ""}`);
  if (input.deliveryLocation) out.push(`Location: ${oneLine(input.deliveryLocation)}`);
  if (input.deliveryNotes) out.push(`Delivery notes: ${oneLine(input.deliveryNotes)}`);
  out.push("");
  out.push("PLEASE INCLUDE IN YOUR QUOTE");
  out.push("- Coverage: every line and quantity you are quoting. Say which lines you cannot supply or can only supply in part.");
  out.push(`- Pricing: unit price and what it is per (each, foot, box of 100...) for every line, in ${input.currency ?? ""}.`);
  out.push("- Freight, tax and other charges: list each one separately and say whether it is included in your prices. If there is none, say so.");
  out.push("- Substitutions: quote as specified. If you offer an alternate, list it separately, label it as an alternate, and name the product.");
  out.push("- Availability and lead time: the lead time for each line and what starts it (order, approved submittals, deposit...).");
  out.push("- Validity: the date your prices are good until.");
  out.push("- Your quote number and date.");
  out.push("");
  if (input.respondBy) out.push(`Please reply by ${longDate(input.respondBy)}.`);
  out.push("This is a request for pricing only. It is not an order or a commitment to buy.");
  out.push("");
  out.push("Thank you,");
  out.push(input.buyerName);
  out.push(input.buyerOrgName);
  return out.join("\n") + "\n";
}
