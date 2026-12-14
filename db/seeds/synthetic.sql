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
