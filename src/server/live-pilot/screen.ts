import type { Actor } from "../actor";
import { getConfig } from "../config";
import { notFound } from "../errors";
import { liveWorkspaceConfigured, pilotOfflineEnabled } from "../gc-intake/live-local";
import type { LiveContext } from "../gc-intake/gmail-live-test";
import { loadPilotProject, noticeFor, pendingIntake, pilotScene, researchView, type PilotView } from "./brief";
import { pilotCopy } from "./copy";
import { listPilotMailbox } from "./mailbox";
import { advancePilot, attemptRow, documentReadingBlocked, readInFlight, readLostCopy, readingInFlight } from "./advance";
import { pilotModel } from "./model";
import { pilotProjectId, researchState, runResearchStep } from "./steps";
import { loadPilotWork } from "./register";
import { prepareInquiries, prepareQuestions, readReplies } from "./work";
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
 * The one state the screen shows.
 *
 * A notice — the one thing on this screen with buttons — stands in place of everything else, because
 * the decision is the person's. A newer message that is being read, failed or held is a line above the
 * project an earlier approval made: the project is still theirs to read, and a message Pier cannot
 * read must never hide the work it did. With no project yet, that message keeps the whole screen.
 */
export async function loadPilotView(ctx: LiveContext): Promise<PilotView> {
  const base: PilotView = { kind: "waiting", line: null, work: null, checkedAt: null, notice: null,
    project: null,
    failure: null, held: null, unavailable: null, mailboxTrouble: false, research: { state: "idle", notes: [] } };
  if (ctx.policyError) return { ...base, kind: "unavailable", unavailable: ctx.policyError };
  const policy = await livePagePolicy();
  if (!policy.approve) return { ...base, kind: "unavailable", unavailable: policy.reason };
  const mailbox = await listPilotMailbox(ctx);
  base.mailboxTrouble = mailbox.trouble;
  if (mailbox.withheldReason) return { ...base, kind: "unavailable", unavailable: mailbox.withheldReason,
    checkedAt: mailbox.checkedAt };

  const intake = await pendingIntake(ctx);
  const pending = mailbox.items.find((item) =>
    item.kind === "project_message" && item.disposition === "candidate" && !item.recorded);
  const message = pending ? await pendingMessage(ctx, pending) : null;
  const projectId = await pilotProjectId(ctx);
  const scene = pilotScene({ notice: intake !== null, message: message?.state ?? null, project: projectId !== null });

  if (scene.kind === "notice" && intake) {
    return { ...base, kind: "notice", checkedAt: mailbox.checkedAt, notice: noticeFor(intake) };
  }
  if (projectId) {
    // The project is on screen whether or not a message is being read beside it, and the work Pier has
    // done for it is read in the same pass, so a reload can never show a project with its inquiries missing.
    const project = await loadPilotProject(ctx.actor, ctx, projectId);
    return { ...base, kind: "project", line: scene.kind === "project" ? scene.line : null,
      checkedAt: mailbox.checkedAt, project,
      work: await loadPilotWork(ctx, projectId),
      failure: message?.state === "failed" ? message.failure : null,
      held: message?.state === "held" ? message.held : null,
      research: await researchView(ctx.db, ctx.binding.orgId, projectId, await researchState(ctx, projectId)) };
  }
  if (message?.state === "failed") {
    return { ...base, kind: "failed", checkedAt: mailbox.checkedAt, failure: message.failure };
  }
  if (message?.state === "held") {
    return { ...base, kind: "held", checkedAt: mailbox.checkedAt, held: message.held };
  }
  if (message?.state === "reading") return { ...base, kind: "reading", checkedAt: mailbox.checkedAt };
  return { ...base, checkedAt: mailbox.checkedAt };
}

type PendingMessage =
  | { state: "reading" }
  | { state: "failed"; failure: { message: string; canRetry: boolean; ref: string } }
  | { state: "held"; held: { sender: string } };

/** What the one unrecorded project message is doing, as the screen says it in a line. */
async function pendingMessage(ctx: LiveContext,
  pending: { ref: string; sender: string; attachmentCount: number; partsListed: boolean }): Promise<PendingMessage> {
  if (documentReadingBlocked(ctx, pending)) {
    return { state: "failed", failure: { message: pilotCopy.project.readingOff, canRetry: false, ref: pending.ref } };
  }
  const attempt = await attemptRow(ctx, pending.ref);
  // A read that is still in flight is not a failure. One whose attempt is older than the call it
  // started died with its process — a restart, a sleeping laptop — and is reported as a failure with
  // the one retry a message gets.
  if (attempt?.outcome === "failed" && readInFlight(attempt)) return { state: "reading" };
  if (attempt?.outcome === "failed") {
    return { state: "failed", failure: {
      message: attempt.last_error === readingInFlight ? readLostCopy
        : attempt.last_error ?? "Pier could not read that message.", canRetry: attempt.attempts < 2,
      ref: pending.ref } };
  }
  if (attempt?.outcome === "unverified") return { state: "held", held: { sender: pending.sender } };
  return { state: "reading" };
}

export interface PilotTick {
  changed: boolean;
  /** The step the tick took, for the server log; never shown. */
  step: "read" | "research" | "inquiries" | "replies" | "questions" | "idle" | "failed" | "held";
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
  const researched = project !== null && (await researchState(ctx, projectId)) !== before;
  // With a project in place the same pass prepares the inquiries for the matched trades, reads the
  // replies the mailbox admitted against them, and drafts the one question worth asking next. Each of
  // these is refused by the database if another tab already did it.
  const prepared = await prepareInquiries(ctx, projectId, model);
  const mailbox = await listPilotMailbox(ctx);
  const replies = await readReplies(ctx, projectId, model, mailbox);
  const questions = await prepareQuestions(ctx, projectId);
  const changed = outcome.state !== "quiet" || researched || prepared > 0 || replies.recorded > 0 || questions > 0;
  if (!changed) return { changed, step: "idle" };
  return { changed, step: outcome.state !== "quiet" ? outcome.state
    : researched ? "research"
      : replies.recorded ? "replies" : prepared ? "inquiries" : "questions" };
}

export const pilotScreenCopy = pilotCopy;

/** Whether the screen should be saying the mailbox cannot be reached, so an open page can tell when that changes. */
export async function mailboxTrouble(actor: Actor): Promise<boolean> {
  const ctx = await pilotContext(actor);
  if (ctx.policyError || !(await livePagePolicy()).approve) return false;
  return (await listPilotMailbox(ctx)).trouble;
}
