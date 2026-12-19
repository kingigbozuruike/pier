create table gc_followup_participants (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  inquiry_id uuid not null,
  inquiry_sha256 text not null check (inquiry_sha256 ~ '^[a-f0-9]{64}$'),
  recipient jsonb not null check (jsonb_typeof(recipient) = 'object'),
  authorized_by uuid not null,
  authorized_at timestamptz not null default now(),
  unique (org_id, project_id, id),
  unique (org_id, project_id, inquiry_id),
  foreign key (org_id, project_id, inquiry_id) references gc_inquiry_outbox (org_id, project_id, id),
  foreign key (org_id, authorized_by) references memberships (org_id, user_id)
);

create table gc_decision_drafts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  baseline_id uuid not null,
  forecast_revision_id uuid not null,
  prior_draft_id uuid,
  participant_id uuid not null,
  owner_id uuid not null,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  payload_sha256 text not null check (payload_sha256 ~ '^[a-f0-9]{64}$'),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (org_id, baseline_id, id),
  foreign key (org_id, project_id) references projects (org_id, id),
  foreign key (org_id, baseline_id, forecast_revision_id) references gc_forecast_revisions (org_id, baseline_id, id),
  foreign key (org_id, baseline_id, prior_draft_id) references gc_decision_drafts (org_id, baseline_id, id),
  foreign key (org_id, project_id, participant_id) references gc_followup_participants (org_id, project_id, id),
  foreign key (org_id, owner_id) references memberships (org_id, user_id),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);

create unique index gc_decision_draft_root on gc_decision_drafts (org_id, baseline_id) where prior_draft_id is null;
create unique index gc_decision_draft_successor on gc_decision_drafts (org_id, baseline_id, prior_draft_id) where prior_draft_id is not null;

create table gc_decision_approvals (
  org_id uuid not null,
  baseline_id uuid not null,
  draft_id uuid not null,
  payload_sha256 text not null check (payload_sha256 ~ '^[a-f0-9]{64}$'),
  approved_by uuid not null,
  approved_at timestamptz not null default now(),
  primary key (org_id, baseline_id, draft_id),
  foreign key (org_id, baseline_id, draft_id) references gc_decision_drafts (org_id, baseline_id, id),
  foreign key (org_id, approved_by) references memberships (org_id, user_id)
);

create trigger gc_followup_participants_immutable before update or delete on gc_followup_participants
  for each row execute function pier_forbid_change();
create trigger gc_decision_drafts_immutable before update or delete on gc_decision_drafts
  for each row execute function pier_forbid_change();
create trigger gc_decision_approvals_immutable before update or delete on gc_decision_approvals
  for each row execute function pier_forbid_change();
