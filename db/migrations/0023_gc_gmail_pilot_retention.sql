create table gc_gmail_pilot_items (
  org_id uuid not null,
  binding_id uuid not null,
  message_key text not null check (message_key ~ '^[0-9a-f]{64}$'),
  disposition text not null check (disposition in ('excluded', 'candidate', 'ambiguous', 'matched_evidence')),
  review_message_id text check (review_message_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  sealed_evidence bytea check (octet_length(sealed_evidence) between 29 and 2097180),
  evidence_digest text check (evidence_digest ~ '^[0-9a-f]{64}$'),
  recorded_at timestamptz not null,
  expires_at timestamptz not null,
  primary key (org_id, binding_id, message_key),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade,
  check ((review_message_id is not null) = (disposition in ('candidate', 'ambiguous'))),
  check ((evidence_digest is not null) = (disposition = 'matched_evidence')),
  check ((sealed_evidence is not null) = (disposition = 'matched_evidence')),
  check (expires_at = recorded_at + case disposition
    when 'matched_evidence' then interval '168 hours'
    when 'candidate' then interval '24 hours'
    when 'ambiguous' then interval '24 hours'
    else interval '1 hour'
  end)
);

create index gc_gmail_pilot_items_expiry on gc_gmail_pilot_items (expires_at);
