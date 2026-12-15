import { join } from "node:path";
import { promisify } from "node:util";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { gunzip } from "node:zlib";
import type { ComparatorInput, ComparisonResult } from "./comparator";

const MAX_ACTIVE = 2;
const MAX_WAITING = 16;
const MAX_QUEUE_MS = 3_000;
const TIMEOUT_MS = 15_000;
const decompress = promisify(gunzip);

export class ComparisonUnavailable extends Error {
  constructor(message = "The comparison could not be completed. Reload to try again.") {
    super(message);
  }
}

export class ComparisonBusy extends ComparisonUnavailable {
  constructor() {
    super("Pier is busy computing other comparisons. Try again in a moment.");
  }
}

export async function decodeComparison(packed: Uint8Array): Promise<ComparisonResult> {
  try {
    return deserialize(await decompress(packed)) as ComparisonResult;
  } catch {
    throw new ComparisonUnavailable();
  }
}

async function runWorker(input: ComparatorInput, timeout: number): Promise<Uint8Array> {
  const directory = process.env.NODE_ENV === "production" ? ".next" : "node_modules/.cache/pier";
  // The worker is built separately; Next must not resolve its path during compilation.
  const worker: Worker = Reflect.construct(Worker, [
    join(process.cwd(), directory, "comparison-worker.cjs"), { workerData: input, execArgv: [] },
  ]);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      worker.once("message", (packed: unknown) => {
        if (packed instanceof Uint8Array && packed.byteLength) resolve(packed);
        else reject(new ComparisonUnavailable());
      });
      worker.once("error", reject);
      worker.once("exit", () => reject(new ComparisonUnavailable()));
      timer = setTimeout(() => reject(new ComparisonUnavailable()), timeout);
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

type Job = {
  start: (remaining: number) => Promise<void>;
  startBy: number;
  timer: NodeJS.Timeout;
  reject: (error: ComparisonUnavailable) => void;
};

const shared = globalThis as typeof globalThis & {
  pierComparisonWorkerQueue?: { active: Set<string>; waiting: Map<string, Job> };
};
const pool = shared.pierComparisonWorkerQueue ??= { active: new Set(), waiting: new Map() };

function drain() {
  for (const [orgId, job] of pool.waiting) {
    if (pool.active.size >= MAX_ACTIVE) break;
    if (pool.active.has(orgId)) continue;
    pool.waiting.delete(orgId);
    clearTimeout(job.timer);
    const queueTimeLeft = job.startBy - performance.now();
    if (queueTimeLeft <= 0) {
      job.reject(new ComparisonBusy());
      continue;
    }
    pool.active.add(orgId);
    void job.start(TIMEOUT_MS - MAX_QUEUE_MS + queueTimeLeft).finally(() => {
      pool.active.delete(orgId);
      drain();
    });
  }
}

export function compareInWorker(orgId: string, input: ComparatorInput): Promise<Uint8Array> {
  if (pool.waiting.has(orgId) || pool.waiting.size >= MAX_WAITING) return Promise.reject(new ComparisonBusy());
  return new Promise((resolve, reject) => {
    const job: Job = {
      start: async (remaining) => {
        try {
          resolve(await runWorker(input, remaining));
        } catch {
          reject(new ComparisonUnavailable());
        }
      },
      startBy: performance.now() + MAX_QUEUE_MS,
      timer: setTimeout(() => {
        pool.waiting.delete(orgId);
        reject(new ComparisonBusy());
      }, MAX_QUEUE_MS),
      reject,
    };
    pool.waiting.set(orgId, job);
    drain();
  });
}
