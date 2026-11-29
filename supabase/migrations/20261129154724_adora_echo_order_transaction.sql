-- Applied only after review against a disposable copy of the ERP schema.
alter table public.orders add column adora_echo_managed boolean not null default false;
alter table public.adora_order_echo_inbox enable row level security;
revoke all on public.adora_order_echo_inbox from public, anon, authenticated;
alter table public.adora_order_echo_inbox
  add column order_id uuid unique references public.orders(id) on delete restrict,
  add column failure_stage text,
  add column label_id text,
  add column label_code text,
  add column make_order_label_id text,
  add column make_order_released_at timestamptz,
  add column purged_order_id uuid unique,
  add column purged_order_code text unique,
  add column purged_at timestamptz,
  add column label_removed_at timestamptz,
  add column completed_seen_at timestamptz,
  add column shipment_started_at timestamptz,
  add column shipment_confirmed_at timestamptz;

alter table public.adora_order_echo_inbox
  drop constraint adora_order_echo_inbox_state_check,
  add constraint adora_order_echo_inbox_state_check check (
    state in ('received', 'processing', 'dry_run_ready', 'review', 'retry', 'completed', 'purged')
  );

create index adora_echo_pending_idx
  on public.adora_order_echo_inbox (page_id, psid, state, received_at);
create index adora_echo_labels_idx
  on public.adora_order_echo_inbox (page_id, psid, sent_at)
  where label_id is not null and label_removed_at is null;

create function public.adora_create_echo_order(
  p_page text, p_mid text, p_claim uuid, p_actor uuid, p_order jsonb
) returns uuid
language plpgsql security invoker set search_path = ''
as $$
declare
  event public.adora_order_echo_inbox%rowtype;
  variant public.product_variants%rowtype;
  plan jsonb := p_order->'plan';
  cart jsonb := plan->'cart';
  item record;
  customer uuid;
  created_order_id uuid;
  store uuid := (p_order->>'storeId')::uuid;
  city uuid := (p_order->>'cityId')::uuid;
  area uuid := (p_order->>'areaId')::uuid;
  courier uuid;
  buyer_phone text := p_order->>'phone';
  buyer_phone2 text := p_order->>'phone2';
  name text := p_order->>'customerName';
  code text;
  seq bigint;
  private boolean;
  total numeric;
  fee numeric := (plan->>'deliveryRate')::numeric;
  bank numeric;
  collected numeric;
  product_total numeric := 0;
  catalog_total numeric := 0;
  cost_total numeric := 0;
  pieces integer := 0;
begin
  select * into strict event from public.adora_order_echo_inbox e
    where e.page_id = p_page and e.mid = p_mid for update;
  if event.purged_at is not null then raise exception 'PILOT_ORDER_ALREADY_PURGED'; end if;
  if event.order_id is not null then return event.order_id; end if;
  if p_claim is null or event.claim_token is distinct from p_claim
    or event.state <> 'processing' or event.classification->>'kind' <> 'candidate' then
    raise exception 'ORDER_CLAIM_REQUIRED';
  end if;
  if p_actor is null or nullif(btrim(name), '') is null
    or buyer_phone is null or buyer_phone !~ '^09[0-9]{8}$'
    or (buyer_phone2 is not null and (buyer_phone2 !~ '^09[0-9]{8}$' or buyer_phone2 = buyer_phone))
    or not exists (select 1 from public.stores s where s.id = store and s.name = 'Adora' and s.is_active)
    or jsonb_typeof(cart) is distinct from 'array' or fee is null or fee <= 0 then
    raise exception 'INVALID_ORDER_INPUT';
  end if;
  if jsonb_array_length(cart) not between 1 and 50 then raise exception 'INVALID_CART'; end if;
  total := (event.classification->>'total')::numeric;
  if total is null or total < 0 or (total > 0 and total < fee) then
    raise exception 'INVALID_COLLECTION';
  end if;

  select c.name = 'طرابلس (خاصة)' into strict private
    from public.cities c join public.areas a on a.city_id = c.id
    where c.id = city and a.id = area and c.is_active and a.is_active
      and c.name = p_order->>'city' and a.name = p_order->>'area'
      and (c.name = 'طرابلس (خاصة)' or (c.mayar_zone_id > 0 and a.mayar_subzone_id > 0))
    for share of c, a;
  if (plan->>'channel') is distinct from (case when private then 'private_tripoli' else 'mayar' end) then
    raise exception 'DELIVERY_CHANNEL_CHANGED';
  end if;
  if private then
    select id into strict courier from public.couriers where is_active
      order by sort_order, id limit 1;
  end if;

  -- Serialize code allocation and the phone check against the legacy route's order inserts.
  lock table public.orders in share row exclusive mode;
  if exists (
    select 1 from public.orders o join public.customers c on c.id = o.customer_id
    where o.status = 'new' and (
      c.phone in (buyer_phone, buyer_phone2) or c.phone2 in (buyer_phone, buyer_phone2))
  ) then raise exception 'EXISTING_NEW_ORDER'; end if;

  if (select count(distinct x.variant_id) from jsonb_to_recordset(cart) x(variant_id uuid))
       <> jsonb_array_length(cart) then raise exception 'DUPLICATE_VARIANT'; end if;
  if jsonb_array_length(cart) <> jsonb_array_length(event.classification->'items') then
    raise exception 'CART_DOES_NOT_MATCH_ECHO';
  end if;

  for item in
    select * from jsonb_to_recordset(cart)
      x(variant_id uuid, quantity integer, sale_price numeric, cost_price numeric)
      order by variant_id
  loop
    select v.* into strict variant from public.product_variants v
      join public.products p on p.id = v.product_id
      where v.id = item.variant_id and v.store_id = store and p.store_id = store
        and v.is_active and p.is_active for update of v;
    if not exists (
      select 1 from jsonb_to_recordset(event.classification->'items') e(code text, size text, quantity integer)
      join public.agent_product_codes ac on ac.code = e.code and ac.is_active
      where ac.product_id = variant.product_id and ac.color_name = variant.color
        and e.size = variant.size and e.quantity = item.quantity
    ) then raise exception 'CART_DOES_NOT_MATCH_ECHO'; end if;
    if item.quantity is null or item.quantity < 1 or variant.stock_quantity < item.quantity
      or variant.sale_price is null or variant.sale_price <= 0
      or variant.cost_price is null or variant.cost_price < 0
      or item.cost_price is distinct from variant.cost_price
      or item.sale_price is null or item.sale_price < 0
      or round(item.sale_price, 2) <> item.sale_price then raise exception 'INVALID_VARIANT_OR_STOCK'; end if;
    product_total := product_total + item.sale_price * item.quantity;
    catalog_total := catalog_total + variant.sale_price * item.quantity;
    cost_total := cost_total + variant.cost_price * item.quantity;
    pieces := pieces + item.quantity;
  end loop;
  if product_total <> greatest(total - fee, 0) then raise exception 'COLLECTION_MISMATCH'; end if;
  if product_total > 0 and exists (
    select 1 from jsonb_to_recordset(cart) x(variant_id uuid, sale_price numeric)
    join public.product_variants v on v.id = x.variant_id
    having count(distinct v.sale_price) > 1 and bool_or(x.sale_price <> v.sale_price)
  ) then raise exception 'UNIT_PRICE_ALLOCATION_NOT_CONFIRMED'; end if;
  bank := case when total = 0 then catalog_total + fee when total = fee then catalog_total else 0 end;
  if bank is distinct from (plan->>'bankTransferAmount')::numeric then raise exception 'CATALOG_PRICE_CHANGED'; end if;
  collected := case when total = 0 then 0 else fee end;

  select coalesce(max(substring(codes.code from 2)::bigint), 0) + 1 into seq
    from (
      select o.order_code as code from public.orders o
      union all select e.purged_order_code from public.adora_order_echo_inbox e
    ) codes where codes.code ~ '^A[0-9]+$';
  code := 'A' || lpad(seq::text, greatest(3, length(seq::text)), '0');

  insert into public.customers (name, phone, phone2, city_id, area_id, meta_link, address)
    values (name, buyer_phone, buyer_phone2, city, area, '',
      case when p_order->>'city' = p_order->>'area' then p_order->>'city'
        else concat_ws(' - ', p_order->>'city', p_order->>'area') end) returning id into customer;
  insert into public.orders (
    store_id, customer_id, courier_id, order_code, status, total_amount, total_cost, shipping_fee,
    mayar_parcel_type, mayar_sent_pieces_count, mayar_return_pieces_count, mayar_openable,
    mayar_shipping_included, mayar_shipping_amount, mayar_bank_transfer_amount,
    mayar_bank_transfer_recorded, exchange_return_received, created_by, adora_echo_managed, created_at
  ) values (
    store, customer, courier, code, 'new', product_total, cost_total, case when private then collected else 0 end,
    'full_delivery', case when private then 1 else pieces end, 0, true,
    not private and total = 0, case when not private and total = 0 then fee else 0 end,
    case when private then 0 else bank end, not private and bank > 0, false, p_actor, true, event.sent_at
  ) returning id into created_order_id;

  for item in select * from jsonb_to_recordset(cart)
    x(variant_id uuid, quantity integer, sale_price numeric, cost_price numeric)
  loop
    insert into public.order_items
      (order_id, variant_id, quantity, unit_price, unit_cost, is_trial_item, trial_kept)
      values (created_order_id, item.variant_id, item.quantity, item.sale_price, item.cost_price, false, false);
    update public.product_variants v set stock_quantity = v.stock_quantity - item.quantity
      where v.id = item.variant_id returning * into variant;
    insert into public.inventory_movements
      (variant_id, movement_type, quantity_change, quantity_before, quantity_after, reason)
      values (item.variant_id, 'sale', -item.quantity, variant.stock_quantity + item.quantity,
        variant.stock_quantity, 'Adora ' || code);
  end loop;

  if bank > 0 then
    insert into public.financial_transactions (
      store_id, order_id, transaction_type, direction, category, amount, description,
      source_key, is_system_generated, occurred_at, metadata
    ) values (
      store, created_order_id, 'sale', 'credit', 'مبيعات', bank, 'تحويل بنكي لطلب ' || code,
      'order:' || created_order_id || case when private then ':private_tripoli_bank_transfer' else ':mayar_bank_transfer' end,
      true, event.sent_at, jsonb_build_object(
        'order_code', code, 'payment_type', 'bank_transfer', 'credited_immediately', true,
        'shipping_company', plan->>'channel', 'bank_transfer_amount', bank, 'delivery_rate', fee,
        'mayar_collection_amount', case when private then null else 0 end)
    );
  end if;
  update public.adora_order_echo_inbox e set order_id = created_order_id,
    failure_stage = null, reason = null
    where e.page_id = p_page and e.mid = p_mid;
  return created_order_id;
end;
$$;

revoke execute on function public.adora_create_echo_order(text,text,uuid,uuid,jsonb)
  from public, anon, authenticated;
grant execute on function public.adora_create_echo_order(text,text,uuid,uuid,jsonb) to service_role;

create function public.adora_claim_echo(p_page text, p_psid text)
returns setof public.adora_order_echo_inbox
language plpgsql security invoker set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(p_page || ':' || p_psid, 0));
  if exists (select 1 from public.adora_order_echo_inbox e
    where e.page_id = p_page and e.psid = p_psid and e.state = 'processing'
      and e.claimed_at > now() - interval '10 minutes') then return; end if;

  return query update public.adora_order_echo_inbox e
    set state = 'processing', claim_token = gen_random_uuid(), claimed_at = now(),
      attempts = e.attempts + 1
    where (e.page_id, e.mid) = (
      select q.page_id, q.mid from public.adora_order_echo_inbox q
      where q.page_id = p_page and q.psid = p_psid and (
        q.state = 'received' or
        (q.state = 'retry' and coalesce(q.finished_at, q.received_at) <
          now() - interval '1 minute' * power(2, least(greatest(q.attempts - 1, 0), 4))) or
        (q.state = 'processing' and (q.claimed_at is null or q.claimed_at <= now() - interval '10 minutes')))
      order by q.sent_at, q.mid limit 1 for update
    ) returning e.*;
end;
$$;
revoke execute on function public.adora_claim_echo(text,text) from public, anon, authenticated;
grant execute on function public.adora_claim_echo(text,text) to service_role;

create schema adora_echo_internal;
revoke all on schema adora_echo_internal from public, anon, authenticated;

-- The legacy route checks the phone before inserting. Recheck here when a pilot
-- order may have been committed between that check and the legacy insert.
create function adora_echo_internal.guard_legacy_new_order()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if new.status = 'new' and not new.adora_echo_managed and exists (
    select 1
    from public.customers buyer
    join public.customers prior on (
      buyer.phone in (prior.phone, prior.phone2) or buyer.phone2 in (prior.phone, prior.phone2)
    )
    join public.orders o on o.customer_id = prior.id
    where buyer.id = new.customer_id and o.status = 'new' and o.adora_echo_managed
  ) then raise exception 'EXISTING_NEW_ORDER'; end if;
  return new;
end;
$$;
revoke execute on function adora_echo_internal.guard_legacy_new_order() from public, anon, authenticated;
create trigger adora_guard_legacy_new_order before insert on public.orders
  for each row execute function adora_echo_internal.guard_legacy_new_order();

create function adora_echo_internal.track_completion()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if new.adora_echo_managed and new.status is distinct from old.status then
    update public.adora_order_echo_inbox set
      completed_seen_at = case when new.status = 'delivered' then now() else null end
      where order_id = new.id and label_removed_at is null;
  end if;
  return new;
end;
$$;
revoke execute on function adora_echo_internal.track_completion() from public, anon, authenticated;
create trigger adora_track_echo_completion after update of status on public.orders
  for each row execute function adora_echo_internal.track_completion();
