import { ArrowLeft, Package } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { CreatePackageForm } from "@/components/package/forms";
import { Badge, Card, CardHeader, PageHeader } from "@/components/ui";
import { CreatePanel } from "@/components/workspace/create-panel";
import { DirectoryEmpty, DirectoryLoading, DirectoryRow, DirectorySurface } from "@/components/workspace/directory";
import type { Actor } from "@/server/actor";
import { requireActor } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { AppError } from "@/server/errors";
import { listPackages } from "@/server/packages/service";
import { getProject } from "@/server/projects/service";

export default async function ProjectPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const actor = await requireActor();
  const project = await getProject(actor, projectId).catch((error) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });

  return (
    <DirectorySurface>
      <Suspense fallback={<DirectoryLoading title={project.name} label="Loading material packages…" />}>
        <PackageDirectory actor={actor} project={project} />
      </Suspense>
    </DirectorySurface>
  );
}

async function PackageDirectory({ actor, project }: { actor: Actor; project: Awaited<ReturnType<typeof getProject>> }) {
  const packages = await listPackages(actor, project.id);
  const createPackage = (
    <CreatePanel title="New package" description="Start a material package for this project.">
      <CreatePackageForm projectId={project.id} />
    </CreatePanel>
  );
  const local = getConfig().mode === "local";
  const actions = local || packages.length ? (
    <div className="flex flex-wrap items-center gap-2">
      {local ? <Link href={`/projects/${project.id}/intake`} className="btn btn-secondary">Project documents</Link> : null}
      {local ? <Link href={`/projects/${project.id}/gc`} className="btn btn-secondary">GC workspace</Link> : null}
      {packages.length ? createPackage : null}
    </div>
  ) : undefined;

  return (
    <>
      <PageHeader
        eyebrow={
          <Link href="/" className="mb-2 inline-flex items-center gap-1.5 rounded-sm font-medium text-link hover:underline">
            <ArrowLeft aria-hidden="true" className="size-3.5" />
            Projects
          </Link>
        }
        title={project.name}
        description={project.jobReference ? <>Job <span className="font-mono break-all">{project.jobReference}</span></> : "No job reference"}
        actions={actions}
      />
      {packages.length === 0 ? (
        <DirectoryEmpty
          icon={Package}
          title="No packages yet"
          description="Create a package, then upload its takeoff as a CSV."
          action={createPackage}
        />
      ) : (
        <Card className="overflow-hidden">
          <CardHeader title="Material packages" description="Group materials you source together." />
          <ul className="divide-y divide-divider">
            {packages.map((pkg) => (
              <DirectoryRow
                key={pkg.id}
                href={`/projects/${project.id}/packages/${pkg.id}`}
                icon={Package}
                name={pkg.name}
                description={`${pkg.selectedLineCount} ${pkg.selectedLineCount === 1 ? "line" : "lines"} in scope`}
                status={
                  <>
                    <Badge tone={pkg.status === "reviewed" ? "success" : "warning"}>
                      {pkg.status === "reviewed" ? "Scope reviewed" : "Draft"} · rev {pkg.revisionNo}
                    </Badge>
                    {pkg.status === "draft" && pkg.hasReviewedScope ? (
                      <span className="text-xs text-muted">Rev {pkg.revisionNo - 1} reviewed</span>
                    ) : null}
                  </>
                }
              />
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
