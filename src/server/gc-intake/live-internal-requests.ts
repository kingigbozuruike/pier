import { z } from "zod";
import { requireProject } from "../access";
import type { Actor } from "../actor";
import type { Db } from "../db/pool";
import type { LiveContext } from "./gmail-live-test";

/**
 * An internal confirmation request: one operator asks one project member about an ambiguous
 * scope, contact or date before a package is released. It is a record, not a message — nothing is
 * emailed, no provider is called and the counterpart never sees it. The row expires with the rest
 * of the pilot store.
 */
const date = /^\d{4}-\d{2}-\d{2}$/;
const input = z.strictObject({
  inquiryId: z.uuid(),
  question: z.string().trim().min(1).max(1000),
  missingFacts: z.array(z.string().trim().min(1).max(64)).max(10).default([]),
  assigneeId: z.uuid(),
  dueOn: z.string().regex(date),
  reason: z.string().trim().min(1).max(500).nullish(),
});
const resolution = z.strictObject({
  status: z.enum(["answered", "withdrawn"]),
  note: z.string().trim().min(1).max(500),
});

/** Members of the project who can be asked, so the assignee is chosen and not typed. */
export async function projectMemberOptions(db: Db, actor: Actor, projectId: string) {
  await requireProject(db, actor, projectId);
  const { rows } = await db.query<{ id: string; display_name: string }>(
    `select u.id, u.display_name
       from project_members m join users u on u.id = m.user_id
      where m.org_id = $1 and m.project_id = $2 order by u.display_name`,
    [actor.orgId, projectId]);
  return rows.map((row) => ({ id: row.id, name: row.display_name }));
}

export async function requestInternalConfirmation(ctx: LiveContext, projectId: string, raw: z.input<typeof input>) {
  const parsed = input.parse(raw);
  const { rows: [inquiry] } = await ctx.db.query<{ id: string }>(
    `select id from gc_gmail_test_inquiries
      where id = $1 and project_id = $2 and (org_id,binding_id) = ($3,$4) and expires_at > clock_timestamp()`,
    [parsed.inquiryId, projectId, ctx.binding.orgId, ctx.binding.bindingId]);
  if (!inquiry) throw new Error("The live row does not belong to this project.");
  const { rows: [member] } = await ctx.db.query<{ display_name: string }>(
    `select u.display_name from project_members m join users u on u.id = m.user_id
      where m.org_id = $1 and m.project_id = $2 and m.user_id = $3`,
    [ctx.binding.orgId, projectId, parsed.assigneeId]);
  if (!member) throw new Error("Choose a project member to confirm this.");
  const { rows: [created] } = await ctx.db.query<{ id: string; due_on: string }>(
    `insert into gc_internal_requests
       (org_id, binding_id, project_id, inquiry_id, question, missing_facts, assignee_id, due_on, created_by, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9, now() + interval '168 hours')
     returning id, to_char(due_on, 'YYYY-MM-DD') as due_on`,
    [ctx.binding.orgId, ctx.binding.bindingId, projectId, parsed.inquiryId, parsed.question, parsed.missingFacts,
      parsed.assigneeId, parsed.dueOn, ctx.actor.userId]);
  if (!created) throw new Error("The confirmation request was not recorded.");
  return { id: created.id, question: parsed.question, dueOn: created.due_on, assigneeName: member.display_name };
}

export async function resolveInternalConfirmation(ctx: LiveContext, projectId: string, requestId: string,
  raw: z.input<typeof resolution>) {
  const parsed = resolution.parse(raw);
  const { rowCount } = await ctx.db.query(
    `update gc_internal_requests
        set status = $5, resolved_by = $6, resolved_at = clock_timestamp(), resolution_note = $7
      where id = $1 and project_id = $2 and (org_id, binding_id) = ($3,$4) and status = 'open'
        and expires_at > clock_timestamp()`,
    [z.uuid().parse(requestId), projectId, ctx.binding.orgId, ctx.binding.bindingId, parsed.status,
      ctx.actor.userId, parsed.note]);
  if (rowCount !== 1) throw new Error("That confirmation request is not open in this project.");
  return { id: requestId, status: parsed.status };
}
