import { z } from "zod";
import { parseCsv } from "../takeoff/csv";
import { isPackageCode } from "./proposal";

/**
 * The approved trade directory is the one-time setup the GC imports: for each firm a stable trade
 * code, its trade, its company, the one address Pier may write to, and the package codes it may be
 * invited on. A counterparty is one of these contacts — never a mail domain.
 *
 * The artifact is the demonstration directory at `docs/demo/summit/trade-directory.csv`, and its own
 * `status` column is the eligibility rule: an `approved` row may be invited, a `pending` row may not,
 * and nothing here substitutes one firm for another.
 *
 * Two replies are independent only when they come from two different approved contacts for the same
 * package. Two plus-addressed variants of one test inbox are two approved contacts, so the pilot can
 * exercise a comparison without inventing a second real person; they are never collapsed back into one
 * counterparty by their shared domain.
 */

const contactIdPattern = /^[a-z][a-z0-9_-]{2,63}$/;
const ascii = /^[\x20-\x7e]+$/;
const text = (min: number, max: number) => z.string().trim().min(min).max(max).refine((value) => ascii.test(value));

/** The exact headings the directory artifact must carry, in order. */
export const tradeDirectoryHeadings = ["trade_code", "trade_name", "package_codes", "company", "contact_name",
  "contact_title", "email", "phone", "city", "relationship", "status", "notes"] as const;

export interface TradeDirectoryContact {
  /** Stable id (the directory's `trade_code`), so a contact survives an address or company correction. */
  id: string;
  trade: string;
  company: string;
  /** The exact address this contact's inquiries go to; it is also the pilot's approved recipient. */
  address: string;
  /** The package codes (source tokens) this contact may be invited on. */
  packages: string[];
  /** `approved` may be invited; `pending` may not, and is kept so the refusal can name the reason. */
  status: "approved" | "pending";
  /** The person the inquiry is addressed to, kept for the register and the review. */
  contactName: string;
  relationship: string;
}

export const tradeContactSchema = z.object({
  id: z.string().trim().regex(contactIdPattern),
  trade: text(2, 80),
  company: text(2, 120),
  address: text(3, 254).toLowerCase().pipe(z.email()),
  packages: z.array(z.string().trim().refine(isPackageCode)).min(1).max(20),
  status: z.enum(["approved", "pending"]),
  contactName: text(2, 80),
  relationship: text(1, 80),
}).strict();

/**
 * Parse a directory and refuse one that could not be applied deterministically: a repeated code, one
 * address claimed by two firms, or the same package listed twice on one contact.
 */
export function parseTradeDirectory(input: unknown): TradeDirectoryContact[] {
  const directory = z.array(tradeContactSchema).min(1).max(40).parse(input);
  const ids = new Set<string>();
  const addresses = new Set<string>();
  for (const contact of directory) {
    if (ids.has(contact.id)) throw new Error(`Trade directory repeats the contact id ${contact.id}`);
    if (addresses.has(contact.address)) {
      throw new Error(`Trade directory gives ${contact.id} an address another contact already holds`);
    }
    if (new Set(contact.packages).size !== contact.packages.length) {
      throw new Error(`Trade directory repeats a package for ${contact.id}`);
    }
    ids.add(contact.id);
    addresses.add(contact.address);
  }
  return directory;
}

const packageTokens = (cell: string) => cell.split(/[;,]/).map((token) => token.trim().toLowerCase()).filter(Boolean);

/**
 * Read the directory artifact. The exact twelve headings are required, every row is kept — including a
 * `pending` one, so a refusal can name why — and one unreadable row refuses the whole file rather than
 * dropping a firm silently.
 */
export function readTradeDirectoryCsv(bytes: Buffer): TradeDirectoryContact[] {
  const csv = parseCsv(bytes);
  const header = csv.header.map((heading) => heading.trim().toLowerCase());
  if (header.length !== tradeDirectoryHeadings.length ||
      !tradeDirectoryHeadings.every((heading, index) => header[index] === heading)) {
    throw new Error("The trade directory does not carry the exact expected headings");
  }
  const rows = csv.rows.map((row) => {
    if (row.cells.length !== tradeDirectoryHeadings.length) {
      throw new Error(`Trade directory row ${row.rowNumber} does not have ${tradeDirectoryHeadings.length} cells`);
    }
    const cell = (heading: (typeof tradeDirectoryHeadings)[number]) => row.cells[tradeDirectoryHeadings.indexOf(heading)] ?? "";
    return {
      id: cell("trade_code").trim().toLowerCase(),
      trade: cell("trade_name"),
      company: cell("company"),
      address: cell("email"),
      packages: packageTokens(cell("package_codes")),
      status: cell("status").trim().toLowerCase(),
      contactName: cell("contact_name"),
      relationship: cell("relationship"),
    };
  });
  return parseTradeDirectory(rows);
}

/** Preferred relationships come first, then id order: a default is named, never chosen. */
const preferred = (contact: TradeDirectoryContact) => /^preferred/i.test(contact.relationship) ? 0 : 1;

/** Every approved contact for one package code, in a stable order. */
export function contactsForPackage(directory: readonly TradeDirectoryContact[], packageCode: string) {
  return directory.filter((contact) => contact.status === "approved" && contact.packages.includes(packageCode))
    .sort((left, right) => preferred(left) - preferred(right) || left.id.localeCompare(right.id));
}

/**
 * The one contact an inquiry for this package and contact is addressed to. Every refusal names
 * itself, so an operator correcting the call knows whether the contact, the package or the directory
 * status is wrong.
 */
export function contactForPackage(directory: readonly TradeDirectoryContact[], packageCode: string,
  contactId: string): TradeDirectoryContact {
  const contact = directory.find((item) => item.id === contactId);
  if (!contact) throw new Error(`No approved trade directory contact has the id ${contactId}`);
  if (contact.status !== "approved") {
    throw new Error(`Trade directory contact ${contactId} is pending, so it may not be invited`);
  }
  if (!contact.packages.includes(packageCode)) {
    throw new Error(`Trade directory contact ${contactId} is not approved for package ${packageCode}`);
  }
  return contact;
}

/** The pilot's explicit recipient allowlist: exactly the approved contacts' addresses. */
export function approvedAddresses(directory: readonly TradeDirectoryContact[]) {
  return [...new Set(directory.filter((contact) => contact.status === "approved").map((contact) => contact.address))].sort();
}

/**
 * Whether a reply may be attributed to this contact. Gmail cannot send from a `+` alias unless the
 * operator has verified that alias for Send mail as, so a plus-addressed contact also accepts its own
 * base mailbox — the bare address with no tag — and nothing else. A different tag, a different base
 * mailbox or another domain never matches. Attribution still needs the thread, the references and the
 * attested Sent-copy Message-ID; the sender alone is never sufficient.
 */
export function replySenderMatches(directoryAddress: string, from: string): boolean {
  const contact = directoryAddress.trim().toLowerCase();
  const sender = from.trim().toLowerCase();
  if (contact === sender) return true;
  const at = contact.lastIndexOf("@");
  const tag = at < 0 ? -1 : contact.indexOf("+", 0);
  if (at < 1 || tag < 1 || tag > at) return false;
  return sender === `${contact.slice(0, tag)}${contact.slice(at)}`;
}

/**
 * Resolve one address against the allowlist. An address that is not on it resolves to null, which
 * every send path treats as a refusal — never as a fallback to another recipient.
 */
export function approvedRecipient(allowlist: readonly string[], address: string): string | null {
  const wanted = address.trim().toLowerCase();
  return allowlist.map((value) => value.trim().toLowerCase()).includes(wanted) ? wanted : null;
}
