"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { toActionState, type ActionState } from "@/server/action-state";
import { requireActor } from "@/server/auth/session";
import { reviewRecommendation } from "@/server/comparison/service";

export interface ComparisonRoute {
  projectId: string;
  packageId: string;
}

const text = (formData: FormData, key: string) => {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
};

export async function reviewRecommendationAction(route: ComparisonRoute, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  const base = `/projects/${route.projectId}/packages/${route.packageId}`;
  let snapshotId: string;
  try {
    ({ snapshotId } = await reviewRecommendation(actor, route.packageId, text(formData, "inputVersion"), {
      decision: text(formData, "decision"),
      rfqId: text(formData, "rfqId") || undefined,
      rationale: text(formData, "rationale"),
    }));
  } catch (error) {
    return toActionState(error);
  }
  revalidatePath(base);
  revalidatePath(`${base}/comparison`);
  redirect(`${base}/comparison/${snapshotId}?recorded=1`);
}
