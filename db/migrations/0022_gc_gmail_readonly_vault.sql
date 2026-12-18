create table gc_gmail_readonly_accounts (
  org_id uuid not null,
  binding_id uuid not null,
  user_id uuid not null,
  provider_subject text not null check (length(provider_subject) between 1 and 255),
  mailbox_address text not null check (length(mailbox_address) between 3 and 320),
  sealed_refresh_token text not null check (length(sealed_refresh_token) between 38 and 11000),
  history_id text not null check (history_id ~ '^[0-9]{1,32}$'),
  page_token text check (length(page_token) between 1 and 2048),
  resume_count int check (resume_count between 1 and 25000),
  resume_prefix text check (resume_prefix ~ '^[0-9a-f]{64}$'),
  primary key (org_id, binding_id),
  unique (org_id, user_id, mailbox_address),
  foreign key (org_id, user_id) references memberships (org_id, user_id) on delete cascade,
  check ((resume_count is null) = (resume_prefix is null))
);

create index gc_gmail_admission_cleanup on gc_gmail_admission_markers (expires_at);
