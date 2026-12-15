-- Headless sourcing: tenant-owned routing knowledge, durable sourcing runs,
-- recoverable workflow jobs and the frozen, auditable plan each run produces.

-- Routing knowledge the contractor owns. Planning reads it once and pins a
-- copy on the run, so later edits never change an existing plan.
create table material_categories (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs (id),
  code text not null check (code ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  name text not null check (length(btrim(name)) between 1 and 200),
  archived boolean not null default false,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, code),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);

-- Words or phrases that place a takeoff line in a category. Stored normalized
-- (lower case, accents removed, letters and digits separated by single spaces).
create table category_match_terms (
  org_id uuid not null,
  category_id uuid not null,
  term text not null check (length(term) between 1 and 100 and term = lower(term) and term !~ '(^ | $|  )'),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  primary key (category_id, term),
  foreign key (org_id, category_id) references material_categories (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);

-- What a supplier is qualified to quote. excluded_terms narrows it: a line
-- matching one is outside this supplier's scope ("no aluminum wire").
create table supplier_capabilities (
  org_id uuid not null,
  supplier_id uuid not null,
  category_id uuid not null,
  excluded_terms text[] not null default '{}',
  active boolean not null default true,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (supplier_id, category_id),
  foreign key (org_id, supplier_id) references suppliers (org_id, id),
  foreign key (org_id, category_id) references material_categories (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);
create index supplier_capabilities_category_idx on supplier_capabilities (org_id, category_id);

-- Where a supplier delivers, as postal-code prefixes ("787" covers 78701).
create table supplier_service_areas (
  org_id uuid not null,
  supplier_id uuid not null,
  postal_prefix text not null check (postal_prefix ~ '^[0-9A-Z]{1,10}$'),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  primary key (supplier_id, postal_prefix),
  foreign key (org_id, supplier_id) references suppliers (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);

-- Contractor preferences, for all categories (category_id null) or one.
create table supplier_preferences (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  supplier_id uuid not null,
  category_id uuid,
  preference text not null check (preference in ('preferred', 'do_not_use')),
  reason text not null check (length(btrim(reason)) between 1 and 500),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  foreign key (org_id, supplier_id) references suppliers (org_id, id),
  foreign key (org_id, category_id) references material_categories (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);
create unique index supplier_preferences_scope_key
  on supplier_preferences (supplier_id, coalesce(category_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- The contact RFQs go to when a supplier has several. Never guessed.
alter table supplier_contacts add column rfq_default boolean not null default false;
create unique index supplier_contacts_one_rfq_default
  on supplier_contacts (supplier_id) where rfq_default and not archived;

-- Takeoff rows wider than their heading row: the extra delimiter may sit inside
-- any value, so the line stays out of scope until the buyer checks and saves it.
alter table takeoff_lines add column source_shape_issue text;
alter table takeoff_lines add constraint takeoff_lines_shape_checked check (not selected or source_shape_issue is null);
alter table takeoff_line_edits drop constraint takeoff_line_edits_field_check;
alter table takeoff_line_edits add constraint takeoff_line_edits_field_check
  check (field in ('item_ref', 'description', 'spec', 'quantity', 'unit', 'notes', 'selected', 'source_shape_issue'));

-- One run per frozen scope revision. A run's input and plan are written once.
create table sourcing_runs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  package_id uuid not null,
  package_revision_id uuid not null,
  import_id uuid not null,
  takeoff_sha256 text not null check (takeoff_sha256 ~ '^[0-9a-f]{64}$'),
  status text not null default 'planning' check (status in (
    'planning', 'needs_batch_approval', 'dispatching', 'awaiting_quotes', 'recommendation_ready',
    'blocked', 'superseded')),
  delivery_postal_code text check (delivery_postal_code is null or delivery_postal_code ~ '^[0-9A-Z]{3,10}$'),
  response_due date,
  planner_version text,
  policy_version text,
  input jsonb,
  input_sha256 text check (input_sha256 is null or input_sha256 ~ '^[0-9a-f]{64}$'),
  output jsonb,
  output_sha256 text check (output_sha256 is null or output_sha256 ~ '^[0-9a-f]{64}$'),
  planned_at timestamptz,
  superseded_by uuid,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, id),
  unique (package_revision_id),
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, package_id) references packages (org_id, id),
  foreign key (org_id, package_revision_id) references package_revisions (org_id, id),
  foreign key (org_id, import_id) references csv_imports (org_id, id),
  -- Deferred: a replacement run and the supersede of the old one land in one transaction.
  foreign key (org_id, superseded_by) references sourcing_runs (org_id, id) deferrable initially deferred,
  foreign key (org_id, created_by) references memberships (org_id, user_id),
  check ((planned_at is null) = (input is null)),
  check ((planned_at is null) = (output is null)),
  check (planned_at is null or (input_sha256 is not null and output_sha256 is not null
                                and planner_version is not null and policy_version is not null)),
  check (status in ('planning', 'blocked', 'superseded') or planned_at is not null),
  check ((status = 'superseded') = (superseded_by is not null))
);
create unique index sourcing_runs_one_live_per_package on sourcing_runs (package_id) where status <> 'superseded';
create index sourcing_runs_project_idx on sourcing_runs (org_id, project_id, created_at desc);
create index sourcing_runs_takeoff_idx on sourcing_runs (org_id, project_id, takeoff_sha256);

-- The workflow is enforced here too: a run only moves along allowed edges,
-- and once planned its pinned input and plan never change.
create function pier_sourcing_run_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'sourcing runs are never deleted' using errcode = 'P0001';
  end if;
  if old.planned_at is not null and (
       new.input is distinct from old.input or new.output is distinct from old.output
       or new.input_sha256 is distinct from old.input_sha256 or new.output_sha256 is distinct from old.output_sha256
       or new.planner_version is distinct from old.planner_version or new.policy_version is distinct from old.policy_version
       or new.planned_at is distinct from old.planned_at) then
    raise exception 'the plan of sourcing run % is frozen', old.id using errcode = 'P0001';
  end if;
  if new.org_id <> old.org_id or new.project_id <> old.project_id or new.package_id <> old.package_id
     or new.package_revision_id <> old.package_revision_id or new.import_id <> old.import_id
     or new.takeoff_sha256 <> old.takeoff_sha256 or new.created_by <> old.created_by
     or new.delivery_postal_code is distinct from old.delivery_postal_code
     or new.response_due is distinct from old.response_due then
    raise exception 'the job context of sourcing run % is fixed', old.id using errcode = 'P0001';
  end if;
  if new.status <> old.status and not (
       (old.status = 'planning' and new.status in ('needs_batch_approval', 'blocked', 'superseded'))
    or (old.status = 'needs_batch_approval' and new.status in ('dispatching', 'superseded'))
    or (old.status = 'blocked' and new.status = 'superseded')
    or (old.status = 'dispatching' and new.status in ('awaiting_quotes', 'blocked'))
    or (old.status = 'awaiting_quotes' and new.status in ('recommendation_ready', 'blocked'))
    or (old.status = 'recommendation_ready' and new.status = 'awaiting_quotes')) then
    raise exception 'sourcing run % cannot move from % to %', old.id, old.status, new.status using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger sourcing_runs_guard before update or delete on sourcing_runs
  for each row execute function pier_sourcing_run_guard();

-- Append-only workflow history. actor_user_id is set for a person's action;
-- system steps (the planner job) record the job instead.
create table sourcing_run_events (
  id bigint generated always as identity primary key,
  org_id uuid not null,
  run_id uuid not null,
  from_status text,
  to_status text not null,
  actor_kind text not null check (actor_kind in ('user', 'system')),
  actor_user_id uuid,
  job_id uuid,
  reason text not null check (length(reason) between 1 and 500),
  occurred_at timestamptz not null default now(),
  foreign key (org_id, run_id) references sourcing_runs (org_id, id),
  foreign key (org_id, actor_user_id) references memberships (org_id, user_id),
  check ((actor_kind = 'user') = (actor_user_id is not null))
);
create index sourcing_run_events_run_idx on sourcing_run_events (org_id, run_id, id);
create trigger sourcing_run_events_immutable before update or delete on sourcing_run_events
  for each row execute function pier_forbid_change();

-- Recoverable background work. A worker leases a job; an expired lease means
-- the worker died and the job runs again. Handlers are idempotent and finish
-- in the same transaction that records success.
create table workflow_jobs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  run_id uuid not null,
  kind text not null check (kind in ('plan_sourcing_run')),
  idempotency_key text not null check (length(idempotency_key) between 1 and 200),
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 5 check (max_attempts between 1 and 50),
  run_after timestamptz not null default now(),
  locked_by text,
  locked_until timestamptz,
  last_error text check (last_error is null or length(last_error) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (org_id, id),
  unique (org_id, idempotency_key),
  foreign key (org_id, run_id) references sourcing_runs (org_id, id),
  check ((status = 'running') = (locked_by is not null and locked_until is not null)),
  check ((status in ('succeeded', 'failed')) = (finished_at is not null))
);
create index workflow_jobs_due_idx on workflow_jobs (run_after, id) where status in ('queued', 'running');

-- Normalized projection of a run's plan, for the downstream solver, batch
-- approval and UI. Written once by the planner, never changed.
create table sourcing_lots (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  run_id uuid not null,
  lot_no integer not null check (lot_no > 0),
  category_id uuid not null,
  category_code text not null,
  category_name text not null,
  coverage text not null check (coverage in ('ready', 'thin', 'no_eligible_supplier')),
  eligible_count integer not null check (eligible_count >= 0),
  invited_count integer not null check (invited_count >= 0 and invited_count <= eligible_count),
  unique (org_id, id),
  unique (run_id, lot_no),
  unique (run_id, category_id),
  foreign key (org_id, run_id) references sourcing_runs (org_id, id),
  foreign key (org_id, category_id) references material_categories (org_id, id)
);
create trigger sourcing_lots_immutable before update or delete on sourcing_lots
  for each row execute function pier_forbid_change();

create table sourcing_lot_lines (
  org_id uuid not null,
  run_id uuid not null,
  lot_id uuid not null,
  takeoff_line_id uuid not null,
  matched_terms text[] not null check (cardinality(matched_terms) > 0),
  primary key (lot_id, takeoff_line_id),
  unique (run_id, takeoff_line_id),
  foreign key (org_id, run_id) references sourcing_runs (org_id, id),
  foreign key (org_id, lot_id) references sourcing_lots (org_id, id),
  foreign key (org_id, takeoff_line_id) references takeoff_lines (org_id, id)
);
create trigger sourcing_lot_lines_immutable before update or delete on sourcing_lot_lines
  for each row execute function pier_forbid_change();

-- Every supplier qualified for a lot's category, with the decision and why.
-- The contact is snapshotted: what was chosen stays visible if it changes later.
create table sourcing_lot_candidates (
  org_id uuid not null,
  run_id uuid not null,
  lot_id uuid not null,
  supplier_id uuid not null,
  supplier_name text not null,
  decision text not null check (decision in ('invited', 'eligible_not_invited', 'excluded')),
  rank integer check (rank is null or rank > 0),
  reasons text[] not null check (cardinality(reasons) > 0),
  contact_id uuid,
  contact_name text,
  contact_email text,
  primary key (lot_id, supplier_id),
  foreign key (org_id, run_id) references sourcing_runs (org_id, id),
  foreign key (org_id, lot_id) references sourcing_lots (org_id, id),
  foreign key (org_id, supplier_id) references suppliers (org_id, id),
  foreign key (org_id, contact_id) references supplier_contacts (org_id, id),
  check ((decision = 'excluded') = (rank is null)),
  check (decision = 'excluded' or (contact_id is not null and contact_name is not null and contact_email is not null))
);
create trigger sourcing_lot_candidates_immutable before update or delete on sourcing_lot_candidates
  for each row execute function pier_forbid_change();

-- The proposed outbound batch: one request per invited supplier, covering all
-- of its lots, so bundle and shared-freight terms can be quoted once.
create table sourcing_proposed_requests (
  org_id uuid not null,
  run_id uuid not null,
  supplier_id uuid not null,
  contact_id uuid not null,
  contact_name text not null,
  contact_email text not null,
  lot_ids uuid[] not null check (cardinality(lot_ids) > 0),
  takeoff_line_ids uuid[] not null check (cardinality(takeoff_line_ids) > 0),
  primary key (run_id, supplier_id),
  foreign key (org_id, run_id) references sourcing_runs (org_id, id),
  foreign key (org_id, supplier_id) references suppliers (org_id, id),
  foreign key (org_id, contact_id) references supplier_contacts (org_id, id)
);
create trigger sourcing_proposed_requests_immutable before update or delete on sourcing_proposed_requests
  for each row execute function pier_forbid_change();

-- Scoped exceptions: what Pier could not decide, per line or lot. Blocking
-- ones hold back only their own line or lot; the rest of the run proceeds.
create table sourcing_run_exceptions (
  id bigint generated always as identity primary key,
  org_id uuid not null,
  run_id uuid not null,
  kind text not null check (kind in (
    'incomplete_line', 'unclassified_line', 'ambiguous_category', 'no_eligible_supplier', 'thin_coverage',
    'look_alike_lines', 'planning_failed')),
  severity text not null check (severity in ('blocking', 'warning')),
  takeoff_line_id uuid,
  lot_id uuid,
  message text not null check (length(message) between 1 and 1000),
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  foreign key (org_id, run_id) references sourcing_runs (org_id, id),
  foreign key (org_id, takeoff_line_id) references takeoff_lines (org_id, id),
  foreign key (org_id, lot_id) references sourcing_lots (org_id, id)
);
create index sourcing_run_exceptions_run_idx on sourcing_run_exceptions (org_id, run_id, id);
create trigger sourcing_run_exceptions_immutable before update or delete on sourcing_run_exceptions
  for each row execute function pier_forbid_change();
