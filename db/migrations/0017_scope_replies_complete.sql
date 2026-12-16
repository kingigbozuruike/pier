alter table sourcing_run_recommendations drop constraint sourcing_run_recommendations_trigger_kind_check;
alter table sourcing_run_recommendations add constraint sourcing_run_recommendations_trigger_kind_check
  check (trigger_kind in ('sufficient_evidence', 'response_deadline', 'late_quote', 'supplier_withdrawal', 'offer_expired', 'scope_replies_complete'));
