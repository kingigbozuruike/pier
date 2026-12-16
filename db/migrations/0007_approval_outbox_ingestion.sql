alter table artifacts drop constraint artifacts_kind_check;
alter table artifacts add constraint artifacts_kind_check
  check (kind in ('takeoff_csv', 'quote_evidence', 'inbound_email', 'inbound_attachment'));
alter table artifacts alter column project_id drop not null;
alter table artifacts add constraint artifacts_project_scope
  check (project_id is not null or kind in ('inbound_email', 'inbound_attachment'));
alter table artifacts drop constraint artifacts_content_type_check;
alter table artifacts add constraint artifacts_content_type_check
  check (content_type in ('text/csv', 'application/pdf', 'image/png', 'image/jpeg', 'text/plain', 'application/octet-stream'));
alter table artifacts drop constraint artifacts_byte_size_check;
alter table artifacts add constraint artifacts_byte_size_check
  check (byte_size <= 10485760 and (byte_size > 0 or (byte_size = 0 and kind in ('inbound_email', 'inbound_attachment'))));

alter table workflow_jobs drop constraint workflow_jobs_kind_check;
alter table workflow_jobs add constraint workflow_jobs_kind_check check (kind in ('plan_sourcing_run', 'dispatch_outbox'));

alter table sourcing_run_exceptions drop constraint sourcing_run_exceptions_kind_check;
alter table sourcing_run_exceptions add constraint sourcing_run_exceptions_kind_check check (kind in (
  'incomplete_line', 'unclassified_line', 'ambiguous_category', 'no_eligible_supplier', 'thin_coverage',
  'look_alike_lines', 'planning_failed', 'outbound_bounced', 'outbound_failed', 'outbound_uncertain',
  'inbound_quarantined', 'rfq_overdue'));

create table sourcing_mailboxes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  provider text not null check (provider in ('synthetic', 'live_gated')),
  address text not null check (address = lower(address) and address ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
  display_name text not null check (length(btrim(display_name)) between 1 and 200),
  enabled boolean not null default false,
  live_send_enabled boolean not null default false check (not live_send_enabled or provider = 'live_gated'),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, address),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);

create table sourcing_batch_approvals (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  run_id uuid not null,
  batch_version integer not null check (batch_version > 0),
  batch_sha256 text not null check (batch_sha256 ~ '^[0-9a-f]{64}$'),
  mailbox_id uuid not null,
  mailbox_snapshot jsonb not null check (jsonb_typeof(mailbox_snapshot) = 'object'),
  status text not null default 'draft' check (status in ('draft', 'approved', 'invalidated')),
  approved_by uuid,
  approved_at timestamptz,
  invalidated_reason text,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, run_id, id, mailbox_id),
  unique (run_id, batch_version),
  foreign key (org_id, mailbox_id) references sourcing_mailboxes (org_id, id),
  foreign key (org_id, run_id) references sourcing_runs (org_id, id),
  foreign key (org_id, approved_by) references memberships (org_id, user_id),
  foreign key (org_id, created_by) references memberships (org_id, user_id),
  check ((status = 'approved') = (approved_by is not null and approved_at is not null)),
  check ((approved_by is null) = (approved_at is null)),
  check ((status = 'invalidated') = (invalidated_reason is not null))
);
create unique index sourcing_batch_current_idx on sourcing_batch_approvals (run_id) where status <> 'invalidated';

create function pier_sourcing_batch_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or old.status <> 'draft' or new.status = 'draft'
     or (to_jsonb(new) - array['status', 'approved_by', 'approved_at', 'invalidated_reason', 'updated_at'])
        <> (to_jsonb(old) - array['status', 'approved_by', 'approved_at', 'invalidated_reason', 'updated_at']) then
    raise exception 'batch approval is immutable' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger sourcing_batch_approvals_guard before update or delete on sourcing_batch_approvals
  for each row execute function pier_sourcing_batch_guard();

create table sourcing_batch_items (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  approval_id uuid not null,
  supplier_id uuid not null,
  contact_id uuid not null,
  contact_name text not null,
  contact_email text not null,
  rfq_id uuid not null,
  rfq_revision_id uuid not null,
  rfq_reference text not null,
  lot_ids uuid[] not null check (cardinality(lot_ids) > 0),
  takeoff_line_ids uuid[] not null check (cardinality(takeoff_line_ids) > 0),
  subject text not null check (length(subject) > 0 and subject !~ '[\r\n]'),
  body_text text not null check (length(body_text) > 0),
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  unique (org_id, id),
  unique (approval_id, supplier_id),
  unique (org_id, approval_id, id, rfq_id, rfq_revision_id, supplier_id),
  foreign key (org_id, approval_id) references sourcing_batch_approvals (org_id, id),
  foreign key (org_id, supplier_id) references suppliers (org_id, id),
  foreign key (org_id, contact_id) references supplier_contacts (org_id, id),
  foreign key (org_id, rfq_id) references rfqs (org_id, id),
  foreign key (org_id, rfq_revision_id) references rfq_revisions (org_id, id)
);
create trigger sourcing_batch_items_immutable before update or delete on sourcing_batch_items
  for each row execute function pier_forbid_change();

create function pier_sourcing_batch_item_insert() returns trigger language plpgsql as $$
begin
  perform 1 from sourcing_batch_approvals
   where org_id = new.org_id and id = new.approval_id and status = 'draft' for share;
  if not found then
    raise exception 'batch approval is not a draft' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger sourcing_batch_items_draft_only before insert on sourcing_batch_items
  for each row execute function pier_sourcing_batch_item_insert();

create table outbound_messages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  run_id uuid not null,
  approval_id uuid not null,
  batch_item_id uuid not null unique,
  mailbox_id uuid not null,
  rfq_id uuid not null,
  rfq_revision_id uuid not null,
  supplier_id uuid not null,
  idempotency_key text not null check (length(idempotency_key) between 1 and 200),
  recipient_name text not null,
  recipient_email text not null,
  subject text not null,
  body_text text not null,
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  rfq_reference text not null,
  status text not null default 'queued' check (status in (
    'queued', 'sending', 'provider_accepted', 'uncertain', 'bounced', 'failed', 'replied')),
  provider text not null check (provider in ('synthetic', 'live_gated')),
  provider_message_id text,
  provider_thread_id text,
  provider_receipt jsonb,
  attempts integer not null default 0 check (attempts >= 0),
  last_error text check (length(last_error) <= 1000),
  accepted_at timestamptz,
  failed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, idempotency_key),
  unique (org_id, rfq_revision_id),
  unique (org_id, mailbox_id, provider_message_id),
  foreign key (org_id, run_id, approval_id, mailbox_id)
    references sourcing_batch_approvals (org_id, run_id, id, mailbox_id),
  foreign key (org_id, approval_id, batch_item_id, rfq_id, rfq_revision_id, supplier_id)
    references sourcing_batch_items (org_id, approval_id, id, rfq_id, rfq_revision_id, supplier_id),
  check (status not in ('provider_accepted', 'replied') or accepted_at is not null)
);
create index outbound_run_idx on outbound_messages (org_id, run_id, status, id);
create index outbound_thread_idx on outbound_messages (org_id, mailbox_id, provider_thread_id);
create index outbound_reference_idx on outbound_messages (org_id, mailbox_id, lower(rfq_reference));

create function pier_outbound_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'outbound messages are never deleted' using errcode = 'P0001';
  end if;
  if (to_jsonb(new) - array['status', 'provider_message_id', 'provider_thread_id', 'provider_receipt',
      'attempts', 'last_error', 'accepted_at', 'failed_at', 'updated_at'])
     <> (to_jsonb(old) - array['status', 'provider_message_id', 'provider_thread_id', 'provider_receipt',
      'attempts', 'last_error', 'accepted_at', 'failed_at', 'updated_at'])
     or not (
       (old.status = 'queued' and new.status in ('sending', 'failed'))
       or (old.status = 'sending' and new.status in ('provider_accepted', 'uncertain', 'bounced', 'failed'))
       or (old.status in ('provider_accepted', 'replied', 'bounced') and new.status in ('replied', 'bounced'))
     ) then
    raise exception 'invalid outbound message change' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger outbound_messages_guard before update or delete on outbound_messages
  for each row execute function pier_outbound_guard();

create table outbound_message_events (
  id bigint generated always as identity primary key,
  org_id uuid not null,
  outbound_message_id uuid not null,
  from_status text,
  to_status text not null,
  occurred_at timestamptz not null default now(),
  foreign key (org_id, outbound_message_id) references outbound_messages (org_id, id)
);
create index outbound_events_message_idx on outbound_message_events (org_id, outbound_message_id, id);
create trigger outbound_message_events_immutable before update or delete on outbound_message_events
  for each row execute function pier_forbid_change();

create function pier_outbound_event() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' or old.status <> new.status then
    insert into outbound_message_events (org_id, outbound_message_id, from_status, to_status)
    values (new.org_id, new.id, case when tg_op = 'UPDATE' then old.status end, new.status);
  end if;
  return new;
end;
$$;
create trigger outbound_messages_log after insert or update on outbound_messages
  for each row execute function pier_outbound_event();

create table inbound_messages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  mailbox_id uuid not null,
  provider_message_id text not null check (length(provider_message_id) between 1 and 500),
  provider_thread_id text,
  in_reply_to text,
  sender_email text not null,
  sender_name text,
  recipient_email text not null,
  subject text not null,
  body_text text not null,
  body_artifact_id uuid not null,
  raw_headers jsonb not null check (jsonb_typeof(raw_headers) = 'object'),
  raw_payload_sha256 text not null check (raw_payload_sha256 ~ '^[0-9a-f]{64}$'),
  received_at timestamptz not null,
  correlation_status text not null check (correlation_status in ('correlated', 'quarantined')),
  quarantine_reason text,
  correlated_run_id uuid,
  correlated_rfq_id uuid,
  correlated_rfq_revision_id uuid,
  correlated_outbound_id uuid,
  reply_kind text check (reply_kind in ('quote_received', 'no_bid', 'needs_review', 'bounce')),
  rfq_reply_id uuid,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, mailbox_id, provider_message_id),
  foreign key (org_id, mailbox_id) references sourcing_mailboxes (org_id, id),
  foreign key (org_id, body_artifact_id) references artifacts (org_id, id),
  foreign key (org_id, correlated_run_id) references sourcing_runs (org_id, id),
  foreign key (org_id, correlated_rfq_id) references rfqs (org_id, id),
  foreign key (org_id, correlated_rfq_revision_id) references rfq_revisions (org_id, id),
  foreign key (org_id, correlated_outbound_id) references outbound_messages (org_id, id),
  foreign key (org_id, rfq_reply_id) references rfq_replies (org_id, id),
  check (
    (correlation_status = 'correlated' and quarantine_reason is null and correlated_run_id is not null
      and correlated_rfq_id is not null and correlated_rfq_revision_id is not null
      and correlated_outbound_id is not null and reply_kind is not null and rfq_reply_id is not null)
    or
    (correlation_status = 'quarantined' and quarantine_reason is not null and correlated_run_id is null
      and correlated_rfq_id is null and correlated_rfq_revision_id is null
      and correlated_outbound_id is null and reply_kind is null and rfq_reply_id is null)
  )
);
create trigger inbound_messages_immutable before update or delete on inbound_messages
  for each row execute function pier_forbid_change();

alter table sourcing_run_exceptions alter column run_id drop not null;
alter table sourcing_run_exceptions add column inbound_message_id uuid;
alter table sourcing_run_exceptions add foreign key (org_id, inbound_message_id) references inbound_messages (org_id, id);
alter table sourcing_run_exceptions add constraint sourcing_exception_scope check (
  (kind = 'inbound_quarantined') = (inbound_message_id is not null) and (run_id is not null or inbound_message_id is not null));

create table inbound_attachments (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  inbound_message_id uuid not null,
  artifact_id uuid not null,
  filename text not null,
  content_type text not null,
  byte_size bigint not null check (byte_size >= 0),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  foreign key (org_id, inbound_message_id) references inbound_messages (org_id, id),
  foreign key (org_id, artifact_id) references artifacts (org_id, id)
);
create index inbound_attachments_message_idx on inbound_attachments (org_id, inbound_message_id);
create trigger inbound_attachments_immutable before update or delete on inbound_attachments
  for each row execute function pier_forbid_change();

create table sourcing_rfq_tracking (
  org_id uuid not null,
  run_id uuid not null,
  rfq_id uuid not null,
  status text not null check (status in (
    'awaiting_reply', 'no_bid', 'quote_received', 'needs_review', 'overdue', 'bounced', 'failed', 'uncertain')),
  latest_inbound_id uuid,
  latest_reply_id uuid,
  reply_count integer not null default 0 check (reply_count >= 0),
  updated_at timestamptz not null default now(),
  primary key (run_id, rfq_id),
  foreign key (org_id, run_id) references sourcing_runs (org_id, id),
  foreign key (org_id, rfq_id) references rfqs (org_id, id),
  foreign key (org_id, latest_inbound_id) references inbound_messages (org_id, id),
  foreign key (org_id, latest_reply_id) references rfq_replies (org_id, id)
);
