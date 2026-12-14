import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  use: { baseURL: "http://127.0.0.1:3100" },
  webServer: {
    command: "npm run dev -- --hostname 127.0.0.1 --port 3100",
    env: { PIER_THEME_PREVIEW: "1" },
    url: "http://127.0.0.1:3100/design-system",
  },
});
