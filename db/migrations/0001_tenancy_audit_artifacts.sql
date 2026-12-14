-- Tenancy, project authorization, private artifacts and the audit trail.
-- Every business row carries org_id and child rows use tenant-qualified
-- foreign keys (org_id, parent_id) so a row can never point across orgs.

create function pier_forbid_change() returns trigger
language plpgsql as $$
begin
  raise exception '% rows are immutable (% blocked)', tg_table_name, tg_op
    using errcode = 'P0001';
end;
$$;

create table orgs (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 200),
  created_at timestamptz not null default now()
);

create table users (
  id uuid primary key default gen_random_uuid(),
  email text not null check (length(email) between 3 and 320),
  display_name text not null check (length(btrim(display_name)) between 1 and 200),
  -- Synthetic users exist only for local development and tests.
  is_synthetic boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index users_email_key on users (lower(email));

create table memberships (
  org_id uuid not null references orgs (id),
  user_id uuid not null references users (id),
  role text not null check (role in ('admin', 'buyer')),
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index memberships_user_idx on memberships (user_id);

create table projects (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs (id),
  name text not null check (length(btrim(name)) between 1 and 200),
  job_reference text check (job_reference is null or length(job_reference) <= 100),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);
create index projects_org_idx on projects (org_id, created_at desc);

create table project_members (
  org_id uuid not null,
  project_id uuid not null,
  user_id uuid not null,
  added_at timestamptz not null default now(),
  primary key (project_id, user_id),
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, user_id) references memberships (org_id, user_id)
);
create index project_members_user_idx on project_members (org_id, user_id);

-- Original bytes live in private object storage; this row is the authority
-- for who owns them and what they are.
create table artifacts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  kind text not null check (kind in ('takeoff_csv', 'quote_evidence')),
  storage_key text not null unique,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  byte_size bigint not null check (byte_size > 0 and byte_size <= 10485760),
  content_type text not null check (content_type in ('text/csv', 'application/pdf', 'image/png', 'image/jpeg')),
  original_filename text not null check (length(original_filename) between 1 and 255),
  uploaded_by uuid not null,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, uploaded_by) references memberships (org_id, user_id)
);
create index artifacts_project_idx on artifacts (org_id, project_id, created_at desc);
create trigger artifacts_immutable before update or delete on artifacts
  for each row execute function pier_forbid_change();

-- Append-only. Metadata holds IDs, versions and field names, never document contents.
create table audit_events (
  id bigint generated always as identity primary key,
  org_id uuid not null,
  actor_user_id uuid not null,
  event_type text not null check (length(event_type) between 1 and 100),
  entity_type text not null check (length(entity_type) between 1 and 100),
  entity_id uuid not null,
  project_id uuid,
  package_id uuid,
  metadata jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default now(),
  foreign key (org_id, actor_user_id) references memberships (org_id, user_id),
  foreign key (org_id, project_id) references projects (org_id, id)
);
create index audit_events_package_idx on audit_events (org_id, package_id, occurred_at desc, id desc);
create index audit_events_project_idx on audit_events (org_id, project_id, occurred_at desc, id desc);
create index audit_events_entity_idx on audit_events (org_id, entity_type, entity_id, id desc);
create trigger audit_events_immutable before update or delete on audit_events
  for each row execute function pier_forbid_change();
