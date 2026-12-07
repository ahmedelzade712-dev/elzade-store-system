alter table public.orders
  add column mayar_live_status_code text,
  add column mayar_live_status_name text,
  add column mayar_status_updated_at timestamptz,
  add column mayar_price numeric,
  add column mayar_returned_value numeric,
  add column mayar_customer_due numeric;
\ir ../supabase/migrations/20261207120000_mayar_status_batch.sql

do $$
declare
  o public.orders%rowtype;
  source_at timestamptz := '2026-12-07 10:00:00+00';
  payload jsonb := '[]';
  item jsonb;
  ledger jsonb;
  snapshot jsonb;
  result jsonb;
  count_before bigint;
  balance_before numeric;
begin
  for i in 1..100 loop
    insert into public.orders(store_id, customer_id, order_code, status, total_amount,
      mayar_live_status_code, mayar_live_status_name, mayar_status_updated_at,
      mayar_delivery_result, mayar_price, mayar_returned_value, mayar_customer_due)
    select store_id, customer_id, 'BATCH' || i, 'delivered', 100, 'DTR', 'Delivered', source_at,
      'full', 100, 0, 100 from public.orders limit 1 returning * into o;
    ledger := jsonb_build_object(
      'store_id', o.store_id, 'order_id', o.id, 'transaction_type', 'sale', 'direction', 'credit',
      'category', 'sales', 'amount', 100, 'description', 'baseline',
      'source_key', 'order:' || o.id || ':mayar_delivered_sale',
      'is_system_generated', true, 'occurred_at', source_at, 'metadata', '{}'::jsonb
    );
    insert into public.financial_transactions(store_id, order_id, transaction_type, direction, amount, source_key)
      values(o.store_id, o.id, 'sale', 'credit', 100, ledger->>'source_key');
    item := jsonb_build_object('id',o.id,'expected_store',o.store_id,'expected_total',100,
      'expected_parcel',o.mayar_parcel_type,'expected_bank_recorded',o.mayar_bank_transfer_recorded,
      'live_code','DTR','live_name','Delivered','source_at',source_at,
      'delivery_result','full','price',100,'returned',0,'due',100,'mark_delivered',true,
      'transactions',jsonb_build_array(ledger));
    payload := payload || jsonb_build_array(item);
  end loop;
  select count(*), sum(case when direction='credit' then amount else -amount end)
    into count_before, balance_before from public.financial_transactions;
  select jsonb_agg(to_jsonb(f) order by f.id) into snapshot from public.financial_transactions f;
  result := public.mayar_apply_status_batch(payload);
  if result->>'ordersUpdated' <> '0' or result->>'transactionsInserted' <> '0'
    or (select jsonb_agg(to_jsonb(f) order by f.id) from public.financial_transactions f) <> snapshot
    or (select sum(case when direction='credit' then amount else -amount end) from public.financial_transactions) <> balance_before then
    raise exception 'Identical shipments rewrote orders or ledger';
  end if;

  delete from public.financial_transactions where source_key=ledger->>'source_key';
  result := public.mayar_apply_status_batch(jsonb_build_array(item));
  if result->>'ordersUpdated' <> '0' or result->>'transactionsInserted' <> '1'
    or (select count(*) from public.financial_transactions) <> count_before
    or (select sum(case when direction='credit' then amount else -amount end) from public.financial_transactions) <> balance_before then
    raise exception 'Missing ledger entry was not restored for an unchanged delivery';
  end if;

  result := public.mayar_apply_status_batch(jsonb_build_array(item || jsonb_build_object(
    'live_code','RTS','live_name','Returning','source_at',source_at+interval '1 hour',
    'delivery_result',null,'price',null,'returned',null,'due',null,'mark_delivered',false,'transactions','[]'::jsonb)));
  if result->>'ordersUpdated' <> '1' or result->>'reportRevision' <> public.mayar_financial_report_revision() then
    raise exception 'New status or report revision not persisted';
  end if;
  if (public.mayar_apply_status_batch(jsonb_build_array(item)))->>'ordersUpdated' <> '0'
    or not exists (select 1 from public.orders where id=o.id and mayar_live_status_code='RTS'
      and mayar_status_updated_at=source_at+interval '1 hour') then
    raise exception 'Stale shipment status overwrote the newer result';
  end if;
end;
$$;
