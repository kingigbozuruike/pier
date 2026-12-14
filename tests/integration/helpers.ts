import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Actor } from "../../src/server/actor";
import { LocalFileStore } from "../../src/server/storage/object-store";

/** Seeded synthetic actors (see db/seeds/synthetic.sql). */
export const ORG_A = "00000000-0000-4000-a000-000000000001";
export const ORG_B = "00000000-0000-4000-a000-000000000002";
export const PROJECT_A = "00000000-0000-4000-c000-000000000001";
export const PROJECT_B = "00000000-0000-4000-c000-000000000002";

export const avery: Actor = {
  orgId: ORG_A,
  userId: "00000000-0000-4000-b000-000000000001",
  role: "admin",
  displayName: "Avery Chen",
  orgName: "Northbank Builders (synthetic)",
};
/** Org A buyer who is not a member of the seeded project. */
export const jordan: Actor = {
  orgId: ORG_A,
  userId: "00000000-0000-4000-b000-000000000002",
  role: "buyer",
  displayName: "Jordan Reyes",
  orgName: "Northbank Builders (synthetic)",
};
export const sam: Actor = {
  orgId: ORG_B,
  userId: "00000000-0000-4000-b000-000000000003",
  role: "admin",
  displayName: "Sam Okafor",
  orgName: "Southgate Construction (synthetic)",
};

export async function tempStore(): Promise<LocalFileStore> {
  return new LocalFileStore(await mkdtemp(path.join(os.tmpdir(), "pier-test-store-")));
}

export const unknownId = () => randomUUID();

export async function expectAppError(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    const e = error as { name?: string; code?: string };
    if (e.name === "AppError" && e.code === code) return;
    throw new Error(`Expected AppError(${code}) but got ${e.name ?? "error"}(${e.code ?? String(error)})`);
  }
  throw new Error(`Expected AppError(${code}) but the call succeeded`);
}
