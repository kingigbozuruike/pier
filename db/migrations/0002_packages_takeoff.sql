-- Packages, versioned scope and CSV takeoff provenance.

create table packages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  name text not null check (length(btrim(name)) between 1 and 200),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);
create index packages_project_idx on packages (org_id, project_id, created_at desc);

alter table audit_events
  add foreign key (org_id, package_id) references packages (org_id, id);

-- A revision is either the single editable draft or an immutable reviewed scope.
-- The current scope is the highest reviewed revision_no; older ones stay intact
-- because RFQs pin them.
create table package_revisions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  package_id uuid not null,
  revision_no integer not null check (revision_no > 0),
  status text not null default 'draft' check (status in ('draft', 'reviewed')),
  currency text check (currency ~ '^[A-Z]{3}$'),
  need_by date,
  delivery_basis text check (delivery_basis in ('delivered_to_site', 'supplier_pickup', 'other')),
  delivery_location text check (delivery_location is null or length(delivery_location) <= 500),
  delivery_notes text check (delivery_notes is null or length(delivery_notes) <= 2000),
  ok_to_source boolean not null default false,
  lock_version integer not null default 1 check (lock_version > 0),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  reviewed_by uuid,
  reviewed_at timestamptz,
  unique (org_id, id),
  unique (package_id, revision_no),
  foreign key (org_id, package_id) references packages (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id),
  foreign key (org_id, reviewed_by) references memberships (org_id, user_id),
  check ((status = 'reviewed') = (reviewed_by is not null and reviewed_at is not null)),
  check (status <> 'reviewed' or (currency is not null and ok_to_source))
);
create unique index package_revisions_one_draft on package_revisions (package_id) where status = 'draft';
create index package_revisions_history_idx on package_revisions (org_id, package_id, revision_no desc);

create function pier_package_revision_guard() returns trigger
language plpgsql as $$
begin
  if old.status = 'reviewed' then
    raise exception 'reviewed package revision % is immutable', old.id using errcode = 'P0001';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;
create trigger package_revisions_guard before update or delete on package_revisions
  for each row execute function pier_package_revision_guard();

create table csv_imports (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  package_id uuid not null,
  artifact_id uuid not null,
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  parser_version text not null,
  delimiter text not null check (delimiter in (',', ';', E'\t')),
  header jsonb not null,
  row_count integer not null check (row_count >= 0),
  -- Explicit, buyer-confirmed mapping of source columns to takeoff fields.
  column_mapping jsonb,
  mapping_version text,
  mapped_by uuid,
  mapped_at timestamptz,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  -- Exact replay of the same file in the same package reopens the prior import.
  unique (package_id, content_sha256),
  foreign key (org_id, package_id) references packages (org_id, id),
  foreign key (org_id, artifact_id) references artifacts (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id),
  foreign key (org_id, mapped_by) references memberships (org_id, user_id),
  check ((column_mapping is null) = (mapped_at is null))
);

create table csv_raw_rows (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  import_id uuid not null,
  -- 1-based line position in the source file, counting the header as row 1.
  row_number integer not null check (row_number > 0),
  cells jsonb not null,
  unique (org_id, id),
  unique (import_id, row_number),
  foreign key (org_id, import_id) references csv_imports (org_id, id)
);
create trigger csv_raw_rows_immutable before update or delete on csv_raw_rows
  for each row execute function pier_forbid_change();

-- Source raw values and accepted normalized values are stored separately.
-- Duplicate-looking rows are never collapsed: each source row is its own line.
create table takeoff_lines (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  package_revision_id uuid not null,
  position integer not null check (position > 0),
  import_id uuid,
  raw_row_id uuid,
  source_row_number integer check (source_row_number > 0),
  -- The line this one was copied from when a new draft revision was started.
  origin_line_id uuid,
  raw_item_ref text,
  raw_description text,
  raw_spec text,
  raw_quantity text,
  raw_unit text,
  raw_notes text,
  item_ref text check (item_ref is null or length(item_ref) <= 200),
  description text check (description is null or length(description) <= 1000),
  spec text check (spec is null or length(spec) <= 1000),
  quantity numeric(18, 6) check (quantity > 0),
  unit text check (unit is null or length(unit) <= 50),
  notes text check (notes is null or length(notes) <= 2000),
  selected boolean not null default false,
  updated_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, id),
  unique (package_revision_id, position),
  foreign key (org_id, package_revision_id) references package_revisions (org_id, id),
  foreign key (org_id, import_id) references csv_imports (org_id, id),
  foreign key (org_id, raw_row_id) references csv_raw_rows (org_id, id),
  foreign key (org_id, origin_line_id) references takeoff_lines (org_id, id),
  foreign key (org_id, updated_by) references memberships (org_id, user_id),
  check ((import_id is null) = (raw_row_id is null) and (import_id is null) = (source_row_number is null)),
  -- Only complete lines can be in scope.
  check (
    not selected or (
      description is not null and length(btrim(description)) > 0
      and quantity is not null
      and unit is not null and length(btrim(unit)) > 0
    )
  )
);
create index takeoff_lines_revision_idx on takeoff_lines (org_id, package_revision_id, position);

create function pier_takeoff_line_guard() returns trigger
language plpgsql as $$
declare
  rev_id uuid;
begin
  if tg_op = 'INSERT' then
    rev_id := new.package_revision_id;
  else
    rev_id := old.package_revision_id;
  end if;
  if exists (select 1 from package_revisions r where r.id = rev_id and r.status = 'reviewed') then
    raise exception 'takeoff lines of a reviewed package revision are immutable' using errcode = 'P0001';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;
create trigger takeoff_lines_guard before insert or update or delete on takeoff_lines
  for each row execute function pier_takeoff_line_guard();

-- Field-level history: every buyer edit keeps the prior value, pinned to the
-- line and therefore to its source file and row.
create table takeoff_line_edits (
  id bigint generated always as identity primary key,
  org_id uuid not null,
  takeoff_line_id uuid not null,
  field text not null check (field in ('item_ref', 'description', 'spec', 'quantity', 'unit', 'notes', 'selected')),
  old_value text,
  new_value text,
  edited_by uuid not null,
  edited_at timestamptz not null default now(),
  foreign key (org_id, takeoff_line_id) references takeoff_lines (org_id, id),
  foreign key (org_id, edited_by) references memberships (org_id, user_id)
);
create index takeoff_line_edits_line_idx on takeoff_line_edits (org_id, takeoff_line_id, id);
create trigger takeoff_line_edits_immutable before update or delete on takeoff_line_edits
  for each row execute function pier_forbid_change();
