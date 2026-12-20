import { redirect } from "next/navigation";

/** No index page exists for a project's packages; the project page is where they are listed. */
export default async function ProjectPackagesPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  redirect(`/projects/${projectId}`);
}
