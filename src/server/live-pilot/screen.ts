import type { Actor } from "../actor";
import { getConfig } from "../config";
import { notFound } from "../errors";
import { liveWorkspaceConfigured, pilotOfflineEnabled } from "../gc-intake/live-local";
import type { LiveContext } from "../gc-intake/gmail-live-test";
import { loadPilotProject, noticeFor, pendingIntake, researchView, type PilotView } from "./brief";
import { pilotCopy } from "./copy";
import { listPilotMailbox } from "./mailbox";
import { advancePilot, attemptRow, documentReadingBlocked, readInFlight, readLostCopy, readingInFlight } from "./advance";
import { pilotModel } from "./model";
import { pilotProjectId, researchState, runResearchStep } from "./steps";
import { createBindingLiveContext, livePagePolicy } from "../gc-intake/live-local";

/**
 * The screen's own two calls: read the one state it shows, and take the next step it is allowed to
 * take on its own. The screen renders nothing else and offers no other control.
 */
export function pilotConfigured(): boolean {
  return liveWorkspaceConfigured();
}

/**
 * Who may use the pilot at all. The manual workspace only ever opened for an admin on a local
 * database, and the pilot is the same workspace with one screen: the check lives here, on the server,
 * so the page, every action and the binding context PR B adds all get it from one place.
 */
export function pilotOperatorAllowed(actor: Actor | null): boolean {
  return actor !== null && getConfig().mode === "local" && actor.role === "admin";
}

export function requirePilotOperator(actor: Actor): Actor {
  if (!pilotOperatorAllowed(actor)) throw notFound("Live Pilot");
  return actor;
}

export async function pilotContext(actor: Actor): Promise<LiveContext> {
  return createBindingLiveContext(actor);
}

/**
 * The one state the screen shows, in the order a person needs it.
 *
 * Something waiting for a decision comes first, whatever else is on the screen: a message to approve,
 * then a newer one being read or needing one sentence of explanation, and only then the project an
 * earlier approval made. A project is a fact about the past; it is never a queue to stand behind, so a
 * second email is approved on a screen that still shows the first project behind it.
 */
export async function loadPilotView(ctx: LiveContext): Promise<PilotView> {
  const base: PilotView = { kind: "waiting", checkedAt: null, notice: null, project: null, failure: null,
    held: null, unavailable: null, research: { state: "idle", notes: [] } };
  if (ctx.policyError) return { ...base, kind: "unavailable", unavailable: ctx.policyError };
  const policy = await livePagePolicy();
  if (!policy.approve) return { ...base, kind: "unavailable", unavailable: policy.reason };
  const mailbox = await listPilotMailbox(ctx);
  if (mailbox.withheldReason) return { ...base, kind: "unavailable", unavailable: mailbox.withheldReason,
    checkedAt: mailbox.checkedAt };

  const intake = await pendingIntake(ctx);
  if (intake) return { ...base, kind: "notice", checkedAt: mailbox.checkedAt, notice: noticeFor(intake) };

  const pending = mailbox.items.find((item) =>
    item.kind === "project_message" && item.disposition === "candidate" && !item.recorded);
  if (pending && documentReadingBlocked(ctx, pending)) {
    return { ...base, kind: "failed", checkedAt: mailbox.checkedAt, failure: {
      message: pilotCopy.project.readingOff, canRetry: false, ref: pending.ref } };
  }
  if (pending) {
    const attempt = await attemptRow(ctx, pending.ref);
    // A read that is still in flight is not a failure. One whose attempt is older than the call it
    // started died with its process — a restart, a sleeping laptop — and is reported as a failure with
    // the one retry a message gets.
    if (attempt?.outcome === "failed" && readInFlight(attempt)) {
      return { ...base, kind: "reading", checkedAt: mailbox.checkedAt };
    }
    if (attempt?.outcome === "failed") {
      return { ...base, kind: "failed", checkedAt: mailbox.checkedAt, failure: {
        message: attempt.last_error === readingInFlight ? readLostCopy
          : attempt.last_error ?? "Pier could not read that message.", canRetry: attempt.attempts < 2,
        ref: pending.ref } };
    }
    if (attempt?.outcome === "unverified") {
      return { ...base, kind: "held", checkedAt: mailbox.checkedAt, held: { sender: pending.sender } };
    }
    return { ...base, kind: "reading", checkedAt: mailbox.checkedAt };
  }

  const projectId = await pilotProjectId(ctx);
  if (projectId) {
    const project = await loadPilotProject(ctx.actor, ctx, projectId);
    return { ...base, kind: "project", checkedAt: mailbox.checkedAt, project,
      research: await researchView(ctx.db, ctx.binding.orgId, projectId, await researchState(ctx, projectId)) };
  }
  return { ...base, checkedAt: mailbox.checkedAt };
}

export interface PilotTick {
  changed: boolean;
  /** The step the tick took, for the server log; never shown. */
  step: "read" | "research" | "idle" | "failed" | "held";
}

/**
 * One pass of the work the screen does by itself: check the mailbox, interpret one message, and once a
 * project exists look up its market research. Every step is idempotent, so a second tab, a reload or a
 * fifteen-second poll repeats nothing and pays for nothing twice.
 */
export async function tickPilot(actor: Actor, options: { retry?: string | null } = {}): Promise<PilotTick> {
  const ctx = await pilotContext(actor);
  const policy = await livePagePolicy();
  const model = pilotModel({ offline: pilotOfflineEnabled(), allowed: policy.interpret, reason: policy.modelReason });
  const outcome = await advancePilot(ctx, model, options);
  const projectId = await pilotProjectId(ctx);
  if (!projectId) return { changed: outcome.state !== "quiet", step: outcome.state === "quiet" ? "idle" : outcome.state };
  const before = await researchState(ctx, projectId);
  const project = before === "idle" ? await loadPilotProject(actor, ctx, projectId) : null;
  if (project) await runResearchStep(ctx, actor, { id: project.id, name: project.name,
    jobReference: project.jobReference, location: project.location,
    packages: project.packages.map((pkg) => ({ code: pkg.code, label: pkg.label, scope: pkg.scope,
      needByWeek: pkg.needByWeek })) }, model, { offline: pilotOfflineEnabled() });
  const changed = outcome.state !== "quiet" || (project !== null && (await researchState(ctx, projectId)) !== before);
  if (!changed) return { changed, step: "idle" };
  return { changed, step: outcome.state === "quiet" ? "research" : outcome.state };
}

export const pilotScreenCopy = pilotCopy;
