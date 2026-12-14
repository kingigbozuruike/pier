"use client";

import { useTheme } from "next-themes";
import { useSyncExternalStore } from "react";
import { Field } from "@/components/ui";

const subscribe = () => () => {};

export function AppearanceSelect() {
  const { theme, setTheme } = useTheme();
  const hydrated = useSyncExternalStore(subscribe, () => true, () => false);

  return (
    <Field label="Appearance" name="pier-appearance">
      <select
        id="pier-appearance"
        className="input"
        value={hydrated ? theme ?? "system" : "system"}
        disabled={!hydrated}
        onChange={(event) => setTheme(event.currentTarget.value)}
      >
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </Field>
  );
}
