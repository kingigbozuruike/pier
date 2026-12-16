alter table inbound_messages alter column body_artifact_id drop not null;
alter table audit_events alter column actor_user_id drop not null;

alter table quote_revisions
  drop constraint quote_revisions_check6,
  add column delivery_latest_date date,
  add column delivery_commitment_source text,
  add column automatic_parser text,
  add constraint quote_reviewer_check check (
    (status in ('reviewed', 'superseded') and reviewed_at is not null and
      ((reviewed_by is not null) <> (automatic_parser is not null))) or
    (status not in ('reviewed', 'superseded') and reviewed_at is null and reviewed_by is null and automatic_parser is null)
  ),
  add constraint quote_delivery_commitment_check check (
    (delivery_latest_date is null and delivery_commitment_source is null) or
    (delivery_latest_date is not null and delivery_commitment_source is not null and
      length(btrim(delivery_commitment_source)) between 1 and 500)
  );

alter table sourcing_run_exceptions drop constraint sourcing_run_exceptions_kind_check;
alter table sourcing_run_exceptions add constraint sourcing_run_exceptions_kind_check check (kind in (
  'incomplete_line', 'unclassified_line', 'ambiguous_category', 'no_eligible_supplier', 'thin_coverage',
  'look_alike_lines', 'planning_failed', 'outbound_bounced', 'outbound_failed', 'outbound_uncertain',
  'inbound_quarantined', 'rfq_overdue', 'inbound_processing_failed', 'quote_extraction_needs_review'));
alter table sourcing_run_exceptions drop constraint sourcing_exception_scope;
alter table sourcing_run_exceptions add constraint sourcing_exception_scope check (
  (kind in ('inbound_quarantined', 'quote_extraction_needs_review')) = (inbound_message_id is not null)
  and (run_id is not null or kind = 'inbound_quarantined'));
