alter table sourcing_run_exceptions drop constraint sourcing_run_exceptions_kind_check;
alter table sourcing_run_exceptions add constraint sourcing_run_exceptions_kind_check check (kind in (
  'incomplete_line', 'unclassified_line', 'ambiguous_category', 'no_eligible_supplier', 'thin_coverage',
  'look_alike_lines', 'planning_failed', 'outbound_bounced', 'outbound_failed', 'outbound_uncertain',
  'inbound_quarantined', 'rfq_overdue', 'inbound_processing_failed', 'quote_extraction_needs_review',
  'contact_archived'));
