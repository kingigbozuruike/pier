import { randomUUID } from "node:crypto";
import Link from "next/link";
import { Card, CardHeader, PageHeader } from "@/components/ui";
import { UploadRunForm } from "@/components/sourcing/forms";
import { ARTIFACT_LIMITS } from "@/server/artifacts/service";
import { requireActor } from "@/server/auth/session";
import { listSourcingRuns } from "@/server/sourcing/workspace";
import { startRunAction } from "./actions";

export default async function SourcingPage({ searchParams }: { searchParams: Promise<{ before?: string }> }) {
  const { before } = await searchParams;
  const { runs, nextCursor } = await listSourcingRuns(await requireActor(), before);
  return <>
    <PageHeader title="Source a material package" description="Hand Pier a takeoff for an awarded job. Approve the requests once, then review the internal recommendation." />
    <div className="grid gap-6 lg:grid-cols-2">
      <Card><CardHeader title="Upload takeoff" description={<>Invented data only. <a className="text-link underline" href="/sourcing/sample" download>Download sample takeoff</a></>} /><UploadRunForm action={startRunAction} requestId={randomUUID()} maxFileMb={ARTIFACT_LIMITS.takeoff_csv.maxBytes / (1024 * 1024)} /></Card>
      <Card><CardHeader title="Sourcing runs" /><ul className="divide-y divide-divider">{runs.map((r) => <li key={r.id}><Link className="block px-5 py-4 hover:bg-hover" href={`/sourcing/${r.id}`}><span className="block font-medium">{r.name}</span><span className="text-sm text-muted">{r.status.replaceAll("_", " ")}</span></Link></li>)}</ul>{!runs.length && <p className="px-5 py-4 text-sm text-muted">{before ? "No older runs are available." : "Upload a takeoff to start your first run."}</p>}
        <nav aria-label="Sourcing run pages" className="flex gap-4 px-5 py-4 text-sm">
          {before && <Link className="text-link underline" href="/sourcing">Newest runs</Link>}
          {nextCursor && <Link className="text-link underline" href={`/sourcing?before=${nextCursor}`}>Older runs</Link>}
        </nav>
      </Card>
    </div>
  </>;
}
