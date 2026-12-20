import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 180_000,
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: "list",
  use: { baseURL: "http://127.0.0.1:3177", trace: "retain-on-failure", timezoneId: "UTC" },
  webServer: {
    command: "npm run dev -- --hostname 127.0.0.1 --port 3177",
    url: "http://127.0.0.1:3177/design-system",
    timeout: 180_000,
    reuseExistingServer: false,
  },
});
