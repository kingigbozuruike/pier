"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { ActionState } from "@/server/action-state";
import { requireActor } from "@/server/auth/session";
import { pilotFailure } from "@/server/live-pilot/failure";
import { noticeFor, pendingIntake } from "@/server/live-pilot/brief";
import { approveNotice, rejectNotice } from "@/server/live-pilot/steps";
import { pilotProjectId } from "@/server/live-pilot/steps";
import { pilotCopy } from "@/server/live-pilot/copy";
import { mailboxTrouble, pilotContext, pilotOperatorAllowed, tickPilot } from "@/server/live-pilot/screen";
import { editInquiry, rejectInquiry, sendInquiry, sendQuestion } from "@/server/live-pilot/work";
import { livePagePolicy } from "@/server/gc-intake/live-local";

/**
 * The only three things a person can do on this screen: approve the one project Pier read, say it is
 * not a project, or ask Pier to try a message one more time. Everything else the screen does by itself.
 *
 * Each action re-reads the message it is about and takes the digests from that read, never from the
 * form, so what is approved is what is stored. An approval that arrives after the message was decided
 * somewhere else says so instead of deciding twice.
 */
function refused(message: string): ActionState {
  return { ok: false, message };
}

async function currentNotice(intakeId: string) {
  const actor = await requireActor();
  if (!pilotOperatorAllowed(actor)) throw new Error("This screen is not open to your account.");
  const ctx = await pilotContext(actor);
  const intake = await pendingIntake(ctx);
  if (!intake || intake.id !== intakeId) throw new Error("That message has changed. Reload the page.");
  if (intake.decision) throw new Error("That message was already decided. Reload the page.");
  return { ctx, notice: noticeFor(intake) };
}

export async function approveProject(_state: ActionState, form: FormData): Promise<ActionState> {
  const intakeId = String(form.get("intakeId") ?? "");
  try {
    const { ctx, notice } = await currentNotice(intakeId);
    await approveNotice(ctx, notice);
  } catch (error) {
    return refused(pilotFailure(error));
  }
  revalidatePath("/");
  redirect("/");
}

export async function rejectProject(_state: ActionState, form: FormData): Promise<ActionState> {
  const intakeId = String(form.get("intakeId") ?? "");
  try {
    const { ctx, notice } = await currentNotice(intakeId);
    await rejectNotice(ctx, notice);
  } catch (error) {
    return refused(pilotFailure(error));
  }
  revalidatePath("/");
  redirect("/");
}

/**
 * Approve one exact inquiry and send it. The approval is bound inside the server to the digest of the
 * message that is stored now — never to anything the form carries — and the recipient resolves through
 * the approved directory, so a form cannot choose an address or a body.
 */
export async function sendInquiryAction(_state: ActionState, form: FormData): Promise<ActionState> {
  const inquiryId = String(form.get("inquiryId") ?? "");
  try {
    const actor = await requireActor();
    if (!pilotOperatorAllowed(actor)) throw new Error("This screen is not open to your account.");
    const policy = await livePagePolicy();
    if (!policy.send) throw new Error(policy.reason || "Sending is not available right now.");
    const ctx = await pilotContext(actor);
    const projectId = await pilotProjectId(ctx);
    if (!projectId) throw new Error("This project is no longer the one Pier is working on.");
    await sendInquiry(ctx, projectId, inquiryId);
  } catch (error) {
    return refused(pilotFailure(error));
  }
  revalidatePath("/");
  return { ok: true, message: pilotCopy.work.sent };
}

/** Change one prepared inquiry's wording. What is approved afterwards is the edited text. */
export async function editInquiryAction(_state: ActionState, form: FormData): Promise<ActionState> {
  const inquiryId = String(form.get("inquiryId") ?? "");
  const bodyText = String(form.get("bodyText") ?? "");
  try {
    const actor = await requireActor();
    if (!pilotOperatorAllowed(actor)) throw new Error("This screen is not open to your account.");
    const ctx = await pilotContext(actor);
    const projectId = await pilotProjectId(ctx);
    if (!projectId) throw new Error("This project is no longer the one Pier is working on.");
    await editInquiry(ctx, projectId, inquiryId, bodyText);
  } catch (error) {
    return refused(pilotFailure(error));
  }
  revalidatePath("/");
  return { ok: true };
}

/** Decline one prepared inquiry: that firm is not asked, and is not prepared again. */
export async function rejectInquiryAction(_state: ActionState, form: FormData): Promise<ActionState> {
  const inquiryId = String(form.get("inquiryId") ?? "");
  try {
    const actor = await requireActor();
    if (!pilotOperatorAllowed(actor)) throw new Error("This screen is not open to your account.");
    const ctx = await pilotContext(actor);
    const projectId = await pilotProjectId(ctx);
    if (!projectId) throw new Error("This project is no longer the one Pier is working on.");
    await rejectInquiry(ctx, projectId, inquiryId);
  } catch (error) {
    return refused(pilotFailure(error));
  }
  revalidatePath("/");
  return { ok: true };
}

/** Approve the prepared question and send it into the thread it belongs to. */
export async function sendQuestionAction(_state: ActionState, form: FormData): Promise<ActionState> {
  const followupId = String(form.get("followupId") ?? "");
  try {
    const actor = await requireActor();
    if (!pilotOperatorAllowed(actor)) throw new Error("This screen is not open to your account.");
    const policy = await livePagePolicy();
    if (!policy.send) throw new Error(policy.reason || "Sending is not available right now.");
    const ctx = await pilotContext(actor);
    const projectId = await pilotProjectId(ctx);
    if (!projectId) throw new Error("This project is no longer the one Pier is working on.");
    await sendQuestion(ctx, projectId, followupId);
  } catch (error) {
    return refused(pilotFailure(error));
  }
  revalidatePath("/");
  return { ok: true, message: pilotCopy.work.sent };
}

/** The one bounded retry a message gets, and only when the screen offers it. */
export async function retryReading(_state: ActionState, form: FormData): Promise<ActionState> {
  const ref = String(form.get("ref") ?? "");
  try {
    const actor = await requireActor();
    if (!pilotOperatorAllowed(actor)) throw new Error("This screen is not open to your account.");
    const result = await tickPilot(actor, { retry: ref });
    revalidatePath("/");
    return result.changed ? { ok: true } : { ok: false, message: "Pier could not read that message. Try again." };
  } catch (error) {
    return refused(pilotFailure(error));
  }
}

/**
 * One pass of the automatic work, called by the screen's own watcher. It returns whether anything
 * changed so the page can redraw; it never returns anything a person reads.
 */
export async function pilotTick(): Promise<{ changed: boolean; trouble: boolean | null }> {
  try {
    const actor = await requireActor();
    if (!pilotOperatorAllowed(actor)) throw new Error("This screen is not open to your account.");
    const result = await tickPilot(actor);
    if (result.changed) revalidatePath("/");
    return { changed: result.changed, trouble: await mailboxTrouble(actor) };
  } catch (error) {
    console.error("Live Pilot tick failed:", error instanceof Error ? error.message : error);
    return { changed: false, trouble: null };
  }
}
