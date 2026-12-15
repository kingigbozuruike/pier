import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import { isCalendarDate } from "../dates";
import { compareDecimals, decimalsEqual, extend, isPlainDecimal, isPositive, negate, roundMoney, sumMoney } from "../money";
import { CURRENCIES } from "../packages/options";
import { ADJUSTMENTS } from "./options";

export const QUOTE_PARSER_VERSION = "pier-quote-v1";
const MAX_TEXT = 32_000;
const MAX_PDF_BYTES = 512 * 1024;

export function currentEmailText(text: string) {
  return text.split(/^\s*(?:>|On .+ wrote:|-----Original Message-----)/mi, 1)[0] ?? "";
}

export async function readQuotePdf(bytes: Buffer): Promise<string | null> {
  if (bytes.length > MAX_PDF_BYTES || !bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))
    || !/%%EOF\s*$/.test(bytes.subarray(-32).toString("latin1"))) return null;
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdfRoot = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  const task = getDocument({
    data: Uint8Array.from(bytes), stopAtErrors: true, disableFontFace: true, enableXfa: false, useWorkerFetch: false,
    standardFontDataUrl: join(pdfRoot, "standard_fonts") + sep,
  });
  try {
    const pdf = await task.promise;
    if (pdf.numPages !== 1) return null;
    const page = await pdf.getPage(1);
    const reader = page.streamTextContent().getReader();
    let text = "";
    try {
      for (let lastY: number | undefined;;) {
        const { done, value } = await reader.read();
        if (done) return text;
        for (const item of value.items) {
          if (!("str" in item)) continue;
          const y = item.transform[5];
          if (lastY !== undefined && y !== lastY && !text.endsWith("\n")) text += "\n";
          text += item.str + (item.hasEOL ? "\n" : "");
          if (text.length > MAX_TEXT) return null;
          lastY = y;
        }
      }
    } finally {
      await reader.cancel();
    }
  } catch {
    return null;
  } finally {
    await task.destroy();
  }
}

interface Requested {
  id: string;
  position: number;
  description: string;
  quantity: string;
  unit: string;
}

export function parseInboundQuote(
  text: string, source: string, rfq: { reference: string; currency: string; needBy: string | null; requested: Requested[] },
) {
  const fail = (reason: string) => ({ reason } as const);
  if (text.length > MAX_TEXT) return fail("quote_text_too_large");
  const fields = new Map<string, { value: string; sourceRef: string }>();
  const quoted = new Map<number, { quantity: string; unit: string; unitPrice: string; sourceRef: string }>();
  const allowed = new Set(["RFQ", "Currency", "Scope", "Delivery", "Freight", "Tax basis", "Tax",
    "Fees", "Discount", "Total", "Valid until", "Lead time", "Delivery by"]);
  const rows = text.split(/\r?\n/).map((line, i) => ({ line: line.trim(), sourceRef: `${source}, line ${i + 1}` })).filter((r) => r.line);
  if (rows.shift()?.line !== "PIER QUOTE 1") return fail("unsupported_quote_format");
  for (const { line, sourceRef } of rows) {
    const match = /^([^:]+):\s*(.+)$/.exec(line);
    if (!match) return fail("unsupported_quote_content");
    const [, key, value] = match;
    if (key === "Line") {
      const [position, quantity, unit, unitPrice, ...extra] = value!.split("|").map((part) => part.trim());
      if (extra.length || !position || !/^[1-9]\d{0,5}$/.test(position) || !quantity || !isPlainDecimal(quantity)
          || !isPositive(quantity) || !unit || !unitPrice || !isPlainDecimal(unitPrice)) return fail("invalid_quote_line");
      if (quoted.has(Number(position))) return fail("ambiguous_line_mapping");
      quoted.set(Number(position), { quantity, unit, unitPrice, sourceRef });
    } else {
      if (!allowed.has(key!)) return fail("unsupported_quote_content");
      if (fields.has(key!)) return fail("conflicting_quote_fields");
      fields.set(key!, { value: value!, sourceRef });
    }
  }
  const field = (key: string) => fields.get(key)?.value;
  if (field("RFQ") !== rfq.reference) return fail("rfq_reference_mismatch");
  if (field("Scope") !== "as requested; no substitutions") return fail("substitution_or_scope_unverified");
  if (field("Delivery") !== "as requested") return fail("delivery_terms_unverified");
  const currency = field("Currency");
  if (!CURRENCIES.some((c) => c === currency) || currency !== rfq.currency) return fail("quote_currency_mismatch");
  if (!rfq.requested.length || quoted.size !== rfq.requested.length) return fail("ambiguous_line_mapping");
  const lines = [];
  for (const requested of rfq.requested) {
    const offer = quoted.get(requested.position);
    if (!offer || !decimalsEqual(offer.quantity, requested.quantity) || offer.unit !== requested.unit) return fail("ambiguous_line_mapping");
    lines.push({ ...offer, description: requested.description, rfqLineId: requested.id, matchStatus: "matched" });
  }
  const taxBasis = field("Tax basis");
  if (taxBasis !== "exclusive" && taxBasis !== "inclusive") return fail("adjustments_unverified");
  const adjustments: Record<string, string> = {};
  const fixed = [];
  for (const key of ADJUSTMENTS) {
    const value = field(key[0]!.toUpperCase() + key.slice(1));
    if (value === "none") {
      adjustments[`${key}Status`] = "not_applicable";
    } else if (value && isPlainDecimal(value)) {
      adjustments[`${key}Status`] = "known";
      adjustments[`${key}Amount`] = value;
      if (key !== "tax" || taxBasis !== "inclusive") fixed.push(key === "discount" ? negate(roundMoney(value, currency)) : roundMoney(value, currency));
    } else {
      return fail("adjustments_unverified");
    }
  }
  const computed = sumMoney([...lines.map((l) => extend(l.quantity, l.unitPrice, currency)), ...fixed], currency);
  const quotedTotal = field("Total");
  if (!quotedTotal || !isPlainDecimal(quotedTotal) || compareDecimals(computed, "0") < 0
    || !decimalsEqual(quotedTotal, computed)) return fail("unexplained_quote_total");

  const validUntil = field("Valid until");
  const deliveryLatestDate = field("Delivery by");
  const lead = fields.get("Lead time");
  const leadTime = /^(\d{1,4}) days (after_order|after_approved_submittals|after_payment)$/.exec(lead?.value ?? "");
  if ((validUntil && !isQuoteDate(validUntil)) || (deliveryLatestDate && !isQuoteDate(deliveryLatestDate))
    || (rfq.needBy && !deliveryLatestDate) || (lead && !leadTime)) return fail("schedule_unverified");
  return { input: {
    currency, taxBasis, ...adjustments, quotedTotal, validUntil, deliveryLatestDate,
    deliveryCommitmentSource: fields.get("Delivery by")?.sourceRef,
    leadTimeDays: leadTime?.[1], leadTimeTrigger: leadTime?.[2], leadTimeSource: lead?.sourceRef, lines,
  } } as const;
}

export const isQuoteDate = (value: string) => !value.startsWith("0000-") && isCalendarDate(value);
