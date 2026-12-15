"use client";

import { switchLocalIdentity } from "@/app/actions";

export interface IdentityOption {
  value: string;
  label: string;
}

/** Local-only: swaps between seeded synthetic buyers. Not a sign-in flow. */
export function IdentitySwitcher({ options, current }: { options: IdentityOption[]; current: string }) {
  return (
    <form action={switchLocalIdentity}>
      <label htmlFor="identity" className="sr-only">
        Synthetic buyer
      </label>
      <select
        id="identity"
        name="identity"
        defaultValue={current}
        onChange={(event) => event.currentTarget.form?.requestSubmit()}
        className="rounded-md border border-white/20 bg-white/10 px-2 py-1.5 text-sm text-white focus:outline-2 focus:outline-white"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value} className="text-ink">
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
