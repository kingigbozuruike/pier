import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { migrate, recreateDatabase } from "../../src/server/db/migrate";
import { seedSynthetic } from "../../src/server/db/seed";

const scratchUrl = () => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = "/pier_migration_scratch";
  return url.toString();
};

describe("migrations", () => {
  afterAll(async () => {
    const url = new URL(scratchUrl());
    url.pathname = "/postgres";
    const admin = new pg.Client({ connectionString: url.toString() });
    await admin.connect();
    await admin.query("drop database if exists pier_migration_scratch with (force)");
    await admin.end();
  });

  it("apply to an empty database, are idempotent, and accept the synthetic seed twice", async () => {
    const url = scratchUrl();
    await recreateDatabase(url);
    const first = await migrate(url);
    expect(first.applied.length).toBeGreaterThanOrEqual(5);
    expect(new Set(first.applied.map((file) => file.slice(0, 4))).size).toBe(first.applied.length);
    const second = await migrate(url);
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual(first.applied);

    await seedSynthetic(url, "local");
    await seedSynthetic(url, "local");
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    const { rows } = await client.query("select count(*)::int as n from orgs");
    expect(rows[0].n).toBe(2);
    // Migrations also apply cleanly on top of a seeded database.
    await client.end();
    expect((await migrate(url)).applied).toEqual([]);
  });

  it("refuses to load synthetic seeds outside local mode", async () => {
    await expect(seedSynthetic(scratchUrl(), "deployed")).rejects.toThrow(/PIER_MODE=local/);
    await expect(seedSynthetic(scratchUrl(), undefined)).rejects.toThrow(/PIER_MODE=local/);
  });
});
