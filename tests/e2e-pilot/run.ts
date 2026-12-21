import { existsSync } from "node:fs";
import { rm, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, type Page } from "@playwright/test";

/**
 * The run's own levers, kept out of the app: where the offline mailbox stores what it delivered, and
 * the hold that keeps mail from arriving until a test asks for it.
 */
const store = path.resolve(process.cwd(), ".pier-data/pilot-offline/mailbox");
const hold = path.join(store, "hold.json");

export async function holdMail() {
  await mkdir(store, { recursive: true });
  await writeFile(hold, "{}\n");
}

export async function releaseMail() {
  if (existsSync(hold)) await rm(hold);
}

/** Sign in with the pairing code the fixture run issued, and land on the pilot. */
/** The sign-in screen itself, as a person who is not signed in sees it. */
export async function signInScreen(page: Page) {
  await page.goto("/");
  await page.getByLabel(/pairing code/i).waitFor();
}

export async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel(/pairing code/i).fill("PNQ7K2MZTRXW4HHJ8C9M");
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.getByRole("heading", { level: 1, name: "Live Pilot" }).waitFor();
}

/** The screen's own clock runs on a timer; a reload is the fastest way to run one more pass. */
export async function settle(page: Page) {
  await page.reload();
}

/**
 * The words a person in construction would not use, and the spec forbids on this screen: model names,
 * the price of a model call, and the pilot's own machinery. Everything visible is checked, not just
 * the copy module, because the screen also renders what a message and a document said.
 */
export const bannedWords = [
  "anthropic", "claude", "sonnet", "haiku", "gpt", "llm",
  "ledger", "digest", "sha256", "interpretation", "attest", "retention",
  "pilot operator", "fictional", "synthetic", "simulated", "demo", "local workspace",
  "recorded in", "decided by pilot", "just use this text", "$",
];

export async function expectPlainLanguage(page: Page) {
  const text = (await page.locator("body").innerText()).toLowerCase();
  for (const word of bannedWords) {
    expect(text, `the screen says “${word}”`).not.toContain(word);
  }
  // An identifier is a number-and-hyphen string a person would have to be told to copy.
  expect(text).not.toMatch(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/);
}
