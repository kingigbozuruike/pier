import { open } from "node:fs/promises";
import { z } from "zod";
import { parseTradeDirectory, tradeContactSchema, type TradeDirectoryContact } from "./trade-directory";

/**
 * The protected pilot policy is one mode-`0600` file the operator writes once: the projects this
 * local run may read and the approved trade directory its inquiries may be addressed from. It is
 * read by both the guarded CLI and the local workspace, so there is one definition of an approved
 * counterparty rather than two.
 */
export interface PolicyProject {
  projectId: string;
  jobIds: string[];
  subjectPhrases: string[];
  expectedSenders: string[];
}

export interface PilotPolicy {
  projects: PolicyProject[];
  directory: TradeDirectoryContact[];
}

const projectSchema = z.object({
  projectId: z.uuid(),
  jobIds: z.array(z.string().trim().min(2).max(64)).min(1).max(20),
  subjectPhrases: z.array(z.string().trim().min(3).max(128)).min(1).max(20),
}).strict();

export const pilotPolicySchema = z.object({
  projects: z.array(projectSchema).min(1).max(20),
  directory: z.array(tradeContactSchema).min(1).max(40),
}).strict();

export function parsePilotPolicy(input: unknown): PilotPolicy {
  const policy = pilotPolicySchema.parse(input);
  return {
    projects: policy.projects.map((project) => ({ ...project, expectedSenders: [] })),
    directory: parseTradeDirectory(policy.directory),
  };
}

/**
 * Read the protected policy file: it must be a regular, non-empty, bounded file that no group or
 * other user can read, and it must not change size while being read. Any failure is a refusal —
 * there is no fallback to a default directory or a wider allowlist.
 */
export async function readPilotPolicy(path: string): Promise<PilotPolicy> {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size < 1 || info.size > 65536) {
      throw new Error("The pilot policy is not a protected bounded file");
    }
    const bytes = Buffer.alloc(65_537);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size) throw new Error("The pilot policy changed while reading");
    return parsePilotPolicy(JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")));
  } finally {
    await file.close();
  }
}
