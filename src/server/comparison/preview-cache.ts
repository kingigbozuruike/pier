import { createHash } from "node:crypto";

const DEFAULT_BUDGET = 32 * 1024 * 1024;
const PREVIEW_TTL_MS = 15 * 60_000;
const ENTRY_OVERHEAD = 512;

type CachedPreview = {
  evaluatedAt: string;
  inputVersion: string;
  packedResult: Uint8Array;
  expiresAt: number;
  bytes: number;
};

export class PreviewCache {
  private readonly entries = new Map<string, CachedPreview>();
  private bytes = 0;
  private readonly budget: number;

  constructor(budget = Number(process.env.PIER_COMPARISON_CACHE_BYTES)) {
    this.budget = Number.isSafeInteger(budget) && budget > 0 ? budget : DEFAULT_BUDGET;
  }

  private remove(key: string, value: CachedPreview) {
    this.entries.delete(key);
    this.bytes -= value.bytes;
  }

  get(key: string, now = Date.now()): CachedPreview | undefined {
    const value = this.entries.get(key);
    if (!value) return;
    if (value.expiresAt <= now) {
      this.remove(key, value);
      return;
    }
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, evaluatedAt: string, packedResult: Uint8Array, now = Date.now()): CachedPreview | undefined {
    const bytes = packedResult.buffer.byteLength + ENTRY_OVERHEAD;
    if (bytes > this.budget) return;
    const previous = this.entries.get(key);
    if (previous) this.remove(key, previous);
    while (this.bytes + bytes > this.budget) {
      const [oldKey, oldest] = this.entries.entries().next().value!;
      this.remove(oldKey, oldest);
    }
    const value = {
      evaluatedAt, packedResult, bytes, expiresAt: now + PREVIEW_TTL_MS,
      inputVersion: createHash("sha256").update(JSON.stringify([key, evaluatedAt])).digest("hex"),
    };
    this.entries.set(key, value);
    this.bytes += bytes;
    return value;
  }
}
