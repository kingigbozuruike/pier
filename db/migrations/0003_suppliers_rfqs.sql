-- Buyer-entered supplier contacts, versioned RFQ drafts and sent attestations.
-- There is no send capability: "marked_sent" is the buyer's attestation only.

create table suppliers (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs (id),
  name text not null check (length(btrim(name)) between 1 and 200),
  notes text check (notes is null or length(notes) <= 2000),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);
create unique index suppliers_org_name_key on suppliers (org_id, lower(btrim(name)));

create table supplier_contacts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  supplier_id uuid not null,
  name text not null check (length(btrim(name)) between 1 and 200),
  email text not null check (length(email) between 3 and 320 and position('@' in email) > 1),
  phone text check (phone is null or length(phone) <= 50),
  role_title text check (role_title is null or length(role_title) <= 200),
  archived boolean not null default false,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, supplier_id) references suppliers (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);
create index supplier_contacts_supplier_idx on supplier_contacts (org_id, supplier_id);

-- One RFQ per supplier per package; its reference is stable across revisions.
create table rfqs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  package_id uuid not null,
  supplier_id uuid not null,
  reference text not null check (length(reference) between 6 and 40),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, reference),
  unique (package_id, supplier_id),
  foreign key (org_id, package_id) references packages (org_id, id),
  foreign key (org_id, supplier_id) references suppliers (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);
create index rfqs_supplier_idx on rfqs (org_id, supplier_id);

create table rfq_revisions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  rfq_id uuid not null,
  revision_no integer not null check (revision_no > 0),
  status text not null default 'draft' check (status in ('draft', 'marked_sent', 'superseded')),
  package_revision_id uuid not null,
  contact_id uuid,
  -- Snapshots, frozen once the exact output is generated.
  recipient_name text,
  recipient_email text,
  need_by date,
  delivery_basis text check (delivery_basis in ('delivered_to_site', 'supplier_pickup', 'other')),
  delivery_location text,
  delivery_notes text,
  respond_by date,
  buyer_note text check (buyer_note is null or length(buyer_note) <= 2000),
  output_text text,
  output_sha256 text check (output_sha256 ~ '^[0-9a-f]{64}$'),
  generator_version text,
  lock_version integer not null default 1 check (lock_version > 0),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, id),
  unique (rfq_id, revision_no),
  foreign key (org_id, rfq_id) references rfqs (org_id, id),
  foreign key (org_id, package_revision_id) references package_revisions (org_id, id),
  foreign key (org_id, contact_id) references supplier_contacts (org_id, id),
  foreign key (org_id, created_by) references memberships (org_id, user_id),
  check ((output_text is null) = (output_sha256 is null) and (output_text is null) = (generator_version is null)),
  check (
    status = 'draft' or (
      output_text is not null and recipient_name is not null and recipient_email is not null
      and need_by is not null and delivery_basis is not null
    )
  )
);
create unique index rfq_revisions_one_draft on rfq_revisions (rfq_id) where status = 'draft';
create unique index rfq_revisions_one_sent on rfq_revisions (rfq_id) where status = 'marked_sent';
create index rfq_revisions_package_revision_idx on rfq_revisions (org_id, package_revision_id);

-- After a revision leaves draft only its status may change, and only to superseded.
create function pier_rfq_revision_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.status <> 'draft' then
      raise exception 'sent RFQ revision % cannot be deleted', old.id using errcode = 'P0001';
    end if;
    return old;
  end if;
  if old.status = 'superseded' then
    raise exception 'superseded RFQ revision % is immutable', old.id using errcode = 'P0001';
  end if;
  if old.status = 'marked_sent' then
    if new.status <> 'superseded'
       or (to_jsonb(new) - 'status' - 'updated_at') <> (to_jsonb(old) - 'status' - 'updated_at') then
      raise exception 'sent RFQ revision % is immutable', old.id using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;
create trigger rfq_revisions_guard before update or delete on rfq_revisions
  for each row execute function pier_rfq_revision_guard();

-- Line snapshot: what this vendor was asked for, copied from the reviewed scope.
create table rfq_lines (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  rfq_revision_id uuid not null,
  takeoff_line_id uuid not null,
  position integer not null check (position > 0),
  item_ref text,
  description text not null,
  spec text,
  quantity numeric(18, 6) not null check (quantity > 0),
  unit text not null,
  notes text,
  unique (org_id, id),
  unique (rfq_revision_id, takeoff_line_id),
  unique (rfq_revision_id, position),
  foreign key (org_id, rfq_revision_id) references rfq_revisions (org_id, id),
  foreign key (org_id, takeoff_line_id) references takeoff_lines (org_id, id)
);

create function pier_rfq_line_guard() returns trigger
language plpgsql as $$
declare
  rev_id uuid;
begin
  if tg_op = 'INSERT' then
    rev_id := new.rfq_revision_id;
  else
    rev_id := old.rfq_revision_id;
  end if;
  if exists (select 1 from rfq_revisions r where r.id = rev_id and r.status <> 'draft') then
    raise exception 'lines of a sent RFQ revision are immutable' using errcode = 'P0001';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;
create trigger rfq_lines_guard before insert or update or delete on rfq_lines
  for each row execute function pier_rfq_line_guard();

-- The buyer's statement that they sent this revision outside Pier.
-- One per revision makes repeated attestation idempotent. Not a delivery claim.
create table rfq_sent_attestations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  rfq_revision_id uuid not null unique,
  attested_by uuid not null,
  recipient_name text not null,
  recipient_email text not null,
  stated_sent_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, rfq_revision_id) references rfq_revisions (org_id, id),
  foreign key (org_id, attested_by) references memberships (org_id, user_id)
);
create trigger rfq_sent_attestations_immutable before update or delete on rfq_sent_attestations
  for each row execute function pier_forbid_change();
