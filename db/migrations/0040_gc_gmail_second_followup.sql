-- One follow-up per inquiry was the draft store's first shape. A procurement run needs to ask a
-- second, narrower question after the first answer (the alternate-mill challenge), so the draft slot
-- is now one *open* follow-up per inquiry: a second draft is allowed once the first is sent, and two
-- unsent drafts can never exist at the same time.
alter table gc_gmail_test_followups drop constraint gc_gmail_test_followups_inquiry_id_key;

create unique index gc_gmail_test_followups_open_per_inquiry
  on gc_gmail_test_followups (inquiry_id)
  where status in ('draft', 'approved', 'sending');
