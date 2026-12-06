-- Run once after deploying the authenticated label-retention handler.
-- Store the existing maintenance credential in Vault as adora_label_retention_token first.
begin;
create extension if not exists pg_net with schema extensions;

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'adora_label_retention_token') then
    raise exception 'LABEL_RETENTION_TOKEN_MISSING';
  end if;
end;
$$;

select cron.schedule('adora-label-retention-daily', '0 0 * * *', $job$
  select net.http_post(
    url := 'https://bmlhmzsziihmovqyaopf.supabase.co/functions/v1/adora-label-webhook?task=label-retention',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'adora_label_retention_token'),
      'Content-Type', 'application/json'
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
$job$);
commit;
