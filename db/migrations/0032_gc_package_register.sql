-- Slice C: the project's GC package register. A register row is the stable identity and
-- source label a workspace screen renders; package_code is present only when a source-backed
-- canonical package exists. Rows without a code stay "Not yet interpreted": they carry no
-- forecast, decision or follow-up and are never mapped onto a known package code.
-- code_verified marks a row whose facts are backed by that canonical package code; a
-- labelled stand-in can carry the code for linkage while the screen shows "No package code".
create table gc_package_register (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  label text not null check (length(btrim(label)) between 1 and 200),
  package_code text check (package_code in ('steel', 'metal_deck')),
  code_verified boolean not null default false,
  source_label text not null check (length(btrim(source_label)) between 1 and 200),
  created_by uuid not null references users(id),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, project_id, label),
  unique (org_id, project_id, package_code),
  foreign key (org_id, project_id) references projects (org_id, id)
);

create trigger gc_package_register_immutable before update or delete on gc_package_register
  for each row execute function pier_forbid_change();
