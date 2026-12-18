create table gc_intakes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  mailbox_id uuid not null,
  provider_envelope_id text not null check (length(provider_envelope_id) between 1 and 160),
  provider_thread_id text not null check (length(provider_thread_id) between 1 and 160),
  sender_address text not null check (
    length(sender_address) between 3 and 254 and sender_address = lower(sender_address)
    and sender_address ~ '^[^[:space:]@]+@[^[:space:]@]+\.invalid$'
  ),
  prior_provider_envelope_id text check (length(prior_provider_envelope_id) between 1 and 160),
  prior_intake_id uuid,
  revision_issue text check (revision_issue in ('unmatched_revision', 'revision_conflict', 'sender_mismatch')),
  received_at timestamptz not null,
  stored_at timestamptz not null default now(),
  source text not null check (source = 'synthetic_fixture_v1'),
  envelope_sha256 text not null check (envelope_sha256 ~ '^[0-9a-f]{64}$'),
  proposal jsonb not null check (jsonb_typeof(proposal) = 'object'),
  proposal_sha256 text not null check (proposal_sha256 ~ '^[0-9a-f]{64}$'),
  unique (org_id, id),
  unique (org_id, mailbox_id, provider_envelope_id),
  unique (org_id, mailbox_id, provider_thread_id, id),
  unique (org_id, id, proposal_sha256),
  foreign key (org_id, mailbox_id) references sourcing_mailboxes (org_id, id),
  foreign key (org_id, mailbox_id, provider_thread_id, prior_intake_id)
    references gc_intakes (org_id, mailbox_id, provider_thread_id, id),
  check (prior_intake_id is null or (prior_intake_id <> id and prior_provider_envelope_id is not null)),
  check (revision_issue is not null or (prior_provider_envelope_id is null) = (prior_intake_id is null))
);
create unique index gc_intakes_root_idx on gc_intakes (org_id, mailbox_id, provider_thread_id)
  where revision_issue is null and prior_intake_id is null;
create unique index gc_intakes_successor_idx on gc_intakes (org_id, prior_intake_id)
  where revision_issue is null and prior_intake_id is not null;
create trigger gc_intakes_immutable before update or delete on gc_intakes
  for each row execute function pier_forbid_change();

create table gc_intake_sources (
  org_id uuid not null,
  intake_id uuid not null,
  provider_source_id text not null check (length(provider_source_id) between 1 and 160),
  role text not null check (role in ('email', 'package_sheet', 'drawing')),
  artifact_id uuid not null unique,
  primary key (org_id, intake_id, provider_source_id),
  unique (org_id, intake_id, role),
  foreign key (org_id, intake_id) references gc_intakes (org_id, id),
  foreign key (org_id, artifact_id) references artifacts (org_id, id)
);
create trigger gc_intake_sources_immutable before update or delete on gc_intake_sources
  for each row execute function pier_forbid_change();

create table gc_intake_decisions (
  org_id uuid not null,
  intake_id uuid not null,
  kind text not null check (kind in ('create', 'link', 'reject')),
  project_id uuid,
  reason text not null check (length(btrim(reason)) between 1 and 500),
  proposal_sha256 text not null,
  decided_by uuid not null,
  decided_at timestamptz not null default now(),
  primary key (org_id, intake_id),
  foreign key (org_id, intake_id, proposal_sha256) references gc_intakes (org_id, id, proposal_sha256),
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, decided_by) references memberships (org_id, user_id),
  check ((kind = 'reject') = (project_id is null))
);
create trigger gc_intake_decisions_immutable before update or delete on gc_intake_decisions
  for each row execute function pier_forbid_change();
