-- GC project setup from a short form plus the project documents a GC already has: an owner
-- program, schematic narrative, specification sections, a preliminary schedule and package or
-- material lists. The project record is the same `projects` row the project-email intake creates;
-- these columns only add the facts the GC typed on the form. Documents keep their original bytes
-- as private artifacts and one reading per document holds what a model could classify and cite.
alter table projects
  add column location text check (location is null or length(btrim(location)) between 1 and 200),
  add column owner_name text check (owner_name is null or length(btrim(owner_name)) between 1 and 200),
  add column architect_name text check (architect_name is null or length(btrim(architect_name)) between 1 and 200),
  add column project_type text check (project_type is null or project_type in
    ('office', 'residential', 'retail', 'industrial', 'healthcare', 'education', 'mixed_use', 'other')),
  add column design_phase text check (design_phase is null or design_phase in
    ('concept', 'schematic', 'design_development', 'construction_documents'));

-- A project document is an uploaded original, never a derived value. PDFs, workbooks, CSV and
-- plain text or markdown are the formats a GC actually sends; anything else is refused by the
-- upload path instead of being stored as an unreadable blob.
alter table artifacts drop constraint artifacts_kind_check;
alter table artifacts add constraint artifacts_kind_check
  check (kind in ('takeoff_csv', 'quote_evidence', 'inbound_email', 'inbound_attachment', 'project_document'));
alter table artifacts drop constraint artifacts_content_type_check;
alter table artifacts add constraint artifacts_content_type_check
  check (content_type in ('text/csv', 'application/pdf', 'image/png', 'image/jpeg', 'text/plain',
    'text/markdown', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/octet-stream'));

create table gc_project_documents (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  artifact_id uuid not null,
  source text not null check (source in ('upload', 'email')),
  received_at timestamptz not null default now(),
  created_by uuid not null references users (id),
  unique (org_id, id),
  unique (org_id, artifact_id),
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, artifact_id) references artifacts (org_id, id)
);
create index gc_project_documents_project_idx on gc_project_documents (org_id, project_id, received_at desc);
create trigger gc_project_documents_immutable before update or delete on gc_project_documents
  for each row execute function pier_forbid_change();

-- One reading per document. A read holds the model's classification and its cited candidate
-- packages; an unreadable document holds only the reason. The row is immutable, so a later read
-- needs a new document and can never rewrite what an operator already reviewed.
create table gc_document_readings (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  document_id uuid not null,
  state text not null check (state in ('read', 'unreadable')),
  reason text check (reason is null or length(btrim(reason)) between 1 and 300),
  model text check (model is null or length(model) between 1 and 80),
  text_sha256 text check (text_sha256 is null or text_sha256 ~ '^[0-9a-f]{64}$'),
  proposal jsonb check (proposal is null or jsonb_typeof(proposal) = 'object'),
  proposal_sha256 text check (proposal_sha256 is null or proposal_sha256 ~ '^[0-9a-f]{64}$'),
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, document_id),
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, document_id) references gc_project_documents (org_id, id),
  check ((state = 'read') = (proposal is not null)),
  check ((state = 'read') = (proposal_sha256 is not null)),
  check ((state = 'read') = (model is not null)),
  check (state = 'unreadable' or reason is null)
);
create trigger gc_document_readings_immutable before update or delete on gc_document_readings
  for each row execute function pier_forbid_change();
