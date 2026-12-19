-- Dedicated local pilot sign-in. A short-lived, single-use pairing code is issued through a
-- protected local channel; redeeming it binds one opaque browser session to the exact current
-- Gmail binding owner. Codes and session tokens are stored only as SHA-256 digests.

create table gc_pilot_pairing_codes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  binding_id uuid not null,
  user_id uuid not null,
  code_sha256 text not null check (code_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  check (expires_at > created_at),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade,
  foreign key (org_id, user_id) references memberships (org_id, user_id) on delete cascade
);
create unique index gc_pilot_pairing_codes_code_key on gc_pilot_pairing_codes (code_sha256);
create index gc_pilot_pairing_codes_expiry on gc_pilot_pairing_codes (expires_at);

create table gc_pilot_sessions (
  id uuid primary key default gen_random_uuid(),
  token_sha256 text not null check (token_sha256 ~ '^[0-9a-f]{64}$'),
  org_id uuid not null,
  binding_id uuid not null,
  user_id uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  check (expires_at > created_at),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade,
  foreign key (org_id, user_id) references memberships (org_id, user_id) on delete cascade
);
create unique index gc_pilot_sessions_token_key on gc_pilot_sessions (token_sha256);
create index gc_pilot_sessions_expiry on gc_pilot_sessions (expires_at);
