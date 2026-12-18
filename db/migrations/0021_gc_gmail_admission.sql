create table gc_gmail_admission_markers (
  org_id uuid not null references orgs(id),
  binding_id uuid not null,
  message_key text not null check (message_key ~ '^[0-9a-f]{64}$'),
  review_message_id text check (review_message_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  reason text not null check (reason in (
    'excluded_label', 'unrelated', 'known_reply', 'unverified_sender',
    'participant_mismatch', 'reference_mismatch', 'multiple_projects',
    'insufficient_signals', 'project_candidate', 'invalid_metadata'
  )),
  expires_at timestamptz not null,
  primary key (org_id, binding_id, message_key),
  check ((review_message_id is not null) = (reason in (
    'unverified_sender', 'participant_mismatch', 'reference_mismatch',
    'multiple_projects', 'insufficient_signals', 'project_candidate', 'invalid_metadata'
  )))
);

create index gc_gmail_admission_markers_expiry
  on gc_gmail_admission_markers (org_id, binding_id, expires_at);
