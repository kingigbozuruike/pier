-- The Live Pilot screen polls the mailbox once for the whole binding, not once per project: the
-- mailbox has a single history cursor and an admitted message is consumed for good, so a second
-- detection path per project would drop mail the first one did not look for. This row is that
-- single check clock.
create table gc_live_pilot_mailbox_checks (
  org_id uuid not null,
  binding_id uuid not null,
  checked_at timestamptz not null default now(),
  primary key (org_id, binding_id),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade
);

-- One project message is interpreted once. The attempt count is what keeps a reload, a second tab or
-- a restart from paying for the same message again: one automatic attempt, one bounded retry that
-- only a person can ask for.
create table gc_live_pilot_attempts (
  org_id uuid not null,
  binding_id uuid not null,
  message_key text not null check (message_key ~ '^[0-9a-f]{64}$'),
  attempts int not null default 0 check (attempts between 0 and 2),
  -- A message whose sender Gmail could not vouch for is held, not failed: the screen says so once and
  -- waits for a person rather than offering a retry that would fail the same way.
  outcome text not null check (outcome in ('unverified', 'failed')),
  last_error text check (last_error is null or length(btrim(last_error)) between 1 and 300),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (org_id, binding_id, message_key),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade
);
create index gc_live_pilot_attempts_expiry_idx on gc_live_pilot_attempts (expires_at);

-- A schedule states when procurement for a package may start as well as when it is needed on site.
-- The forecast works forward from that release week, so the register keeps it beside the need-by.
alter table gc_package_register
  add column release_week int check (release_week is null or release_week between 1 and 156),
  add column release_date date;

-- One row per project and step the screen takes on its own, so a step that has run is not run again
-- on the next render and a step that failed is not retried in a loop: a failure waits for a person.
create table gc_live_pilot_steps (
  org_id uuid not null,
  binding_id uuid not null,
  project_id uuid not null,
  step text not null check (step in ('research', 'inquiries')),
  state text not null check (state in ('running', 'done', 'failed')),
  attempts int not null default 0 check (attempts between 0 and 3),
  last_error text check (last_error is null or length(btrim(last_error)) between 1 and 300),
  updated_at timestamptz not null default now(),
  primary key (org_id, binding_id, project_id, step),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade,
  foreign key (org_id, project_id) references projects (org_id, id) on delete cascade
);
