"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { toActionState, type ActionState } from "@/server/action-state";
import { requireActor } from "@/server/auth/session";
import {
  captureCorrelatedReply,
  recordReply,
  reopenQuote,
  replaceEvidence,
  reviewQuote,
  saveQuoteRevision,
  submitQuoteForReview,
  type EvidenceInput,
} from "@/server/quotes/service";
import { getObjectStore } from "@/server/storage/object-store";

export interface QuoteRoute {
  projectId: string;
  packageId: string;
  rfqId: string;
}

const text = (formData: FormData, key: string) => {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
};
const rfqPath = (r: QuoteRoute) => `/projects/${r.projectId}/packages/${r.packageId}/rfqs/${r.rfqId}`;
const quotePath = (r: QuoteRoute, quoteId: string) => `${rfqPath(r)}/quotes/${quoteId}`;
const refresh = (r: QuoteRoute, quoteId?: string) => {
  revalidatePath(rfqPath(r));
  revalidatePath(`/projects/${r.projectId}/packages/${r.packageId}`);
  if (quoteId) revalidatePath(quotePath(r, quoteId));
};

async function evidenceFrom(formData: FormData): Promise<EvidenceInput> {
  const file = formData.get("file");
  return {
    sourceKind: text(formData, "sourceKind"),
    file: file instanceof File && file.size > 0 ? { filename: file.name, bytes: Buffer.from(await file.arrayBuffer()) } : null,
    pastedExcerpt: text(formData, "pastedExcerpt"),
    sourceRef: text(formData, "sourceRef"),
  };
}

export async function recordReplyAction(route: QuoteRoute, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  let quoteId: string | null;
  try {
    ({ quoteId } = await recordReply(getObjectStore(), actor, route.rfqId, {
      status: text(formData, "status"),
      repliedAt: new Date(text(formData, "repliedAt") || NaN),
      note: text(formData, "note"),
      evidence: await evidenceFrom(formData),
      copyPrevious: formData.get("copyPrevious") === "on",
    }));
  } catch (error) {
    return toActionState(error);
  }
  refresh(route);
  if (quoteId) redirect(quotePath(route, quoteId));
  return { ok: true, message: "Reply recorded" };
}

export async function captureCorrelatedReplyAction(route: QuoteRoute, replyId: string, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  let quoteId: string;
  try {
    ({ quoteId } = await captureCorrelatedReply(actor, route.rfqId, replyId, text(formData, "artifactId")));
  } catch (error) {
    return toActionState(error);
  }
  refresh(route, quoteId);
  redirect(quotePath(route, quoteId));
}

export async function replaceEvidenceAction(route: QuoteRoute, quoteId: string, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  try {
    await replaceEvidence(getObjectStore(), actor, quoteId, Number(text(formData, "expectedVersion")), await evidenceFrom(formData));
  } catch (error) {
    return toActionState(error);
  }
  refresh(route, quoteId);
  return { ok: true, message: "Evidence replaced" };
}

export async function saveQuoteAction(route: QuoteRoute, quoteId: string, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  let payload: unknown;
  try {
    payload = JSON.parse(text(formData, "payload"));
  } catch {
    return { ok: false, message: "The form could not be read. Reload and try again." };
  }
  try {
    await saveQuoteRevision(actor, quoteId, Number(text(formData, "expectedVersion")), payload);
  } catch (error) {
    return toActionState(error);
  }
  refresh(route, quoteId);
  return { ok: true, message: "Quote saved" };
}

async function transition(route: QuoteRoute, quoteId: string, run: () => Promise<void>): Promise<ActionState> {
  try {
    await run();
  } catch (error) {
    return toActionState(error);
  }
  refresh(route, quoteId);
  return { ok: true };
}

export async function submitQuoteAction(route: QuoteRoute, quoteId: string, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  return transition(route, quoteId, () => submitQuoteForReview(actor, quoteId, Number(text(formData, "expectedVersion"))));
}

export async function reopenQuoteAction(route: QuoteRoute, quoteId: string, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  return transition(route, quoteId, () => reopenQuote(actor, quoteId, Number(text(formData, "expectedVersion"))));
}

export async function reviewQuoteAction(route: QuoteRoute, quoteId: string, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  return transition(route, quoteId, () =>
    reviewQuote(actor, quoteId, Number(text(formData, "expectedVersion")), {
      confirmed: formData.get("confirmed") === "on",
      discrepanciesAcknowledged: formData.get("discrepanciesAcknowledged") === "on",
    }),
  );
}
