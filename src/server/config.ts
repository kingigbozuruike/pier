import path from "node:path";

export type Mode = "local" | "deployed";

export interface AppConfig {
  mode: Mode;
  databaseUrl: string;
  sessionAdapter: string;
  storageAdapter: string;
  localStorageDir: string;
  localUserEmail: string | null;
}

/** Adapters that exist only on this machine: synthetic development and the loopback pilot. */
export const LOCAL_ONLY_SESSION_ADAPTERS = new Set(["local-seeded", "local-pilot"]);
export const LOCAL_ONLY_STORAGE_ADAPTERS = new Set(["local-file"]);

export class ConfigError extends Error {}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  // An unset mode is treated as deployed so that a misconfigured host fails
  // closed instead of running with local-only adapters.
  const rawMode = env.PIER_MODE ?? "deployed";
  if (rawMode !== "local" && rawMode !== "deployed") {
    throw new ConfigError(`PIER_MODE must be "local" or "deployed", got "${rawMode}"`);
  }
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new ConfigError("DATABASE_URL is required");
  }
  const config: AppConfig = {
    mode: rawMode,
    databaseUrl,
    sessionAdapter: env.PIER_SESSION_ADAPTER ?? "local-seeded",
    storageAdapter: env.PIER_STORAGE_ADAPTER ?? "local-file",
    localStorageDir: path.resolve(/* turbopackIgnore: true */ env.PIER_LOCAL_STORAGE_DIR ?? ".pier-data/artifacts"),
    localUserEmail: env.PIER_LOCAL_USER_EMAIL ?? null,
  };
  assertAdaptersAllowed(config);
  return config;
}

export function assertAdaptersAllowed(config: AppConfig): void {
  if (config.mode !== "deployed") return;
  const problems: string[] = [];
  if (LOCAL_ONLY_SESSION_ADAPTERS.has(config.sessionAdapter)) {
    problems.push(`session adapter "${config.sessionAdapter}" is local-only`);
  }
  if (LOCAL_ONLY_STORAGE_ADAPTERS.has(config.storageAdapter)) {
    problems.push(`storage adapter "${config.storageAdapter}" is local-only`);
  }
  if (problems.length > 0) {
    throw new ConfigError(
      `Refusing to start in deployed mode: ${problems.join("; ")}. ` +
        "Configure an approved session provider and private object store.",
    );
  }
}

let cached: AppConfig | undefined;
export function getConfig(): AppConfig {
  cached ??= loadConfig();
  return cached;
}
