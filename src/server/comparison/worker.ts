import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { ComparatorInput, ComparisonResult } from "./comparator";

const MAX_ACTIVE = 2;
const MAX_WAITING = 16;
const TIMEOUT_MS = 15_000;

export class ComparisonUnavailable extends Error {
  constructor() {
    super("The comparison could not be completed. Reload to try again.");
  }
}

async function runWorker(input: ComparatorInput, timeout: number): Promise<ComparisonResult> {
  const directory = process.env.NODE_ENV === "production" ? ".next" : "node_modules/.cache/pier";
  // The worker is built separately; Next must not resolve its path during compilation.
  const worker: Worker = Reflect.construct(Worker, [
    join(process.cwd(), directory, "comparison-worker.cjs"), { workerData: input, execArgv: [] },
  ]);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<ComparisonResult>((resolve, reject) => {
      worker.once("message", resolve);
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
  deadline: number;
  timer: NodeJS.Timeout;
  reject: (error: ComparisonUnavailable) => void;
};

const shared = globalThis as typeof globalThis & { pierComparisonWorkers?: { active: number; waiting: Job[] } };
const pool = shared.pierComparisonWorkers ??= { active: 0, waiting: [] };

function drain() {
  while (pool.active < MAX_ACTIVE && pool.waiting.length) {
    const job = pool.waiting.shift()!;
    clearTimeout(job.timer);
    const remaining = job.deadline - performance.now();
    if (remaining <= 0) {
      job.reject(new ComparisonUnavailable());
      continue;
    }
    pool.active++;
    void job.start(remaining).finally(() => {
      pool.active--;
      drain();
    });
  }
}

export function compareInWorker(input: ComparatorInput): Promise<ComparisonResult> {
  if (pool.waiting.length >= MAX_WAITING) return Promise.reject(new ComparisonUnavailable());
  return new Promise((resolve, reject) => {
    const job: Job = {
      start: async (remaining) => {
        try {
          resolve(await runWorker(input, remaining));
        } catch {
          reject(new ComparisonUnavailable());
        }
      },
      deadline: performance.now() + TIMEOUT_MS,
      timer: setTimeout(() => {
        const index = pool.waiting.indexOf(job);
        if (index !== -1) pool.waiting.splice(index, 1);
        reject(new ComparisonUnavailable());
      }, TIMEOUT_MS),
      reject,
    };
    pool.waiting.push(job);
    drain();
  });
}
