import type { Actor } from "../actor";
import type { ComparatorInput } from "../comparison/comparator";
import { getPool, isUuid } from "../db/pool";
import { conflict, invalid } from "../errors";
import { getSourcingRun, type RunView } from "./service";
import type { RunReview } from "./reviews";

type OverdueException = RunView["exceptions"][number] & { id: string; recordedAt: Date; resolution: string | null };

export async function recordTouchpoint(
  actor: Actor, runId: string, kind: "upload" | "batch_approval" | "recommendation_review", requestId: string, activeMs: string,
  recommendationId?: string,
) {
  const run = await getSourcingRun(actor, runId);
  if (!isUuid(requestId)) throw invalid("Reload this form and try again");
  let reviewed: string | null = null;
  if (kind === "recommendation_review") {
    const latest = run.recommendations.at(-1);
    if (!latest) throw invalid("There is no recommendation to review yet");
    const shown = run.recommendations.find((r) => r.id === recommendationId);
    if (!shown) throw invalid("Reload this recommendation and try again");
    if (shown.id !== latest.id) {
      throw conflict(`Version ${shown.versionNo} is no longer current. Review version ${latest.versionNo} before finishing.`);
    }
    reviewed = shown.id;
  }
  // Client telemetry, not an authority signal. Missing JS is unknown, never zero.
  const ms = /^\d+$/.test(activeMs) && Number(activeMs) <= 86_400_000 ? Number(activeMs) : null;
  await getPool().query(
    `insert into sourcing_human_touchpoints (org_id, run_id, actor_user_id, kind, request_id, active_ms, recommendation_id)
     values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing`,
    [actor.orgId, runId, actor.userId, kind, requestId, ms, reviewed],
  );
}

export async function getRunWorkspace(actor: Actor, runId: string) {
  const run = await getSourcingRun(actor, runId);
  const db = getPool();
  const [batches, messages, recommendations, touchpoints, overdue, reviews] = await Promise.all([
    db.query<{ id: string; batch_version: number; batch_sha256: string; mailbox_id: string; status: string; mailbox_snapshot: { address: string; provider: string }; items: { contact_name: string; contact_email: string; subject: string; body_text: string }[] }>(
      `select b.*, coalesce((select json_agg(json_build_object('contact_name', i.contact_name, 'contact_email', i.contact_email,
        'subject', i.subject, 'body_text', i.body_text) order by i.contact_email)
        from sourcing_batch_items i where i.org_id = b.org_id and i.approval_id = b.id), '[]') as items
       from sourcing_batch_approvals b where b.org_id = $1 and b.run_id = $2 and b.status <> 'invalidated' order by b.batch_version desc limit 1`, [actor.orgId, runId]),
    db.query<{ id: string; rfq_reference: string; recipient_email: string; status: string; last_error: string | null; reply_status: string | null; inbound_retry_pending: boolean }>(
      `select o.id, o.rfq_reference, o.recipient_email, o.status, o.last_error, t.status as reply_status,
         exists (select 1 from inbound_delivery_failures f where f.org_id = o.org_id
           and f.correlated_run_id = o.run_id and f.correlated_rfq_id = o.rfq_id) as inbound_retry_pending
       from outbound_messages o
       left join sourcing_rfq_tracking t on t.org_id = o.org_id and t.run_id = o.run_id and t.rfq_id = o.rfq_id
       where o.org_id = $1 and o.run_id = $2 order by o.recipient_email`, [actor.orgId, runId]),
    db.query<{ id: string; input: ComparatorInput }>("select id, input from sourcing_run_recommendations where org_id = $1 and run_id = $2 order by version_no", [actor.orgId, runId]),
    db.query<{ kind: string; active_ms: number | null; occurred_at: Date; display_name: string }>(
      `select t.kind, t.active_ms, t.occurred_at, u.display_name from (
         select id, kind, active_ms, occurred_at, actor_user_id from sourcing_human_touchpoints where org_id = $1 and run_id = $2
         union all
         select id, kind, active_ms, occurred_at, actor_user_id from sourcing_run_reviews where org_id = $1 and run_id = $2
       ) t join users u on u.id = t.actor_user_id order by t.occurred_at, t.id`, [actor.orgId, runId]),
    // The engine retains immutable deadline events. Classify their present-day
    // actionability here without changing historical recommendation evidence.
    db.query<OverdueException>(
      `select e.id::text, e.kind, e.severity, e.takeoff_line_id as "lineId", e.lot_id as "lotId", e.created_at as "recordedAt",
         case when s.id is not null then 'The response deadline passed for ' || f.reference || ' (' || s.name || ').'
              else e.message end as message,
         case when exists (select 1 from inbound_delivery_failures d where d.org_id = e.org_id
                             and d.correlated_run_id = e.run_id and d.correlated_rfq_id = f.id)
                then 'Late reply received; processing is being retried. This deadline warning is resolved.'
              when t.status = 'quote_received' then 'Late quote received and processed. This deadline warning is resolved.'
              when t.status = 'no_bid' then 'Late supplier response received: no bid. This deadline warning is resolved.'
              when t.status = 'needs_review' then 'Late reply received; review the separate quote exception. This deadline warning is resolved.'
              else null end as resolution
       from sourcing_run_exceptions e
       left join rfqs f on f.org_id = e.org_id and f.package_id = $3 and f.id::text = e.detail->>'rfqId'
       left join suppliers s on s.org_id = f.org_id and s.id = f.supplier_id
       left join sourcing_rfq_tracking t on t.org_id = e.org_id and t.run_id = e.run_id and t.rfq_id = f.id
       where e.org_id = $1 and e.run_id = $2 and e.kind = 'rfq_overdue' order by e.id`, [actor.orgId, runId, run.packageId]),
    db.query<RunReview>(`select r.id, r.recommendation_id, r.review_no, r.kind, r.reason, r.selected_rfq_ids,
        r.input, r.plan, r.occurred_at, u.display_name from sourcing_run_reviews r join users u on u.id = r.actor_user_id
       where r.org_id = $1 and r.run_id = $2 order by r.review_no`, [actor.orgId, runId]),
  ]);
  const activeExceptions = [...run.exceptions.filter((e) => e.kind !== "rfq_overdue" && !e.resolution), ...overdue.rows.filter((e) => !e.resolution)];
  const resolvedExceptions = overdue.rows.filter((e) => e.resolution);
  return { run, activeExceptions, resolvedExceptions, batch: batches.rows[0] ?? null, messages: messages.rows, inputs: recommendations.rows, touchpoints: touchpoints.rows, reviews: reviews.rows };
}

export async function findPackageSourcingRun(actor: Actor, packageId: string, revisionId: string) {
  const { rows: [run] } = await getPool().query<{ id: string }>(
    `select r.id from sourcing_runs r
      where r.org_id = $1 and r.package_id = $2 and r.package_revision_id = $3 and r.status <> 'superseded'
        and ($4 = 'admin' or exists (select 1 from project_members m
          where m.org_id = r.org_id and m.project_id = r.project_id and m.user_id = $5))
      order by r.created_at desc, r.id limit 1`,
    [actor.orgId, packageId, revisionId, actor.role, actor.userId],
  );
  return run?.id ?? null;
}

export async function listSourcingRuns(actor: Actor, before?: string) {
  const { rows } = await getPool().query<{ id: string; name: string; status: string }>(
    `select r.id, p.name, r.status from sourcing_runs r join projects p on p.org_id = r.org_id and p.id = r.project_id
     where r.org_id = $1 and ($2 = 'admin' or exists (select 1 from project_members m where m.org_id = r.org_id and m.project_id = r.project_id and m.user_id = $3))
       and ($4::uuid is null or (r.created_at, r.id) < (
         select c.created_at, c.id from sourcing_runs c where c.org_id = $1 and c.id = $4
           and ($2 = 'admin' or exists (select 1 from project_members cm where cm.org_id = c.org_id and cm.project_id = c.project_id and cm.user_id = $3))))
     order by r.created_at desc, r.id desc limit 31`, [actor.orgId, actor.role, actor.userId, before && isUuid(before) ? before : null],
  );
  const runs = rows.slice(0, 30);
  return { runs, nextCursor: rows.length > runs.length ? runs.at(-1)!.id : null };
}
