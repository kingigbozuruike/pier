-- A project message is the one thing Pier has not decided yet, and the screen's whole job is to keep
-- it in front of a person until they decide. The row that reaches it therefore lives as long as the
-- retained copy it points at — 168 hours — instead of the 24 hours a reply notification needed.
--
-- Rows already written under the shorter window are extended here, so a message detected before this
-- migration is still approvable after it: the copy it reads is retained, and the row that named it no
-- longer expires first. Retention itself is unchanged; only how long the pointer lives, and no row is
-- extended past the retained copy it reads.
update gc_gmail_live_inbox_items
   set expires_at = detected_at + interval '168 hours'
 where kind = 'project_message'
   and expires_at < detected_at + interval '168 hours';
