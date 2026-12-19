create table gc_gmail_test_followups (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  binding_id uuid not null,
  inquiry_id uuid not null unique references gc_gmail_test_inquiries (id) on delete cascade,
  forecast_revision_id uuid not null,
  envelope jsonb not null check (jsonb_typeof(envelope) = 'object'),
  envelope_sha256 text not null check (envelope_sha256 ~ '^[0-9a-f]{64}$'),
  status text not null default 'draft'
    check (status in ('draft', 'approved', 'sending', 'provider_accepted', 'thread_mismatch', 'uncertain')),
  created_by uuid not null,
  approved_by uuid,
  approved_at timestamptz,
  attempt_id uuid,
  provider_message_id text check (provider_message_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  provider_thread_id text check (provider_thread_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  rfc_message_id text check (length(rfc_message_id) between 3 and 512),
  created_at timestamptz not null default now(),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade,
  foreign key (org_id, created_by) references memberships (org_id, user_id),
  foreign key (org_id, approved_by) references memberships (org_id, user_id),
  check ((approved_by is null) = (approved_at is null)),
  check (status = 'draft' or approved_at is not null),
  check ((provider_message_id is null) = (provider_thread_id is null)),
  check ((status in ('provider_accepted', 'thread_mismatch')) = (provider_message_id is not null))
);

create function pier_gc_gmail_followup_guard() returns trigger language plpgsql as $$
begin
  if (to_jsonb(new) - array['status', 'approved_by', 'approved_at', 'attempt_id', 'provider_message_id', 'provider_thread_id', 'rfc_message_id'])
     is distinct from (to_jsonb(old) - array['status', 'approved_by', 'approved_at', 'attempt_id', 'provider_message_id', 'provider_thread_id', 'rfc_message_id'])
     or old.status in ('uncertain', 'thread_mismatch') or old.status = 'provider_accepted' and (new.status <> old.status or new.provider_message_id is distinct from old.provider_message_id
       or new.attempt_id is distinct from old.attempt_id or (old.rfc_message_id is not null and new.rfc_message_id is distinct from old.rfc_message_id))
     or (old.status <> 'draft' and new.envelope_sha256 <> old.envelope_sha256) then
    raise exception 'Live follow-up envelope and send results are immutable' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger gc_gmail_followup_guard before update on gc_gmail_test_followups
  for each row execute function pier_gc_gmail_followup_guard();
