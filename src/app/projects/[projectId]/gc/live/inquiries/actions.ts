"use server";

import { revalidatePath } from "next/cache";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { createLiveContext, liveActionPolicy } from "@/server/gc-intake/live-local";
import { prepareLiveInquiries } from "@/server/gc-intake/inquiry-plan";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";
import { anthropicMessages } from "@/server/model/anthropic";

const conflict = /changed|stale|uncertain|already|unavailable|not approvable/i;

function failure(error: unknown): ActionState {
  const message = error instanceof Error ? error.message : "The inquiry was not prepared.";
  return { ...INITIAL_ACTION_STATE, message, conflict: conflict.test(message) };
}

/** The ticked contacts, as `packageCode:contactId` pairs the server re-resolves against the plan. */
function selections(form: FormData) {
  return form.getAll("selection").flatMap((value) => {
    if (typeof value !== "string") return [];
    const [packageCode, contactId] = value.split(":");
    return packageCode && contactId ? [{ packageCode, contactId }] : [];
  });
}

/**
 * Prepare the ticked inquiries. Each one is drafted behind the model gate against the plan the server
 * reads again, so a ticked value cannot become a recipient, a scope or a document the operator never saw.
 */
export async function prepareInquiries(projectId: string, _state: ActionState, form: FormData): Promise<ActionState> {
  try {
    const policy = liveActionPolicy();
    if (!policy.approve) return failure(new Error(policy.reason));
    if (!policy.interpret) return failure(new Error(policy.modelReason));
    const actor = await getSessionProvider().getActor();
    if (!canViewGcWorkspace(actor, getConfig().mode)) throw new Error("The live workspace is not available.");
    const apiKey = process.env.ANTHROPIC_API_KEY?.trim() ?? "";
    if (!apiKey) return failure(new Error("The model key is not configured, so no inquiry can be drafted."));
    if (form.get("confirmed") !== "on") throw new Error("Review the packages, recipients and documents you ticked first.");
    const ctx = await createLiveContext(actor, projectId);
    const result = await prepareLiveInquiries(ctx, projectId, selections(form),
      { enabled: true, provider: anthropicMessages(apiKey) });
    revalidatePath(`/projects/${projectId}/gc/live`);
    revalidatePath(`/projects/${projectId}/gc/live/inquiries`);
    if (!result.prepared.length) {
      return { ...failure(new Error(result.skipped[0]?.reason ?? "No inquiry was prepared.")) };
    }
    const skipped = result.skipped.length ? ` ${result.skipped.length} was skipped: ${result.skipped[0]!.reason}` : "";
    return { ok: true, message: `${result.prepared.length} ${result.prepared.length === 1 ? "inquiry" : "inquiries"} `
      + `drafted and waiting for exact approval.${skipped} Nothing was sent.` };
  } catch (error) {
    return failure(error);
  }
}
