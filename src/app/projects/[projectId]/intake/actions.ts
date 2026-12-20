"use server";

import { revalidatePath } from "next/cache";
import { toActionState, type ActionState } from "@/server/action-state";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { anthropicMessages } from "@/server/model/anthropic";
import { readingEnabled } from "@/server/project-intake/reading";
import { getProjectDocumentation, readProjectDocuments } from "@/server/project-intake/service";
import { nativeNotFound } from "@/server/not-found";
import { getObjectStore } from "@/server/storage/object-store";

async function authorized(projectId: string) {
  if (getConfig().mode !== "local") nativeNotFound();
  const actor = await getSessionProvider().getActor();
  if (!actor || actor.role !== "admin") nativeNotFound();
  try {
    await getProjectDocumentation(actor, projectId);
  } catch {
    nativeNotFound();
  }
  return actor;
}

/**
 * Read the documents that have not been read yet, one metered call each. Nothing is sent and no
 * package is committed: each reading is a cited proposal the operator reviews on this page.
 */
export async function readDocumentsAction(projectId: string, state: ActionState): Promise<ActionState> {
  void state;
  try {
    const actor = await authorized(projectId);
    const gate = readingEnabled();
    if (!gate.enabled) return { ok: false, message: gate.reason };
    const result = await readProjectDocuments(actor, projectId, getObjectStore(), {
      enabled: true, provider: anthropicMessages(process.env.ANTHROPIC_API_KEY?.trim() ?? ""),
    });
    revalidatePath(`/projects/${projectId}/intake`);
    const parts = [
      result.read ? `${result.read} document${result.read === 1 ? "" : "s"} read` : null,
      result.unreadable ? `${result.unreadable} could not be read` : null,
      result.seeded ? `${result.seeded} package${result.seeded === 1 ? "" : "s"} added to the register` : null,
    ].filter(Boolean);
    return { ok: true, message: parts.length ? `${parts.join(", ")}.`
      : result.proposed ? `Every document was already read; the ${result.proposed} cited package${result.proposed === 1 ? " is" : "s are"} already in the register.`
        : "Every document was already read." };
  } catch (error) {
    const state = toActionState(error);
    return { ...state, message: state.message ?? "The reading did not complete." };
  }
}
