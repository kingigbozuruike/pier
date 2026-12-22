"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { ActionState } from "@/server/action-state";
import { requireActor } from "@/server/auth/session";
import { pilotFailure } from "@/server/live-pilot/failure";
import { noticeFor, pendingIntake } from "@/server/live-pilot/brief";
import { approveNotice, rejectNotice } from "@/server/live-pilot/steps";
import { pilotContext, pilotOperatorAllowed, tickPilot } from "@/server/live-pilot/screen";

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
export async function pilotTick(): Promise<{ changed: boolean }> {
  try {
    const actor = await requireActor();
    if (!pilotOperatorAllowed(actor)) throw new Error("This screen is not open to your account.");
    const result = await tickPilot(actor);
    if (result.changed) revalidatePath("/");
    return { changed: result.changed };
  } catch (error) {
    console.error("Live Pilot tick failed:", error instanceof Error ? error.message : error);
    return { changed: false };
  }
}
