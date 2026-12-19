create table gc_followup_attempts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  baseline_id uuid not null,
  draft_id uuid not null,
  payload_sha256 text not null check (payload_sha256 ~ '^[a-f0-9]{64}$'),
  queued_by uuid not null,
  queued_at timestamptz not null default now(),
  status text not null default 'queued'
    check (status in ('queued', 'sending', 'provider_accepted', 'invalidated', 'bounced', 'failed', 'uncertain')),
  attempt_id uuid,
  lease_until timestamptz,
  finished_at timestamptz,
  provider_message_id text,
  provider_thread_id text,
  outcome_reason text,
  unique (org_id, draft_id),
  unique (org_id, baseline_id, id),
  foreign key (org_id, baseline_id, draft_id) references gc_decision_approvals (org_id, baseline_id, draft_id),
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, queued_by) references memberships (org_id, user_id),
  check ((status = 'queued') = (attempt_id is null)),
  check ((status = 'sending') = (lease_until is not null)),
  check ((status in ('queued', 'sending')) = (finished_at is null)),
  check ((status = 'provider_accepted') = (provider_message_id is not null and provider_thread_id is not null)),
  check ((status in ('queued', 'sending', 'provider_accepted')) = (outcome_reason is null))
);

create function pier_gc_followup_transition() returns trigger language plpgsql as $$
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
  raise exception 'Follow-up attempts are immutable except for their send result' using errcode = 'P0001';
end;
$$;

create trigger gc_followup_attempt_transition before insert or update or delete on gc_followup_attempts
  for each row execute function pier_gc_followup_transition();

create table gc_followup_closures (
  org_id uuid not null,
  baseline_id uuid not null,
  attempt_id uuid not null,
  resolution text not null check (resolution in ('resolved', 'unresolved')),
  reply_id uuid,
  forecast_revision_id uuid,
  note text not null check (length(btrim(note)) between 1 and 1000),
  closed_by uuid not null,
  closed_at timestamptz not null default now(),
  primary key (org_id, attempt_id),
  foreign key (org_id, baseline_id, attempt_id) references gc_followup_attempts (org_id, baseline_id, id),
  foreign key (org_id, reply_id) references gc_trade_replies (org_id, id),
  foreign key (org_id, baseline_id, forecast_revision_id) references gc_forecast_revisions (org_id, baseline_id, id),
  foreign key (org_id, closed_by) references memberships (org_id, user_id),
  check (resolution = 'unresolved' or (reply_id is not null and forecast_revision_id is not null))
);

create trigger gc_followup_closures_immutable before update or delete on gc_followup_closures
  for each row execute function pier_forbid_change();
