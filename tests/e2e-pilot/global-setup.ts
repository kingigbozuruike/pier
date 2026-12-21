import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium } from "@playwright/test";
import { PILOT_PAIRING_CODE } from "../../scripts/pilot-fixture-ids";

/**
 * Sign in once, the way a person does, and keep the browser state for the tests.
 *
 * The pilot's sign-in is a single-use pairing code, so a suite that signed in per test would need a
 * new code each time. This signs in through the real form, on the real loopback origin, and saves the
 * session cookie; one test still asserts the form itself so the sign-in path stays covered.
 */
const state = path.resolve(process.cwd(), ".pier-data/pilot-offline/auth.json");

export default async function globalSetup() {
  await mkdir(path.dirname(state), { recursive: true });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ baseURL: "http://127.0.0.1:3105" });
    const page = await context.newPage();
    await page.goto("/");
    await page.getByLabel(/pairing code/i).fill(PILOT_PAIRING_CODE);
    await page.getByRole("button", { name: /sign in/i }).click();
    await page.getByRole("heading", { level: 1, name: "Live Pilot" }).waitFor();
    await context.storageState({ path: state });
  } finally {
    await browser.close();
  }
}
