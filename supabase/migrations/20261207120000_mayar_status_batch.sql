create function public.mayar_financial_report_revision()
returns text
language sql stable security invoker set search_path = '' as $$
  select md5(
    (select coalesce(string_agg(to_jsonb(f)::text, ',' order by f.id), '')
     from public.financial_transactions f) || '|' ||
    (select coalesce(string_agg(jsonb_build_array(o.id, o.status, o.mayar_live_status_name,
       o.mayar_status_updated_at)::text, ',' order by o.id), '')
     from public.orders o
     where o.status in ('delivered', 'partial_delivered')
       or exists (select 1 from public.financial_transactions f where f.order_id = o.id))
  );
$$;

create function public.mayar_apply_status_batch(p_shipments jsonb)
returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  eligible jsonb;
  inserted integer;
  changed integer;
begin
  if jsonb_typeof(p_shipments) is distinct from 'array' or jsonb_array_length(p_shipments) > 100 then
    raise exception 'INVALID_MAYAR_STATUS_BATCH';
  end if;

  -- Serialize status writers across ERP instances without taking row locks on unchanged orders.
  perform pg_advisory_xact_lock(hashtextextended('mayar-status-batch', 0));

  select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) into eligible
  from jsonb_to_recordset(p_shipments) x(
    id uuid, shipment_id integer, shipment_code text, expected_store uuid, expected_total numeric,
    expected_parcel text, expected_bank_recorded boolean, live_code text, live_name text,
    source_at timestamptz, delivery_result text, price numeric, returned numeric, due numeric,
    mark_delivered boolean, transactions jsonb
  )
  join public.orders o on o.id = x.id
  where (o.store_id, o.total_amount, o.mayar_parcel_type, o.mayar_bank_transfer_recorded)
      is not distinct from (x.expected_store, x.expected_total, x.expected_parcel, x.expected_bank_recorded)
    and case when coalesce(o.mayar_shipment_id, o.mayar_id) is not null
      then coalesce(o.mayar_shipment_id, o.mayar_id) = x.shipment_id
      else coalesce(nullif(o.mayar_shipment_code, ''), nullif(o.mayar_code, ''), x.shipment_code)
        is not distinct from x.shipment_code end
    and (
      (x.source_at is not null and (o.mayar_status_updated_at is null or x.source_at > o.mayar_status_updated_at))
      or (
        (x.source_at is null or x.source_at = o.mayar_status_updated_at)
        and (o.mayar_live_status_code is null or o.mayar_live_status_code = x.live_code)
        and (o.mayar_live_status_name is null or o.mayar_live_status_name = x.live_name)
        and (x.delivery_result is null or (
          (o.mayar_delivery_result is null or o.mayar_delivery_result = x.delivery_result)
          and (o.mayar_price is null or o.mayar_price = x.price)
          and (o.mayar_returned_value is null or o.mayar_returned_value = x.returned)
          and (o.mayar_customer_due is null or o.mayar_customer_due = x.due)))
      )
    );

  -- Check the whole set of source keys before inserting. The unique index covers other writers.
  insert into public.financial_transactions (
    store_id, order_id, transaction_type, direction, category, amount, description,
    source_key, is_system_generated, occurred_at, metadata
  )
  select t.store_id, t.order_id, t.transaction_type, t.direction, t.category, t.amount, t.description,
    t.source_key, t.is_system_generated, t.occurred_at, t.metadata
  from jsonb_to_recordset(eligible) x(transactions jsonb)
  cross join lateral jsonb_populate_recordset(null::public.financial_transactions, x.transactions) t
  where not exists (select 1 from public.financial_transactions existing where existing.source_key=t.source_key)
  on conflict (source_key) do nothing;
  get diagnostics inserted = row_count;

  with desired as (
    select o.id, x.live_code, x.live_name, coalesce(x.source_at, o.mayar_status_updated_at) as source_at,
      coalesce(x.delivery_result, o.mayar_delivery_result) as delivery_result,
      coalesce(x.price, o.mayar_price) as price, coalesce(x.returned, o.mayar_returned_value) as returned,
      coalesce(x.due, o.mayar_customer_due) as due,
      case when x.mark_delivered then 'delivered'::public.order_status else o.status end as status
    from jsonb_to_recordset(eligible) x(
      id uuid, live_code text, live_name text, source_at timestamptz, delivery_result text,
      price numeric, returned numeric, due numeric, mark_delivered boolean
    )
    join public.orders o on o.id=x.id
  )
  update public.orders o set
    mayar_live_status_code=d.live_code, mayar_live_status_name=d.live_name, mayar_status_updated_at=d.source_at,
    mayar_delivery_result=d.delivery_result, mayar_price=d.price, mayar_returned_value=d.returned,
    mayar_customer_due=d.due, status=d.status
  from desired d where d.id=o.id and (
    o.mayar_live_status_code, o.mayar_live_status_name, o.mayar_status_updated_at, o.mayar_delivery_result,
    o.mayar_price, o.mayar_returned_value, o.mayar_customer_due, o.status
  ) is distinct from (d.live_code, d.live_name, d.source_at, d.delivery_result, d.price, d.returned, d.due, d.status);
  get diagnostics changed = row_count;

  return jsonb_build_object('reportRevision', public.mayar_financial_report_revision(),
    'updatedAt', clock_timestamp(), 'ordersUpdated', changed, 'transactionsInserted', inserted);
end;
$$;

revoke all on function public.mayar_financial_report_revision() from public, anon, authenticated;
revoke all on function public.mayar_apply_status_batch(jsonb) from public, anon, authenticated;
grant execute on function public.mayar_financial_report_revision() to service_role;
grant execute on function public.mayar_apply_status_batch(jsonb) to service_role;
