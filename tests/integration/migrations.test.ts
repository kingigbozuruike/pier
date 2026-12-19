import pg from "pg";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { migrate, MIGRATIONS_DIR, recreateDatabase } from "../../src/server/db/migrate";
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

  it.each([6, 10, 14, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34])("upgrades a seeded database at migration %i without changing applied migration checksums", async (through) => {
    const url = scratchUrl();
    const mainMigrations = await mkdtemp(join(tmpdir(), "pier-main-migrations-"));
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((file) => Number(file.slice(0, 4)) <= through);
      expect(files).toHaveLength(through);
      await Promise.all(files.map((file) => copyFile(join(MIGRATIONS_DIR, file), join(mainMigrations, file))));
      await recreateDatabase(url);
      await migrate(url, mainMigrations);
      await seedSynthetic(url, "local");
      const upgrade = await migrate(url);
      expect(upgrade.alreadyApplied).toEqual(files.sort());
      expect(upgrade.applied.map((file) => file.slice(0, 4)))
        .toEqual(["0007", "0008", "0009", "0010", "0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018", "0019", "0020", "0021", "0022", "0023", "0024", "0025", "0026", "0027", "0028", "0029", "0030", "0031", "0032", "0033", "0034", "0035"].slice(through - 6));
      expect((await migrate(url)).applied).toEqual([]);
    } finally {
      await rm(mainMigrations, { recursive: true, force: true });
    }
  });

  it("refuses to load synthetic seeds outside local mode", async () => {
    await expect(seedSynthetic(scratchUrl(), "deployed")).rejects.toThrow(/PIER_MODE=local/);
    await expect(seedSynthetic(scratchUrl(), undefined)).rejects.toThrow(/PIER_MODE=local/);
  });
});
