\ir ../supabase/migrations/20261203114913_adora_telegram_outbox.sql

do $$
declare
  booked uuid := (select order_id from adora_order_echo_inbox where mid='delivery-only');
  stock_before integer := (select sum(stock_quantity) from product_variants);
  ledger_before numeric := (select sum(amount) from financial_transactions);
  alert record;
begin
  if has_table_privilege('anon','public.adora_telegram_outbox','SELECT') or
     has_table_privilege('authenticated','public.adora_telegram_outbox','UPDATE') or
     has_function_privilege('anon','public.adora_claim_telegram_alert(text,text)','EXECUTE')
    then raise exception 'Public role can access Telegram alerts'; end if;

  update adora_order_echo_inbox set state='retry', failure_stage='order_read', reason='UNEXPECTED_TYPE_GRAPH_22'
    where mid='delivery-only';
  update adora_order_echo_inbox set state='retry', failure_stage='order_read', reason='UNEXPECTED_TYPE_GRAPH_30'
    where mid='delivery-only';
  update adora_order_echo_inbox set state='completed', failure_stage=null, reason=null
    where mid='delivery-only';
  if (select count(*) from adora_telegram_outbox) <> 1
    then raise exception 'Same problem generated duplicate alerts or a success alert'; end if;
  if exists(select 1 from adora_claim_telegram_alert('1','other'))
    then raise exception 'Alert crossed pilot scope'; end if;
  select * into strict alert from adora_claim_telegram_alert('1','2');
  if alert.attempts <> 1 or not alert.order_created or
     alert.order_code <> (select order_code from orders where id=booked)
    then raise exception 'Claim did not include the existing ERP order'; end if;
  if exists(select 1 from adora_claim_telegram_alert('1','2'))
    then raise exception 'Second sender acquired an active claim'; end if;

  update adora_telegram_outbox set status='retry', due_at=now()+interval '40 seconds',
    rate_limited_until=now()+interval '40 seconds' where id=alert.id;
  update adora_order_echo_inbox set failure_stage='label_cleanup', reason='LABEL_REMOVAL_NOT_VERIFIED'
    where mid='delivery-only';
  if exists(select 1 from adora_claim_telegram_alert('1','2'))
    then raise exception 'Telegram retry-after was not respected'; end if;

  update adora_telegram_outbox set claimed_at=now()-interval '2 minutes', status='sending',
    rate_limited_until=null where id=alert.id;
  perform adora_claim_telegram_alert('1','2');
  if (select status from adora_telegram_outbox where id=alert.id) <> 'unknown'
    then raise exception 'Interrupted delivery is not retained for review'; end if;

  alter table adora_telegram_outbox add constraint test_failing_queue check (stage <> 'test_enqueue_failure');
  update adora_order_echo_inbox set state='retry', failure_stage='test_enqueue_failure', reason='TEST_ONLY'
    where mid='delivery-only';
  if (select failure_stage from adora_order_echo_inbox where mid='delivery-only') <> 'test_enqueue_failure'
    or (select sum(stock_quantity) from product_variants) <> stock_before
    or (select sum(amount) from financial_transactions) <> ledger_before
    or not exists(select 1 from orders where id=booked)
    then raise exception 'Telegram queue failure interfered with ERP persistence'; end if;
end;
$$;
