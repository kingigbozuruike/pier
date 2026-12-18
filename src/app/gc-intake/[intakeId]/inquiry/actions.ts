"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { ActionState } from "@/server/action-state";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { AppError } from "@/server/errors";
import { approveInquiry } from "@/server/gc-intake/inquiry";
import { getIntakeReview } from "@/server/gc-intake/service";
import { nativeNotFound } from "@/server/not-found";

export async function approveInquiryAction(intakeId: string, _state: ActionState, form: FormData): Promise<ActionState> {
  if (getConfig().mode !== "local") nativeNotFound();
  const actor = await getSessionProvider().getActor();
  if (!actor || actor.role !== "admin") nativeNotFound();
  try {
    await getIntakeReview(actor, intakeId);
    if (form.get("confirmed") !== "on") return { ok: false, message: "Confirm that you reviewed the exact inquiry." };
    await approveInquiry(actor, intakeId, String(form.get("sha256") ?? ""));
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    if (error.code === "not_found") nativeNotFound();
    return { ok: false, conflict: error.code === "conflict", message: error.message };
  }
  const path = `/gc-intake/${intakeId}/inquiry`;
  revalidatePath(path);
  redirect(`${path}?approved=1`);
}
