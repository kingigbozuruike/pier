"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { textValues, toActionState, type ActionState } from "@/server/action-state";
import { requireActor } from "@/server/auth/session";
import { approveBatch } from "@/server/sourcing/approval";
import { getRunWorkspace, recordTouchpoint } from "@/server/sourcing/workspace";
import { startSourcingFromTakeoff } from "@/server/sourcing/service";
import { recordRunReview, type ReviewKind } from "@/server/sourcing/reviews";
import { getObjectStore } from "@/server/storage/object-store";
import { AppError, invalid } from "@/server/errors";
import { nativeNotFound } from "@/server/not-found";

const text = (data: FormData, key: string) => String(data.get(key) ?? "");
const failed = (error: unknown, data: FormData) => {
  // Redirect inside the action (303 -> GET), not during its later page render
  // (307 -> another POST). Never return private form state after identity changes.
  if (error instanceof AppError && error.code === "not_found") nativeNotFound();
  return { ...toActionState(error), values: textValues(data) };
};

export async function startRunAction(_previous: ActionState, data: FormData): Promise<ActionState> {
  const actor = await requireActor();
  let runId: string;
  try {
    const file = data.get("file");
    if (!(file instanceof File) || !file.size) return { ok: false, message: "Choose a CSV file", fieldErrors: { file: "Choose a CSV file" }, values: textValues(data) };
    if (!text(data, "responseDue").trim()) throw invalid("Check the job dates", { responseDue: "Choose a quote deadline so Pier knows when to stop waiting" });
    const result = await startSourcingFromTakeoff(getObjectStore(), actor, {
      jobReference: text(data, "jobReference"), currency: text(data, "currency") as "USD",
      needBy: text(data, "needBy"), responseDue: text(data, "responseDue"),
      deliveryBasis: text(data, "deliveryBasis") as "delivered_to_site", deliveryLocation: text(data, "deliveryLocation"),
      deliveryPostalCode: text(data, "deliveryPostalCode"), deliveryNotes: text(data, "deliveryNotes"),
    }, { filename: file.name, bytes: Buffer.from(await file.arrayBuffer()) });
    runId = result.runId;
    await recordTouchpoint(actor, runId, "upload", text(data, "requestId"), text(data, "activeMs"));
  } catch (error) { return failed(error, data); }
  redirect(`/sourcing/${runId}`);
}

export async function approveRunAction(runId: string, _previous: ActionState, data: FormData, fromQueue = false): Promise<ActionState> {
  const actor = await requireActor();
  let approvalId: string;
  try {
    // The browser never selects a live adapter, even if an admin configured one elsewhere.
    const { batch } = await getRunWorkspace(actor, runId);
    if (!batch || batch.mailbox_snapshot.provider !== "synthetic") return { ok: false, conflict: true, message: "An authorized synthetic batch is not ready" };
    if (data.get("confirmed") !== "on") return { ok: false, message: "Review the exact batch and confirm before approving" };
    const approval = await approveBatch(actor, runId, { approvalId: text(data, "approvalId"), expectedBatchSha256: text(data, "batchSha256"), mailboxId: batch.mailbox_id,
      acknowledgedWarningIds: data.getAll("acknowledgedWarningId").map(String) });
    approvalId = approval.approvalId;
  } catch (error) { return failed(error, data); }

  try {
    await recordTouchpoint(actor, runId, "batch_approval", text(data, "requestId"), text(data, "activeMs"));
  } catch {
    console.warn("Batch approval committed; recording the timing touchpoint failed", { runId, approvalId });
  }
  revalidatePath(`/sourcing/${runId}`);
  redirect(`/sourcing/${runId}${fromQueue ? `?approval=${approvalId}` : ""}`);
}

export async function approveQueueAction(runId: string, previous: ActionState, data: FormData): Promise<ActionState> {
  return approveRunAction(runId, previous, data, true);
}

export async function reviewRunAction(runId: string, _previous: ActionState, data: FormData): Promise<ActionState> {
  try {
    await recordTouchpoint(await requireActor(), runId, "recommendation_review", text(data, "requestId"), text(data, "activeMs"), text(data, "recommendationId"));
  } catch (error) { return failed(error, data); }
  revalidatePath(`/sourcing/${runId}`);
  return { ok: true, message: "Review recorded. No commitment has been made." };
}

export async function changeRunAction(runId: string, kind: ReviewKind, _previous: ActionState, data: FormData): Promise<ActionState> {
  const actor = await requireActor();
  let reviewId: string;
  try {
    reviewId = await recordRunReview(actor, runId, {
      kind, recommendationId: text(data, "recommendationId"), requestId: text(data, "requestId"),
      expectedOverrideVersion: text(data, "expectedOverrideVersion"), reason: text(data, "reason"),
      rfqIds: data.getAll("rfqIds").map(String), activeMs: text(data, "activeMs"),
    });
  } catch (error) {
    const state = failed(error, data);
    return { ...state, message: state.conflict ? `${state.message?.replace(/ Reload and try again\.$/, "")} Reload and review the latest recommendation. Your attempted reason is kept below.` : state.message,
      values: { ...state.values, rfqIds: JSON.stringify(data.getAll("rfqIds")) } };
  }
  revalidatePath(`/sourcing/${runId}`);
  // Only a successful write starts a fresh form/timing boundary. Background
  // refreshes and rejected native posts must keep the same useActionState key.
  redirect(`/sourcing/${runId}?review=${reviewId}`);
}
