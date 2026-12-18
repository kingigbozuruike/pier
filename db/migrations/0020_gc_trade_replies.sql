alter table gc_inquiry_outbox add constraint gc_inquiry_mailbox_receipt_key unique (org_id, mailbox_id, id);

create table gc_trade_replies (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  mailbox_id uuid not null,
  provider_message_id text not null check (length(provider_message_id) between 1 and 160),
  provider_thread_id text check (length(provider_thread_id) between 1 and 160),
  in_reply_to text check (length(in_reply_to) between 1 and 160),
  inquiry_reference uuid,
  prior_provider_message_id text check (length(prior_provider_message_id) between 1 and 160),
  sender_address text not null check (sender_address = lower(sender_address) and length(sender_address) between 3 and 254),
  recipient_address text not null check (recipient_address = lower(recipient_address) and length(recipient_address) between 3 and 254),
  received_at timestamptz not null,
  stored_at timestamptz not null default now(),
  source text not null check (source = 'synthetic_trade_reply_v1'),
  envelope_sha256 text not null check (envelope_sha256 ~ '^[0-9a-f]{64}$'),
  inquiry_id uuid,
  prior_reply_id uuid,
  quarantine_reason text check (quarantine_reason in ('thread_mismatch', 'sender_mismatch', 'recipient_mismatch',
    'reference_mismatch', 'source_superseded', 'revision_mismatch')),
  register_snapshot jsonb check (jsonb_typeof(register_snapshot) = 'object'),
  unique (org_id, id),
  unique (org_id, mailbox_id, provider_message_id),
  unique (org_id, mailbox_id, inquiry_id, id),
  foreign key (org_id, mailbox_id) references sourcing_mailboxes (org_id, id),
  foreign key (org_id, mailbox_id, inquiry_id) references gc_inquiry_outbox (org_id, mailbox_id, id),
  foreign key (org_id, mailbox_id, inquiry_id, prior_reply_id) references gc_trade_replies (org_id, mailbox_id, inquiry_id, id),
  check ((quarantine_reason is null) = (inquiry_id is not null)),
  check ((register_snapshot is not null) = (inquiry_id is not null)),
  check (prior_reply_id is null or (inquiry_id is not null and prior_reply_id <> id and prior_provider_message_id is not null))
);

create unique index gc_trade_reply_root_idx on gc_trade_replies (org_id, mailbox_id, inquiry_id)
  where inquiry_id is not null and prior_reply_id is null;
create unique index gc_trade_reply_successor_idx on gc_trade_replies (org_id, prior_reply_id) where prior_reply_id is not null;
create index gc_trade_reply_inquiry_idx on gc_trade_replies (org_id, inquiry_id) where inquiry_id is not null;

create trigger gc_trade_replies_immutable before update or delete on gc_trade_replies
  for each row execute function pier_forbid_change();

create table gc_trade_reply_sources (
  org_id uuid not null,
  reply_id uuid not null,
  provider_source_id text not null check (length(provider_source_id) between 1 and 160),
  role text not null check (role in ('email', 'attachment')),
  artifact_id uuid not null unique,
  primary key (org_id, reply_id, provider_source_id),
  foreign key (org_id, reply_id) references gc_trade_replies (org_id, id),
  foreign key (org_id, artifact_id) references artifacts (org_id, id)
);

create unique index gc_trade_reply_email_idx on gc_trade_reply_sources (org_id, reply_id) where role = 'email';
create trigger gc_trade_reply_sources_immutable before update or delete on gc_trade_reply_sources
  for each row execute function pier_forbid_change();
