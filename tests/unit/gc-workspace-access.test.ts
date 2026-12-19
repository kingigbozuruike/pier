import { describe, expect, it } from "vitest";
import { canViewGcWorkspace } from "../../src/server/gc-intake/workspace-access";
import type { Actor } from "../../src/server/actor";

const actor = { orgId: "00000000-0000-4000-a000-000000000001", userId: "00000000-0000-4000-b000-000000000001",
  role: "admin", displayName: "Avery Chen", orgName: "Northbank Builders (synthetic)" } satisfies Actor;
const buyer: Actor = { ...actor, userId: "00000000-0000-4000-b000-000000000002", role: "buyer" };

describe("GC workspace access gate", () => {
  it("admits only a local-mode org admin, for the screen and the CSV alike", () => {
    expect(canViewGcWorkspace(actor, "local")).toBe(true);
    expect(canViewGcWorkspace(buyer, "local")).toBe(false);
    expect(canViewGcWorkspace(actor, "production")).toBe(false);
    expect(canViewGcWorkspace(null, "local")).toBe(false);
  });
});
