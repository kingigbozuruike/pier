import { FolderKanban } from "lucide-react";
import { Suspense } from "react";
import { CreateProjectForm } from "@/components/create-project-form";
import { Card, CardHeader, PageHeader } from "@/components/ui";
import { CreatePanel } from "@/components/workspace/create-panel";
import { DirectoryEmpty, DirectoryLoading, DirectoryRow, DirectorySurface } from "@/components/workspace/directory";
import type { Actor } from "@/server/actor";
import { requireActor } from "@/server/auth/session";
import { readingEnabled } from "@/server/project-intake/reading";
import { listProjects } from "@/server/projects/service";

export default async function ProjectsPage() {
  const actor = await requireActor();
  return (
    <DirectorySurface>
      <Suspense fallback={<DirectoryLoading title="Projects" label="Loading projects…" />}>
        <ProjectsDirectory actor={actor} />
      </Suspense>
    </DirectorySurface>
  );
}

async function ProjectsDirectory({ actor }: { actor: Actor }) {
  const projects = await listProjects(actor);
  const createProject = (
    <CreatePanel title="New project" description="Set up a workspace for one awarded job.">
      <CreateProjectForm reading={readingEnabled().enabled} />
    </CreatePanel>
  );

  return (
    <>
      <PageHeader
        title="Projects"
        description="Manage material packages, supplier requests, and quotes for your awarded jobs."
        actions={projects.length ? createProject : undefined}
      />
      {projects.length === 0 ? (
        <DirectoryEmpty
          icon={FolderKanban}
          title="No projects yet"
          description="Create a project for an awarded job to start a material package."
          action={createProject}
        />
      ) : (
        <Card className="overflow-hidden">
          <CardHeader title="Your projects" description={actor.orgName} />
          <ul className="divide-y divide-divider">
            {projects.map((project) => (
              <DirectoryRow
                key={project.id}
                href={`/projects/${project.id}`}
                icon={FolderKanban}
                name={project.name}
                description={project.jobReference ? <>Job <span className="font-mono">{project.jobReference}</span></> : "No job reference"}
              />
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
