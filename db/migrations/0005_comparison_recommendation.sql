-- Reviewed comparison snapshots and recommendations. Both are immutable:
-- a new decision is a new row, and staleness is derived, never written back.

create table comparison_snapshots (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  package_id uuid not null,
  package_revision_id uuid not null,
  comparator_version text not null,
  as_of timestamptz not null,
  -- Exact comparator input and output, so exports replay pinned values.
  input jsonb not null,
  input_sha256 text not null check (input_sha256 ~ '^[0-9a-f]{64}$'),
  result jsonb not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, package_id) references packages (org_id, id),
  foreign key (org_id, package_revision_id) references package_revisions (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);
create index comparison_snapshots_package_idx on comparison_snapshots (org_id, package_id, created_at desc);
create trigger comparison_snapshots_immutable before update or delete on comparison_snapshots
  for each row execute function pier_forbid_change();

-- The RFQ and quote revisions a snapshot pinned, one row per RFQ.
create table comparison_snapshot_inputs (
  org_id uuid not null,
  snapshot_id uuid not null,
  rfq_id uuid not null,
  rfq_revision_id uuid not null,
  reply_status text not null check (reply_status in ('awaiting', 'declined', 'no_bid', 'received')),
  quote_revision_id uuid,
  primary key (snapshot_id, rfq_id),
  foreign key (org_id, snapshot_id) references comparison_snapshots (org_id, id),
  foreign key (org_id, rfq_id) references rfqs (org_id, id),
  foreign key (org_id, rfq_revision_id) references rfq_revisions (org_id, id),
  foreign key (org_id, quote_revision_id) references quote_revisions (org_id, id)
);
create trigger comparison_snapshot_inputs_immutable before update or delete on comparison_snapshot_inputs
  for each row execute function pier_forbid_change();

-- An internal record of the buyer's reviewed decision. Not an award or order.
create table recommendations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  package_id uuid not null,
  snapshot_id uuid not null unique,
  outcome text not null check (outcome in ('selected', 'override', 'insufficient_evidence')),
  selected_rfq_id uuid,
  rationale text not null check (length(btrim(rationale)) between 1 and 4000),
  reviewed_by uuid not null,
  reviewed_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, package_id) references packages (org_id, id),
  foreign key (org_id, snapshot_id) references comparison_snapshots (org_id, id),
  foreign key (org_id, selected_rfq_id) references rfqs (org_id, id),
  foreign key (org_id, reviewed_by) references memberships (org_id, user_id),
  check ((outcome = 'insufficient_evidence') = (selected_rfq_id is null))
);
create index recommendations_package_idx on recommendations (org_id, package_id, reviewed_at desc);
create trigger recommendations_immutable before update or delete on recommendations
  for each row execute function pier_forbid_change();
