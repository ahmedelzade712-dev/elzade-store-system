do $$
declare
  actor uuid := gen_random_uuid();
  outsider uuid := gen_random_uuid();
  store uuid := gen_random_uuid();
  customer uuid := gen_random_uuid();
  order1 uuid := gen_random_uuid();
  product uuid := gen_random_uuid();
  old_variant uuid := '00000000-0000-0000-0000-000000000001';
  new_variant uuid := '00000000-0000-0000-0000-000000000002';
  edit_claim uuid := gen_random_uuid();
  cancel_claim uuid := gen_random_uuid();
  private_order uuid := gen_random_uuid();
  mayar_order uuid := gen_random_uuid();
  shipment_expense uuid := gen_random_uuid();
  city uuid := gen_random_uuid();
  area uuid := gen_random_uuid();
  higher_fee_area uuid := gen_random_uuid();
  patch jsonb;
  result jsonb;
begin
  insert into profiles values (actor,'employee',store,true),(outsider,'employee',gen_random_uuid(),true);
  insert into customers(id,name,phone,phone2) values (customer,'Fixture','0912345678','0923456789');
  insert into orders(id,status,adora_echo_managed,store_id,customer_id,order_code,total_amount,total_cost,
    mayar_status,mayar_parcel_type,mayar_bank_transfer_amount,mayar_bank_transfer_recorded,mayar_shipment_code,mayar_shipment_id)
  values(order1,'new',true,store,customer,'A100',180,60,'sent','full_delivery',0,false,'SHIP42',42);
  insert into adora_order_echo_inbox(order_id,state,shipment_started_at,shipment_confirmed_at) values (order1,'completed',now(),now());
  insert into products values(product,true);
  insert into product_variants values(old_variant,product,store,true,2,30),(new_variant,product,store,true,0,40);
  insert into order_items values(order1,old_variant,2,90,30);
  patch := jsonb_build_object('cart',jsonb_build_array(
    jsonb_build_object('variant_id',old_variant,'quantity',1,'unit_price',90),
    jsonb_build_object('variant_id',new_variant,'quantity',1,'unit_price',90)),
    'phone','0911111111');
  begin
    perform adora_mutate_managed_order(order1,outsider,0,patch);
    raise exception 'outside-store edit succeeded';
  exception when raise_exception then
    if sqlerrm <> 'ADORA_MUTATION_FORBIDDEN' then raise; end if;
  end;
  begin
    perform adora_mutate_managed_order(order1,actor,0,patch);
    raise exception 'insufficient-stock edit succeeded';
  exception when raise_exception then
    if sqlerrm <> 'INSUFFICIENT_STOCK' then raise; end if;
  end;
  if (select stock_quantity from product_variants where id=old_variant) <> 2
    or exists(select 1 from inventory_movements) then raise exception 'inventory did not roll back'; end if;
  update product_variants set stock_quantity=3 where id=new_variant;
  result := adora_mutate_managed_order(order1,actor,0,patch);
  if result->>'revision' <> '1' or
    not exists (select 1 from orders where id=order1 and order_code='A100' and total_amount=180 and total_cost=70
      and mayar_shipment_code='SHIP42' and mayar_shipment_id=42 and customer_id<>customer) or
    (select phone from customers where id=customer) <> '0912345678' or
    (select phone2 from customers where id=(select customer_id from orders where id=order1)) <> '0923456789' or
    (select stock_quantity from product_variants where id=old_variant) <> 3 or
    (select stock_quantity from product_variants where id=new_variant) <> 2 or
    (select count(*) from inventory_movements) <> 2 then raise exception 'edit invariants failed'; end if;
  begin
    perform adora_mutate_managed_order(order1,actor,0,patch);
    raise exception 'stale edit succeeded';
  exception when raise_exception then
    if sqlerrm <> 'ADORA_ORDER_CHANGED' then raise; end if;
  end;
  perform mayar_apply_status_batch(jsonb_build_array(jsonb_build_object(
    'id',order1,'shipment_id',42,'expected_store',store,'expected_total',180,
    'expected_parcel','full_delivery','expected_bank_recorded',false,
    'expected_adora_mutation_revision',0,'mark_delivered',true,'transactions','[]'::jsonb)));
  if (select status from orders where id=order1) <> 'new' then raise exception 'stale settlement succeeded'; end if;
  update orders set mayar_bank_transfer_recorded=true,mayar_bank_transfer_amount=180 where id=order1;
  begin
    perform adora_mutate_managed_order(order1,actor,1,jsonb_build_object('productsTotal',100,'cart',
      jsonb_build_array(jsonb_build_object('variant_id',new_variant,'quantity',1,'unit_price',100))));
    raise exception 'incompatible prepaid edit succeeded';
  exception when raise_exception then
    if sqlerrm <> 'ADORA_EDIT_TOTAL_REQUIRES_REVIEW' then raise; end if;
  end;
  insert into adora_order_echo_inbox(mid,state,claim_token,sent_at,classification)
    values ('edit','processing',edit_claim,now()+interval '1 minute','{"kind":"modify"}');
  perform adora_apply_claimed_order_edit('page','edit',edit_claim,order1,actor,1,'{"phone":"0912222222"}');
  if not exists(select 1 from adora_order_echo_inbox e where e.mid='edit' and e.state='completed' and
    e.order_id is null and e.claim_token is null and e.result->>'modifiedSaleMid'='sale') or not exists(
    select 1 from adora_order_echo_inbox where mid='sale' and order_id=order1) then
    raise exception 'edit would lose original order ownership';
  end if;
  begin
    perform adora_apply_claimed_order_edit('page','edit',edit_claim,order1,actor,2,'{"phone":"0913333333"}');
    raise exception 'edit replay succeeded';
  exception when raise_exception then
    if sqlerrm <> 'ADORA_EDIT_CLAIM_REQUIRED' then raise; end if;
  end;
  begin
    perform adora_mutate_managed_order(order1,actor,2,'{"delete":true,"inventoryConfirmed":true}');
    raise exception 'unconfirmed shipment deletion succeeded';
  exception when raise_exception then
    if sqlerrm <> 'MAYAR_CANCELLATION_CONFIRMATION_REQUIRED' then raise; end if;
  end;
  result := adora_mutate_managed_order(order1,actor,2,'{"delete":true,"inventoryConfirmed":true,"cancelledMayarCode":"SHIP42"}');
  if result->>'deleted' <> 'true' or not exists(select 1 from adora_order_echo_inbox where state='purged') or
    (select stock_quantity from product_variants where id=old_variant) <> 4 or
    (select stock_quantity from product_variants where id=new_variant) <> 3 then
    raise exception 'verified deletion did not use purge';
  end if;
  insert into cities values(city,'طرابلس (خاصة)',true,null);
  insert into areas values(area,city,'تاجوراء',true,null);
  insert into areas values(higher_fee_area,city,'الخله',true,null);
  insert into orders(id,status,adora_echo_managed,store_id,customer_id,courier_id,order_code,total_amount,total_cost,shipping_fee,
    mayar_status,mayar_parcel_type,mayar_bank_transfer_amount,mayar_bank_transfer_recorded)
  values(private_order,'new',true,store,customer,gen_random_uuid(),'A101',90,30,15,'pending','full_delivery',0,false);
  insert into order_items values(private_order,old_variant,1,90,30);
  insert into adora_order_echo_inbox(order_id,mid,psid,sent_at,state,classification)
    values(private_order,'private-sale','private-customer',now(),'completed','{"kind":"candidate"}');
  insert into adora_order_echo_inbox(mid,psid,sent_at,state,claim_token,classification)
    values('address-edit','private-customer',now()+interval '1 minute','processing',edit_claim,'{"kind":"modify"}');
  perform adora_apply_claimed_order_edit('page','address-edit',edit_claim,private_order,actor,0,
    jsonb_build_object('cityId',city,'areaId',area,'address','تاجوراء','collectionTotal',105));
  if not exists(select 1 from orders o join customers c on c.id=o.customer_id
    where o.id=private_order and c.city_id=city and c.area_id=area and c.address='تاجوراء') then
    raise exception 'address edit failed';
  end if;
  insert into adora_order_echo_inbox(mid,psid,sent_at,state,claim_token,classification)
    values('fee-edit','private-customer',now()+interval '90 seconds','processing',edit_claim,'{"kind":"modify"}');
  perform adora_apply_claimed_order_edit('page','fee-edit',edit_claim,private_order,actor,1,
    jsonb_build_object('cityId',city,'areaId',higher_fee_area,'address','الخلة',
      'deliveryCharge',20,'collectionTotal',105,'productsTotal',85,
      'cart',jsonb_build_array(jsonb_build_object('variant_id',old_variant,'quantity',1,'unit_price',85))));
  if not exists(select 1 from orders o join customers c on c.id=o.customer_id
    where o.id=private_order and c.area_id=higher_fee_area and o.total_amount=85 and o.shipping_fee=20) then
    raise exception 'fee change did not preserve total collection';
  end if;
  insert into adora_order_echo_inbox(mid,psid,sent_at,state,claim_token,classification)
    values('cancel','private-customer',now()+interval '2 minutes','processing',cancel_claim,'{"kind":"cancel"}');
  result := adora_cancel_echo_order('page','cancel',cancel_claim,'fee-edit');
  if result->>'cancelledSaleMid' <> 'private-sale' or exists(select 1 from orders where id=private_order) then
    raise exception 'cancellation did not follow the edit to its order-owning MID';
  end if;
  insert into orders(id,status,adora_echo_managed,store_id,customer_id,order_code,total_amount,total_cost,
    mayar_status,mayar_parcel_type,mayar_bank_transfer_amount,mayar_bank_transfer_recorded,mayar_shipment_code,mayar_shipment_id)
  values(mayar_order,'new',true,store,customer,'A102',180,60,'sent','full_delivery',0,false,'MAY43',43);
  insert into order_items values(mayar_order,old_variant,2,90,30);
  insert into financial_transactions(id,store_id,order_id,transaction_type,direction,category,amount,source_key)
    values(shipment_expense,store,mayar_order,'expense','debit','shipping',25,'order:'||mayar_order||':mayar_included_shipping');
  insert into adora_order_echo_inbox(order_id,mid,psid,sent_at,state,classification,shipment_started_at,shipment_confirmed_at,result)
    values(mayar_order,'mayar-sale','mayar-customer',now(),'completed','{"kind":"candidate"}',now(),now(),
      '{"labelAttachment":{"state":"confirmed","labelId":"155"}}');
  insert into adora_order_echo_inbox(mid,psid,sent_at,state,claim_token,classification)
    values('mayar-edit','mayar-customer',now()+interval '1 minute','processing',edit_claim,'{"kind":"modify"}');
  perform adora_apply_claimed_order_edit('page','mayar-edit',edit_claim,mayar_order,actor,0,'{"phone":"0914444444"}');
  if not exists(select 1 from orders where id=mayar_order and mayar_shipment_id=43 and mayar_shipment_code='MAY43') then
    raise exception 'edit replaced the existing shipment';
  end if;
  insert into adora_order_echo_inbox(mid,psid,sent_at,state,claim_token,classification)
    values('mayar-cancel','mayar-customer',now()+interval '2 minutes','processing',cancel_claim,'{"kind":"cancel"}');
  update orders set printed_at=now() where id=mayar_order;
  begin
    perform adora_cancel_echo_order('page','mayar-cancel',cancel_claim,'mayar-edit');
    raise exception 'printed order cancelled';
  exception when raise_exception then
    if sqlerrm <> 'CANCELLATION_ORDER_REQUIRES_REVIEW' then raise; end if;
  end;
  update orders set printed_at=null where id=mayar_order;
  update adora_order_echo_inbox set shipment_confirmed_at=null where mid='mayar-sale';
  begin
    perform adora_cancel_echo_order('page','mayar-cancel',cancel_claim,'mayar-edit');
    raise exception 'uncertain shipment order cancelled';
  exception when raise_exception then
    if sqlerrm <> 'CANCELLATION_ORDER_REQUIRES_REVIEW' then raise; end if;
  end;
  update adora_order_echo_inbox set shipment_confirmed_at=now() where mid='mayar-sale';
  result := adora_cancel_echo_order('page','mayar-cancel',cancel_claim,'mayar-edit');
  if result->>'cancelledSaleMid' <> 'mayar-sale' or result->>'carrierCancellation' <> 'owner_managed' or
    result->'mayarShipment'->>'shipmentCode' <> 'MAY43' or result->'mayarShipment'->>'shipmentId' <> '43'
    or exists(select 1 from orders where id=mayar_order)
    or not exists(select 1 from adora_order_echo_inbox e where mid='mayar-sale' and e.result->'labelAttachment'->>'labelId'='155')
    or (select count(*) from financial_transactions where reversed_transaction_id=shipment_expense and direction='credit' and amount=25)<>1
    then raise exception 'confirmed Mayar cancellation invariants failed'; end if;
  perform adora_cancel_echo_order('page','mayar-cancel',cancel_claim,'mayar-edit');
  if (select count(*) from inventory_return_guards where return_key like '%:'||mayar_order||':%')<>1 then
    raise exception 'Mayar cancellation restored stock more than once'; end if;
  perform mayar_apply_status_batch(jsonb_build_array(jsonb_build_object(
    'id',mayar_order,'shipment_id',43,'expected_store',store,'expected_total',180,
    'expected_parcel','full_delivery','expected_bank_recorded',false,'expected_adora_mutation_revision',1,
    'mark_delivered',true,'transactions',jsonb_build_array(jsonb_build_object('order_id',mayar_order,'amount',180,'source_key','late-carrier-credit')))));
  if exists(select 1 from orders where id=mayar_order) or
    exists(select 1 from financial_transactions where source_key='late-carrier-credit') then
    raise exception 'late carrier synchronization changed a cancelled order'; end if;
end;
$$;
