create table gc_gmail_followup_replies (
  id uuid primary key default gen_random_uuid(),
  followup_id uuid not null unique references gc_gmail_test_followups(id) on delete cascade,
  message_key text not null check (message_key ~ '^[0-9a-f]{64}$'),
  reply jsonb not null check (jsonb_typeof(reply) = 'object'),
  reply_sha256 text not null check (reply_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now()
);

create table gc_gmail_followup_reviews (
  reply_id uuid primary key references gc_gmail_followup_replies(id) on delete cascade,
  reviewed_register jsonb not null check (jsonb_typeof(reviewed_register) = 'object'),
  reviewed_sha256 text not null check (reviewed_sha256 ~ '^[0-9a-f]{64}$'),
  reviewed_by uuid not null references users(id),
  reviewed_at timestamptz not null default now()
);

create table gc_gmail_followup_closures (
  followup_id uuid primary key references gc_gmail_test_followups(id) on delete cascade,
  reply_id uuid not null references gc_gmail_followup_replies(id) on delete cascade,
  forecast_revision_id uuid not null,
  assessment jsonb not null check (jsonb_typeof(assessment) = 'object'),
  assessment_sha256 text not null check (assessment_sha256 ~ '^[0-9a-f]{64}$'),
  resolution text not null check (resolution in ('resolved', 'unresolved')),
  note text not null check (length(btrim(note)) between 1 and 1000),
  closed_by uuid not null references users(id),
  closed_at timestamptz not null default now()
);

create trigger gc_gmail_followup_replies_immutable before update on gc_gmail_followup_replies
  for each row execute function pier_forbid_change();
create trigger gc_gmail_followup_reviews_immutable before update on gc_gmail_followup_reviews
  for each row execute function pier_forbid_change();
create trigger gc_gmail_followup_closures_immutable before update on gc_gmail_followup_closures
  for each row execute function pier_forbid_change();
