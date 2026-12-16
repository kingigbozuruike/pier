"use client";

import { useId } from "react";
import { switchLocalIdentity } from "@/app/actions";

export interface IdentityOption {
  value: string;
  label: string;
}

/** Local-only: swaps between seeded synthetic buyers. Not a sign-in flow. */
export function IdentitySwitcher({ options, current }: { options: IdentityOption[]; current: string }) {
  const id = useId();
  const currentLabel = options.find((o) => o.value === current)?.label;
  return (
    <form action={switchLocalIdentity}>
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-muted">
        Synthetic buyer
      </label>
      <select
        id={id}
        name="identity"
        defaultValue={current}
        title={currentLabel}
        onChange={(event) => event.currentTarget.form?.requestSubmit()}
        className="input truncate pr-8"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <noscript>
        <button type="submit" className="ml-2 rounded-md border border-white/20 px-2 py-1.5 text-sm text-white">
          Switch buyer
        </button>
      </noscript>
    </form>
  );
}
