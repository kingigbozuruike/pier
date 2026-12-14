"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { textValues, toActionState, type ActionState } from "@/server/action-state";
import { LOCAL_IDENTITY_COOKIE, listLocalIdentities, requireActor } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { createProject } from "@/server/projects/service";

export async function switchLocalIdentity(formData: FormData): Promise<void> {
  if (getConfig().mode !== "local") return;
  const choice = String(formData.get("identity") ?? "");
  // Only identities that exist as seeded synthetic users can be chosen.
  const match = (await listLocalIdentities()).find((i) => `${i.userId}:${i.orgId}` === choice);
  if (match) {
    (await cookies()).set(LOCAL_IDENTITY_COOKIE, choice, { httpOnly: true, sameSite: "lax", path: "/" });
  }
  redirect("/");
}

export async function createProjectAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  let projectId: string;
  try {
    const project = await createProject(actor, {
      name: formData.get("name"),
      jobReference: formData.get("jobReference") ?? undefined,
    });
    projectId = project.id;
  } catch (error) {
    return { ...toActionState(error), values: textValues(formData) };
  }
  redirect(`/projects/${projectId}`);
}
