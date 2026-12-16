-- Internal contractor choices/requests never alter Pier's immutable recommendations.
create unique index sourcing_recommendations_review_ref on sourcing_run_recommendations (org_id, run_id, id);
create table sourcing_run_reviews (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  run_id uuid not null,
  recommendation_id uuid not null,
  review_no integer not null check (review_no > 0),
  kind text not null check (kind in ('package_override', 'revision_request')),
  actor_user_id uuid not null,
  reason text not null check (length(btrim(reason)) between 1 and 2000),
  request_id uuid not null,
  request_sha256 text not null check (request_sha256 ~ '^[0-9a-f]{64}$'),
  selected_rfq_ids uuid[] not null default '{}',
  input jsonb,
  plan jsonb,
  active_ms integer check (active_ms between 0 and 86400000),
  occurred_at timestamptz not null default now(),
  foreign key (org_id, run_id, recommendation_id) references sourcing_run_recommendations (org_id, run_id, id),
  foreign key (org_id, actor_user_id) references memberships (org_id, user_id),
  unique (org_id, run_id, review_no),
  unique (org_id, run_id, request_id),
  check ((kind = 'package_override' and cardinality(selected_rfq_ids) > 0 and input is not null and plan is not null)
      or (kind = 'revision_request' and cardinality(selected_rfq_ids) = 0 and input is null and plan is null))
);
create trigger sourcing_run_reviews_immutable before update or delete on sourcing_run_reviews
  for each row execute function pier_forbid_change();

-- Finishing a review is pinned to the recommendation version the buyer was shown.
alter table sourcing_human_touchpoints add column recommendation_id uuid;
alter table sourcing_human_touchpoints add foreign key (org_id, run_id, recommendation_id)
  references sourcing_run_recommendations (org_id, run_id, id);
alter table sourcing_human_touchpoints add check ((kind = 'recommendation_review') = (recommendation_id is not null));
