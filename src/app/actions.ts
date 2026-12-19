"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { textValues, toActionState, type ActionState } from "@/server/action-state";
import { LOCAL_IDENTITY_COOKIE, listLocalIdentities, requireActor } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { anthropicMessages } from "@/server/model/anthropic";
import { openGcProject, readProjectDocuments, requireProjectDocumentOperator } from "@/server/project-intake/service";
import { readingEnabled } from "@/server/project-intake/reading";
import { createProject } from "@/server/projects/service";
import { getObjectStore } from "@/server/storage/object-store";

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

const profileOf = (form: FormData) => ({
  name: form.get("name"),
  jobReference: form.get("jobReference") || undefined,
  location: form.get("location") || undefined,
  owner: form.get("owner") || undefined,
  architect: form.get("architect") || undefined,
  projectType: form.get("projectType") || undefined,
  phase: form.get("phase") || undefined,
});

/**
 * The short form creates one project either way: with documents it goes through the document
 * intake, which keeps every original and reads them, and without them it is the same project row.
 */
export async function createProjectAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  const files = formData.getAll("documents").filter((item): item is File => item instanceof File && item.size > 0);
  let projectId: string;
  try {
    if (files.length) {
      await requireProjectDocumentOperator(actor);
      const documents = await Promise.all(files.map(async (file) => ({
        filename: file.name, bytes: Buffer.from(await file.arrayBuffer()),
      })));
      const opened = await openGcProject(getObjectStore(), actor, { profile: profileOf(formData), documents });
      projectId = opened.project.id;
      const gate = readingEnabled();
      if (gate.enabled && opened.documentIds.length) {
        // A reading that fails leaves the documents unread and the project intact; the intake page
        // shows why and offers the next attempt.
        await readProjectDocuments(actor, projectId, getObjectStore(), {
          enabled: true, provider: anthropicMessages(process.env.ANTHROPIC_API_KEY?.trim() ?? ""),
        }).catch(() => undefined);
      }
    } else {
      projectId = (await createProject(actor, profileOf(formData))).id;
    }
  } catch (error) {
    return { ...toActionState(error), values: textValues(formData) };
  }
  redirect(files.length ? `/projects/${projectId}/intake` : `/projects/${projectId}`);
}
