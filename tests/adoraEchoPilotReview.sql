do $$
declare
  private_id uuid := (select order_id from adora_order_echo_inbox where mid='private-cash');
  carrier_order_id uuid := (select order_id from adora_order_echo_inbox where mid='mayar-prepaid');
  private_code text := (select order_code from orders where id=private_id);
  carrier_erp_code text := (select order_code from orders where id=carrier_order_id);
  original_credit uuid := (select id from financial_transactions where order_id=carrier_order_id);
  original_code_floor bigint;
  buyer_id uuid := (select customer_id from orders where id=private_id);
  other_order uuid;
  msg text;
begin
  -- Verify dates and the exact free-text address consumed by the ERP and carrier.
  if exists (select 1 from orders o join adora_order_echo_inbox e on e.order_id=o.id where o.created_at <> e.sent_at)
    or exists (select 1 from financial_transactions f join adora_order_echo_inbox e on e.order_id=f.order_id where f.occurred_at <> e.sent_at)
    or (select address from customers where id=buyer_id) <> 'طرابلس (خاصة) - الفرناج'
    or (select c.address from customers c join orders o on o.customer_id=c.id where o.id=carrier_order_id) <> 'بنغازي - الليثي'
    then raise exception 'Sale timestamp or address was not persisted'; end if;

  -- A later echo protects the same hand-applied workflow label.
  update adora_order_echo_inbox set make_order_label_id='100' where mid='private-cash';
  if adora_make_order_cleanup_allowed('1','2','private-cash') then raise exception 'Newer echo ignored'; end if;
  update adora_order_echo_inbox set make_order_label_id='100' where mid='delivery-only';
  update adora_order_echo_inbox set sent_at=sent_at - interval '1 day' where mid in ('rollback','late-rollback');
  if not adora_make_order_cleanup_allowed('1','2','delivery-only') then raise exception 'Latest eligible make order not recognized'; end if;
  insert into orders(store_id,customer_id,order_code)
    select store_id,buyer_id,'A900' from orders where id=private_id returning id into other_order;
  if adora_make_order_cleanup_allowed('1','2','delivery-only') then raise exception 'Open manual order ignored'; end if;
  delete from orders where id=other_order;

  begin
    delete from orders where id=private_id;
    raise exception 'Expected foreign key protection';
  exception when foreign_key_violation then null;
  end;
  update orders set mayar_code='test41' where id=carrier_order_id;
  update adora_order_echo_inbox set shipment_started_at=now() where mid='mayar-prepaid';
  begin
    perform adora_purge_pilot_order(carrier_order_id, true, 'wrong');
    raise exception 'Expected carrier cancellation confirmation';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'MAYAR_CANCELLATION_CONFIRMATION_REQUIRED' then raise; end if;
  end;
  begin
    perform adora_purge_pilot_order(private_id, false);
    raise exception 'Expected physical inventory confirmation';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'PHYSICAL_INVENTORY_CONFIRMATION_REQUIRED' then raise; end if;
  end;

  if not adora_purge_pilot_order(carrier_order_id, true, 'test41') then raise exception 'Carrier cleanup did not run'; end if;
  if adora_purge_pilot_order(carrier_order_id, true, 'test41') then raise exception 'Carrier cleanup ran twice'; end if;
  if exists (select 1 from orders where id=carrier_order_id)
    or not exists (select 1 from adora_order_echo_inbox where mid='mayar-prepaid'
      and state='purged' and order_id is null and purged_order_id=carrier_order_id and purged_order_code=carrier_erp_code)
    or (select count(*) from financial_transactions where reversed_transaction_id=original_credit and order_id is null
      and amount=345 and direction='debit') <> 1
    or (select stock_quantity from product_variants where size='XL') <> 6
    or (select stock_quantity from product_variants where size='L') <> 10
    then raise exception 'Carrier cleanup, reversal, stock, or idempotency failed'; end if;

  if not adora_purge_pilot_order(private_id, true) then raise exception 'Private cleanup failed'; end if;
  insert into adora_order_echo_inbox(page_id,mid,psid,sent_at,classification)
    values('1','private-cash','2',now(),'{}') on conflict(page_id,mid) do nothing;
  if not exists(select 1 from adora_order_echo_inbox where mid='private-cash' and purged_order_code=private_code and state='purged')
    or adora_latest_purged_order_number() <> substring(carrier_erp_code from 2)::bigint
    or exists(select 1 from adora_claim_echo('1','2') where mid in ('private-cash','mayar-prepaid'))
    then raise exception 'Cleanup lost MID or order-code reservation'; end if;
end;
$$;
