-- Synthetic organizations and buyers for local development and tests only.
-- All names and addresses are invented; .example domains never resolve.
-- Idempotent: safe to run more than once.

insert into orgs (id, name) values
  ('00000000-0000-4000-a000-000000000001', 'Northbank Builders (synthetic)'),
  ('00000000-0000-4000-a000-000000000002', 'Southgate Construction (synthetic)')
on conflict (id) do nothing;

insert into users (id, email, display_name, is_synthetic) values
  ('00000000-0000-4000-b000-000000000001', 'avery@northbank.example', 'Avery Chen', true),
  ('00000000-0000-4000-b000-000000000002', 'jordan@northbank.example', 'Jordan Reyes', true),
  ('00000000-0000-4000-b000-000000000003', 'sam@southgate.example', 'Sam Okafor', true)
on conflict (id) do nothing;

insert into memberships (org_id, user_id, role) values
  ('00000000-0000-4000-a000-000000000001', '00000000-0000-4000-b000-000000000001', 'admin'),
  ('00000000-0000-4000-a000-000000000001', '00000000-0000-4000-b000-000000000002', 'buyer'),
  ('00000000-0000-4000-a000-000000000002', '00000000-0000-4000-b000-000000000003', 'admin')
on conflict (org_id, user_id) do nothing;

insert into projects (id, org_id, name, job_reference, created_by) values
  ('00000000-0000-4000-c000-000000000001', '00000000-0000-4000-a000-000000000001',
   'Riverside Medical Office Building', 'NB-2611', '00000000-0000-4000-b000-000000000001'),
  ('00000000-0000-4000-c000-000000000002', '00000000-0000-4000-a000-000000000002',
   'Harbor Street Parking Structure', 'SG-0418', '00000000-0000-4000-b000-000000000003')
on conflict (id) do nothing;

insert into project_members (org_id, project_id, user_id) values
  ('00000000-0000-4000-a000-000000000001', '00000000-0000-4000-c000-000000000001', '00000000-0000-4000-b000-000000000001'),
  ('00000000-0000-4000-a000-000000000002', '00000000-0000-4000-c000-000000000002', '00000000-0000-4000-b000-000000000003')
on conflict (project_id, user_id) do nothing;

-- Invented suppliers and contacts. Supplier contacts belong to the buyer's org.
insert into suppliers (id, org_id, name, created_by) values
  ('00000000-0000-4000-d000-000000000001', '00000000-0000-4000-a000-000000000001', 'Cascade Rebar Supply (synthetic)', '00000000-0000-4000-b000-000000000001'),
  ('00000000-0000-4000-d000-000000000002', '00000000-0000-4000-a000-000000000001', 'Ironline Building Materials (synthetic)', '00000000-0000-4000-b000-000000000001'),
  ('00000000-0000-4000-d000-000000000003', '00000000-0000-4000-a000-000000000001', 'Summit Concrete Accessories (synthetic)', '00000000-0000-4000-b000-000000000001'),
  ('00000000-0000-4000-d000-000000000004', '00000000-0000-4000-a000-000000000002', 'Tidewater Steel (synthetic)', '00000000-0000-4000-b000-000000000003')
on conflict (id) do nothing;

insert into supplier_contacts (id, org_id, supplier_id, name, email, phone, role_title, created_by) values
  ('00000000-0000-4000-e000-000000000001', '00000000-0000-4000-a000-000000000001', '00000000-0000-4000-d000-000000000001',
   'Priya Nair', 'priya.nair@cascade-rebar.example', '555-0101', 'Inside sales', '00000000-0000-4000-b000-000000000001'),
  ('00000000-0000-4000-e000-000000000002', '00000000-0000-4000-a000-000000000001', '00000000-0000-4000-d000-000000000002',
   'Marcus Bell', 'marcus.bell@ironline.example', '555-0102', 'Account manager', '00000000-0000-4000-b000-000000000001'),
  ('00000000-0000-4000-e000-000000000003', '00000000-0000-4000-a000-000000000001', '00000000-0000-4000-d000-000000000003',
   'Lena Ortiz', 'lena.ortiz@summit-accessories.example', null, 'Estimator', '00000000-0000-4000-b000-000000000001'),
  ('00000000-0000-4000-e000-000000000004', '00000000-0000-4000-a000-000000000002', '00000000-0000-4000-d000-000000000004',
   'Owen Park', 'owen.park@tidewater-steel.example', null, null, '00000000-0000-4000-b000-000000000003')
on conflict (id) do nothing;
