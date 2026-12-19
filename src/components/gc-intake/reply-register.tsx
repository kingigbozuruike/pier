import Link from "next/link";
import { Badge, Callout, Card, CardHeader, formatDateTime } from "@/components/ui";
import type { SourcePointer } from "@/server/gc-intake/proposal";
import type { ReplyFact } from "@/server/gc-intake/reply-facts";
import type { getInquiryRegister } from "@/server/gc-intake/trade-replies";
import { packageLabel } from "@/server/gc-intake/workspace-summary";

type Register = NonNullable<Awaited<ReturnType<typeof getInquiryRegister>>>;

export function ReplyRegister({ register }: { register: Register }) {
  const { current, project, sources } = register;
  const snapshot = current.register_snapshot;
  if (!snapshot) return null;
  const location = (source: SourcePointer) => [sources.find((item) => item.artifactId === source.artifactId)?.filename,
    source.location].filter(Boolean).join(" · ");
  return <Card>
    <CardHeader title="Provisional reply register" description="Deterministic fixture sheet interpretation. These are trade statements read from the local inbox, not confirmed facts." />
    <div className="space-y-4 p-4 text-sm">
      <p className="wrap-anywhere font-semibold">{project.name}{project.jobReference ? ` · ${project.jobReference}` : ""}</p>
      {register.historicalSource ? <Callout title="Historical source" tone="warning">
        A newer intake source was received. This reply remains evidence for the earlier inquiry and does not update the newer source.
      </Callout> : null}
      <div>
        <Badge tone="success">Reply matched</Badge>
        <p className="mt-2 wrap-anywhere">{current.sender_address} · <time dateTime={current.received_at.toISOString()}>{formatDateTime(current.received_at)}</time></p>
        <Link className="inline-flex min-h-8 items-center text-link underline pointer-coarse:min-h-11" href={`/gc-intake/replies/${current.id}`}>View original reply and attachments</Link>
        <p className="text-muted">A reply does not close the inquiry or authorize another action.</p>
      </div>
      {snapshot.packages.map((item) => <section key={item.code} className="rounded-lg border border-divider p-3">
        <h3 className="font-semibold">{packageLabel(item.code)}</h3>
        <dl className="mt-2 grid gap-3 sm:grid-cols-2">
          <Fact label="Stated lead time" fact={item.leadWeeks} location={location} suffix=" weeks" />
          <Fact label="Lead-time basis" fact={item.basis} location={location} />
          <Fact label="Supplier certainty" fact={item.certainty} location={location} />
          <Fact label="Exclusions" fact={item.exclusions} location={location} />
        </dl>
        {item.leadWeeks.state !== "found" || item.basis.state !== "found" || item.certainty.state !== "found"
          ? <p className="mt-2 text-warning">Lead-time information is incomplete or unresolved.</p> : null}
      </section>)}
      {register.history.length ? <section>
        <h3 className="font-semibold">Earlier matched replies</h3>
        <ul>{register.history.map((item) => <li key={item.id}>
          <Link className="inline-flex min-h-8 items-center text-link underline pointer-coarse:min-h-11" href={`/gc-intake/replies/${item.id}`}>
            Reply received {formatDateTime(item.received_at)}
          </Link>
        </li>)}</ul>
      </section> : null}
    </div>
  </Card>;
}

function Fact({ label, fact, location, suffix = "" }: {
  label: string; fact: ReplyFact<string | number>; location: (source: SourcePointer) => string; suffix?: string;
}) {
  const value = (raw: string | number) => label === "Supplier certainty" && (raw === "estimate" || raw === "commitment")
    ? raw === "estimate" ? "Estimate" : "Commitment" : `${raw}${suffix}`;
  return <div className="min-w-0">
    <dt className="text-xs text-muted">{label}</dt>
    <dd className="wrap-anywhere">
      {fact.state === "found" ? <><span className="font-medium">{value(fact.value)}</span>
        <span className="block text-xs text-muted">{location(fact.source)}</span></>
        : fact.state === "conflicting" ? <><span className="text-warning">Conflicting — unresolved</span>
          <ul>{fact.alternatives.map((item) => <li key={`${item.source.artifactId}:${item.source.location}`}>
            {value(item.value)} <span className="text-xs text-muted">· {location(item.source)}</span>
          </li>)}</ul></> : <><span>{fact.state === "missing" ? "Not provided" : "Unreadable"}</span>
          <span className="block text-xs text-muted">{location(fact.source)}</span></>}
    </dd>
  </div>;
}
