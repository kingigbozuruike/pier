import type pg from "pg";
import { z } from "zod";
import { gmailPilotMessageKey } from "../mail/gmail-pilot-store";
import type { GmailBinding } from "../mail/gmail-readonly";
import { admissionHeaders, classifyGmailMetadata, type AdmissionPolicy } from "./gmail-admission";

const textBytes = 4096;
const encodedBytes = Math.ceil(textBytes * 4 / 3);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const targetSchema = z.strictObject({ projectId: z.uuid(), messageId: id });
const labels = z.array(id).max(100);
const metadataSchema = z.strictObject({
  messageId: id,
  threadId: id,
  labelIds: labels,
  headers: z.array(z.strictObject({
    name: z.string().regex(/^(from|to|subject|message-id|in-reply-to|references)$/i),
    value: z.string().max(4096),
  })).max(6),
});
const bodySchema = z.strictObject({
  id,
  threadId: id,
  labelIds: labels,
  payload: z.strictObject({
    mimeType: z.literal("text/plain"),
    body: z.strictObject({
      size: z.int().min(1).max(textBytes),
      data: z.string().min(1).max(encodedBytes).regex(/^[A-Za-z0-9_-]+$/),
    }),
  }),
});
const baseExclusions = ["SPAM", "TRASH", "DRAFT", "SENT"];

export interface CandidateRequest {
  readonly orgId: string;
  readonly bindingId: string;
  readonly userId: string;
  readonly messageId: string;
}

export interface GmailCandidateTextSource {
  readonly kind: "gmail-candidate-text";
  metadata(request: CandidateRequest): Promise<unknown>;
  plainText(request: CandidateRequest & { readonly threadId: string; readonly maxDecodedBytes: number },
    recheck: () => Promise<void>): Promise<unknown>;
}

interface CandidateRow {
  provider_subject: string;
  recorded_at: string;
  expires_at: string;
}

async function readRetainedCandidate(
  db: pg.Pool, request: CandidateRequest, mailbox: string, subject: string | undefined, projectId: string,
) {
  const { rows } = await db.query<CandidateRow>(
    `with candidate as materialized (
       select a.provider_subject, i.recorded_at, i.expires_at
         from gc_gmail_pilot_items i
         join gc_gmail_readonly_accounts a using (org_id,binding_id)
         join memberships m on (m.org_id,m.user_id) = (a.org_id,a.user_id)
         join projects p on p.org_id = i.org_id and p.id = $8
         where (i.org_id,i.binding_id,a.user_id,a.mailbox_address,i.message_key,i.review_message_id) = ($1,$2,$3,$4,$5,$6)
           and ($7::text is null or a.provider_subject = $7) and m.role = 'admin' and i.disposition = 'candidate'
         for share of a, i, m, p nowait
     ), lease as materialized (
       select h.healthy_at from gc_gmail_retention_health h where exists (select 1 from candidate)
       for share of h nowait
     ), locked_state as materialized (
       select c.*, l.healthy_at, least(
         (select min(expires_at) from gc_gmail_pilot_items),
         (select min(expires_at) from gc_gmail_admission_markers),
         (select min(expires_at) from gc_gmail_test_inquiries)
       ) as earliest_expiry
       from candidate c cross join lease l
     ), checked_state as materialized (
       select *, clock_timestamp() as checked_at from locked_state
     )
     select provider_subject, recorded_at::text, expires_at::text from checked_state
       where expires_at > checked_at and healthy_at > checked_at - interval '90 seconds'
         and earliest_expiry > checked_at`,
    [request.orgId, request.bindingId, request.userId, mailbox, gmailPilotMessageKey(request.messageId), request.messageId,
      subject ?? null, projectId],
  );
  if (rows.length !== 1) throw new Error("Candidate is not eligible");
  return rows[0]!;
}

export async function openGmailCandidateTextReview(
  db: pg.Pool, binding: GmailBinding, userId: string, target: z.infer<typeof targetSchema>, policy: AdmissionPolicy,
  options?: { enabled?: boolean; source?: GmailCandidateTextSource },
) {
  const source = options?.source;
  if (options?.enabled !== true || source?.kind !== "gmail-candidate-text") {
    throw new Error("Gmail candidate review disabled");
  }
  try {
    const { projectId, messageId } = targetSchema.parse(target);
    const mailbox = z.email().parse(binding.email.trim().toLowerCase());
    const subject = binding.subject;
    const request = Object.freeze({
      orgId: z.uuid().parse(binding.orgId), bindingId: z.uuid().parse(binding.bindingId),
      userId: z.uuid().parse(userId), messageId,
    });
    const currentPolicy = structuredClone(policy);
    if (currentPolicy.mailboxAddress.trim().toLowerCase() !== mailbox ||
        currentPolicy.projects.filter((project) => project.projectId === projectId).length !== 1) {
      throw new Error("Candidate policy mismatch");
    }
    const excludedLabels = [...new Set([...baseExclusions, ...(currentPolicy.excludedLabels ?? [])])];
    const original = await readRetainedCandidate(db, request, mailbox, subject, projectId);
    const recheck = async () => {
      const next = await readRetainedCandidate(db, request, mailbox, original.provider_subject, projectId);
      if (next.recorded_at !== original.recorded_at || next.expires_at !== original.expires_at) {
        throw new Error("Candidate changed");
      }
    };

    const metadata = metadataSchema.parse(await source.metadata(request));
    if (metadata.messageId !== messageId) throw new Error("Candidate metadata mismatch");
    const headers = admissionHeaders(metadata);
    if (metadata.headers.some(({ name }) => /^(in-reply-to|references)$/i.test(name)) ||
        /^(?:re|fw|fwd)\s*:/i.test(headers.subject.trim())) {
      throw new Error("Reply text is not eligible");
    }
    const decision = classifyGmailMetadata(metadata, headers, { ...currentPolicy, excludedLabels });
    if (decision.tier !== "candidate" || decision.suggestedProjectId !== projectId) {
      throw new Error("Candidate project is not verified");
    }
    await recheck();
    const body = bodySchema.parse(await source.plainText(Object.freeze({
      ...request, threadId: metadata.threadId, maxDecodedBytes: textBytes,
    }), recheck));
    if (body.id !== messageId || body.threadId !== metadata.threadId ||
        body.labelIds.some((label) => excludedLabels.includes(label))) {
      throw new Error("Candidate text mismatch");
    }
    const { size, data } = body.payload.body;
    const bytes = Buffer.from(data, "base64url");
    if (bytes.length !== size || bytes.toString("base64url") !== data) throw new Error("Invalid text bytes");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.trim() || [...text].some((char) => {
      const code = char.charCodeAt(0);
      return code < 32 && char !== "\n" && char !== "\r" && char !== "\t" || code === 127;
    })) throw new Error("Invalid candidate text");
    await recheck();
    return { text, recheck };
  } catch {
    throw new Error("Gmail candidate text unavailable");
  }
}

export async function reviewGmailCandidateText(...args: Parameters<typeof openGmailCandidateTextReview>) {
  const { text } = await openGmailCandidateTextReview(...args);
  return { text };
}
