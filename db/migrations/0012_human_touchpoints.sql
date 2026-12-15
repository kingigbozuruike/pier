create table sourcing_human_touchpoints (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  run_id uuid not null,
  actor_user_id uuid not null,
  kind text not null check (kind in ('upload', 'batch_approval', 'recommendation_review')),
  request_id uuid not null,
  active_ms integer check (active_ms between 0 and 86400000),
  occurred_at timestamptz not null default now(),
  foreign key (org_id, run_id) references sourcing_runs (org_id, id),
  foreign key (org_id, actor_user_id) references memberships (org_id, user_id),
  unique (org_id, run_id, kind, request_id)
);
create trigger sourcing_human_touchpoints_immutable before update or delete on sourcing_human_touchpoints
  for each row execute function pier_forbid_change();
