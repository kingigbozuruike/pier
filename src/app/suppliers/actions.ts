"use server";

import { revalidatePath } from "next/cache";
import { textValues, toActionState, type ActionState } from "@/server/action-state";
import { requireActor } from "@/server/auth/session";
import { createSupplier, saveContact, setContactArchived } from "@/server/suppliers/service";

const text = (formData: FormData, key: string) => {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
};

export async function createSupplierAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  try {
    await createSupplier(actor, { name: text(formData, "name"), notes: text(formData, "notes") });
  } catch (error) {
    return { ...toActionState(error), values: textValues(formData) };
  }
  revalidatePath("/suppliers");
  return { ok: true, message: "Supplier added" };
}

export async function saveContactAction(
  supplierId: string,
  contactId: string | null,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();
  try {
    await saveContact(actor, supplierId, contactId, {
      name: text(formData, "name"),
      email: text(formData, "email"),
      phone: text(formData, "phone"),
      roleTitle: text(formData, "roleTitle"),
    });
  } catch (error) {
    return { ...toActionState(error), values: textValues(formData) };
  }
  revalidatePath("/suppliers");
  return { ok: true, message: contactId ? "Contact saved" : "Contact added" };
}

export async function setContactArchivedAction(contactId: string, archived: boolean): Promise<ActionState> {
  const actor = await requireActor();
  try {
    await setContactArchived(actor, contactId, archived);
  } catch (error) {
    return toActionState(error);
  }
  revalidatePath("/suppliers");
  return { ok: true };
}
