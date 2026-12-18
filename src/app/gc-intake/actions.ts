"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { type ActionState, toActionState } from "@/server/action-state";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { AppError, invalid } from "@/server/errors";
import { decideIntake, getIntakeReview } from "@/server/gc-intake/service";
import { nativeNotFound } from "@/server/not-found";

export async function decideIntakeAction(id: string, _previous: ActionState, form: FormData): Promise<ActionState> {
  const field = (name: string) => String(form.get(name) ?? "").trim();
  if (getConfig().mode !== "local") nativeNotFound();
  const actor = await getSessionProvider().getActor();
  if (!actor || actor.role !== "admin") nativeNotFound();
  try {
    await getIntakeReview(actor, id);
    const kind = field("kind");
    if (kind !== "create" && kind !== "link" && kind !== "reject") throw invalid("Choose a review decision");
    const reason = field("reason");
    const proposalSha256 = field("proposalSha256");
    const fieldErrors: Record<string, string> = {};
    if ((kind !== "create" || reason) && (reason.length < 3 || reason.length > 500)) {
      fieldErrors.reason = "Enter a reason between 3 and 500 characters.";
    }
    const projectId = field("projectId");
    const name = field("name");
    const jobReference = field("jobReference");
    if (kind === "link" && !projectId) fieldErrors.projectId = "Choose a project to link.";
    if (kind === "create") {
      if (!name || name.length > 200) fieldErrors.name = "Enter a project name (up to 200 characters).";
      if (!jobReference || jobReference.length > 100) fieldErrors.jobReference = "Enter a job reference (up to 100 characters).";
    }
    if (Object.keys(fieldErrors).length) return { ok: false, fieldErrors };
    await decideIntake(actor, id, kind === "link" ? { kind, proposalSha256, reason, projectId }
      : kind === "create" ? { kind, proposalSha256, reason: reason || "No reason provided.", name, jobReference }
      : { kind, proposalSha256, reason });
  } catch (error) {
    if (error instanceof AppError && error.code === "not_found") nativeNotFound();
    return toActionState(error);
  }
  revalidatePath("/gc-intake");
  redirect(`/gc-intake/${id}?recorded=1`);
}
