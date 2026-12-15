alter table sourcing_run_exceptions drop constraint sourcing_run_exceptions_kind_check;
alter table sourcing_run_exceptions add constraint sourcing_run_exceptions_kind_check check (kind in (
  'incomplete_line', 'unclassified_line', 'ambiguous_category', 'no_eligible_supplier', 'thin_coverage',
  'look_alike_lines', 'planning_failed', 'outbound_bounced', 'outbound_failed', 'outbound_uncertain',
  'inbound_quarantined', 'rfq_overdue', 'quote_extraction_needs_review', 'inbound_processing_failed'));

create table inbound_delivery_failures (
  id uuid not null default gen_random_uuid() unique,
  org_id uuid not null,
  mailbox_id uuid not null,
  provider_message_id text not null check (length(provider_message_id) between 1 and 500),
  attempts integer not null check (attempts > 0),
  last_error text not null check (length(last_error) between 1 and 1000),
  first_failed_at timestamptz not null default now(),
  last_failed_at timestamptz not null default now(),
  exception_recorded_at timestamptz,
  exception_id bigint unique references sourcing_run_exceptions (id),
  correlated_run_id uuid,
  correlated_rfq_id uuid,
  primary key (org_id, mailbox_id, provider_message_id),
  foreign key (org_id, mailbox_id) references sourcing_mailboxes (org_id, id),
  foreign key (org_id, correlated_run_id) references sourcing_runs (org_id, id),
  foreign key (org_id, correlated_rfq_id) references rfqs (org_id, id),
  check ((correlated_run_id is null) = (correlated_rfq_id is null)),
  check (exception_id is null or exception_recorded_at is not null)
);
