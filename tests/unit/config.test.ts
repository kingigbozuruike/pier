import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/server/config";
import { LocalFileStore, createObjectStore } from "../../src/server/storage/object-store";

const base = { DATABASE_URL: "postgres://x@127.0.0.1/x" };

describe("deployment mode guards", () => {
  it("runs local-only adapters in local mode", () => {
    const config = loadConfig({ ...base, PIER_MODE: "local" });
    expect(config.sessionAdapter).toBe("local-seeded");
    expect(config.storageAdapter).toBe("local-file");
  });

  it("refuses to start deployed mode with the local session or storage adapter", () => {
    expect(() => loadConfig({ ...base, PIER_MODE: "deployed" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, PIER_MODE: "deployed", PIER_SESSION_ADAPTER: "approved-provider" })).toThrow(
      /storage adapter "local-file" is local-only/,
    );
    expect(() => loadConfig({ ...base, PIER_MODE: "deployed", PIER_STORAGE_ADAPTER: "approved-store" })).toThrow(
      /session adapter "local-seeded" is local-only/,
    );
  });

  it("treats a missing mode as deployed, so it fails closed", () => {
    expect(() => loadConfig({ ...base })).toThrow(/Refusing to start in deployed mode/);
  });

  it("rejects unknown modes and a missing database URL", () => {
    expect(() => loadConfig({ ...base, PIER_MODE: "staging" })).toThrow(ConfigError);
    expect(() => loadConfig({ PIER_MODE: "local" })).toThrow(/DATABASE_URL/);
  });

  it("has no deployed storage adapter yet: unknown adapters are refused", () => {
    const config = loadConfig({ ...base, PIER_MODE: "local" });
    expect(() => createObjectStore({ ...config, storageAdapter: "s3" })).toThrow(ConfigError);
    expect(() => createObjectStore({ ...config, mode: "deployed" })).toThrow(/local-only/);
  });
});

describe("local file store", () => {
  it("refuses a directory inside the static tree", () => {
    expect(() => new LocalFileStore(path.resolve("public/uploads"))).toThrow(ConfigError);
    expect(() => new LocalFileStore(path.resolve(".next/static/x"))).toThrow(ConfigError);
  });

  it("rejects keys that are not server-generated", async () => {
    const store = new LocalFileStore(path.resolve(".pier-data/unit"));
    await expect(store.get("../../etc/passwd")).rejects.toThrow(/Invalid storage key/);
    await expect(store.put("a/b", Buffer.from("x"))).rejects.toThrow(/Invalid storage key/);
  });
});
