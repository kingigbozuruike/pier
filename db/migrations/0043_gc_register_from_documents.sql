-- The document-read packages are the project's own register, not a separate screen. A project whose
-- documents were read proposes one row per cited package with the source line it came from, the date
-- the document requires it and what it depends on, so the GC workspace reads the same packages the
-- intake page proposes instead of asking for a takeoff. Manual rows keep working and are marked as
-- such; a seeded row never overwrites one.
alter table gc_package_register
  add column source text not null default 'manual' check (source in ('manual', 'documents')),
  add column need_by_date date,
  add column need_by_week int check (need_by_week is null or need_by_week between 1 and 156),
  add column depends_on text check (depends_on is null or depends_on ~ '^[a-z][a-z0-9_]{0,63}$'),
  add column readiness text check (readiness is null or readiness in
    ('not_started', 'schematic', 'design_development', 'ready_for_pricing')),
  add column documents jsonb not null default '[]'::jsonb check (jsonb_typeof(documents) = 'array');

create index gc_package_register_documents_idx
  on gc_package_register (org_id, project_id) where source = 'documents';
