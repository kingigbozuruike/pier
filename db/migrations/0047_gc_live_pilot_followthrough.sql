-- The Live Pilot prepares an inquiry for every approved firm a package can be taken to. A person may
-- say one of them is not wanted, and that decision has to survive the next check: a deleted draft
-- would simply be prepared again, so a rejection is a stored state the preparation rules can see.
--
-- A rejected row is never sent and carries no approver, so the rule that every non-draft row was
-- approved does not hold for it: the state itself says the message was declined, not sent.
alter table gc_gmail_test_inquiries drop constraint gc_gmail_test_inquiries_status_check;
alter table gc_gmail_test_inquiries add constraint gc_gmail_test_inquiries_status_check
  check (status in ('draft', 'approved', 'sending', 'provider_accepted', 'uncertain', 'rejected'));

alter table gc_gmail_test_inquiries drop constraint gc_gmail_test_inquiries_check4;
alter table gc_gmail_test_inquiries add constraint gc_gmail_test_inquiries_check4
  check (status in ('draft', 'rejected') or approved_at is not null);

-- The forecast, register and audit reads only look at rows a person approved, so a rejected row cannot
-- reach them. The package and contact stay unique, so a firm already declined is not prepared again.
create index gc_gmail_test_inquiries_rejected
  on gc_gmail_test_inquiries (org_id, binding_id, project_id, package_code)
  where status = 'rejected';
