create function public.adora_apply_claimed_order_edit(
  p_page text, p_mid text, p_claim uuid, p_order_id uuid, p_actor uuid, p_expected_revision bigint, p_patch jsonb
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  edit_event public.adora_order_echo_inbox%rowtype;
  sale_event public.adora_order_echo_inbox%rowtype;
  outcome jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('mayar-status-batch', 0));
  select * into edit_event from public.adora_order_echo_inbox e
    where e.page_id=p_page and e.mid=p_mid for update;
  if not found or p_claim is null or edit_event.claim_token is distinct from p_claim or
     edit_event.state <> 'processing' or coalesce(edit_event.classification->>'kind','') not in ('modify','candidate') or
     edit_event.order_id is not null or jsonb_typeof(p_patch) is distinct from 'object' or p_patch ? 'delete' then
    raise exception 'ADORA_EDIT_CLAIM_REQUIRED';
  end if;
  select * into sale_event from public.adora_order_echo_inbox e
    where e.page_id=edit_event.page_id and e.psid=edit_event.psid and e.order_id=p_order_id
      and e.sent_at<edit_event.sent_at for update;
  if not found or exists (
    select 1 from public.adora_order_echo_inbox e
    where e.page_id=p_page and e.psid=edit_event.psid and e.mid not in (p_mid,sale_event.mid)
      and e.sent_at>=sale_event.sent_at
      and e.classification->>'kind' in ('candidate','modify','review','cancel')
      and not (e.sent_at<edit_event.sent_at and e.state='completed' and
        coalesce(e.result->>'modifiedSaleMid','')=sale_event.mid)
  ) then raise exception 'ADORA_EDIT_TARGET_NOT_VERIFIED'; end if;
  outcome := public.adora_mutate_managed_order(p_order_id,p_actor,p_expected_revision,p_patch);
  outcome := outcome || jsonb_build_object('modifiedSaleMid',sale_event.mid);
  update public.adora_order_echo_inbox e set state='completed', result=outcome,
    reason=null, failure_stage=null, claim_token=null, finished_at=now()
    where e.page_id=p_page and e.mid=p_mid;
  return outcome;
end;
$$;

revoke all on function public.adora_apply_claimed_order_edit(text,text,uuid,uuid,uuid,bigint,jsonb) from public, anon, authenticated;
grant execute on function public.adora_apply_claimed_order_edit(text,text,uuid,uuid,uuid,bigint,jsonb) to service_role;

create or replace function public.adora_mutate_managed_order(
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
  chosen_city text;
  chosen_fee numeric;
  next_delivery_fee numeric;
  bank_confirmed boolean;
begin
  if jsonb_typeof(p_patch) is distinct from 'object' or
    (p_patch - array['cart','productsTotal','name','phone','phone2','metaLink','whatsappLink','notes','cityId','areaId','address','deliveryCharge','collectionTotal',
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

  next_delivery_fee := booked.shipping_fee;
  bank_confirmed := booked.mayar_bank_transfer_recorded or booked.mayar_bank_transfer_amount>0 or exists (
    select 1 from public.financial_transactions f where f.order_id=booked.id
      and f.source_key='order:'||booked.id||':private_tripoli_bank_transfer');
  customer_ref := booked.customer_id;
  if p_patch ?| array['name','phone','phone2','metaLink','whatsappLink','cityId','areaId','address','deliveryCharge'] then
    select * into strict buyer from public.customers c where c.id=booked.customer_id for update;
    new_buyer := buyer;
    if p_patch ? 'name' then new_buyer.name := nullif(btrim(p_patch->>'name'),''); end if;
    if p_patch ? 'phone' then new_buyer.phone := p_patch->>'phone'; end if;
    if p_patch ? 'phone2' then new_buyer.phone2 := nullif(p_patch->>'phone2',''); end if;
    if p_patch ? 'metaLink' then new_buyer.meta_link := nullif(p_patch->>'metaLink',''); end if;
    if p_patch ? 'whatsappLink' then new_buyer.whatsapp_link := nullif(p_patch->>'whatsappLink',''); end if;
    if p_patch ? 'cityId' then new_buyer.city_id := (p_patch->>'cityId')::uuid; end if;
    if p_patch ? 'areaId' then new_buyer.area_id := (p_patch->>'areaId')::uuid; end if;
    if p_patch ? 'address' then new_buyer.address := nullif(btrim(p_patch->>'address'),''); end if;
    if p_patch ?| array['cityId','areaId','deliveryCharge'] then
      select c.name,case when a.name in ('الخلة','خلة الفرجان','النجيلة') then 20 else 15 end
        into chosen_city,chosen_fee
        from public.cities c join public.areas a on a.city_id=c.id
        where c.id=new_buyer.city_id and a.id=new_buyer.area_id and c.is_active and a.is_active
          and (c.name='طرابلس (خاصة)' or a.mayar_subzone_id is not null);
      if not found or (booked.courier_id is not null) <> (chosen_city='طرابلس (خاصة)') or
        chosen_city in ('طرابلس','طرابلس صباحا','المعيار سبيد') then
        raise exception 'ADORA_EDIT_DELIVERY_REQUIRES_REVIEW';
      end if;
      if booked.courier_id is not null then
        if booked.shipping_fee>0 and chosen_fee<>booked.shipping_fee and
          ((p_patch->>'deliveryCharge')::numeric is distinct from chosen_fee or bank_confirmed) then
          raise exception 'ADORA_EDIT_DELIVERY_REQUIRES_REVIEW';
        end if;
        if p_patch ? 'deliveryCharge' and ((p_patch->>'deliveryCharge')::numeric is distinct from
          case when booked.shipping_fee>0 then chosen_fee else 0 end) then raise exception 'INVALID_ADORA_DELIVERY_CHARGE'; end if;
        next_delivery_fee := case when booked.shipping_fee>0 then chosen_fee else 0 end;
      elsif p_patch ? 'deliveryCharge' then
        raise exception 'ADORA_MAYAR_CHARGE_MANAGED_EXTERNALLY';
      end if;
    end if;
    if length(new_buyer.address)>500 then raise exception 'INVALID_ADORA_EDIT_ADDRESS'; end if;
    if new_buyer.name is null or length(new_buyer.name)>200 or
      new_buyer.phone is null or new_buyer.phone !~ '^09[0-9]{8}$' or
      (new_buyer.phone2 is not null and (new_buyer.phone2 !~ '^09[0-9]{8}$' or new_buyer.phone2=new_buyer.phone)) then
      raise exception 'INVALID_ADORA_EDIT_CUSTOMER';
    end if;
    if new_buyer is distinct from buyer then
      insert into public.customers(name,phone,phone2,city_id,area_id,address,meta_link,whatsapp_link)
      values(new_buyer.name,new_buyer.phone,new_buyer.phone2,new_buyer.city_id,new_buyer.area_id,new_buyer.address,new_buyer.meta_link,new_buyer.whatsapp_link)
      returning id into customer_ref;
    end if;
  end if;
  if p_patch ? 'collectionTotal' and (booked.courier_id is null or
    (p_patch->>'collectionTotal')::numeric is distinct from coalesce(target_total,booked.total_amount)+coalesce(next_delivery_fee,0)) then
    raise exception 'INVALID_ADORA_COLLECTION_TOTAL';
  end if;
  update public.orders set customer_id=customer_ref, shipping_fee=next_delivery_fee,
    total_amount=coalesce(target_total,booked.total_amount), total_cost=coalesce(new_cost,booked.total_cost),
    notes=case when p_patch ? 'notes' then p_patch->>'notes' else booked.notes end,
    adora_mutation_revision=booked.adora_mutation_revision+1
    where id=booked.id;
  return jsonb_build_object('deleted',false,'orderCode',booked.order_code,'revision',booked.adora_mutation_revision+1);
end;
$$;

CREATE OR REPLACE FUNCTION public.adora_cancel_echo_order(p_page text, p_mid text, p_claim uuid, p_sale_mid text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  event public.adora_order_echo_inbox%rowtype;
  sale public.adora_order_echo_inbox%rowtype;
  booked public.orders%rowtype;
  sale_mid text;
  outcome jsonb;
  keep_make_order boolean := false;
begin
  select * into event from public.adora_order_echo_inbox e
    where e.page_id = p_page and e.mid = p_mid for update;
  if not found or p_claim is null or event.claim_token is distinct from p_claim
    or event.state <> 'processing' or event.classification->>'kind' is distinct from 'cancel' then
    raise exception 'CANCELLATION_CLAIM_REQUIRED';
  end if;
  if event.result ? 'cancelledSaleMid' then return event.result; end if;

  select case when e.state='completed' then coalesce(e.result->>'modifiedSaleMid',e.mid) else e.mid end
    into sale_mid from public.adora_order_echo_inbox e
    where e.page_id=p_page and e.psid=event.psid and e.mid=p_sale_mid and e.sent_at<event.sent_at;
  select * into sale from public.adora_order_echo_inbox e
    where e.page_id = p_page and e.psid = event.psid and e.mid = sale_mid
      and e.classification->>'kind' = 'candidate' and e.sent_at < event.sent_at for update;
  if not found or exists (
    select 1 from public.adora_order_echo_inbox e
    where e.page_id = p_page and e.psid = event.psid and e.mid <> sale_mid
      and e.sent_at >= sale.sent_at and e.sent_at <= event.sent_at
      and e.classification->>'kind' in ('candidate', 'review', 'modify')
      and not (e.state='completed' and coalesce(e.result->>'modifiedSaleMid','')=sale_mid)
  ) then raise exception 'CANCELLATION_TARGET_NOT_VERIFIED'; end if;

  if sale.state <> 'purged' then
    if sale.order_id is null then raise exception 'CANCELLATION_ORDER_NOT_FOUND'; end if;
    -- Keep lock ordering consistent with order creation and the ERP purge.
    lock table public.orders in share row exclusive mode;
    select * into booked from public.orders o where o.id = sale.order_id and o.adora_echo_managed for update;
    if not found or booked.status <> 'new' or sale.shipment_started_at is not null
      or sale.shipment_confirmed_at is not null or booked.mayar_id is not null
      or booked.mayar_shipment_id is not null or nullif(booked.mayar_code, '') is not null
      or nullif(booked.mayar_shipment_code, '') is not null then
      raise exception 'CANCELLATION_ORDER_REQUIRES_REVIEW';
    end if;
    select exists (
      select 1 from public.customers buyer
      join public.customers peer on (peer.phone in (buyer.phone, buyer.phone2)
        or peer.phone2 in (buyer.phone, buyer.phone2))
      join public.orders other on other.customer_id = peer.id
      where buyer.id = booked.customer_id and other.id <> booked.id and other.status in ('new', 'shipped')
    ) into keep_make_order;
    perform public.adora_purge_pilot_order(booked.id, true, null);
  else
    -- A different cancellation MID may resume a previous cancellation.
    select coalesce(bool_or((e.result->>'keepMakeOrder')::boolean), true)
      into keep_make_order
      from public.adora_order_echo_inbox e
      where e.page_id = p_page and e.psid = event.psid and e.result->>'cancelledSaleMid' = sale.mid;
  end if;

  outcome := jsonb_build_object('cancelledSaleMid', sale.mid, 'orderCode',
    coalesce(booked.order_code, sale.purged_order_code), 'keepMakeOrder', keep_make_order);
  update public.adora_order_echo_inbox e set result = outcome
    where e.page_id = p_page and e.mid = p_mid;
  return outcome;
end;
$function$;

CREATE OR REPLACE FUNCTION public.adora_create_echo_order(p_page text, p_mid text, p_claim uuid, p_actor uuid, p_order jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
  selection boolean;
  intended integer;
  min_price numeric;
  max_price numeric;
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
  selection := coalesce(event.classification->'selection' = 'true'::jsonb, false);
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
    where o.status = 'new' and not (
      o.id::text is not distinct from p_order->>'closedOrderId' and o.printed_at is not null and exists (
        select 1 from public.adora_order_echo_inbox owned where owned.order_id=o.id and owned.page_id=p_page
          and owned.psid=event.psid and owned.sent_at<event.sent_at)) and (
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
    min_price := least(min_price, variant.sale_price);
    max_price := greatest(max_price, variant.sale_price);
  end loop;
  if selection then
    if not private or total <= fee or total - fee > catalog_total
      or (min_price <> max_price and total - fee <> catalog_total) then
      raise exception 'SELECTION_AMOUNT_NOT_CONFIRMED';
    end if;
    intended := case when min_price = max_price then ceil((total - fee) / min_price)::integer else pieces end;
    if intended is distinct from (plan->>'selectionIntendedQuantity')::integer or exists (
      select 1 from jsonb_to_recordset(cart) x(variant_id uuid, sale_price numeric)
      join public.product_variants v on v.id = x.variant_id
      where case when min_price = max_price then x.sale_price * intended <> total - fee
        else x.sale_price <> v.sale_price end
    ) then raise exception 'SELECTION_AMOUNT_NOT_CONFIRMED'; end if;
    product_total := total - fee;
    -- Match calculateSelectionTotal by counting pieces in cart order.
    select sum(x.cost_price * least(x.quantity, greatest(intended - x.prior_pieces, 0))) into cost_total
    from (
      select i.*, coalesce(sum(i.quantity) over (order by i.cart_position
        rows between unbounded preceding and 1 preceding), 0) as prior_pieces
      from rows from (jsonb_to_recordset(cart) as (quantity integer, cost_price numeric))
        with ordinality as i(quantity, cost_price, cart_position)
    ) x;
    bank := 0;
  else
    if product_total <> greatest(total - fee, 0) then raise exception 'COLLECTION_MISMATCH'; end if;
    if product_total > 0 and exists (
      select 1 from jsonb_to_recordset(cart) x(variant_id uuid, sale_price numeric)
      join public.product_variants v on v.id = x.variant_id
      having count(distinct v.sale_price) > 1 and bool_or(x.sale_price <> v.sale_price)
    ) then raise exception 'UNIT_PRICE_ALLOCATION_NOT_CONFIRMED'; end if;
    bank := case when total = 0 then catalog_total + fee when total = fee then catalog_total else 0 end;
  end if;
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
    mayar_bank_transfer_recorded, exchange_return_received, created_by, adora_echo_managed, created_at,
    is_trial_order, trial_status, trial_due_at, notes
  ) values (
    store, customer, courier, code, 'new', product_total, cost_total, case when private then collected else 0 end,
    'full_delivery', case when private then 1 else pieces end, 0, true,
    not private and total = 0, case when not private and total = 0 then fee else 0 end,
    case when private then 0 else bank end, not private and bank > 0, false, p_actor, true, event.sent_at,
    selection, case when selection then 'open' else null end,
    case when selection then now() + interval '10 hours' else null end,
    case when selection then '[طلب اختيار] العدد المتوقع شراؤه: ' || intended else null end
  ) returning id into created_order_id;

  for item in select * from jsonb_to_recordset(cart)
    x(variant_id uuid, quantity integer, sale_price numeric, cost_price numeric)
  loop
    if selection then
      select * into strict variant from public.product_variants v where v.id = item.variant_id;
    end if;
    insert into public.order_items
      (order_id, variant_id, quantity, unit_price, unit_cost, is_trial_item, trial_group_key, trial_kept)
      values (created_order_id, item.variant_id, item.quantity, item.sale_price, item.cost_price, selection,
        case when selection then variant.product_id || '-' || variant.color else null end, false);
    update public.product_variants v set stock_quantity = v.stock_quantity - item.quantity
      where v.id = item.variant_id returning * into variant;
    insert into public.inventory_movements
      (variant_id, movement_type, quantity_change, quantity_before, quantity_after, reason)
      values (item.variant_id, case when selection then 'selection_send' else 'sale' end, -item.quantity, variant.stock_quantity + item.quantity,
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
$function$;
