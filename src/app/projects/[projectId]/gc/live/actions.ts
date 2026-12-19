"use server";

import { revalidatePath } from "next/cache";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { createLiveContext, liveActionPolicy } from "@/server/gc-intake/live-local";
import { approveDraftFromWorkspace, deliverDraftFromWorkspace } from "@/server/gc-intake/live-workspace-actions";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";

const conflict = /changed|stale|uncertain|different thread|unavailable|not approvable|already/i;

function failure(error: unknown): ActionState {
  const message = error instanceof Error ? error.message : "The live action did not complete.";
  return { ...INITIAL_ACTION_STATE, message, conflict: conflict.test(message) };
}

async function authorized() {
  const actor = await getSessionProvider().getActor();
  if (!canViewGcWorkspace(actor, getConfig().mode)) throw new Error("The live workspace is not available.");
  return actor;
}

function draftInput(form: FormData): { kind: "inquiry" | "followup"; refId: string; sha256: string } {
  const kind = form.get("kind");
  const refId = form.get("refId");
  const sha256 = form.get("sha256");
  if (typeof kind !== "string" || (kind !== "inquiry" && kind !== "followup")
    || typeof refId !== "string" || typeof sha256 !== "string") {
    throw new Error("Review the current exact message before acting.");
  }
  if (form.get("confirmed") !== "on") throw new Error("Confirm the exact recipient, message and pinned basis first.");
  return { kind, refId, sha256 };
}

export async function approveLiveDraft(projectId: string, _state: ActionState, form: FormData): Promise<ActionState> {
  try {
    const policy = liveActionPolicy();
    if (!policy.approve) return failure(new Error(policy.reason));
    const actor = await authorized();
    const input = draftInput(form);
    await approveDraftFromWorkspace(await createLiveContext(actor, projectId), projectId, input.kind, input.refId, input.sha256);
    revalidatePath(`/projects/${projectId}/gc/live`);
    return { ok: true, message: "Approved. Nothing was sent." };
  } catch (error) {
    return failure(error);
  }
}

export async function submitLiveDraft(projectId: string, _state: ActionState, form: FormData): Promise<ActionState> {
  try {
    const policy = liveActionPolicy();
    if (!policy.send) return failure(new Error(policy.reason));
    const recipient = process.env.PIER_GMAIL_TEST_RECIPIENT?.trim();
    if (!recipient) return failure(new Error("The allowed test recipient is not configured."));
    const actor = await authorized();
    const input = draftInput(form);
    const result = await deliverDraftFromWorkspace(await createLiveContext(actor, projectId), projectId, input.kind, input.refId, recipient);
    revalidatePath(`/projects/${projectId}/gc/live`);
    return { ok: true, message: `Sent and recorded. Receipt ${result.providerMessageId}.` };
  } catch (error) {
    return failure(error);
  }
}
