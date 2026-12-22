-- The pilot screen says so when the mailbox cannot be reached for long enough that a person should know,
-- or at once when the mailbox needs a person (a credential that cannot be opened, a mailbox that is not
-- connected). A busy mailbox and a brief outage are not trouble and say nothing.
--
-- The trouble is part of the one check clock for the binding: when the first failing check was, and whether
-- the last failure was one only a person can fix. A check that succeeds clears both.
alter table gc_live_pilot_mailbox_checks
  add column trouble_since timestamptz,
  add column trouble_needs_person boolean not null default false,
  add constraint gc_live_pilot_mailbox_trouble_check check (trouble_since is not null or not trouble_needs_person);
