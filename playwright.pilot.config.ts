import { defineConfig } from "@playwright/test";

/**
 * The Live Pilot against a local run of its own.
 *
 * The pilot is a different deployment from the product screens: its own loopback database, its own
 * mailbox binding and its own sign-in. This run builds that store from fixtures (`npm run
 * pilot:fixture`), starts the app against it, and drives the screen a person actually sees. Nothing
 * here reaches a mailbox or a model.
 */
const databaseUrl = process.env.PILOT_DATABASE_URL
  ?? "postgres://pier:pier_local_only@127.0.0.1:54329/pier_gmail_local";
// PILOT_SERVE=start runs the same suite against `next build` output (run `npm run build` first), which is
// how the pilot is shown to a contractor: no framework developer badge, no dev-only behaviour.
const serve = process.env.PILOT_SERVE === "start" ? "start" : "dev";
const env = {
  PIER_MODE: "local",
  DATABASE_URL: databaseUrl,
  PIER_LOCAL_STORAGE_DIR: ".pier-data/pilot-e2e-artifacts",
  PIER_SESSION_ADAPTER: "local-pilot",
  PIER_PILOT_ORIGIN: "http://127.0.0.1:3105",
  PIER_GMAIL_ORG_ID: "00000000-0000-4000-a000-000000000001",
  PIER_GMAIL_BINDING_ID: "00000000-0000-4000-d000-000000000001",
  PIER_GMAIL_MAILBOX_ADDRESS: "pilot-inbox@northbank.example",
  PIER_GMAIL_POLICY_FILE: ".pier-data/pilot-offline/review-policy.json",
  PIER_PILOT_OFFLINE: "1",
  PIER_PILOT_FIXTURE_DIR: "tests/fixtures/live-pilot",
  PIER_PILOT_OFFLINE_DIR: ".pier-data/pilot-offline/mailbox",
};

export default defineConfig({
  testDir: "tests/e2e-pilot",
  timeout: 180_000,
  expect: { timeout: 20_000 },
  workers: 1,
  reporter: "list",
  globalSetup: "./tests/e2e-pilot/global-setup.ts",
  use: { baseURL: "http://127.0.0.1:3105", trace: "retain-on-failure", timezoneId: "UTC",
    storageState: ".pier-data/pilot-offline/auth.json" },
  webServer: {
    // The fixture is given its own environment on the command so the store it builds is the store the
    // app is then started against, whatever the shell that runs the suite exports.
    command: `PIER_MODE=local DATABASE_URL=${databaseUrl} `
      + `PIER_GMAIL_POLICY_FILE=${env.PIER_GMAIL_POLICY_FILE} npx tsx scripts/pilot-fixture.ts`
      + ` && npm run ${serve} -- --hostname 127.0.0.1 --port 3105`,
    url: "http://127.0.0.1:3105/",
    timeout: 180_000,
    reuseExistingServer: !process.env.CI,
    env,
  },
});
