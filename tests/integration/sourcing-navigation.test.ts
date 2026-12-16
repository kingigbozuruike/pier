import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { closePool } from "../../src/server/db/pool";
import { startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import { listSourcingRuns } from "../../src/server/sourcing/workspace";
import { electricalJob } from "../fixtures/sourcing/harness";
import { avery, jordan, sam, tempStore } from "./helpers";

afterAll(closePool);

it("keeps all older runs reachable without duplicates or private runs, even when a new run arrives between pages", async () => {
  const store = await tempStore();
  const job = electricalJob({ jobReference: `NAV-${randomUUID()}` });
  const file = { filename: "wire.csv", bytes: Buffer.from("Item,Description,Spec,Qty,UOM,Notes\nW-1,THHN copper wire,UL 83,10,FT,Synthetic only\n") };
  const ids: string[] = [];
  for (let i = 0; i < 32; i++) {
    ids.push((await startSourcingFromTakeoff(store, avery, { ...job, packageName: `Navigation ${i}` }, file)).runId);
  }
  let page = await listSourcingRuns(avery);
  expect(page.runs).toHaveLength(30);
  expect(page.nextCursor).toBeTruthy();
  const inserted = await startSourcingFromTakeoff(store, avery, { ...job, packageName: "Created between pages" }, file);
  const found: string[] = [];
  while (true) {
    found.push(...page.runs.map((r) => r.id));
    if (!page.nextCursor) break;
    page = await listSourcingRuns(avery, page.nextCursor);
    expect(page.runs.length).toBeLessThanOrEqual(30);
  }
  expect(new Set(found).size).toBe(found.length);
  expect(found).not.toContain(inserted.runId);
  expect(found.filter((id) => ids.includes(id))).toHaveLength(32);
  expect((await listSourcingRuns(jordan)).runs.some((r) => ids.includes(r.id))).toBe(false);
  for (const actor of [sam, jordan]) expect((await listSourcingRuns(actor, ids[20])).runs).toEqual([]);
  expect((await listSourcingRuns(avery, "not-a-uuid")).runs[0]?.id).toBe(inserted.runId);
});
