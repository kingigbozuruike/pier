"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { textValues, toActionState, type ActionState } from "@/server/action-state";
import { requireActor } from "@/server/auth/session";
import {
  attestSent,
  createRfq,
  finaliseRfq,
  reopenRfq,
  saveRfqDraft,
  startRfqRevision,
  takeRfqOutput,
  updateRfqScope,
  type Expected,
} from "@/server/rfqs/service";

export interface RfqRoute {
  projectId: string;
  packageId: string;
  rfqId: string;
}

const text = (formData: FormData, key: string) => {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
};
const expected = (formData: FormData): Expected => ({
  revisionNo: Number(text(formData, "revisionNo")),
  version: Number(text(formData, "expectedVersion")),
});
const packagePath = (projectId: string, packageId: string) => `/projects/${projectId}/packages/${packageId}`;
const rfqPath = (r: RfqRoute) => `${packagePath(r.projectId, r.packageId)}/rfqs/${r.rfqId}`;
const refresh = (r: RfqRoute) => {
  revalidatePath(rfqPath(r));
  revalidatePath(packagePath(r.projectId, r.packageId));
};

export async function createRfqAction(
  projectId: string,
  packageId: string,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();
  let id: string;
  try {
    ({ id } = await createRfq(actor, packageId, text(formData, "supplierId")));
  } catch (error) {
    return toActionState(error);
  }
  revalidatePath(packagePath(projectId, packageId));
  redirect(rfqPath({ projectId, packageId, rfqId: id }));
}

export async function saveRfqDraftAction(route: RfqRoute, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  try {
    await saveRfqDraft(actor, route.rfqId, expected(formData), {
      contactId: text(formData, "contactId"),
      needBy: text(formData, "needBy"),
      deliveryBasis: text(formData, "deliveryBasis"),
      deliveryLocation: text(formData, "deliveryLocation"),
      deliveryNotes: text(formData, "deliveryNotes"),
      respondBy: text(formData, "respondBy"),
      buyerNote: text(formData, "buyerNote"),
      lineIds: formData.getAll("lineId").filter((v): v is string => typeof v === "string"),
    });
  } catch (error) {
    return { ...toActionState(error), values: textValues(formData) };
  }
  refresh(route);
  return { ok: true, message: "Draft saved" };
}

async function simple(route: RfqRoute, run: () => Promise<unknown>): Promise<ActionState> {
  try {
    await run();
  } catch (error) {
    return toActionState(error);
  }
  refresh(route);
  return { ok: true };
}

export async function finaliseRfqAction(route: RfqRoute, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  return simple(route, () => finaliseRfq(actor, route.rfqId, expected(formData)));
}

export async function reopenRfqAction(route: RfqRoute, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  return simple(route, () => reopenRfq(actor, route.rfqId, expected(formData)));
}

export async function updateRfqScopeAction(route: RfqRoute, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  return simple(route, () => updateRfqScope(actor, route.rfqId, expected(formData)));
}

export async function startRfqRevisionAction(route: RfqRoute): Promise<ActionState> {
  const actor = await requireActor();
  try {
    await startRfqRevision(actor, route.rfqId);
  } catch (error) {
    return toActionState(error);
  }
  refresh(route);
  redirect(rfqPath(route));
}

export async function attestSentAction(route: RfqRoute, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  try {
    await attestSent(actor, route.rfqId, expected(formData), {
      sentAt: new Date(text(formData, "sentAt") || NaN),
      confirmed: formData.get("confirmed") === "on",
    });
  } catch (error) {
    return toActionState(error);
  }
  refresh(route);
  return { ok: true };
}

/** Records that the buyer copied the finalised wording. The text itself is already on the page. */
export async function recordRfqCopiedAction(rfqId: string, revisionNo: number): Promise<void> {
  const actor = await requireActor();
  await takeRfqOutput(actor, rfqId, revisionNo, "copy");
}
