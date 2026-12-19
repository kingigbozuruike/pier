-- Slice: light public-source research. One metered run takes Pier's own project context and 1-3
-- operator questions, researches them, and stores cited findings as *unverified* notes. A note is
-- never a fact, never a forecast input and never a decision; a human accepts or dismisses it. Rows
-- expire 168 hours after they are written, like the rest of the pilot evidence.
create table gc_research_notes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  package_code text check (package_code is null or package_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  question text not null check (length(btrim(question)) between 8 and 240),
  finding text not null check (length(btrim(finding)) between 8 and 240),
  state text not null default 'unverified' check (state = 'unverified'),
  citations jsonb not null check (jsonb_typeof(citations) = 'array' and jsonb_array_length(citations) between 1 and 3),
  gaps jsonb not null default '[]'::jsonb check (jsonb_typeof(gaps) = 'array'),
  mode text not null check (mode in ('tool', 'pasted_sources')),
  prompt_sha256 text not null check (prompt_sha256 ~ '^[a-f0-9]{64}$'),
  model text not null check (length(model) between 3 and 80),
  usage_micros bigint not null check (usage_micros >= 0),
  search_requests int not null default 0 check (search_requests between 0 and 3),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  reviewed_by uuid,
  reviewed_at timestamptz,
  reviewed_state text check (reviewed_state in ('accepted', 'dismissed')),
  expires_at timestamptz not null,
  foreign key (org_id) references orgs (id) on delete cascade,
  foreign key (project_id, org_id) references projects (id, org_id) on delete cascade,
  check (expires_at > created_at),
  check (expires_at <= created_at + interval '168 hours'),
  check ((reviewed_state is null) = (reviewed_at is null)),
  check ((reviewed_state is null) = (reviewed_by is null))
);

create index gc_research_notes_project on gc_research_notes (org_id, project_id, created_at desc);

create function pier_gc_research_note_guard() returns trigger language plpgsql as $$
begin
  if (to_jsonb(new) - array['reviewed_by', 'reviewed_at', 'reviewed_state'])
     is distinct from (to_jsonb(old) - array['reviewed_by', 'reviewed_at', 'reviewed_state']) then
    raise exception 'Research note evidence and its sources are immutable' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger gc_research_note_guard before update on gc_research_notes
  for each row execute function pier_gc_research_note_guard();
