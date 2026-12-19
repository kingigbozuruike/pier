-- Slice: live attachment intake. A recorded live intake may now carry the message's own attachment
-- parts, read from the same retained message behind an extra enablement gate. Only extracted text is
-- kept, never the original bytes: the row holds the file name, its declared type and size, the digest
-- of the exact bytes that were read, and the text the deterministic scan and the operator can read.
-- Everything expires with its intake row (168 hours) and nothing is promoted into the canonical
-- project tables. The intake row pins one digest over its ordered attachment digests, so a later
-- read cannot substitute a different file.
create table gc_gmail_live_intake_attachments (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  binding_id uuid not null,
  intake_id uuid not null,
  position int not null check (position between 1 and 5),
  filename text not null check (length(btrim(filename)) between 1 and 200),
  mime_type text not null check (length(mime_type) between 3 and 120),
  size_bytes int not null check (size_bytes between 1 and 2097152),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  read_state text not null check (read_state in ('text_read', 'unsupported_type', 'unreadable')),
  text_sha256 text check (text_sha256 is null or text_sha256 ~ '^[a-f0-9]{64}$'),
  extracted_text text check (extracted_text is null or length(extracted_text) between 1 and 32768),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  unique (intake_id, position),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade,
  foreign key (org_id, binding_id, intake_id) references gc_gmail_live_intakes (org_id, binding_id, id) on delete cascade,
  check ((read_state = 'text_read') = (extracted_text is not null)),
  check ((read_state = 'text_read') = (text_sha256 is not null)),
  check (expires_at > created_at),
  check (expires_at <= created_at + interval '168 hours')
);

alter table gc_gmail_live_intakes
  add column attachment_count int not null default 0 check (attachment_count between 0 and 5),
  add column attachments_sha256 text check (attachments_sha256 is null or attachments_sha256 ~ '^[a-f0-9]{64}$'),
  add constraint gc_gmail_live_intakes_attachments_pinned
    check ((attachment_count = 0) = (attachments_sha256 is null));

create function pier_gc_gmail_live_intake_attachment_guard() returns trigger language plpgsql as $$
begin
  raise exception 'Live intake attachment evidence is immutable' using errcode = 'P0001';
end;
$$;

create trigger gc_gmail_live_intake_attachment_guard before update on gc_gmail_live_intake_attachments
  for each row execute function pier_gc_gmail_live_intake_attachment_guard();
