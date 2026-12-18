create table gc_gmail_retention_health (
  singleton boolean primary key default true check (singleton),
  worker_id uuid not null,
  healthy_at timestamptz not null
);
