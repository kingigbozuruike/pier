import { FolderKanban } from "lucide-react";
import { Suspense } from "react";
import { CreateProjectForm } from "@/components/create-project-form";
import { Card, CardHeader, PageHeader } from "@/components/ui";
import { CreatePanel } from "@/components/workspace/create-panel";
import { DirectoryEmpty, DirectoryLoading, DirectoryRow, DirectorySurface } from "@/components/workspace/directory";
import type { Actor } from "@/server/actor";
import { getSessionProvider } from "@/server/auth/session";
import { readingEnabled } from "@/server/project-intake/reading";
import { listProjects } from "@/server/projects/service";
import { pilotConfigured } from "@/server/live-pilot/screen";
import LivePilotScreen from "@/components/live-pilot/screen";

export default async function ProjectsPage() {
  // The layout renders the sign-in in place when no buyer is signed in, so this page contributes
  // nothing then rather than throwing before that page can be drawn.
  const actor = await getSessionProvider().getActor();
  if (!actor) return null;
  // The pilot has one screen and it is this one: signing in lands here, not on a project list.
  if (pilotConfigured()) return <LivePilotScreen />;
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
