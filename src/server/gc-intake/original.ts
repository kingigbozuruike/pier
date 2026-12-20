import { canonicalHash } from "../sourcing/canonical";

export function originalArtifactId(
  namespace: "gc-intake-source-v1" | "gc-trade-reply-source-v1" | "gc-live-intake-source-v1", orgId: string, mailboxId: string,
  envelopeId: string, providerSourceId: string) {
  const hash = canonicalHash([namespace, orgId.toLowerCase(), mailboxId, envelopeId, providerSourceId]);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
