"use client";

import { useActionState } from "react";
import { createSupplierAction, saveContactAction, setContactArchivedAction } from "@/app/suppliers/actions";
import { FormMessage } from "@/components/package/forms";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import type { ContactView } from "@/server/suppliers/service";

function TextField({
  id,
  name,
  label,
  error,
  defaultValue,
  type = "text",
  optional,
  placeholder,
}: {
  id: string;
  name: string;
  label: string;
  error?: string;
  defaultValue?: string;
  type?: string;
  optional?: boolean;
  placeholder?: string;
}) {
  return (
    <div>
      <label htmlFor={id} className="label">
        {label} {optional ? <span className="font-normal text-muted">(optional)</span> : null}
      </label>
      <input
        id={id}
        name={name}
        type={type}
        defaultValue={defaultValue}
        placeholder={placeholder}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        className={`input ${error ? "input-invalid" : ""}`}
      />
      {error ? (
        <p id={`${id}-error`} className="mt-1 text-xs font-medium text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function SupplierFormMessage({ state }: { state: ActionState }) {
  if (!state.ok) return <FormMessage state={state} />;
  return state.message ? <p role="status" className="text-sm font-medium text-success">{state.message}</p> : null;
}

export function CreateSupplierForm() {
  const [state, action, pending] = useActionState(createSupplierAction, INITIAL_ACTION_STATE);
  const errors = state.fieldErrors ?? {};
  const kept = state.ok ? {} : (state.values ?? {});
  return (
    <form action={action} className="space-y-4 px-5 py-4" noValidate>
      <TextField id="supplier-name" name="name" label="Supplier name" error={errors.name} defaultValue={kept.name} />
      <TextField
        id="supplier-notes"
        name="notes"
        label="Notes"
        optional
        error={errors.notes}
        defaultValue={kept.notes}
        placeholder="What they supply, account number"
      />
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? "Adding…" : "Add supplier"}
        </button>
        {Object.keys(errors).length === 0 ? <SupplierFormMessage state={state} /> : null}
      </div>
    </form>
  );
}

/** Adds a contact, or edits one when `contact` is given. */
export function ContactForm({ supplierId, contact }: { supplierId: string; contact?: ContactView }) {
  const [state, action, pending] = useActionState(
    saveContactAction.bind(null, supplierId, contact?.id ?? null),
    INITIAL_ACTION_STATE,
  );
  const errors = state.fieldErrors ?? {};
  const key = contact?.id ?? `new-${supplierId}`;
  const value = (field: "name" | "email" | "phone" | "roleTitle") =>
    (state.ok ? undefined : state.values?.[field]) ?? contact?.[field] ?? "";
  return (
    <form action={action} className="space-y-3" noValidate>
      <div className="grid gap-3 sm:grid-cols-2">
        <TextField id={`name-${key}`} name="name" label="Contact name" error={errors.name} defaultValue={value("name")} />
        <TextField
          id={`email-${key}`}
          name="email"
          type="email"
          label="Email"
          error={errors.email}
          defaultValue={value("email")}
        />
        <TextField id={`role-${key}`} name="roleTitle" label="Role" optional error={errors.roleTitle} defaultValue={value("roleTitle")} />
        <TextField id={`phone-${key}`} name="phone" label="Phone" optional error={errors.phone} defaultValue={value("phone")} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn btn-secondary btn-sm" disabled={pending}>
          {pending ? "Saving…" : contact ? "Save contact" : "Add contact"}
        </button>
        {Object.keys(errors).length === 0 ? <SupplierFormMessage state={state} /> : null}
      </div>
    </form>
  );
}

export function ArchiveContactButton({ contact }: { contact: ContactView }) {
  const [state, action, pending] = useActionState(
    setContactArchivedAction.bind(null, contact.id, !contact.archived),
    INITIAL_ACTION_STATE,
  );
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <button type="submit" className="btn btn-ghost btn-sm" disabled={pending}>
        {pending ? (contact.archived ? "Restoring…" : "Archiving…") : (contact.archived ? "Restore" : "Archive")}
        <span className="sr-only"> {contact.name}</span>
      </button>
      <SupplierFormMessage state={state} />
    </form>
  );
}
