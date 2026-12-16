alter table workflow_jobs drop constraint workflow_jobs_kind_check;
alter table workflow_jobs add constraint workflow_jobs_kind_check
  check (kind in ('plan_sourcing_run', 'dispatch_outbox', 'evaluate_sourcing_run'));

alter table sourcing_runs add column min_comparable_offers_per_lot integer not null default 2
  check (min_comparable_offers_per_lot > 0);
create trigger sourcing_runs_min_offers_immutable before update on sourcing_runs
  for each row when (old.min_comparable_offers_per_lot <> new.min_comparable_offers_per_lot)
  execute function pier_forbid_change();

create index sourcing_runs_pending_deadline_idx on sourcing_runs (response_due)
  where status = 'awaiting_quotes' and response_due is not null;

create table sourcing_run_recommendations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  run_id uuid not null,
  version_no integer not null check (version_no > 0),
  trigger_kind text not null check (trigger_kind in ('sufficient_evidence', 'response_deadline', 'late_quote')),
  facts_version text not null check (facts_version ~ '^[0-9a-f]{64}$'),
  input_sha256 text not null check (input_sha256 ~ '^[0-9a-f]{64}$'),
  plan_status text not null check (plan_status in ('recommended', 'provisional', 'no_complete_plan')),
  min_comparable_offers_per_lot integer not null default 2 check (min_comparable_offers_per_lot > 0),
  lot_evidence jsonb not null check (jsonb_typeof(lot_evidence) = 'array'),
  input jsonb not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  foreign key (org_id, run_id) references sourcing_runs (org_id, id),
  unique (org_id, run_id, version_no),
  unique (org_id, run_id, facts_version)
);
create trigger sourcing_run_recommendations_immutable before update or delete on sourcing_run_recommendations
  for each row execute function pier_forbid_change();

-- Pick up replies that were ingested before this job existed.
insert into workflow_jobs (org_id, run_id, kind, idempotency_key)
select r.org_id, r.id, 'evaluate_sourcing_run', 'evaluate:backfill:' || r.id
  from sourcing_runs r
 where r.status = 'awaiting_quotes' and exists (
   select 1 from sourcing_rfq_tracking t
   join outbound_messages o on o.org_id = t.org_id and o.run_id = t.run_id and o.rfq_id = t.rfq_id
   where t.org_id = r.org_id and t.run_id = r.id and t.reply_count > 0 and o.provider = 'synthetic'
 )
on conflict (org_id, idempotency_key) do nothing;
