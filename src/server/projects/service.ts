import { z } from "zod";
import type pg from "pg";
import { requireProject, type ProjectRef } from "../access";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { getPool, withTx } from "../db/pool";
import { invalid } from "../errors";
import { fieldErrorsFrom } from "../validation";

export interface ProjectSummary extends ProjectRef {
  createdAt: Date;
}

export async function listProjects(actor: Actor): Promise<ProjectSummary[]> {
  const { rows } = await getPool().query(
    `select p.id, p.name, p.job_reference, p.created_at
       from projects p
      where p.org_id = $1
        and ($2 = 'admin' or exists (
              select 1 from project_members m
               where m.org_id = p.org_id and m.project_id = p.id and m.user_id = $3))
      order by p.created_at desc, p.id`,
    [actor.orgId, actor.role, actor.userId],
  );
  return rows.map((r) => ({ id: r.id, name: r.name, jobReference: r.job_reference, createdAt: r.created_at }));
}

export async function getProject(actor: Actor, projectId: string): Promise<ProjectRef> {
  return requireProject(getPool(), actor, projectId);
}

const createProjectSchema = z.object({
  name: z.string().trim().min(1, "Enter a project name").max(200, "Keep the name under 200 characters"),
  jobReference: z.string().trim().max(100, "Keep the job reference under 100 characters").optional(),
});

export async function createProject(actor: Actor, input: unknown): Promise<ProjectRef> {
  const parsed = createProjectSchema.safeParse(input);
  if (!parsed.success) throw invalid("Check the project details", fieldErrorsFrom(parsed.error));
  return withTx((tx) => createProjectInTx(tx, actor, parsed.data));
}

export async function createProjectInTx(tx: pg.PoolClient, actor: Actor, { name, jobReference }: z.infer<typeof createProjectSchema>): Promise<ProjectRef> {
  const { rows } = await tx.query(
    `insert into projects (org_id, name, job_reference, created_by)
     values ($1, $2, $3, $4) returning id, name, job_reference`,
    [actor.orgId, name, jobReference || null, actor.userId],
  );
  const project = rows[0];
  await tx.query(`insert into project_members (org_id, project_id, user_id) values ($1, $2, $3)`, [
    actor.orgId,
    project.id,
    actor.userId,
  ]);
  await recordAudit(tx, actor, {
    eventType: "project.created",
    entityType: "project",
    entityId: project.id,
    projectId: project.id,
  });
  return { id: project.id, name: project.name, jobReference: project.job_reference };
}
