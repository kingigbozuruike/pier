-- Slice: live body-only intake. Note: the 'create' decision writes one canonical row, a project in
-- `projects`; the evidence, the interpreted facts and the decision itself stay in this expiring
-- table and are deleted with it. Nothing else is promoted. One interpreted project message, its deterministic package table
-- and the operator's create/link/reject decision, kept in the expiring pilot store next to the
-- other live rows. Nothing here is promoted into the canonical project tables, and no attachment
-- is fetched or stored: the record holds headers, a body digest and the interpreted facts with
-- their quotes. The decision pins the exact proposal digest the operator reviewed.
create table gc_gmail_live_intakes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  binding_id uuid not null,
  source_message_key text not null check (source_message_key ~ '^[a-f0-9]{64}$'),
  source_message_id text not null check (length(source_message_id) between 1 and 512),
  headers jsonb not null check (jsonb_typeof(headers) = 'object'),
  body_sha256 text not null check (body_sha256 ~ '^[a-f0-9]{64}$'),
  proposal jsonb not null check (jsonb_typeof(proposal) = 'object'),
  proposal_sha256 text not null check (proposal_sha256 ~ '^[a-f0-9]{64}$'),
  packages jsonb not null check (jsonb_typeof(packages) = 'object'),
  packages_sha256 text not null check (packages_sha256 ~ '^[a-f0-9]{64}$'),
  decision text check (decision in ('create', 'link', 'reject')),
  project_id uuid,
  decision_reason text check (decision_reason is null or length(btrim(decision_reason)) between 1 and 500),
  decision_sha256 text check (decision_sha256 is null or decision_sha256 ~ '^[a-f0-9]{64}$'),
  decision_packages_sha256 text check (decision_packages_sha256 is null or decision_packages_sha256 ~ '^[a-f0-9]{64}$'),
  decided_by uuid,
  decided_at timestamptz,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  unique (org_id, binding_id, source_message_key),
  unique (org_id, binding_id, id),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade,
  check ((decision is null) = (decided_at is null)),
  check ((decision is null) = (decided_by is null)),
  check ((decision is null) = (decision_sha256 is null)),
  check ((decision is null) = (decision_packages_sha256 is null)),
  check ((decision is null) = (decision_reason is null)),
  check ((decision is null or decision = 'reject') = (project_id is null))
);

create function pier_gc_gmail_live_intake_guard() returns trigger language plpgsql as $$
begin
  if (to_jsonb(new) - array['decision', 'project_id', 'decision_reason', 'decision_sha256',
                          'decision_packages_sha256', 'decided_by', 'decided_at'])
     is distinct from (to_jsonb(old) - array['decision', 'project_id', 'decision_reason', 'decision_sha256',
                                            'decision_packages_sha256', 'decided_by', 'decided_at'])
     or old.decision is not null then
    raise exception 'Live intake evidence and its decision are immutable' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger gc_gmail_live_intake_guard before update on gc_gmail_live_intakes
  for each row execute function pier_gc_gmail_live_intake_guard();
