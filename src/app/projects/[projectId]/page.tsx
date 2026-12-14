import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, CardHeader, EmptyState, PageHeader } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { getProject } from "@/server/projects/service";

export default async function ProjectPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const actor = await requireActor();
  const project = await getProject(actor, projectId).catch((error) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });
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
      <Card>
        <CardHeader title="Material packages" description="One package is one group of materials you source together." />
        <EmptyState title="No packages yet">Package setup and takeoff import arrive in the next slice.</EmptyState>
      </Card>
    </>
  );
}
