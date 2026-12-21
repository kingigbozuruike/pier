-- The project inbox. Until now the operator had to name the Gmail message it wanted to review, so the
-- demo path started outside Pier. One supervised metadata poll now records the messages the mailbox
-- itself admitted, and the row below is what the workspace lists: the sender, subject, arrival time and
-- declared attachment parts, kept under the same lease as the pilot store and expiring on its own.
--
-- This is a pointer, not evidence: the body, the attachment bytes and their digests stay in the
-- expiring pilot store and are read only when the operator reviews a message. The provider id is kept
-- for that read and is never rendered.
create table gc_gmail_live_inbox_items (
  org_id uuid not null,
  binding_id uuid not null,
  -- sha256 of the provider id: the handle the page carries, so no message id is shown or typed.
  message_key text not null check (message_key ~ '^[0-9a-f]{64}$'),
  provider_message_id text not null check (provider_message_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  thread_id text not null check (thread_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  kind text not null check (kind in ('project_message', 'inquiry_reply')),
  -- candidate/ambiguous are the admission tiers; known is a reply on an inquiry Pier already sent.
  disposition text not null check (disposition in ('candidate', 'ambiguous', 'known')),
  reason text not null check (length(btrim(reason)) between 1 and 64),
  sender text not null check (length(sender) between 1 and 320),
  subject text not null check (length(subject) between 0 and 512),
  received_at timestamptz,
  -- Name, type and declared size of each attachment part; never a byte of it.
  attachments jsonb not null default '[]'::jsonb check (jsonb_typeof(attachments) = 'array'),
  attachment_declared int not null default 0 check (attachment_declared between 0 and 20),
  -- False when the check could not list the parts: the card then says so rather than implying none.
  parts_listed boolean not null default false,
  -- The inquiry a known reply answers, resolved by thread when the page was admitted.
  inquiry_id uuid,
  detected_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (org_id, binding_id, message_key),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade
);
create index gc_gmail_live_inbox_items_expiry_idx on gc_gmail_live_inbox_items (expires_at);
create index gc_gmail_live_inbox_items_inquiry_idx on gc_gmail_live_inbox_items (org_id, inquiry_id)
  where inquiry_id is not null;

-- One row per project and mailbox: the page shows when the mailbox was last checked, and a reload
-- cannot turn into a provider request storm. The poll itself is serialised by the pilot's advisory lock.
create table gc_gmail_live_inbox_checks (
  org_id uuid not null,
  binding_id uuid not null,
  project_id uuid not null,
  checked_at timestamptz not null default now(),
  primary key (org_id, binding_id, project_id),
  foreign key (org_id, binding_id) references gc_gmail_readonly_accounts (org_id, binding_id) on delete cascade,
  foreign key (org_id, project_id) references projects (org_id, id) on delete cascade
);
