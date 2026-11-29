-- The inbox FK remains RESTRICT. Only this transaction detaches a managed order.
create function public.adora_purge_pilot_order(
  p_order_id uuid, p_confirm_inventory boolean, p_cancelled_mayar_code text default null
) returns boolean
language plpgsql security invoker set search_path = ''
as $$
declare
  event public.adora_order_echo_inbox%rowtype;
  booked public.orders%rowtype;
  item record;
  carrier_code text;
begin
  if p_confirm_inventory is distinct from true then raise exception 'PHYSICAL_INVENTORY_CONFIRMATION_REQUIRED'; end if;
  select * into strict event from public.adora_order_echo_inbox e
    where e.order_id = p_order_id or e.purged_order_id = p_order_id for update;
  if event.state = 'purged' then return false; end if;
  if event.state = 'processing' then raise exception 'PILOT_ORDER_PROCESSING'; end if;

  select * into strict booked from public.orders o
    where o.id = p_order_id and o.adora_echo_managed for update;
  if booked.status not in ('new', 'delivered') or booked.exchange_original_order_id is not null
    or booked.mayar_delivery_result = 'partial'
    or exists (select 1 from public.inventory_return_guards g where g.return_key like '%:' || booked.id || ':%')
    or exists (select 1 from public.order_returns r where r.order_id = booked.id)
    or exists (select 1 from public.orders o where o.exchange_original_order_id = booked.id)
    then raise exception 'PILOT_INVENTORY_RECONCILIATION_REQUIRED'; end if;

  carrier_code := coalesce(nullif(booked.mayar_shipment_code, ''), nullif(booked.mayar_code, ''));
  if booked.courier_id is null and (
    event.shipment_started_at is not null or carrier_code is not null
    or booked.mayar_id is not null or booked.mayar_shipment_id is not null
  ) and (carrier_code is null or carrier_code is distinct from p_cancelled_mayar_code) then
    raise exception 'MAYAR_CANCELLATION_CONFIRMATION_REQUIRED';
  end if;

  if not exists (select 1 from public.order_items i where i.order_id = booked.id) then
    raise exception 'PILOT_ORDER_ITEMS_MISSING';
  end if;
  for item in
    select i.variant_id, sum(i.quantity)::integer as quantity from public.order_items i
      where i.order_id = booked.id group by i.variant_id order by i.variant_id
  loop
    if not public.restore_inventory_once(
      'adora_purge:' || booked.id || ':' || item.variant_id,
      item.variant_id, item.quantity, 'delete_order_return', 'Adora pilot cleanup ' || booked.order_code
    ) then raise exception 'PILOT_INVENTORY_ALREADY_RESTORED'; end if;
  end loop;

  -- A previous return or correction requires reconciliation before reversing the ledger.
  if exists (
    select 1 from public.financial_transactions f
    where f.order_id = booked.id and (
      f.reversed_transaction_id is not null or exists (
        select 1 from public.financial_transactions reversal where reversal.reversed_transaction_id = f.id
      ))
  ) then raise exception 'PILOT_FINANCE_RECONCILIATION_REQUIRED'; end if;

  insert into public.financial_transactions (
    store_id, order_id, transaction_type, direction, category, amount, description, source_key,
    is_system_generated, occurred_at, metadata, reversed_transaction_id
  )
  select f.store_id, booked.id, 'adjustment',
    case f.direction when 'credit' then 'debit' else 'credit' end,
    f.category, f.amount, 'Adora pilot reversal ' || booked.order_code,
    'adora_purge:' || booked.id || ':' || f.id, true, now(),
    jsonb_build_object('order_id', booked.id, 'order_code', booked.order_code), f.id
  from public.financial_transactions f where f.order_id = booked.id;

  update public.adora_order_echo_inbox e set
    state = 'purged', purged_at = now(), purged_order_id = booked.id, purged_order_code = booked.order_code,
    order_id = null, claim_token = null, failure_stage = null, reason = null,
    result = jsonb_build_object('confirmed_cancelled_mayar_code', carrier_code)
    where e.page_id = event.page_id and e.mid = event.mid;
  delete from public.orders o where o.id = booked.id;
  return true;
end;
$$;

revoke execute on function public.adora_purge_pilot_order(uuid,boolean,text) from public, anon, authenticated;
grant execute on function public.adora_purge_pilot_order(uuid,boolean,text) to service_role;

-- Keep carrier references unique even after a pilot order has been removed.
create function public.adora_latest_purged_order_number()
returns bigint language sql stable security invoker set search_path = ''
as $$
  select coalesce(max(substring(e.purged_order_code from 2)::bigint), 0)
  from public.adora_order_echo_inbox e where e.purged_order_code ~ '^A[0-9]+$';
$$;
revoke execute on function public.adora_latest_purged_order_number() from public, anon, authenticated;
grant execute on function public.adora_latest_purged_order_number() to service_role;

create function public.adora_make_order_cleanup_allowed(p_page text, p_psid text, p_mid text)
returns boolean language sql stable security invoker set search_path = ''
as $$
  select exists (
    select 1 from public.adora_order_echo_inbox e
    left join public.orders o on o.id = e.order_id
    left join public.customers buyer on buyer.id = o.customer_id
    where e.page_id = p_page and e.psid = p_psid and e.mid = p_mid
      and e.make_order_label_id is not null and e.make_order_released_at is null
      and o.status = 'delivered'
      and not exists (
        select 1 from public.adora_order_echo_inbox newer
        where newer.page_id = e.page_id and newer.psid = e.psid and newer.mid <> e.mid
          and newer.sent_at >= e.sent_at
      )
      and not exists (
        select 1 from public.orders other join public.customers c on c.id = other.customer_id
        where other.id <> o.id and other.status in ('new', 'shipped')
          and (c.phone in (buyer.phone, buyer.phone2) or c.phone2 in (buyer.phone, buyer.phone2))
      )
  );
$$;
revoke execute on function public.adora_make_order_cleanup_allowed(text,text,text) from public, anon, authenticated;
grant execute on function public.adora_make_order_cleanup_allowed(text,text,text) to service_role;
