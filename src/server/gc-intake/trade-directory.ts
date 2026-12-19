import { z } from "zod";
import { isPackageCode } from "./proposal";

/**
 * The approved trade directory is the one-time setup the GC imports: for each trade partner a stable
 * contact id, its trade, its company and the exact address Pier may write to, plus the package codes
 * that contact is approved to quote. A counterparty is one of these contacts — never a mail domain.
 *
 * Two replies are independent only when they come from two different directory contacts for the
 * same package. Two plus-addressed variants of one test inbox are two approved contacts, so the
 * pilot can exercise a comparison without inventing a second real person; they are never collapsed
 * back into one counterparty by their shared domain.
 */

const contactIdPattern = /^[a-z][a-z0-9_-]{2,63}$/;
const ascii = /^[\x20-\x7e]+$/;
const text = (min: number, max: number) => z.string().trim().min(min).max(max).refine((value) => ascii.test(value));

export interface TradeDirectoryContact {
  /** Stable id, so a contact survives an address or company correction. */
  id: string;
  trade: string;
  company: string;
  /** The exact address this contact's inquiries go to; it is also the pilot's approved recipient. */
  address: string;
  /** The package codes (source tokens) this contact is approved to quote. */
  packages: string[];
}

export const tradeContactSchema = z.object({
  id: z.string().trim().regex(contactIdPattern),
  trade: text(2, 64),
  company: text(2, 120),
  address: text(3, 254).toLowerCase().pipe(z.email()),
  packages: z.array(z.string().trim().refine(isPackageCode)).min(1).max(20),
}).strict();

export const tradeDirectorySchema = z.array(tradeContactSchema).min(1).max(40);

/**
 * Parse a directory and refuse one that could not be applied deterministically: a repeated id, one
 * address claimed by two contacts, or the same package listed twice on one contact.
 */
export function parseTradeDirectory(input: unknown): TradeDirectoryContact[] {
  const directory = tradeDirectorySchema.parse(input);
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

/** Every contact approved for one package code, in id order so a read is deterministic. */
export function contactsForPackage(directory: readonly TradeDirectoryContact[], packageCode: string) {
  return directory.filter((contact) => contact.packages.includes(packageCode))
    .sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * The one contact an inquiry for this package and contact is addressed to. Every refusal names
 * itself, so an operator correcting the call knows whether the contact or the package is wrong.
 */
export function contactForPackage(directory: readonly TradeDirectoryContact[], packageCode: string,
  contactId: string): TradeDirectoryContact {
  const contact = directory.find((item) => item.id === contactId);
  if (!contact) throw new Error(`No approved trade directory contact has the id ${contactId}`);
  if (!contact.packages.includes(packageCode)) {
    throw new Error(`Trade directory contact ${contactId} is not approved for package ${packageCode}`);
  }
  return contact;
}

/** The pilot's explicit recipient allowlist: exactly the approved directory addresses. */
export function approvedAddresses(directory: readonly TradeDirectoryContact[]) {
  return [...new Set(directory.map((contact) => contact.address))].sort();
}

/**
 * Resolve one address against the allowlist. An address that is not on it resolves to null, which
 * every send path treats as a refusal — never as a fallback to another recipient.
 */
export function approvedRecipient(allowlist: readonly string[], address: string): string | null {
  const wanted = address.trim().toLowerCase();
  return allowlist.map((value) => value.trim().toLowerCase()).includes(wanted) ? wanted : null;
}
