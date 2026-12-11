-- Only the verified echo cancellation may delegate carrier cancellation to the owner.
CREATE FUNCTION public.adora_purge_order_transaction(p_order_id uuid, p_confirm_inventory boolean, p_cancelled_mayar_code text, p_owner_handles_carrier boolean)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
  ) and (carrier_code is null or (case when p_owner_handles_carrier is true
    then event.shipment_confirmed_at is null else carrier_code is distinct from p_cancelled_mayar_code end)) then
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
    result = coalesce(e.result, '{}'::jsonb) || jsonb_build_object(
      'confirmed_cancelled_mayar_code', case when p_owner_handles_carrier is true then null else carrier_code end,
      'mayarShipment', jsonb_build_object('code',carrier_code,'mayarCode',booked.mayar_code,
        'shipmentCode',booked.mayar_shipment_code,'id',booked.mayar_id,'shipmentId',booked.mayar_shipment_id),
      'carrierCancellation', case when carrier_code is not null and p_owner_handles_carrier is true
        then 'owner_managed' when carrier_code is not null then 'erp_confirmation' else 'not_applicable' end)
    where e.page_id = event.page_id and e.mid = event.mid;
  delete from public.orders o where o.id = booked.id;
  return true;
end;
$function$;
revoke all on function public.adora_purge_order_transaction(uuid,boolean,text,boolean) from public, anon, authenticated;
grant execute on function public.adora_purge_order_transaction(uuid,boolean,text,boolean) to service_role;

create or replace function public.adora_purge_pilot_order(p_order_id uuid, p_confirm_inventory boolean, p_cancelled_mayar_code text default null)
returns boolean language sql security invoker set search_path = ''
as $$
  select public.adora_purge_order_transaction(p_order_id,p_confirm_inventory,p_cancelled_mayar_code,false)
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
  perform pg_advisory_xact_lock(hashtextextended('mayar-status-batch', 0));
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
    if not found or booked.status <> 'new' or booked.printed_at is not null
      or booked.mayar_status='sending' or booked.mayar_delivery_result is not null
      or (booked.courier_id is null and (
        sale.shipment_started_at is not null or sale.shipment_confirmed_at is not null or
        booked.mayar_id is not null or booked.mayar_shipment_id is not null or
        nullif(booked.mayar_code,'') is not null or nullif(booked.mayar_shipment_code,'') is not null
      ) and (sale.shipment_confirmed_at is null or
        coalesce(nullif(booked.mayar_shipment_code,''),nullif(booked.mayar_code,'')) is null)) then
      raise exception 'CANCELLATION_ORDER_REQUIRES_REVIEW';
    end if;
    select exists (
      select 1 from public.customers buyer
      join public.customers peer on (peer.phone in (buyer.phone, buyer.phone2)
        or peer.phone2 in (buyer.phone, buyer.phone2))
      join public.orders other on other.customer_id = peer.id
      where buyer.id = booked.customer_id and other.id <> booked.id and other.status in ('new', 'shipped')
    ) into keep_make_order;
    perform public.adora_purge_order_transaction(booked.id, true, null, true);
  else
    -- A different cancellation MID may resume a previous cancellation.
    select coalesce(bool_or((e.result->>'keepMakeOrder')::boolean), true)
      into keep_make_order
      from public.adora_order_echo_inbox e
      where e.page_id = p_page and e.psid = event.psid and e.result->>'cancelledSaleMid' = sale.mid;
  end if;

  outcome := jsonb_build_object('cancelledSaleMid', sale.mid, 'orderCode',
    coalesce(booked.order_code, sale.purged_order_code), 'keepMakeOrder', keep_make_order);
  select outcome || jsonb_build_object('cancelledOrderId',e.purged_order_id,
      'mayarShipment',e.result->'mayarShipment','carrierCancellation',e.result->'carrierCancellation') into outcome
    from public.adora_order_echo_inbox e where e.page_id=p_page and e.mid=sale.mid;
  update public.adora_order_echo_inbox e set result = outcome
    where e.page_id = p_page and e.mid = p_mid;
  return outcome;
end;
$function$;

CREATE OR REPLACE FUNCTION public.adora_mutate_managed_order(p_order_id uuid, p_actor uuid, p_expected_revision bigint, p_patch jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
      select c.name,case when translate(a.name,'ةىأإآٱ','هياااا') in ('الخله','خله الفرجان','النجيله') then 20 else 15 end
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
          ((p_patch->>'deliveryCharge')::numeric is distinct from chosen_fee or not (p_patch ? 'collectionTotal')) then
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
$function$;
