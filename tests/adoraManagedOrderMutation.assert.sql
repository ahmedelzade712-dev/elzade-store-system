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
  begin
    perform adora_mutate_managed_order(order1,actor,1,'{"delete":true,"inventoryConfirmed":true}');
    raise exception 'unconfirmed shipment deletion succeeded';
  exception when raise_exception then
    if sqlerrm <> 'MAYAR_CANCELLATION_CONFIRMATION_REQUIRED' then raise; end if;
  end;
  result := adora_mutate_managed_order(order1,actor,1,'{"delete":true,"inventoryConfirmed":true,"cancelledMayarCode":"SHIP42"}');
  if result->>'deleted' <> 'true' or not exists(select 1 from adora_order_echo_inbox where state='purged') or
    (select stock_quantity from product_variants where id=old_variant) <> 4 or
    (select stock_quantity from product_variants where id=new_variant) <> 3 then
    raise exception 'verified deletion did not use purge';
  end if;
end;
$$;
