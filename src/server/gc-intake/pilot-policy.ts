import { open } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { readTradeDirectoryCsv, type TradeDirectoryContact } from "./trade-directory";

/**
 * The protected pilot policy is one mode-`0600` file the operator writes once: the projects this
 * local run may read and the approved trade directory its inquiries may be addressed from. It is
 * read by both the guarded CLI and the local workspace, so there is one definition of an approved
 * counterparty rather than two.
 *
 * The directory itself is an artifact, named here by path — normally
 * `docs/demo/summit/trade-directory.csv` — so the file the GC imported is the file a send checks,
 * and the policy decides which artifact is authoritative.
 */
export interface PolicyProject {
  projectId: string;
  jobIds: string[];
  subjectPhrases: string[];
}

export interface PilotPolicy {
  projects: PolicyProject[];
  directory: TradeDirectoryContact[];
  /** The directory artifact the policy named, resolved, for the operator's own evidence. */
  directoryFile: string;
}

const projectSchema = z.object({
  projectId: z.uuid(),
  jobIds: z.array(z.string().trim().min(2).max(64)).min(1).max(20),
  subjectPhrases: z.array(z.string().trim().min(3).max(128)).min(1).max(20),
}).strict();

export const pilotPolicySchema = z.object({
  projects: z.array(projectSchema).min(1).max(20),
  directoryFile: z.string().trim().min(1).max(1024),
}).strict();

export function parsePilotPolicy(input: unknown) {
  return pilotPolicySchema.parse(input);
}

/** A regular, non-empty, bounded file read whole; any change in size while reading is a refusal. */
async function readBounded(pathName: string, limit: number, label: string) {
  const file = await open(pathName, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 1 || info.size > limit) throw new Error(`${label} is not a bounded regular file`);
    const bytes = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size) throw new Error(`${label} changed while reading`);
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/**
 * Read the protected policy and the directory artifact it names. Any failure is a refusal — there is
 * no fallback to a default directory or a wider allowlist.
 */
export async function readPilotPolicy(policyPath: string): Promise<PilotPolicy> {
  const file = await open(policyPath, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size < 1 || info.size > 65536) {
      throw new Error("The pilot policy is not a protected bounded file");
    }
    const bytes = Buffer.alloc(65_537);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size) throw new Error("The pilot policy changed while reading");
    const parsed = parsePilotPolicy(JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")));
    const directoryFile = path.resolve(process.cwd(), parsed.directoryFile);
    const directory = readTradeDirectoryCsv(await readBounded(directoryFile, 65_536, "The trade directory"));
    return { ...parsed, directory, directoryFile };
  } finally {
    await file.close();
  }
}
