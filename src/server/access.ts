import type { Actor } from "./actor";
import { isUuid, type Db } from "./db/pool";
import { notFound } from "./errors";

export interface ProjectRef {
  id: string;
  name: string;
  jobReference: string | null;
}

/**
 * Project authorization: the project must belong to the actor's org, and the
 * actor must be a project member or an org admin. Anything else is reported
 * as not found so IDs from other tenants reveal nothing.
 */
export async function requireProject(db: Db, actor: Actor, projectId: string): Promise<ProjectRef> {
  if (!isUuid(projectId)) throw notFound("Project");
  const { rows } = await db.query(
    `select p.id, p.name, p.job_reference
       from projects p
      where p.org_id = $1 and p.id = $2
        and ($3 = 'admin' or exists (
              select 1 from project_members m
               where m.org_id = p.org_id and m.project_id = p.id and m.user_id = $4))`,
    [actor.orgId, projectId, actor.role, actor.userId],
  );
  const row = rows[0];
  if (!row) throw notFound("Project");
  return { id: row.id, name: row.name, jobReference: row.job_reference };
}
