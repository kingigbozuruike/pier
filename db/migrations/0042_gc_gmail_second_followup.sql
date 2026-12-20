-- One follow-up per inquiry was the draft store's first shape. A procurement run needs to ask a
-- second, narrower question after the first answer (the alternate-mill challenge), so the draft slot
-- is now one *unresolved* follow-up per inquiry. A second draft is allowed only once the first is
-- sent and its outcome known: an unsent draft, an approved draft, an in-flight send and an uncertain
-- outcome all keep the slot shut, so nothing can be stacked behind a message whose delivery is
-- unknown.
alter table gc_gmail_test_followups drop constraint gc_gmail_test_followups_inquiry_id_key;

create unique index gc_gmail_test_followups_open_per_inquiry
  on gc_gmail_test_followups (inquiry_id)
  where status in ('draft', 'approved', 'sending', 'uncertain');
