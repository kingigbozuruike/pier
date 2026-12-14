"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { textValues, toActionState, type ActionState } from "@/server/action-state";
import { TAKEOFF_ERROR_PARAM, TAKEOFF_MAX_BYTES, TAKEOFF_TOO_LARGE } from "@/server/artifacts/size";
import { requireActor } from "@/server/auth/session";
import {
  applyMapping,
  createPackage,
  reviewScope,
  savePackage,
  setLineSelected,
  startRevision,
  updateLine,
  uploadTakeoff,
} from "@/server/packages/service";
import { getObjectStore } from "@/server/storage/object-store";
import { TAKEOFF_FIELDS, emptyMapping, type ColumnMapping } from "@/server/takeoff/lines";

const text = (formData: FormData, key: string) => {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
};
const version = (formData: FormData) => Number(text(formData, "expectedVersion"));
const packagePath = (projectId: string, packageId: string) => `/projects/${projectId}/packages/${packageId}`;
const failed = (error: unknown, formData: FormData): ActionState => ({ ...toActionState(error), values: textValues(formData) });

export async function createPackageAction(projectId: string, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  let id: string;
  try {
    ({ id } = await createPackage(actor, projectId, { name: text(formData, "name") }));
  } catch (error) {
    return failed(error, formData);
  }
  redirect(packagePath(projectId, id));
}

export async function savePackageAction(
  projectId: string,
  packageId: string,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();
  try {
    await savePackage(actor, packageId, version(formData), {
      name: text(formData, "name"),
      currency: text(formData, "currency"),
      needBy: text(formData, "needBy"),
      deliveryBasis: text(formData, "deliveryBasis"),
      deliveryLocation: text(formData, "deliveryLocation"),
      deliveryNotes: text(formData, "deliveryNotes"),
    });
  } catch (error) {
    return failed(error, formData);
  }
  revalidatePath(packagePath(projectId, packageId));
  return { ok: true, message: "Details saved" };
}

export async function uploadTakeoffAction(
  projectId: string,
  packageId: string,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, message: "Choose a CSV file", fieldErrors: { file: "Choose a CSV file to upload" } };
  }
  if (file.size > TAKEOFF_MAX_BYTES && !(await headers()).has("next-action")) {
    redirect(`${packagePath(projectId, packageId)}?${TAKEOFF_ERROR_PARAM}=${TAKEOFF_TOO_LARGE}`);
  }
  let target: string;
  try {
    const result = await uploadTakeoff(getObjectStore(), actor, packageId, {
      filename: file.name,
      bytes: Buffer.from(await file.arrayBuffer()),
    });
    target = `${packagePath(projectId, packageId)}/imports/${result.importId}${result.replay ? "?replay=1" : ""}`;
  } catch (error) {
    return toActionState(error);
  }
  redirect(target);
}

export async function applyMappingAction(
  projectId: string,
  packageId: string,
  importId: string,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();
  const mapping: ColumnMapping = emptyMapping();
  for (const field of TAKEOFF_FIELDS) {
    const value = text(formData, field);
    mapping[field] = value === "" ? null : Number(value);
  }
  let target: string;
  try {
    const result = await applyMapping(actor, importId, version(formData), mapping);
    target = `${packagePath(projectId, packageId)}?added=${result.added}&attention=${result.needsAttention}&blank=${result.blank}`;
  } catch (error) {
    return toActionState(error);
  }
  revalidatePath(packagePath(projectId, packageId));
  redirect(target);
}

export async function updateLineAction(
  projectId: string,
  packageId: string,
  lineId: string,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();
  try {
    await updateLine(actor, packageId, version(formData), lineId, {
      itemRef: text(formData, "itemRef"),
      description: text(formData, "description"),
      spec: text(formData, "spec"),
      quantity: text(formData, "quantity"),
      unit: text(formData, "unit"),
      notes: text(formData, "notes"),
    });
  } catch (error) {
    return failed(error, formData);
  }
  revalidatePath(packagePath(projectId, packageId));
  return { ok: true };
}

export async function setLineSelectedAction(
  projectId: string,
  packageId: string,
  lineId: string,
  selected: boolean,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();
  try {
    await setLineSelected(actor, packageId, version(formData), lineId, selected);
  } catch (error) {
    return toActionState(error);
  }
  revalidatePath(packagePath(projectId, packageId));
  return { ok: true };
}

export async function reviewScopeAction(
  projectId: string,
  packageId: string,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();
  try {
    await reviewScope(actor, packageId, version(formData), { okToSource: formData.get("okToSource") === "on" });
  } catch (error) {
    return toActionState(error);
  }
  revalidatePath(packagePath(projectId, packageId));
  redirect(`${packagePath(projectId, packageId)}?reviewed=1`);
}

export async function startRevisionAction(projectId: string, packageId: string): Promise<ActionState> {
  const actor = await requireActor();
  try {
    await startRevision(actor, packageId);
  } catch (error) {
    return toActionState(error);
  }
  revalidatePath(packagePath(projectId, packageId));
  redirect(packagePath(projectId, packageId));
}
