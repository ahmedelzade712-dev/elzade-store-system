alter table public.orders add column adora_mutation_revision bigint not null default 0;

create function public.adora_mutate_managed_order(
  p_order_id uuid, p_actor uuid, p_expected_revision bigint, p_patch jsonb
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  booked public.orders%rowtype;
  event public.adora_order_echo_inbox%rowtype;
  actor public.profiles%rowtype;
  buyer public.customers%rowtype;
  new_buyer public.customers%rowtype;
  delta record;
  cart jsonb := p_patch->'cart';
  item_total numeric;
  new_cost numeric;
  target_total numeric;
  current_stock integer;
  next_stock integer;
  customer_ref uuid;
begin
  if jsonb_typeof(p_patch) is distinct from 'object' or
    (p_patch - array['cart','productsTotal','name','phone','phone2','metaLink','whatsappLink','notes',
      'delete','inventoryConfirmed','cancelledMayarCode']) <> '{}'::jsonb then
    raise exception 'INVALID_ADORA_ORDER_MUTATION';
  end if;
  select * into actor from public.profiles where id=p_actor and is_active;
  if not found then raise exception 'ADORA_MUTATION_FORBIDDEN'; end if;
  perform pg_advisory_xact_lock(hashtextextended('mayar-status-batch', 0));
  select * into event from public.adora_order_echo_inbox e where e.order_id=p_order_id for update;
  if not found or event.state not in ('completed','review') then
    raise exception 'ADORA_ORDER_NOT_READY_FOR_MUTATION';
  end if;
  select * into booked from public.orders o where o.id=p_order_id and o.adora_echo_managed for update;
  if not found or (actor.role::text is distinct from 'admin' and actor.store_id is distinct from booked.store_id) then
    raise exception 'ADORA_MUTATION_FORBIDDEN';
  end if;
  if booked.adora_mutation_revision is distinct from p_expected_revision then
    raise exception 'ADORA_ORDER_CHANGED';
  end if;
  if booked.status <> 'new' or booked.printed_at is not null or booked.mayar_status='sending'
    or booked.mayar_delivery_result is not null or booked.exchange_original_order_id is not null
    or exists (select 1 from public.orders o where o.exchange_original_order_id=booked.id)
    or exists (select 1 from public.order_returns r where r.order_id=booked.id)
    or exists (select 1 from public.inventory_return_guards g where g.return_key like '%:' || booked.id || ':%') then
    raise exception 'ADORA_ORDER_NOT_EDITABLE';
  end if;
  if p_patch->'delete' = 'true'::jsonb then
    if (p_patch - array['delete','inventoryConfirmed','cancelledMayarCode']) <> '{}'::jsonb then
      raise exception 'INVALID_ADORA_ORDER_MUTATION';
    end if;
    if not public.adora_purge_pilot_order(booked.id, p_patch->'inventoryConfirmed'='true'::jsonb, p_patch->>'cancelledMayarCode') then
      raise exception 'ADORA_ORDER_ALREADY_DELETED';
    end if;
    return jsonb_build_object('deleted',true, 'orderCode',booked.order_code);
  end if;
  if p_patch ?| array['delete','inventoryConfirmed','cancelledMayarCode'] then
    raise exception 'INVALID_ADORA_ORDER_MUTATION';
  end if;
  if booked.courier_id is null and event.shipment_started_at is not null and
    (event.shipment_confirmed_at is null or
      coalesce(nullif(booked.mayar_shipment_code,''),nullif(booked.mayar_code,'')) is null) then
    raise exception 'ADORA_SHIPMENT_REQUIRES_REVIEW';
  end if;
  if booked.is_trial_order is true or booked.mayar_parcel_type <> 'full_delivery' then
    raise exception 'ADORA_SPECIAL_ORDER_REQUIRES_REVIEW';
  end if;
  if exists (
    select 1 from public.financial_transactions f
    where f.order_id=booked.id and
      (f.reversed_transaction_id is not null or f.source_key is null or
       f.source_key not in ('order:'||booked.id||':private_tripoli_bank_transfer',
          'order:'||booked.id||':mayar_bank_transfer','order:'||booked.id||':mayar_included_shipping'))
  ) then raise exception 'ADORA_FINANCE_RECONCILIATION_REQUIRED'; end if;

  if cart is not null then
    if jsonb_typeof(cart) <> 'array' or jsonb_array_length(cart) not between 1 and 50 then
      raise exception 'INVALID_ADORA_EDIT_CART';
    end if;
    perform 1 from public.product_variants v
    where v.id in (
      select i.variant_id from public.order_items i where i.order_id=booked.id
      union select (x->>'variant_id')::uuid from jsonb_array_elements(cart) x
    ) order by v.id for update;
    if exists (
      select 1 from jsonb_to_recordset(cart) x(variant_id uuid, quantity integer, unit_price numeric)
      left join public.product_variants v on v.id=x.variant_id
      left join public.products p on p.id=v.product_id
      where x.variant_id is null or x.quantity is null or x.quantity not between 1 and 10000
        or x.unit_price is null or x.unit_price not between 0 and 100000 or scale(trim_scale(x.unit_price))>2
        or v.store_id is distinct from booked.store_id or v.is_active is distinct from true
        or p.is_active is distinct from true or v.cost_price is null or v.cost_price < 0
    ) or (select count(distinct x->>'variant_id') from jsonb_array_elements(cart) x) <> jsonb_array_length(cart) then
      raise exception 'INVALID_ADORA_EDIT_CART';
    end if;
    select sum(x.quantity*x.unit_price), sum(x.quantity*v.cost_price) into item_total,new_cost
      from jsonb_to_recordset(cart) x(variant_id uuid, quantity integer, unit_price numeric)
      join public.product_variants v on v.id=x.variant_id;
    target_total := coalesce((p_patch->>'productsTotal')::numeric, booked.total_amount);
    if target_total is null or item_total <> target_total or
      (target_total is distinct from booked.total_amount and
        (target_total<=0 or booked.total_amount<=0 or booked.mayar_bank_transfer_recorded
         or booked.mayar_bank_transfer_amount>0 or exists (
           select 1 from public.financial_transactions f where f.order_id=booked.id
            and f.source_key='order:'||booked.id||':private_tripoli_bank_transfer'))) then
      raise exception 'ADORA_EDIT_TOTAL_REQUIRES_REVIEW';
    end if;
    for delta in
      with old_qty as (
        select i.variant_id, sum(i.quantity)::integer as qty from public.order_items i where i.order_id=booked.id group by i.variant_id
      ), new_qty as (
        select x.variant_id,x.quantity as qty from jsonb_to_recordset(cart) x(variant_id uuid,quantity integer)
      )
      select coalesce(old_qty.variant_id,new_qty.variant_id) as variant_id,
        coalesce(old_qty.qty,0)-coalesce(new_qty.qty,0) as quantity
      from old_qty full join new_qty using (variant_id) order by 1
    loop
      select stock_quantity into strict current_stock from public.product_variants where id=delta.variant_id for update;
      next_stock := current_stock + delta.quantity;
      if next_stock is null or next_stock<0 then raise exception 'INSUFFICIENT_STOCK'; end if;
      if delta.quantity<>0 then
        update public.product_variants set stock_quantity=next_stock where id=delta.variant_id;
        insert into public.inventory_movements(variant_id,movement_type,quantity_change,quantity_before,quantity_after,reason)
          values(delta.variant_id,case when delta.quantity>0 then 'edit_order_restore' else 'edit_order_deduct' end,
            delta.quantity,current_stock,next_stock,'Adora edit '||booked.order_code);
      end if;
    end loop;
    delete from public.order_items where order_id=booked.id;
    insert into public.order_items(order_id,variant_id,quantity,unit_price,unit_cost)
      select booked.id,x.variant_id,x.quantity,x.unit_price,v.cost_price
      from jsonb_to_recordset(cart) x(variant_id uuid,quantity integer,unit_price numeric)
      join public.product_variants v on v.id=x.variant_id;
  elsif p_patch ? 'productsTotal' then
    raise exception 'INVALID_ADORA_EDIT_CART';
  end if;

  customer_ref := booked.customer_id;
  if p_patch ?| array['name','phone','phone2','metaLink','whatsappLink'] then
    select * into strict buyer from public.customers c where c.id=booked.customer_id for update;
    new_buyer := buyer;
    if p_patch ? 'name' then new_buyer.name := nullif(btrim(p_patch->>'name'),''); end if;
    if p_patch ? 'phone' then new_buyer.phone := p_patch->>'phone'; end if;
    if p_patch ? 'phone2' then new_buyer.phone2 := nullif(p_patch->>'phone2',''); end if;
    if p_patch ? 'metaLink' then new_buyer.meta_link := nullif(p_patch->>'metaLink',''); end if;
    if p_patch ? 'whatsappLink' then new_buyer.whatsapp_link := nullif(p_patch->>'whatsappLink',''); end if;
    if new_buyer.name is null or length(new_buyer.name)>200 or
      new_buyer.phone is null or new_buyer.phone !~ '^09[0-9]{8}$' or
      (new_buyer.phone2 is not null and (new_buyer.phone2 !~ '^09[0-9]{8}$' or new_buyer.phone2=new_buyer.phone)) then
      raise exception 'INVALID_ADORA_EDIT_CUSTOMER';
    end if;
    if new_buyer is distinct from buyer then
      insert into public.customers(name,phone,phone2,city_id,area_id,address,meta_link,whatsapp_link)
      values(new_buyer.name,new_buyer.phone,new_buyer.phone2,buyer.city_id,buyer.area_id,buyer.address,new_buyer.meta_link,new_buyer.whatsapp_link)
      returning id into customer_ref;
    end if;
  end if;
  update public.orders set customer_id=customer_ref,
    total_amount=coalesce(target_total,booked.total_amount), total_cost=coalesce(new_cost,booked.total_cost),
    notes=case when p_patch ? 'notes' then p_patch->>'notes' else booked.notes end,
    adora_mutation_revision=booked.adora_mutation_revision+1
    where id=booked.id;
  return jsonb_build_object('deleted',false,'orderCode',booked.order_code,'revision',booked.adora_mutation_revision+1);
end;
$$;

revoke all on function public.adora_mutate_managed_order(uuid,uuid,bigint,jsonb) from public, anon, authenticated;
grant execute on function public.adora_mutate_managed_order(uuid,uuid,bigint,jsonb) to service_role;

-- Reject carrier decisions computed from a stale order revision.
CREATE OR REPLACE FUNCTION public.mayar_apply_status_batch(p_shipments jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
    expected_parcel text, expected_bank_recorded boolean, expected_adora_mutation_revision bigint, live_code text, live_name text,
    source_at timestamptz, delivery_result text, price numeric, returned numeric, due numeric,
    mark_delivered boolean, transactions jsonb
  )
  join public.orders o on o.id = x.id
  where (o.store_id, o.total_amount, o.mayar_parcel_type, o.mayar_bank_transfer_recorded)
      is not distinct from (x.expected_store, x.expected_total, x.expected_parcel, x.expected_bank_recorded)
    and o.adora_mutation_revision = coalesce(x.expected_adora_mutation_revision, 0)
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
$function$;
