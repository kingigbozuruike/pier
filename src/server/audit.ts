import type { Actor } from "./actor";
import type { Db } from "./db/pool";

export interface AuditInput {
  eventType: string;
  entityType: string;
  entityId: string;
  projectId?: string | null;
  packageId?: string | null;
  /** IDs, versions and field names only. Never document or quote contents. */
  metadata?: Record<string, unknown>;
}

export async function recordAudit(db: Db, actor: Actor | { orgId: string; userId: null }, input: AuditInput): Promise<void> {
  await db.query(
    `insert into audit_events
       (org_id, actor_user_id, event_type, entity_type, entity_id, project_id, package_id, metadata)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      actor.orgId,
      actor.userId,
      input.eventType,
      input.entityType,
      input.entityId,
      input.projectId ?? null,
      input.packageId ?? null,
      JSON.stringify(input.metadata ?? {}),
    ],
  );
}

export interface AuditEvent {
  id: string;
  eventType: string;
  entityType: string;
  entityId: string;
  actorName: string;
  metadata: Record<string, unknown>;
  occurredAt: Date;
}
