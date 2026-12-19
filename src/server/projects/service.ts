import type pg from "pg";
import { requireProject, type ProjectRef } from "../access";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { getPool, withTx, type Db } from "../db/pool";
import { invalid } from "../errors";
import { projectProfileSchema, type ProjectProfile } from "../project-intake/profile";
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

export type NewProject = ProjectProfile;

/** The same short form the GC fills in, whether it creates a project directly or with documents. */
export async function createProject(actor: Actor, input: unknown): Promise<ProjectRef> {
  const parsed = projectProfileSchema.safeParse(input);
  if (!parsed.success) throw invalid("Check the project details", fieldErrorsFrom(parsed.error));
  return withTx((tx) => createProjectInTx(tx, actor, parsed.data));
}

export async function createProjectInTx(tx: Db | pg.PoolClient, actor: Actor, project: NewProject): Promise<ProjectRef> {
  const { name, jobReference } = project;
  const { rows } = await tx.query(
    `insert into projects (org_id, name, job_reference, location, owner_name, architect_name, project_type, design_phase, created_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id, name, job_reference`,
    [actor.orgId, name, jobReference || null, project.location || null, project.owner || null,
      project.architect || null, project.projectType ?? null, project.phase ?? null, actor.userId],
  );
  const created = rows[0];
  await tx.query(`insert into project_members (org_id, project_id, user_id) values ($1, $2, $3)`, [
    actor.orgId,
    created.id,
    actor.userId,
  ]);
  await recordAudit(tx, actor, {
    eventType: "project.created",
    entityType: "project",
    entityId: created.id,
    projectId: created.id,
  });
  return { id: created.id, name: created.name, jobReference: created.job_reference };
}
