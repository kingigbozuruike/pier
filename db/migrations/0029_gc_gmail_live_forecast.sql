alter table gc_gmail_test_inquiries
  add column forecast_baseline jsonb check (jsonb_typeof(forecast_baseline) = 'object'),
  add column forecast_baseline_sha256 text check (forecast_baseline_sha256 ~ '^[0-9a-f]{64}$'),
  add column forecast_revisions jsonb not null default '[]'::jsonb check (jsonb_typeof(forecast_revisions) = 'array'),
  add check ((forecast_baseline is null) = (forecast_baseline_sha256 is null)),
  add check (forecast_baseline is not null or forecast_revisions = '[]'::jsonb),
  add check (jsonb_array_length(forecast_revisions) <= 20);

create function pier_gc_gmail_live_forecast_guard() returns trigger language plpgsql as $$
begin
  if old.forecast_baseline is not null and (new.forecast_baseline is distinct from old.forecast_baseline
      or new.forecast_baseline_sha256 is distinct from old.forecast_baseline_sha256) then
    raise exception 'Live forecast baseline is immutable' using errcode = 'P0001';
  end if;
  if new.forecast_revisions is distinct from old.forecast_revisions then
    if jsonb_array_length(new.forecast_revisions) <> jsonb_array_length(old.forecast_revisions) + 1
       or (select coalesce(jsonb_agg(e order by o), '[]'::jsonb)
             from jsonb_array_elements(new.forecast_revisions) with ordinality as t(e, o)
            where o <= jsonb_array_length(old.forecast_revisions)) is distinct from old.forecast_revisions then
      raise exception 'Live forecast revisions are append-only' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create trigger gc_gmail_live_forecast_guard before update on gc_gmail_test_inquiries
  for each row execute function pier_gc_gmail_live_forecast_guard();
