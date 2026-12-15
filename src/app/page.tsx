import Link from "next/link";
import { CreateProjectForm } from "@/components/create-project-form";
import { Card, CardHeader, EmptyState, PageHeader } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { listProjects } from "@/server/projects/service";

export default async function ProjectsPage() {
  const actor = await requireActor();
  const projects = await listProjects(actor);
  return (
    <>
      <PageHeader
        title="Projects"
        actions={<Link className="btn btn-primary" href="/sourcing">Source a material package</Link>}
        description="Each project is one awarded job. Material packages, RFQs, quotes and comparisons live inside it."
      />
      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Your projects" description={`${actor.orgName}`} />
          {projects.length === 0 ? (
            <EmptyState title="No projects yet">Create a project for an awarded job to start a material package.</EmptyState>
          ) : (
            <ul className="divide-y divide-slate-100">
              {projects.map((p) => (
                <li key={p.id}>
                  <Link href={`/projects/${p.id}`} className="flex items-center justify-between gap-4 px-5 py-4 hover:bg-slate-50">
                    <span>
                      <span className="block font-medium text-ink">{p.name}</span>
                      <span className="block text-sm text-slate-500">{p.jobReference ? `Job ${p.jobReference}` : "No job reference"}</span>
                    </span>
                    <span aria-hidden className="text-slate-400">
                      →
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card>
          <CardHeader title="New project" />
          <CreateProjectForm />
        </Card>
      </div>
    </>
  );
}
