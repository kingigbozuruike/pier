create table gc_inquiry_outbox (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  intake_id uuid not null,
  project_id uuid not null,
  mailbox_id uuid not null,
  source_sha256 text not null,
  envelope jsonb not null check (jsonb_typeof(envelope) = 'object'),
  approval_sha256 text not null check (approval_sha256 ~ '^[0-9a-f]{64}$'),
  approved_by uuid not null,
  approved_at timestamptz not null default now(),
  status text not null default 'queued'
    check (status in ('queued', 'sending', 'provider_accepted', 'invalidated', 'bounced', 'failed', 'uncertain')),
  attempt_id uuid,
  lease_until timestamptz,
  finished_at timestamptz,
  provider_message_id text,
  provider_thread_id text,
  outcome_reason text,
  unique (org_id, intake_id),
  unique (org_id, mailbox_id, provider_message_id),
  unique (org_id, mailbox_id, provider_thread_id),
  foreign key (org_id, intake_id, source_sha256) references gc_intakes (org_id, id, proposal_sha256),
  foreign key (org_id, intake_id) references gc_intake_decisions (org_id, intake_id),
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, mailbox_id) references sourcing_mailboxes (org_id, id),
  foreign key (org_id, approved_by) references memberships (org_id, user_id),
  check ((status = 'queued') = (attempt_id is null)),
  check ((status = 'sending') = (lease_until is not null)),
  check ((status in ('queued', 'sending')) = (finished_at is null)),
  check ((status = 'provider_accepted') = (provider_message_id is not null and provider_thread_id is not null)),
  check ((provider_message_id is null) = (provider_thread_id is null)),
  check ((status in ('queued', 'sending', 'provider_accepted')) = (outcome_reason is null))
);

create index gc_inquiry_dispatch_idx on gc_inquiry_outbox (org_id, approved_at, id)
  where status in ('queued', 'sending');

create function pier_gc_inquiry_transition() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.status = 'queued' then return new; end if;
  elsif tg_op = 'UPDATE' then
    if (to_jsonb(new) - array['status', 'attempt_id', 'lease_until', 'finished_at', 'provider_message_id',
                               'provider_thread_id', 'outcome_reason'])
       = (to_jsonb(old) - array['status', 'attempt_id', 'lease_until', 'finished_at', 'provider_message_id',
                               'provider_thread_id', 'outcome_reason'])
      and ((old.status = 'queued' and new.status = 'sending')
        or (old.status = 'sending' and new.status not in ('queued', 'sending') and new.attempt_id = old.attempt_id))
    then return new; end if;
  end if;
  raise exception 'GC inquiry approval and completed attempts are immutable' using errcode = 'P0001';
end;
$$;

create trigger gc_inquiry_transition before insert or update or delete on gc_inquiry_outbox
  for each row execute function pier_gc_inquiry_transition();
