"use server";

import { revalidatePath } from "next/cache";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { getPool } from "@/server/db/pool";
import { liveWorkspaceConfigured, localLiveConfig } from "@/server/gc-intake/live-local";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";
import { loadGcWorkspace } from "@/server/gc-intake/workspace-read-model";
import { createLiveWorkspaceAdapter } from "@/server/gc-intake/workspace-live";
import { anthropicMessages } from "@/server/model/anthropic";
import {
  pastedSources, recordResearchRun, researchEnabled, researchPublicSources, researchQuestions, reviewResearchNote,
} from "@/server/gc-intake/web-research";

const conflict = /changed|stale|unavailable|exhausted|budget/i;

function failure(error: unknown): ActionState {
  const message = error instanceof Error ? error.message : "The research run did not complete.";
  return { ...INITIAL_ACTION_STATE, message, conflict: conflict.test(message) };
}

async function authorized() {
  const actor = await getSessionProvider().getActor();
  if (!canViewGcWorkspace(actor, getConfig().mode)) throw new Error("This workspace is not available.");
  return actor;
}

/** Which store the research context is read from: the canonical tables, or the live pilot rows. */
export type ResearchSource = "canonical" | "live";

function requireSource(source: ResearchSource): ResearchSource {
  if (source !== "canonical" && source !== "live") throw new Error("This workspace is not available.");
  return source;
}

async function workspaceFor(actor: Awaited<ReturnType<typeof authorized>>, projectId: string, source: ResearchSource) {
  if (source === "canonical") return loadGcWorkspace(actor, projectId);
  if (!liveWorkspaceConfigured()) throw new Error("The live workspace is not available.");
  const binding = localLiveConfig()!;
  if (binding.orgId !== actor.orgId) throw new Error("The live workspace is not available.");
  return loadGcWorkspace(actor, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
}

const pathFor = (projectId: string, source: ResearchSource) =>
  source === "live" ? `/projects/${projectId}/gc/live` : `/projects/${projectId}/gc`;

/**
 * One metered research run over the operator's own questions, against this project's own facts and
 * packages. Every finding lands as an unverified note that a human must accept or dismiss; nothing
 * here writes a fact, a forecast or a decision.
 */
export async function runResearch(projectId: string, from: ResearchSource, _state: ActionState,
  form: FormData): Promise<ActionState> {
  try {
    const gate = researchEnabled();
    if (!gate.enabled) return failure(new Error(gate.reason));
    if (!/^[0-9a-f-]{36}$/.test(projectId)) throw new Error("This workspace is not available.");
    const source = requireSource(from);
    const actor = await authorized();
    const workspace = await workspaceFor(actor, projectId, source);
    const asked = researchQuestions(String(form.get("questions") ?? "").split("\n"));
    const mode = form.get("mode");
    if (mode !== "search" && mode !== "pasted") throw new Error("Choose whether to search the web or read pasted sources.");
    const pasted = pastedSources(String(form.get("sources") ?? ""));
    if (mode === "pasted" && !pasted.length) throw new Error("Paste at least one source to read.");
    if (mode === "search" && pasted.length) throw new Error("Clear the pasted sources before searching.");
    const sources = mode === "pasted" ? pasted : [];
    // Only stored facts: the need-by week and the latest accepted revision's own projection.
    const packages = workspace.packages.map((pkg) => {
      const forecast = pkg.revisions.at(-1)?.result.forecast ?? null;
      return { code: pkg.code ?? pkg.name, scope: pkg.name, needByWeek: pkg.needByWeek,
        forecastWeek: forecast?.week ?? null,
        weeksBeyondNeed: forecast && pkg.needByWeek !== null ? Math.max(0, forecast.week - pkg.needByWeek) : null };
    });
    const result = await researchPublicSources(actor, {
      project: { name: workspace.project.name, jobReference: workspace.project.jobReference ?? null },
      packages,
      risk: packages.filter((pkg) => (pkg.weeksBeyondNeed ?? 0) > 0).map((pkg) => ({ package: pkg.code,
        finding: `Forecast is ${pkg.weeksBeyondNeed} weeks past the need-by week.` })),
      questions: asked,
    }, { provider: anthropicMessages(process.env.ANTHROPIC_API_KEY?.trim() ?? ""), sources },
    async () => undefined);
    const saved = await recordResearchRun(getPool(), actor, projectId, result);
    revalidatePath(pathFor(projectId, source));
    return { ok: true, data: { dropped: String(saved.dropped) }, message: saved.ids.length
      ? `${saved.ids.length} note${saved.ids.length === 1 ? "" : "s"} recorded`
        + `${saved.dropped ? `, ${saved.dropped} dropped for missing or unusable sources` : ""}.`
        + `${saved.gaps.length ? ` Gaps: ${saved.gaps.join(" ")}` : ""}`
      : `No note survived validation${saved.gaps.length ? `. Gaps: ${saved.gaps.join(" ")}` : "."}` };
  } catch (error) {
    return failure(error);
  }
}

export async function reviewResearch(projectId: string, from: ResearchSource, _state: ActionState,
  form: FormData): Promise<ActionState> {
  try {
    const source = requireSource(from);
    const actor = await authorized();
    const noteId = String(form.get("noteId") ?? "");
    const state = form.get("reviewedState");
    if (state !== "accepted" && state !== "dismissed") throw new Error("Choose accept or dismiss.");
    await reviewResearchNote(getPool(), actor, projectId, noteId, state);
    revalidatePath(pathFor(projectId, source));
    return { ok: true, data: { noteId }, message: state === "accepted"
      ? "Accepted. It still feeds no forecast." : "Dismissed." };
  } catch (error) {
    return failure(error);
  }
}
