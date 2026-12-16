alter table inbound_messages drop constraint inbound_messages_check;
alter table inbound_messages add constraint inbound_messages_check check (
    (correlation_status = 'correlated' and quarantine_reason is null and correlated_run_id is not null
      and correlated_rfq_id is not null and correlated_rfq_revision_id is not null
      and correlated_outbound_id is not null and reply_kind is not null)
    or
    (correlation_status = 'quarantined' and quarantine_reason is not null and correlated_run_id is null
      and correlated_rfq_id is null and correlated_rfq_revision_id is null
      and correlated_outbound_id is null and reply_kind is null and rfq_reply_id is null)
);
