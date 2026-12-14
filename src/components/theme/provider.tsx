"use client";

import { ThemeProvider as NextThemesProvider } from "next-themes";
import type { ReactNode } from "react";

export function ThemeProvider({ children }: { children: ReactNode }) {
  return (
    <NextThemesProvider
      attribute="data-theme"
      defaultTheme="system"
      storageKey="pier-appearance"
      enableColorScheme={false}
    >
      <div data-theme-preview="">{children}</div>
    </NextThemesProvider>
  );
}
