"use client";

import { useTheme } from "next-themes";
import { useId, useSyncExternalStore } from "react";
import { Field } from "@/components/ui";

const subscribe = () => () => {};

export function AppearanceSelect() {
  const { theme, setTheme } = useTheme();
  const hydrated = useSyncExternalStore(subscribe, () => true, () => false);
  const id = useId();

  return (
    <Field label="Appearance" name={id}>
      <select
        id={id}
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
