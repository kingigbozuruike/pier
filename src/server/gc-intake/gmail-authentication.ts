/**
 * Gmail's own authentication result for an inbound message. Google stamps every message it receives
 * with an `Authentication-Results` header naming the checks it ran; that header is the only evidence
 * in the mailbox about who actually sent the message, so a reply's attribution is shown to the
 * operator along with it and a failed or missing result is never presented as verified.
 */
export type GmailAuthenticationVerdict = "pass" | "fail" | "none";

export interface GmailAuthentication {
  verdict: GmailAuthenticationVerdict;
  dmarc: string;
  spf: string;
  dkim: string;
  /** The domain Gmail aligned for the visible From header, when it names one. */
  domain: string | null;
}

const unverified: GmailAuthentication = { verdict: "none", dmarc: "none", spf: "none", dkim: "none", domain: null };
const method = /(?:^|;)\s*(dmarc|spf|dkim)\s*=\s*([a-zA-Z][a-zA-Z ]{0,40})/g;
const headerFrom = /(?:^|[\s;(])header\.from\s*=\s*([^\s;]{1,255})/i;
const domain = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)+$/i;

/** A method's result is its first pass/fail token; anything unrecognised stays "none". */
const verdictOf = (value: string) => {
  const token = value.trim().toLowerCase().split(/\s+/)[0] ?? "";
  return token === "pass" || token === "fail" ? token : "none";
};

/**
 * Read one `Authentication-Results` value. Gmail writes the mailbox's own result, so only `pass`
 * counts: a fail, a soft neutral or a header this parser cannot read leaves the message unverified.
 */
export function gmailAuthentication(value: string): GmailAuthentication {
  if (!value || /[\r\n\0]/.test(value) || value.length > 4096) return unverified;
  const found: Record<string, string> = { dmarc: "none", spf: "none", dkim: "none" };
  for (const match of value.matchAll(method)) {
    const key = match[1]!.toLowerCase();
    if (found[key] === "none") found[key] = verdictOf(match[2]!);
  }
  const named = headerFrom.exec(value)?.[1]?.trim().toLowerCase() ?? null;
  // Gmail aligns DMARC against header.from, which is the domain of the From address itself.
  const aligned = named !== null && domain.test(named) ? named : null;
  const passed = found.dmarc === "pass" && (found.spf === "pass" || found.dkim === "pass");
  const failed = Object.values(found).includes("fail");
  return { verdict: passed ? "pass" : failed ? "fail" : "none", dmarc: found.dmarc!, spf: found.spf!,
    dkim: found.dkim!, domain: aligned };
}

const addressOf = (value: string) => {
  const trimmed = value.trim();
  const candidate = /^(?:"(?:[^"\\]|\\.)*"\s*|[^<>,;]*)<([^<>]+)>$/.exec(trimmed)?.[1] ?? trimmed;
  return /^[^\s<>,;@]+@[^\s<>,;@]+$/.test(candidate) ? candidate.toLowerCase() : "";
};
const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1);

/**
 * The sender Gmail authenticated, or undefined. Only a passing result whose aligned domain is the
 * From address's own domain names the visible sender; everything else leaves it unnamed.
 */
export function authenticatedSender(from: string, authentication: GmailAuthentication) {
  const address = addressOf(from);
  if (authentication.verdict !== "pass" || !authentication.domain || !address) return undefined;
  return domainOf(address) === authentication.domain ? address : undefined;
}

export const gmailAuthenticationLine = (authentication: GmailAuthentication) => authentication.verdict === "pass"
  ? `Gmail authenticated this sender (dmarc ${authentication.dmarc}, spf ${authentication.spf}, dkim ${authentication.dkim}`
    + `${authentication.domain ? `, aligned domain ${authentication.domain}` : ""}).`
  : authentication.verdict === "fail"
    ? "Gmail's authentication of this sender did not pass. Treat the sender as unverified."
    : "Gmail reported no usable authentication result for this message. Treat the sender as unverified.";
