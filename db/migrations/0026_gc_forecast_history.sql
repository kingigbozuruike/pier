alter table gc_inquiry_outbox add constraint gc_inquiry_project_key unique (org_id, project_id, id);

create table gc_forecast_baselines (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  inquiry_id uuid not null,
  package_code text not null check (package_code in ('steel', 'metal_deck')),
  baseline jsonb not null check (jsonb_typeof(baseline) = 'object'),
  reason text not null check (length(btrim(reason)) between 1 and 1000),
  created_by uuid not null references users(id),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, project_id, package_code),
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, project_id, inquiry_id) references gc_inquiry_outbox (org_id, project_id, id)
);

create table gc_forecast_revisions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  baseline_id uuid not null,
  prior_revision_id uuid,
  reply_id uuid not null,
  reply_sha256 text not null check (reply_sha256 ~ '^[0-9a-f]{64}$'),
  evidence jsonb not null check (jsonb_typeof(evidence) = 'object'),
  result jsonb not null check (jsonb_typeof(result) = 'object'),
  reason text not null check (length(btrim(reason)) between 1 and 1000),
  accepted_by uuid not null references users(id),
  accepted_at timestamptz not null default now(),
  unique (org_id, baseline_id, id),
  unique (org_id, baseline_id, reply_id),
  foreign key (org_id, baseline_id) references gc_forecast_baselines (org_id, id),
  foreign key (org_id, baseline_id, prior_revision_id) references gc_forecast_revisions (org_id, baseline_id, id),
  foreign key (org_id, reply_id) references gc_trade_replies (org_id, id)
);

create unique index gc_forecast_revision_root on gc_forecast_revisions (org_id, baseline_id) where prior_revision_id is null;
create unique index gc_forecast_revision_successor on gc_forecast_revisions (org_id, baseline_id, prior_revision_id) where prior_revision_id is not null;
create trigger gc_forecast_baselines_immutable before update or delete on gc_forecast_baselines
  for each row execute function pier_forbid_change();
create trigger gc_forecast_revisions_immutable before update or delete on gc_forecast_revisions
  for each row execute function pier_forbid_change();
