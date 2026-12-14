import { defineConfig } from "@playwright/test";

/** Browser golden path against the local synthetic app. Needs the local database migrated and seeded. */
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 180_000,
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: "list",
  use: { baseURL: "http://127.0.0.1:3100", trace: "retain-on-failure", timezoneId: "UTC" },
  webServer: {
    command: "npm run dev -- --hostname 127.0.0.1 --port 3100",
    url: "http://127.0.0.1:3100/design-system",
    timeout: 120_000,
  },
});
