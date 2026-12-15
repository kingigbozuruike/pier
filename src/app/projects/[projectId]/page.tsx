import Link from "next/link";
import { notFound } from "next/navigation";
import { CreatePackageForm } from "@/components/package/forms";
import { Badge, Card, CardHeader, EmptyState, PageHeader } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { listPackages } from "@/server/packages/service";
import { getProject } from "@/server/projects/service";
import { createPackageAction } from "./packages/actions";

export default async function ProjectPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const actor = await requireActor();
  const project = await getProject(actor, projectId).catch((error) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });
  const packages = await listPackages(actor, project.id);
  return (
    <>
      <PageHeader
        eyebrow={
          <Link href="/" className="hover:underline">
            Projects
          </Link>
        }
        title={project.name}
        description={project.jobReference ? `Job ${project.jobReference}` : undefined}
      />
      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Material packages" description="One package is one group of materials you source together." />
          {packages.length === 0 ? (
            <EmptyState title="No packages yet">Create a package, then upload its takeoff as a CSV.</EmptyState>
          ) : (
            <ul className="divide-y divide-slate-100">
              {packages.map((p) => (
                <li key={p.id}>
                  <Link
                    href={`/projects/${project.id}/packages/${p.id}`}
                    className="flex items-center justify-between gap-4 px-5 py-4 hover:bg-slate-50"
                  >
                    <span>
                      <span className="block font-medium text-ink">{p.name}</span>
                      <span className="block text-sm text-slate-500">
                        {p.selectedLineCount} {p.selectedLineCount === 1 ? "line" : "lines"} in scope
                      </span>
                    </span>
                    <span className="flex items-center gap-2">
                      {p.status === "reviewed" ? (
                        <Badge tone="success">Scope reviewed · rev {p.revisionNo}</Badge>
                      ) : (
                        <Badge tone="warning">
                          Draft · rev {p.revisionNo}
                          {p.hasReviewedScope ? ` (rev ${p.revisionNo - 1} reviewed)` : ""}
                        </Badge>
                      )}
                      <span aria-hidden className="text-slate-400">
                        →
                      </span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card>
          <CardHeader title="New package" />
          <CreatePackageForm submitAction={createPackageAction.bind(null, project.id)} />
        </Card>
      </div>
    </>
  );
}
