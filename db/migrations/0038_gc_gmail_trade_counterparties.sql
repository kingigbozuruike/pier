-- A counterparty is an approved trade directory contact, not a mail domain: pin the package and the
-- contact the inquiry was drafted for, index exactly what the approved envelope digest already holds,
-- and allow one inquiry per package per contact instead of one per source message.
alter table gc_gmail_test_inquiries
  add column package_code text check (package_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  add column contact_id text check (contact_id ~ '^[a-z][a-z0-9_-]{2,63}$');

alter table gc_gmail_test_inquiries
  add constraint gc_gmail_test_inquiries_package_pinned
    check (package_code is null or package_code = envelope->'package'->>'code'),
  add constraint gc_gmail_test_inquiries_contact_pinned
    check (contact_id is null or contact_id = envelope->'counterparty'->>'id'),
  add constraint gc_gmail_test_inquiries_counterparty_pair
    check ((package_code is null) = (contact_id is null));

alter table gc_gmail_test_inquiries
  drop constraint gc_gmail_test_inquiries_org_id_binding_id_source_message_ke_key;

-- A row drafted before a contact was required has neither key and keeps the old one-per-message rule.
create unique index gc_gmail_test_inquiries_one_per_package_contact
  on gc_gmail_test_inquiries (org_id, binding_id, source_message_key, coalesce(package_code, ''), coalesce(contact_id, ''));
