create table gc_gmail_test_inquiries (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  binding_id uuid not null,
  project_id uuid not null,
  source_message_key text not null check (source_message_key ~ '^[0-9a-f]{64}$'),
  proposal jsonb not null check (jsonb_typeof(proposal) = 'object'),
  envelope jsonb not null check (jsonb_typeof(envelope) = 'object'),
  envelope_sha256 text not null check (envelope_sha256 ~ '^[0-9a-f]{64}$'),
  status text not null default 'draft'
    check (status in ('draft', 'approved', 'sending', 'provider_accepted', 'uncertain')),
  approved_by uuid,
  approved_at timestamptz,
  attempt_id uuid,
  provider_message_id text check (provider_message_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  provider_thread_id text check (provider_thread_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  rfc_message_id text check (length(rfc_message_id) between 3 and 512),
  reply_message_key text check (reply_message_key ~ '^[0-9a-f]{64}$'),
  register jsonb check (jsonb_typeof(register) = 'object'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  unique (org_id, binding_id, source_message_key),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade,
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, approved_by) references memberships (org_id, user_id),
  check ((approved_by is null) = (approved_at is null)),
  check (status = 'draft' or approved_at is not null),
  check ((register is null) = (reply_message_key is null)),
  check (register is null or status = 'provider_accepted'),
  check (expires_at <= created_at + interval '168 hours')
);

create index gc_gmail_test_inquiries_expiry on gc_gmail_test_inquiries (expires_at);
