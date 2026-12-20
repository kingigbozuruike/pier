-- Slice: supersede, re-baseline and internal confirmation. Three pilot-store records the
-- operator needs before a package can honestly be called ready to release.
--
-- (a) An intake may name the earlier intake it supersedes on the same Gmail thread. The link is
--     frozen with the decision, one successor per intake, and nothing else about the evidence moves.
-- (b) A forecast baseline advances by appending its predecessor to `baseline_history`. Version 1 stays
--     readable as history; the guard now allows exactly one appended version and refuses any other edit.
-- (c) An internal confirmation request is a question one operator asks a project member about
--     ambiguous scope, contact or date. No email, no provider call, and it expires with the binding.

alter table gc_gmail_live_intakes
  add column prior_intake_id uuid,
  -- The composite key is scoped by tenant, so the FK names the one column to clear: without the
  -- column list PostgreSQL would null org_id and binding_id too and the row could never be purged.
  add constraint gc_gmail_live_intakes_prior_intake
    foreign key (org_id, binding_id, prior_intake_id)
    references gc_gmail_live_intakes (org_id, binding_id, id) on delete set null (prior_intake_id),
  add constraint gc_gmail_live_intakes_not_self_superseded
    check (prior_intake_id is null or prior_intake_id <> id),
  -- A supersession is part of the recorded decision, so a rejected intake supersedes nothing.
  add constraint gc_gmail_live_intakes_supersede_with_decision
    check (prior_intake_id is null or decision in ('create', 'link'));

create unique index gc_gmail_live_intakes_one_successor
  on gc_gmail_live_intakes (org_id, binding_id, prior_intake_id) where prior_intake_id is not null;

-- `decision_readings_sha256` is in the mutable set ahead of the slice that adds the column: subtracting a
-- key that does not exist is a no-op, so whichever of the two migrations lands second still records a
-- decision. A later migration that replaces this function must keep every column both slices write.
create or replace function pier_gc_gmail_live_intake_guard() returns trigger language plpgsql as $$
begin
  if (to_jsonb(new) - array['decision', 'project_id', 'decision_reason', 'decision_sha256',
                          'decision_packages_sha256', 'decision_attachments_sha256', 'decision_readings_sha256',
                          'decided_by', 'decided_at', 'prior_intake_id'])
     is distinct from (to_jsonb(old) - array['decision', 'project_id', 'decision_reason', 'decision_sha256',
                                            'decision_packages_sha256', 'decision_attachments_sha256',
                                            'decision_readings_sha256', 'decided_by', 'decided_at',
                                            'prior_intake_id']) then
    raise exception 'Live intake evidence is immutable' using errcode = 'P0001';
  end if;
  if old.decision is null then
    return new;
  end if;
  -- Once decided, the one change left is the retention sweep clearing the supersession link after the
  -- earlier intake is purged (`on delete set null`). Without it the sweep fails every cycle and the
  -- whole live workspace refuses to read. The decision and its digests still never change.
  if old.prior_intake_id is not null and new.prior_intake_id is null
     and (to_jsonb(new) - 'prior_intake_id') = (to_jsonb(old) - 'prior_intake_id') then
    return new;
  end if;
  raise exception 'Live intake evidence and its decision are immutable' using errcode = 'P0001';
end;
$$;

alter table gc_gmail_test_inquiries
  add column baseline_history jsonb not null default '[]'::jsonb
    check (jsonb_typeof(baseline_history) = 'array'),
  add column baseline_version int not null default 1 check (baseline_version between 1 and 20);

create or replace function pier_gc_gmail_live_forecast_guard() returns trigger language plpgsql as $$
begin
  if new.forecast_baseline is distinct from old.forecast_baseline
     or new.forecast_baseline_sha256 is distinct from old.forecast_baseline_sha256 then
    if old.forecast_baseline is null then
      null;
    elsif new.baseline_version = old.baseline_version + 1
      and jsonb_array_length(new.baseline_history) = jsonb_array_length(old.baseline_history) + 1
      and new.baseline_history -> -1 ->> 'supersededBaselineSha256' = old.forecast_baseline_sha256
      and (select coalesce(jsonb_agg(e order by o), '[]'::jsonb)
             from jsonb_array_elements(new.baseline_history) with ordinality as t(e, o)
            where o <= jsonb_array_length(old.baseline_history)) is not distinct from old.baseline_history then
      null;
    else
      raise exception 'Live forecast baseline advances by one appended version'
        using errcode = 'P0001';
    end if;
  end if;
  if new.forecast_revisions is distinct from old.forecast_revisions then
    if jsonb_array_length(new.forecast_revisions) <> jsonb_array_length(old.forecast_revisions) + 1
       or (select coalesce(jsonb_agg(e order by o), '[]'::jsonb)
             from jsonb_array_elements(new.forecast_revisions) with ordinality as t(e, o)
            where o <= jsonb_array_length(old.forecast_revisions)) is distinct from old.forecast_revisions then
      raise exception 'Live forecast revisions are append-only' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create table gc_internal_requests (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  binding_id uuid not null,
  project_id uuid not null,
  inquiry_id uuid,
  question text not null check (length(btrim(question)) between 1 and 1000),
  missing_facts text[] not null default '{}',
  assignee_id uuid not null,
  due_on date not null,
  status text not null default 'open' check (status in ('open', 'answered', 'withdrawn')),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  resolved_by uuid,
  resolved_at timestamptz,
  resolution_note text check (resolution_note is null or length(btrim(resolution_note)) between 1 and 500),
  expires_at timestamptz not null,
  unique (org_id, binding_id, id),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade,
  foreign key (org_id, project_id) references projects (org_id, id) on delete cascade,
  foreign key (org_id, assignee_id) references memberships (org_id, user_id),
  foreign key (org_id, created_by) references memberships (org_id, user_id),
  foreign key (org_id, resolved_by) references memberships (org_id, user_id),
  check ((resolved_by is null) = (resolved_at is null)),
  check ((status = 'open') = (resolved_at is null)),
  check (status = 'open' or resolution_note is not null),
  check (due_on between (created_at at time zone 'utc')::date and ((created_at at time zone 'utc')::date + 365)),
  check (expires_at > created_at),
  check (expires_at <= created_at + interval '168 hours')
);

create index gc_internal_requests_open on gc_internal_requests (org_id, project_id, status, due_on);

create function pier_gc_internal_request_guard() returns trigger language plpgsql as $$
begin
  if (to_jsonb(new) - array['status', 'resolved_by', 'resolved_at', 'resolution_note'])
     is distinct from (to_jsonb(old) - array['status', 'resolved_by', 'resolved_at', 'resolution_note'])
     or old.status <> 'open' then
    raise exception 'An internal confirmation request is immutable once resolved' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger gc_internal_request_guard before update on gc_internal_requests
  for each row execute function pier_gc_internal_request_guard();
