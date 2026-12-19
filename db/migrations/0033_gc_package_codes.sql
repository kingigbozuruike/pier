-- Slice P: any package the source names is a package here. A package code is now the source's
-- own lowercase token rather than one of two fixed trades, so a project can carry steel,
-- roofing, cooling, switchgear or any other package through intake, inquiry, forecast and the
-- register. The unique keys per project stay as they are: one baseline and one register row per
-- code. Rows that predate this migration only carry the two earlier codes, which still match.
alter table gc_forecast_baselines drop constraint gc_forecast_baselines_package_code_check;
alter table gc_forecast_baselines add constraint gc_forecast_baselines_package_code_check
  check (package_code ~ '^[a-z][a-z0-9_]{0,63}$');

alter table gc_package_register drop constraint gc_package_register_package_code_check;
alter table gc_package_register add constraint gc_package_register_package_code_check
  check (package_code is null or package_code ~ '^[a-z][a-z0-9_]{0,63}$');
