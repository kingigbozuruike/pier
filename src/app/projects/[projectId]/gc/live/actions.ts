"use server";

import { revalidatePath } from "next/cache";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { createLiveContext, liveActionPolicy } from "@/server/gc-intake/live-local";
import { approveDraftFromWorkspace, decideIntakeFromWorkspace, deliverDraftFromWorkspace, inspectIntakeMessageFromWorkspace,
  recordIntakeFromWorkspace } from "@/server/gc-intake/live-workspace-actions";
import { acceptRevisionFromWorkspace, closeFollowupFromWorkspace, draftFollowupFromWorkspace,
  rebaselineFromWorkspace, requestConfirmationFromWorkspace, resolveConfirmationFromWorkspace } from "@/server/gc-intake/live-workspace-steps";
import { inspectReplyFromWorkspace, recordReplyFromWorkspace, reviewReplyFromWorkspace,
  type ReplyTarget } from "@/server/gc-intake/live-workspace-replies";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";
import { getObjectStore } from "@/server/storage/object-store";

const conflict = /changed|stale|uncertain|different thread|unavailable|not approvable|already/i;

function failure(error: unknown): ActionState {
  const message = error instanceof Error ? error.message : "The live action did not complete.";
  return { ...INITIAL_ACTION_STATE, message, conflict: conflict.test(message) };
}

async function authorized() {
  const actor = await getSessionProvider().getActor();
  if (!canViewGcWorkspace(actor, getConfig().mode)) throw new Error("The live workspace is not available.");
  return actor;
}

function draftInput(form: FormData): { kind: "inquiry" | "followup"; refId: string; sha256: string } {
  const kind = form.get("kind");
  const refId = form.get("refId");
  const sha256 = form.get("sha256");
  if (typeof kind !== "string" || (kind !== "inquiry" && kind !== "followup")
    || typeof refId !== "string" || typeof sha256 !== "string") {
    throw new Error("Review the current exact message before acting.");
  }
  if (form.get("confirmed") !== "on") throw new Error("Confirm the exact recipient, message and pinned basis first.");
  return { kind, refId, sha256 };
}

export async function approveLiveDraft(projectId: string, _state: ActionState, form: FormData): Promise<ActionState> {
  try {
    const policy = liveActionPolicy();
    if (!policy.approve) return failure(new Error(policy.reason));
    const actor = await authorized();
    const input = draftInput(form);
    await approveDraftFromWorkspace(await createLiveContext(actor, projectId), projectId, input.kind, input.refId, input.sha256);
    revalidatePath(`/projects/${projectId}/gc/live`);
    return { ok: true, message: "Approved. Nothing was sent." };
  } catch (error) {
    return failure(error);
  }
}

export async function submitLiveDraft(projectId: string, _state: ActionState, form: FormData): Promise<ActionState> {
  try {
    const policy = liveActionPolicy();
    if (!policy.send) return failure(new Error(policy.reason));
    const actor = await authorized();
    const input = draftInput(form);
    const result = await deliverDraftFromWorkspace(await createLiveContext(actor, projectId), projectId, input.kind, input.refId);
    revalidatePath(`/projects/${projectId}/gc/live`);
    return { ok: true, message: `Sent and recorded. Receipt ${result.providerMessageId}.` };
  } catch (error) {
    return failure(error);
  }
}

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  if (typeof value !== "string" || !value.trim()) throw new Error("Fill in every field of this step.");
  return value.trim();
};

export async function submitLiveStep(projectId: string, _state: ActionState, form: FormData): Promise<ActionState> {
  try {
    const policy = liveActionPolicy();
    if (!policy.approve) return failure(new Error(policy.reason));
    if (form.get("confirmed") !== "on") throw new Error("Attest the exact record you reviewed first.");
    const actor = await authorized();
    const kind = form.get("kind");
    const refId = text(form, "refId");
    const ctx = await createLiveContext(actor, projectId);
    if (kind === "draft") {
      const draft = await draftFollowupFromWorkspace(ctx, projectId, refId, {
        forecastRevisionId: text(form, "forecastRevisionId"), objective: text(form, "objective"),
        selection: text(form, "selection"), bodyText: text(form, "bodyText"),
      });
      revalidatePath(`/projects/${projectId}/gc/live`);
      return { ok: true, message: `Follow-up draft recorded ${draft.id.slice(0, 8)}. Nothing was sent.` };
    }
    if (kind === "accept") {
      const target = form.get("target");
      const revision = await acceptRevisionFromWorkspace(ctx, projectId, {
        kind: target === "followup" ? "followup" : "inquiry", refId, priorRevisionId: text(form, "priorRevisionId"),
        sha256: text(form, "sha256"), reason: text(form, "reason"),
      });
      revalidatePath(`/projects/${projectId}/gc/live`);
      return { ok: true, message: `Forecast revision ${revision.revisionId.slice(0, 8)} accepted.` };
    }
    if (kind === "close") {
      const resolution = form.get("resolution");
      if (resolution !== "resolved" && resolution !== "unresolved") throw new Error("Choose resolved or unresolved.");
      await closeFollowupFromWorkspace(ctx, projectId, refId, {
        forecastRevisionId: text(form, "forecastRevisionId"), assessmentSha256: text(form, "sha256"),
        resolution, note: text(form, "note"),
      });
      revalidatePath(`/projects/${projectId}/gc/live`);
      return { ok: true, message: "Closure recorded. Closure is not trade or design approval." };
    }
    if (kind === "rebaseline") {
      const requiredWeek = Number(text(form, "requiredWeek"));
      const priorBaselineVersion = Number(text(form, "priorBaselineVersion"));
      const moved = await rebaselineFromWorkspace(ctx, projectId, refId, {
        priorBaselineVersion, requiredWeek, reason: text(form, "reason"),
      });
      revalidatePath(`/projects/${projectId}/gc/live`);
      return { ok: true, message: `Baseline version ${moved.version} recorded with need-by week ${moved.requiredWeek}. `
        + "The earlier version stays as history, and any approval pinned to it must be renewed." };
    }
    if (kind === "confirm") {
      const missing = text(form, "missingFacts");
      const recorded = await requestConfirmationFromWorkspace(ctx, projectId, {
        inquiryId: refId, question: text(form, "question"), assigneeId: text(form, "assigneeId"),
        dueOn: text(form, "dueOn"), missingFacts: missing === "-" ? [] : missing.split(",").map((item) => item.trim()).filter(Boolean),
      });
      revalidatePath(`/projects/${projectId}/gc/live`);
      return { ok: true, message: `Internal confirmation requested from ${recorded.assigneeName}, due ${recorded.dueOn}. `
        + "No message was sent to the counterpart." };
    }
    if (kind === "resolve-confirm") {
      const status = form.get("status");
      if (status !== "answered" && status !== "withdrawn") throw new Error("Choose answered or withdrawn.");
      await resolveConfirmationFromWorkspace(ctx, projectId, refId, { status, note: text(form, "note") });
      revalidatePath(`/projects/${projectId}/gc/live`);
      return { ok: true, message: `Confirmation ${status}. Nothing was sent.` };
    }
    if (kind === "review-reply") {
      const target = form.get("target");
      if (target !== "inquiry" && target !== "followup") throw new Error("Choose which reply to review.");
      await reviewReplyFromWorkspace(ctx, projectId, target, refId, text(form, "sha256"));
      revalidatePath(`/projects/${projectId}/gc/live`);
      return { ok: true, message: "Reply reviewed against that exact digest." };
    }
    if (kind === "record-reply") {
      if (!policy.read) return failure(new Error("Recording a reply needs the mail read gate."));
      if (!policy.interpret) return failure(new Error(policy.modelReason));
      const target = form.get("target");
      if (target !== "inquiry" && target !== "followup") throw new Error("Choose which reply to record.");
      const recorded = await recordReplyFromWorkspace(ctx, projectId, target, refId, {
        messageId: text(form, "messageId"), counterpartSentMessageId: text(form, "counterpartSentMessageId"),
        bodySha256: text(form, "sha256"),
      }, process.env.ANTHROPIC_API_KEY?.trim() ?? "");
      revalidatePath(`/projects/${projectId}/gc/live`);
      return { ok: true, message: `Reply recorded ${recorded.sha256.slice(0, 8)}. Review it against that digest before it feeds a forecast.` };
    }
    throw new Error("That pilot step is not available from the workspace.");
  } catch (error) {
    return failure(error);
  }
}

export async function inspectLiveReply(projectId: string, _state: ActionState, form: FormData): Promise<ActionState> {
  try {
    const policy = liveActionPolicy();
    if (!policy.approve) return failure(new Error(policy.reason));
    if (!policy.read) return failure(new Error("Inspecting a retained reply needs the mail read gate."));
    const target = form.get("target");
    if (target !== "inquiry" && target !== "followup") return failure(new Error("Choose which reply to inspect."));
    const actor = await authorized();
    const inspected = await inspectReplyFromWorkspace(await createLiveContext(actor, projectId), projectId,
      target as ReplyTarget, text(form, "refId"), text(form, "messageId"));
    return { ok: true, data: { messageId: inspected.messageId, sha256: inspected.bodySha256,
      from: inspected.from.join(" ") || "Not recorded", subject: inspected.subject.join(" ") || "Not recorded",
      text: inspected.text } };
  } catch (error) {
    return failure(error);
  }
}

export async function inspectLiveIntake(projectId: string, _state: ActionState, form: FormData): Promise<ActionState> {
  try {
    const policy = liveActionPolicy();
    if (!policy.approve) return failure(new Error(policy.reason));
    if (!policy.read) return failure(new Error("Inspecting a retained message needs the mail read gate."));
    const requested = text(form, "messageId");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(requested)) {
      throw new Error("Use the Gmail message ID, not a subject, link or search text.");
    }
    const actor = await authorized();
    const ctx = await createLiveContext(actor, projectId);
    if (policy.attachments) ctx.attachments = true;
    const inspected = await inspectIntakeMessageFromWorkspace(ctx, requested);
    return { ok: true, data: { messageId: inspected.messageId, threadId: inspected.threadId, sha256: inspected.bodySha256,
      from: inspected.from || "Not recorded", subject: inspected.subject || "Not recorded", text: inspected.text,
      attachments: inspected.attachments.map((file) =>
        `${file.filename} · ${file.mimeType} · ${Math.ceil(file.sizeBytes / 1024)} KB`).join("\n") } };
  } catch (error) {
    return failure(error);
  }
}

export async function recordLiveIntake(projectId: string, _state: ActionState, form: FormData): Promise<ActionState> {
  try {
    const policy = liveActionPolicy();
    if (!policy.approve) return failure(new Error(policy.reason));
    if (!policy.read) return failure(new Error("Recording an intake needs the mail read gate."));
    if (!policy.interpret) return failure(new Error(policy.modelReason));
    if (form.get("confirmed") !== "on") throw new Error("Attest the exact retained message and digest first.");
    const actor = await authorized();
    const recorded = await recordIntakeFromWorkspace(await createLiveContext(actor, projectId), projectId, {
      messageId: text(form, "messageId"), bodySha256: text(form, "sha256"), attachments: policy.attachments,
      documents: policy.documents,
    }, process.env.ANTHROPIC_API_KEY?.trim() ?? "");
    revalidatePath(`/projects/${projectId}/gc/live`);
    const read = recorded.packages.state === "found"
      ? `${recorded.packages.packages.length} provisional package${recorded.packages.packages.length === 1 ? "" : "s"} read from the message`
      : "packages not read from this message";
    const files = recorded.attachmentCount
      ? ` ${recorded.attachmentCount} attachment${recorded.attachmentCount === 1 ? "" : "s"} read for text only`
      : "";
    const readDocuments = recorded.readings.length
      ? ` ${recorded.readings.filter((item) => item.state === "read").length} of ${recorded.readings.length} `
        + `attachment${recorded.readings.length === 1 ? "" : "s"} classified with cited packages`
      : "";
    return { ok: true, message: `Intake recorded ${recorded.sha256.slice(0, 8)} — ${read}.${files}${readDocuments} Nothing was sent.` };
  } catch (error) {
    return failure(error);
  }
}

export async function decideLiveIntake(projectId: string, _state: ActionState, form: FormData): Promise<ActionState> {
  try {
    const policy = liveActionPolicy();
    if (!policy.approve) return failure(new Error(policy.reason));
    if (form.get("confirmed") !== "on") throw new Error("Review the exact proposal digest before deciding.");
    const kind = form.get("kind");
    if (kind !== "create" && kind !== "link" && kind !== "reject") throw new Error("Choose create, link or reject.");
    const reason = (form.get("reason") ?? "").toString().trim();
    if (!reason) throw new Error("Give the reason you decided this way.");
    const actor = await authorized();
    const readingsSha256 = (form.get("readingsSha256") ?? "").toString().trim();
    const supersedes = (form.get("supersedesIntakeId") ?? "").toString().trim();
    const decided = await decideIntakeFromWorkspace(await createLiveContext(actor, projectId), text(form, "refId"), {
      kind, proposalSha256: text(form, "sha256"), packagesSha256: text(form, "packagesSha256"),
      readingsSha256: readingsSha256 || null, reason,
      ...(kind === "create" ? { name: text(form, "name"), jobReference: text(form, "jobReference") } : {}),
      ...(kind === "link" ? { projectId: text(form, "linkProjectId") } : {}),
      ...(kind !== "reject" && supersedes ? { supersedesIntakeId: supersedes } : {}),
    }, getObjectStore());
    revalidatePath(`/projects/${projectId}/gc/live`);
    const replaced = decided.supersedes ? " It supersedes the earlier intake on this thread." : "";
    const attached = decided.documents
      ? ` ${decided.documents} attachment${decided.documents === 1 ? "" : "s"} attached to the project's documents.` : "";
    return { ok: true, message: decided.projectId
      ? `Intake ${decided.kind === "create" ? "created and linked" : "linked"} to project ${decided.projectId.slice(0, 8)}.` +
        `${replaced}${attached} Nothing was sent.`
      : "Intake rejected. Nothing was sent." };
  } catch (error) {
    return failure(error);
  }
}
