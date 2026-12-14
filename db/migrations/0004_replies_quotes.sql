-- Manually recorded replies and versioned quotes with source evidence.

-- A reply is an event against a sent RFQ revision. An RFQ with no reply rows
-- is "awaiting"; otherwise its status is that of the latest reply.
create table rfq_replies (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  rfq_id uuid not null,
  rfq_revision_id uuid not null,
  status text not null check (status in ('declined', 'no_bid', 'received')),
  stated_replied_at timestamptz not null,
  note text check (note is null or length(note) <= 2000),
  recorded_by uuid not null,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, rfq_id) references rfqs (org_id, id),
  foreign key (org_id, rfq_revision_id) references rfq_revisions (org_id, id),
  foreign key (org_id, recorded_by) references memberships (org_id, user_id)
);
create index rfq_replies_rfq_idx on rfq_replies (org_id, rfq_id, created_at desc);
create trigger rfq_replies_immutable before update or delete on rfq_replies
  for each row execute function pier_forbid_change();

create table quote_revisions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  rfq_id uuid not null,
  rfq_revision_id uuid not null,
  reply_id uuid not null,
  revision_no integer not null check (revision_no > 0),
  status text not null default 'captured'
    check (status in ('captured', 'needs_review', 'reviewed', 'superseded')),
  -- Exactly one reviewed revision per RFQ feeds comparison.
  is_active boolean not null default false,
  supplier_quote_ref text check (supplier_quote_ref is null or length(supplier_quote_ref) <= 200),
  quote_date date,
  valid_until date,
  currency text check (currency ~ '^[A-Z]{3}$'),
  tax_basis text not null default 'unknown' check (tax_basis in ('exclusive', 'inclusive', 'unknown')),
  payment_terms text check (payment_terms is null or length(payment_terms) <= 500),
  delivery_terms text check (delivery_terms is null or length(delivery_terms) <= 500),
  -- Quote-level adjustments: unknown is not zero.
  freight_status text not null default 'unknown' check (freight_status in ('unknown', 'not_applicable', 'known')),
  freight_amount numeric(18, 6) check (freight_amount >= 0),
  tax_status text not null default 'unknown' check (tax_status in ('unknown', 'not_applicable', 'known')),
  tax_amount numeric(18, 6) check (tax_amount >= 0),
  fees_status text not null default 'unknown' check (fees_status in ('unknown', 'not_applicable', 'known')),
  fees_amount numeric(18, 6) check (fees_amount >= 0),
  discount_status text not null default 'unknown' check (discount_status in ('unknown', 'not_applicable', 'known')),
  discount_amount numeric(18, 6) check (discount_amount >= 0),
  quoted_total numeric(18, 6) check (quoted_total >= 0),
  lead_time_days integer check (lead_time_days >= 0),
  lead_time_trigger text not null default 'unknown'
    check (lead_time_trigger in ('after_order', 'after_approved_submittals', 'after_payment', 'other', 'unknown')),
  lead_time_source text check (lead_time_source is null or length(lead_time_source) <= 500),
  remarks text check (remarks is null or length(remarks) <= 2000),
  -- Provenance: an attached original, a pasted excerpt, or a named human entry.
  source_kind text not null check (source_kind in ('artifact', 'pasted_excerpt', 'human_entry')),
  artifact_id uuid,
  pasted_excerpt text check (pasted_excerpt is null or length(pasted_excerpt) <= 20000),
  source_ref text check (source_ref is null or length(source_ref) <= 200),
  lock_version integer not null default 1 check (lock_version > 0),
  entered_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  reviewed_by uuid,
  reviewed_at timestamptz,
  unique (org_id, id),
  unique (rfq_id, revision_no),
  foreign key (org_id, rfq_id) references rfqs (org_id, id),
  foreign key (org_id, rfq_revision_id) references rfq_revisions (org_id, id),
  foreign key (org_id, reply_id) references rfq_replies (org_id, id),
  foreign key (org_id, artifact_id) references artifacts (org_id, id),
  foreign key (org_id, entered_by) references memberships (org_id, user_id),
  foreign key (org_id, reviewed_by) references memberships (org_id, user_id),
  check ((freight_status = 'known') = (freight_amount is not null)),
  check ((tax_status = 'known') = (tax_amount is not null)),
  check ((fees_status = 'known') = (fees_amount is not null)),
  check ((discount_status = 'known') = (discount_amount is not null)),
  check ((source_kind = 'artifact') = (artifact_id is not null)),
  check (source_kind <> 'pasted_excerpt' or pasted_excerpt is not null),
  check ((status in ('reviewed', 'superseded')) = (reviewed_by is not null and reviewed_at is not null)),
  check (not is_active or status = 'reviewed')
);
create unique index quote_revisions_one_active on quote_revisions (rfq_id) where is_active;
create index quote_revisions_rfq_idx on quote_revisions (org_id, rfq_id, revision_no desc);

-- Once reviewed, a quote revision's content is frozen. It can only be
-- deactivated and marked superseded when a replacement is reviewed.
create function pier_quote_revision_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'quote revisions are never deleted' using errcode = 'P0001';
  end if;
  if old.status = 'superseded' then
    raise exception 'superseded quote revision % is immutable', old.id using errcode = 'P0001';
  end if;
  if old.status = 'reviewed' then
    if new.status <> 'superseded' or new.is_active
       or (to_jsonb(new) - 'status' - 'is_active' - 'updated_at')
          <> (to_jsonb(old) - 'status' - 'is_active' - 'updated_at') then
      raise exception 'reviewed quote revision % is immutable', old.id using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;
create trigger quote_revisions_guard before update or delete on quote_revisions
  for each row execute function pier_quote_revision_guard();

create table quote_lines (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  quote_revision_id uuid not null,
  position integer not null check (position > 0),
  supplier_item_ref text check (supplier_item_ref is null or length(supplier_item_ref) <= 200),
  description text not null check (length(btrim(description)) between 1 and 1000),
  -- Quoted values exactly as the supplier stated them.
  quantity numeric(18, 6) not null check (quantity > 0),
  unit text not null check (length(btrim(unit)) between 1 and 50),
  unit_price numeric(18, 6) not null check (unit_price >= 0),
  quoted_line_total numeric(18, 6) check (quoted_line_total >= 0),
  is_alternate boolean not null default false,
  alternate_note text check (alternate_note is null or length(alternate_note) <= 1000),
  source_ref text check (source_ref is null or length(source_ref) <= 200),
  unique (org_id, id),
  unique (quote_revision_id, position),
  foreign key (org_id, quote_revision_id) references quote_revisions (org_id, id)
);

-- How a quoted line maps back to a requested line. Unmatched and ambiguous
-- lines stay recorded and visible but never enter comparable totals.
create table quote_line_matches (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  quote_line_id uuid not null unique,
  rfq_line_id uuid,
  status text not null check (status in ('matched', 'unmatched', 'ambiguous')),
  -- Requested units per one quoted unit (e.g. 10 when quoted per case of 10
  -- and requested each). Null means the units are the same.
  conversion_factor numeric(18, 6) check (conversion_factor > 0),
  conversion_evidence text check (conversion_evidence is null or length(conversion_evidence) <= 500),
  substitution text not null default 'none'
    check (substitution in ('none', 'pending', 'approved', 'rejected')),
  -- Technical review of substitutions happens outside Pier; record who decided.
  substitution_decided_by text check (substitution_decided_by is null or length(substitution_decided_by) <= 200),
  substitution_note text check (substitution_note is null or length(substitution_note) <= 1000),
  matched_by uuid not null,
  matched_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, quote_line_id) references quote_lines (org_id, id),
  foreign key (org_id, rfq_line_id) references rfq_lines (org_id, id),
  foreign key (org_id, matched_by) references memberships (org_id, user_id),
  check ((status = 'matched') = (rfq_line_id is not null) or status = 'ambiguous'),
  check (conversion_factor is null or conversion_evidence is not null),
  check (substitution not in ('approved', 'rejected') or substitution_decided_by is not null)
);
create index quote_line_matches_rfq_line_idx on quote_line_matches (org_id, rfq_line_id);

create function pier_quote_child_guard() returns trigger
language plpgsql as $$
declare
  rev_id uuid;
  line_id uuid;
begin
  if tg_table_name = 'quote_lines' then
    if tg_op = 'INSERT' then rev_id := new.quote_revision_id; else rev_id := old.quote_revision_id; end if;
  else
    if tg_op = 'INSERT' then line_id := new.quote_line_id; else line_id := old.quote_line_id; end if;
    select l.quote_revision_id into rev_id from quote_lines l where l.id = line_id;
  end if;
  if exists (select 1 from quote_revisions r where r.id = rev_id and r.status in ('reviewed', 'superseded')) then
    raise exception 'lines of a reviewed quote revision are immutable' using errcode = 'P0001';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;
create trigger quote_lines_guard before insert or update or delete on quote_lines
  for each row execute function pier_quote_child_guard();
create trigger quote_line_matches_guard before insert or update or delete on quote_line_matches
  for each row execute function pier_quote_child_guard();
