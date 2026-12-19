-- The live intake now reads a message's attachments with the same document reader the GC project
-- intake uses: one metered `claude-haiku-4-5` reading per attachment, behind that reader's own gate
-- and the shared aggregate ledger, so an owner program, a schematic, a schedule or a directory that
-- arrives by mail proposes cited packages without a hand-written body table. The body-table read is
-- unchanged and still runs first-class; a document reading only adds candidates.
--
-- Each readable attachment keeps its exact bytes as a pre-project artifact, the same way a trade
-- reply does, so the one decision that creates or links a project can attach the originals and the
-- review the operator already saw. A reading is refused whole by the reader's own validation; here
-- it is stored or its reason is, never a partial reading.
alter table gc_gmail_live_intake_attachments
  add column artifact_id uuid,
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
  add constraint gc_gmail_live_intake_attachment_artifact_key unique (org_id, artifact_id),
  add foreign key (org_id, artifact_id) references artifacts (org_id, id);

alter table gc_gmail_live_intakes
  add column readings_sha256 text check (readings_sha256 is null or readings_sha256 ~ '^[0-9a-f]{64}$'),
  add column decision_readings_sha256 text
    check (decision_readings_sha256 is null or decision_readings_sha256 ~ '^[0-9a-f]{64}$');

-- The decision pins the reading digest it was made against, exactly as it pins the proposal, the
-- package table and the attachment digests, so a later read cannot be swapped under an approval.
alter table gc_gmail_live_intakes
  add constraint gc_gmail_live_intakes_decision_readings_pinned
    check (decision is null or decision_readings_sha256 is not distinct from readings_sha256) not valid;

create or replace function pier_gc_gmail_live_intake_guard() returns trigger language plpgsql as $$
begin
  if (to_jsonb(new) - array['decision', 'project_id', 'decision_reason', 'decision_sha256',
                          'decision_packages_sha256', 'decision_attachments_sha256', 'decision_readings_sha256',
                          'decided_by', 'decided_at'])
     is distinct from (to_jsonb(old) - array['decision', 'project_id', 'decision_reason', 'decision_sha256',
                                            'decision_packages_sha256', 'decision_attachments_sha256',
                                            'decision_readings_sha256', 'decided_by', 'decided_at'])
     or old.decision is not null then
    raise exception 'Live intake evidence and its decision are immutable' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
