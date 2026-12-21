import type { Actor } from "../actor";
import { recordResearchRun, researchEnabled, researchPublicSources } from "../gc-intake/web-research";
import type { LiveContext } from "../gc-intake/gmail-live-test";
import { seedPackagesFromReadings } from "../project-intake/register-seed";
import { decideIntakeFromWorkspace } from "../gc-intake/live-workspace-actions";
import { pilotFailure } from "./failure";
import { intakeIdentity, type PilotNotice } from "./brief";
import type { PilotModel } from "./model";

/**
 * The two things the screen does with a project once a person has approved it: it puts the packages
 * the documents cite into the project's register, and it looks up current public lead times for them.
 *
 * Both run at most once. The register seed is additive and idempotent; the research step is recorded
 * so a render cannot start a second run, and a failure is kept as one sentence rather than retried in
 * a loop.
 */
const scope = (ctx: LiveContext) => [ctx.binding.orgId, ctx.binding.bindingId] as const;

export async function approveNotice(ctx: LiveContext, notice: PilotNotice): Promise<string> {
  const identity = { name: notice.projectName, jobReference: notice.jobReference };
  if (!identity.name) throw new Error("This message does not name the project, so it cannot be created.");
  const decided = await decideIntakeFromWorkspace(ctx, notice.intakeId, {
    kind: "create", name: identity.name, jobReference: identity.jobReference ?? undefined,
    proposalSha256: notice.proposalSha256, packagesSha256: notice.packagesSha256,
    readingsSha256: notice.readingsSha256, reason: "Approved on the Live Pilot screen.",
  }, ctx.store);
  if (!decided.projectId) throw new Error("The project was not created.");
  // The packages the approved documents cite become the project's own register rows, so the next
  // screen reads them instead of asking anyone to type a takeoff.
  await seedPackagesFromReadings(ctx.actor, decided.projectId, ctx.db);
  return decided.projectId;
}

export async function rejectNotice(ctx: LiveContext, notice: PilotNotice): Promise<void> {
  await decideIntakeFromWorkspace(ctx, notice.intakeId, {
    kind: "reject", proposalSha256: notice.proposalSha256, packagesSha256: notice.packagesSha256,
    readingsSha256: notice.readingsSha256, reason: "Not a project, from the Live Pilot screen.",
  }, ctx.store);
}

interface StepRow {
  state: "running" | "done" | "failed";
  attempts: number;
  last_error: string | null;
}

export async function researchState(ctx: LiveContext, projectId: string): Promise<"idle" | "running" | "done" | "failed"> {
  const { rows } = await ctx.db.query<StepRow>(
    `select state, attempts, last_error from gc_live_pilot_steps
      where (org_id,binding_id,project_id,step) = ($1,$2,$3,'research')`, [...scope(ctx), projectId]);
  return rows[0]?.state ?? "idle";
}

const questionsFor = (packages: { label: string }[], location: string | null) => packages.slice(0, 3).map((pkg) =>
  `Current lead time and availability for ${pkg.label.toLowerCase()}${
    location ? ` in the ${location.split(",").slice(-1)[0]?.trim()} market` : ""}.`).slice(0, 3);

/**
 * One research run per project, for the packages the documents cite. A note is a dated source and a
 * sentence, never a fact about a supplier: nothing here feeds a date, a price or a decision.
 */
export async function runResearchStep(ctx: LiveContext, actor: Actor, project: {
  id: string; name: string; jobReference: string | null; location: string | null;
  packages: { code: string; label: string; scope: string | null; needByWeek: number | null }[];
}, model: PilotModel, options: { offline: boolean }): Promise<void> {
  if (!options.offline && !researchEnabled().enabled) return;
  const state = await researchState(ctx, project.id);
  if (state === "done" || state === "running" || state === "failed") return;
  const questions = questionsFor(project.packages, project.location);
  if (!model.enabled || !model.provider || !questions.length) return;
  await ctx.db.query(
    `insert into gc_live_pilot_steps (org_id, binding_id, project_id, step, state, attempts)
     values ($1,$2,$3,'research','running',1)
     on conflict (org_id,binding_id,project_id,step) do update set state = 'running', updated_at = now(),
       attempts = gc_live_pilot_steps.attempts + 1`,
    [...scope(ctx), project.id]);
  try {
    const result = await researchPublicSources(actor, {
      project: { name: project.name, jobReference: project.jobReference },
      packages: project.packages.map((pkg) => ({ code: pkg.code, scope: pkg.scope, needByWeek: pkg.needByWeek,
        forecastWeek: null, weeksBeyondNeed: null })),
      risk: [], questions,
    }, { provider: model.provider }, async () => undefined);
    await recordResearchRun(ctx.db, actor, project.id, result);
    await ctx.db.query(
      `update gc_live_pilot_steps set state = 'done', last_error = null, updated_at = now()
        where (org_id,binding_id,project_id,step) = ($1,$2,$3,'research')`, [...scope(ctx), project.id]);
  } catch (error) {
    await ctx.db.query(
      `update gc_live_pilot_steps set state = 'failed', last_error = $4, updated_at = now()
        where (org_id,binding_id,project_id,step) = ($1,$2,$3,'research')`,
      [...scope(ctx), project.id, pilotFailure(error).slice(0, 300)]);
  }
}

/**
 * The newest project this pilot created or linked, if any. The pilot shows the project it approved
 * rather than a list, and never shows the project the mailbox was set up against.
 */
export async function pilotProjectId(ctx: LiveContext): Promise<string | null> {
  const { rows } = await ctx.db.query<{ project_id: string }>(
    `select project_id from gc_gmail_live_intakes
      where (org_id,binding_id) = ($1,$2) and decision in ('create','link') and project_id is not null
        and expires_at > clock_timestamp()
      order by created_at desc, id desc limit 1`,
    [...scope(ctx)]);
  return rows[0]?.project_id ?? null;
}

export { intakeIdentity };
