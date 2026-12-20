-- The live intake now reads a message's attachments with the same document reader the GC project
-- intake uses: one metered `claude-haiku-4-5` reading per attachment, behind that reader's own gate
-- and the shared aggregate ledger, so an owner program, a schematic, a schedule or a directory that
-- arrives by mail proposes cited packages without a hand-written body table. The body-table read is
-- unchanged and still runs first-class; a document reading only adds candidates.
--
-- A readable attachment's exact bytes are held in this expiring row, never as a durable artifact: a
-- rejected or expired intake leaves no customer file behind. The one decision that creates or links a
-- project is what stores them as that project's document. A reading is refused whole by the reader's
-- own validation; here it is stored or its reason is, never a partial reading.
alter table gc_gmail_live_intake_attachments
  add column bytes bytea,
  add column reading jsonb check (reading is null or jsonb_typeof(reading) = 'object'),
  add column reading_state text check (reading_state is null or reading_state in ('read', 'unreadable')),
  add column reading_reason text check (reading_reason is null or length(btrim(reading_reason)) between 1 and 300),
  add column reading_sha256 text check (reading_sha256 is null or reading_sha256 ~ '^[0-9a-f]{64}$'),
  add constraint gc_gmail_live_intake_attachment_reading_pinned
    check ((reading_state = 'read') = (reading is not null)),
  add constraint gc_gmail_live_intake_attachment_reading_sha_pinned
    check ((reading_state = 'read') = (reading_sha256 is not null)),
  add constraint gc_gmail_live_intake_attachment_reading_reason_pinned
    check ((reading_state = 'unreadable') = (reading_reason is not null)),
  add constraint gc_gmail_live_intake_attachment_bytes_pinned
    check (bytes is null or (read_state = 'text_read' and length(bytes) between 1 and 2097152));

alter table gc_gmail_live_intakes
  add column readings_sha256 text check (readings_sha256 is null or readings_sha256 ~ '^[0-9a-f]{64}$'),
  add column decision_readings_sha256 text
    check (decision_readings_sha256 is null or decision_readings_sha256 ~ '^[0-9a-f]{64}$');

-- The decision pins the reading digest it was made against, exactly as it pins the proposal, the
-- package table and the attachment digests, so a later read cannot be swapped under an approval.
alter table gc_gmail_live_intakes
  add constraint gc_gmail_live_intakes_decision_readings_pinned
    check (decision is null or decision_readings_sha256 is not distinct from readings_sha256) not valid;

-- The decision columns are the only mutable ones. This re-emits the guard as the union of this
-- migration's reading pin and the supersession link main already allows, so neither is lost.
create or replace function pier_gc_gmail_live_intake_guard() returns trigger language plpgsql as $$
begin
  if (to_jsonb(new) - array['decision', 'project_id', 'decision_reason', 'decision_sha256',
                          'decision_packages_sha256', 'decision_attachments_sha256', 'decision_readings_sha256',
                          'decided_by', 'decided_at', 'prior_intake_id'])
     is distinct from (to_jsonb(old) - array['decision', 'project_id', 'decision_reason', 'decision_sha256',
                                            'decision_packages_sha256', 'decision_attachments_sha256',
                                            'decision_readings_sha256', 'decided_by', 'decided_at',
                                            'prior_intake_id']) then
    raise exception 'Live intake evidence is immutable' using errcode = 'P0001';
  end if;
  if old.decision is null then
    return new;
  end if;
  -- Once decided, the one change left is the retention sweep clearing the supersession link after the
  -- earlier intake is purged (`on delete set null`). Without it the sweep fails every cycle and the
  -- whole live workspace refuses to read. The decision, its digests and the reading pin never change.
  if old.prior_intake_id is not null and new.prior_intake_id is null
     and (to_jsonb(new) - 'prior_intake_id') = (to_jsonb(old) - 'prior_intake_id') then
    return new;
  end if;
  raise exception 'Live intake evidence and its decision are immutable' using errcode = 'P0001';
end;
$$;

-- A live intake's accepted attachments are project documents like any other, and the message that
-- replaces an earlier one must stay the record that matters. The lineage lives here, not in the
-- expiring pilot row: a project document keeps the intake that promoted it, and a replacement names
-- the document it replaced, so the register reads the later statement once even after the pilot row
-- is gone. Replaced documents stay listed as history and are never deleted.
alter table gc_project_documents
  add column source_intake_id uuid;

create table gc_project_document_replacements (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  document_id uuid not null,
  replaced_by_document_id uuid not null,
  intake_id uuid not null,
  created_at timestamptz not null default now(),
  unique (org_id, document_id),
  unique (org_id, id),
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, document_id) references gc_project_documents (org_id, id),
  foreign key (org_id, replaced_by_document_id) references gc_project_documents (org_id, id)
);
create index gc_project_document_replacements_project_idx
  on gc_project_document_replacements (org_id, project_id);
create trigger gc_project_document_replacements_immutable before update or delete
  on gc_project_document_replacements for each row execute function pier_forbid_change();
