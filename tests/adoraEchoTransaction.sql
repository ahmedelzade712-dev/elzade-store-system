\set ON_ERROR_STOP on
begin;
create role anon;
create role authenticated;
create role service_role;
create table public.stores(id uuid primary key, name text, is_active boolean);
create table public.cities(id uuid primary key, name text, is_active boolean, mayar_zone_id integer);
create table public.areas(id uuid primary key, city_id uuid references cities, name text, is_active boolean, mayar_subzone_id integer);
create table public.couriers(id uuid primary key default gen_random_uuid(), is_active boolean, sort_order integer);
create table public.profiles(id uuid primary key);
create table public.customers(id uuid primary key default gen_random_uuid(), name text not null, phone text not null, phone2 text, city_id uuid references cities, area_id uuid references areas, meta_link text, address text);
create type public.order_status as enum ('new','shipped','delivered','partial_delivered','returned');
create table public.orders(
  id uuid primary key default gen_random_uuid(), store_id uuid not null references stores,
  customer_id uuid not null references customers, courier_id uuid references couriers,
  order_code text not null unique, status order_status not null default 'new',
  total_amount numeric(12,2), total_cost numeric(12,2), shipping_fee numeric(12,2),
  created_by uuid references profiles, mayar_parcel_type text not null default 'full_delivery',
  mayar_sent_pieces_count integer not null default 1, mayar_return_pieces_count integer not null default 0,
  mayar_openable boolean not null default true, mayar_shipping_included boolean not null default false,
  mayar_shipping_amount numeric not null default 0, mayar_bank_transfer_amount numeric not null default 0,
  mayar_bank_transfer_recorded boolean not null default false, exchange_return_received boolean not null default false,
  created_at timestamptz default now(), mayar_delivery_result text, mayar_id integer, mayar_shipment_id integer,
  mayar_code text, mayar_shipment_code text, exchange_original_order_id uuid references orders,
  is_trial_order boolean, trial_status text, trial_due_at timestamptz, notes text
);
create table public.products(id uuid primary key, store_id uuid references stores, is_active boolean);
create table public.product_variants(
  id uuid primary key, store_id uuid references stores, product_id uuid references products,
  color text, size text, is_active boolean, stock_quantity integer not null, sale_price numeric, cost_price numeric
);
create table public.agent_product_codes(code text primary key, product_id uuid references products, color_name text, is_active boolean);
create table public.order_items(
  id uuid primary key default gen_random_uuid(), order_id uuid not null references orders on delete cascade,
  variant_id uuid not null references product_variants, quantity integer not null,
  unit_price numeric(12,2) not null, unit_cost numeric(12,2) not null, is_trial_item boolean, trial_kept boolean,
  trial_group_key text
);
create table public.inventory_movements(
  id uuid primary key default gen_random_uuid(), variant_id uuid not null references product_variants,
  movement_type text not null, quantity_change integer not null,
  quantity_before integer not null, quantity_after integer not null, reason text
);
create table public.financial_transactions(
  id uuid primary key default gen_random_uuid(), store_id uuid references stores,
  order_id uuid references orders on delete set null, transaction_type text, direction text, category text,
  amount numeric check (amount >= 0), description text, source_key text unique,
  is_system_generated boolean, occurred_at timestamptz, metadata jsonb,
  reversed_transaction_id uuid references financial_transactions
);
create table public.order_returns(order_id uuid references orders on delete restrict);
create table public.inventory_return_guards(return_key text primary key);
create function public.restore_inventory_once(
  p_return_key text, p_variant_id uuid, p_quantity integer, p_movement_type text, p_reason text
) returns boolean language plpgsql set search_path = public as $$
declare before_stock integer;
begin
  insert into inventory_return_guards values (p_return_key) on conflict do nothing;
  if not found then return false; end if;
  select stock_quantity into strict before_stock from product_variants where id=p_variant_id for update;
  update product_variants set stock_quantity=before_stock+p_quantity where id=p_variant_id;
  insert into inventory_movements(variant_id,movement_type,quantity_change,quantity_before,quantity_after,reason)
    values(p_variant_id,p_movement_type,p_quantity,before_stock,before_stock+p_quantity,p_reason);
  return true;
end;
$$;
create table public.adora_order_echo_inbox(
  page_id text not null, mid text not null, psid text not null, sent_at timestamptz not null,
  received_at timestamptz not null default now(), classification jsonb not null,
  state text not null default 'received' check (state in ('received','processing','dry_run_ready','review','retry')),
  attempts integer not null default 0, claim_token uuid, claimed_at timestamptz, finished_at timestamptz,
  reason text, result jsonb, primary key (page_id, mid)
);

\ir ../supabase/migrations/20261129154724_adora_echo_order_transaction.sql
\ir ../supabase/migrations/20261129173929_adora_echo_pilot_cleanup.sql
\ir ../supabase/migrations/20261203180000_adora_echo_cancellation_selection.sql

insert into stores values ('00000000-0000-0000-0000-000000000001','Adora',true);
insert into cities values
  ('00000000-0000-0000-0000-000000000002','طرابلس (خاصة)',true,null),
  ('00000000-0000-0000-0000-000000000003','بنغازي',true,9);
insert into areas values
  ('00000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-000000000002','الفرناج',true,null),
  ('00000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000003','الليثي',true,10);
insert into couriers (is_active, sort_order) values (true, 1);
insert into profiles values ('00000000-0000-0000-0000-000000000006');
insert into products values ('00000000-0000-0000-0000-000000000007','00000000-0000-0000-0000-000000000001',true);
insert into product_variants values
  ('00000000-0000-0000-0000-000000000008','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000007','black','XL',true,10,100,50),
  ('00000000-0000-0000-0000-000000000009','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000007','blue','L',true,10,120,50);
insert into agent_product_codes values
  ('D01','00000000-0000-0000-0000-000000000007','black',true),
  ('D02','00000000-0000-0000-0000-000000000007','blue',true);

create function pg_temp.order_document(private boolean, price numeric, fee numeric, bank numeric, quantity integer default 2)
returns jsonb language sql as $$
  select jsonb_build_object(
    'customerName','Test buyer','phone','0912345678','phone2','0923456789',
    'storeId','00000000-0000-0000-0000-000000000001',
    'city',case when private then 'طرابلس (خاصة)' else 'بنغازي' end,
    'area',case when private then 'الفرناج' else 'الليثي' end,
    'cityId',case when private then '00000000-0000-0000-0000-000000000002' else '00000000-0000-0000-0000-000000000003' end,
    'areaId',case when private then '00000000-0000-0000-0000-000000000004' else '00000000-0000-0000-0000-000000000005' end,
    'plan',jsonb_build_object('channel',case when private then 'private_tripoli' else 'mayar' end,
      'deliveryRate',fee,'bankTransferAmount',bank,
      'cart',jsonb_build_array(jsonb_build_object('variant_id','00000000-0000-0000-0000-000000000008',
        'quantity',quantity,'sale_price',price,'cost_price',50))));
$$;

create function pg_temp.receive_echo(mid text, total numeric, quantity integer default 2, extra jsonb default '[]')
returns void language sql as $$
  insert into adora_order_echo_inbox(page_id,mid,psid,sent_at,classification)
  values ('1',mid,'2',clock_timestamp() - interval '1 day',jsonb_build_object('kind','candidate','total',total,
    'items',jsonb_build_array(jsonb_build_object('code','D01','size','XL','quantity',quantity)) || extra));
$$;

create function pg_temp.force_financial_failure() returns trigger language plpgsql as $$
begin
  raise exception 'TEST_FINANCE_FAILURE';
end;
$$;
create trigger test_finance_failure before insert on financial_transactions
  for each row when (new.amount = 215) execute function pg_temp.force_financial_failure();

do $$
declare
  actor uuid := '00000000-0000-0000-0000-000000000006';
  claim uuid;
  first_id uuid;
  next_id uuid;
  document jsonb;
  msg text;
begin
  perform pg_temp.receive_echo('private-cash', 195);
  select claim_token into strict claim from adora_claim_echo('1','2');
  if exists(select 1 from adora_claim_echo('1','2')) then raise exception 'second claim allowed'; end if;
  first_id := adora_create_echo_order('1','private-cash',claim,actor,pg_temp.order_document(true,90,15,0));
  if first_id <> adora_create_echo_order('1','private-cash',claim,actor,pg_temp.order_document(true,90,15,0))
    or (select count(*) from orders) <> 1
    or (select stock_quantity from product_variants where size='XL') <> 8
    or not exists(select 1 from orders where id=first_id and total_amount=180 and shipping_fee=15 and courier_id is not null)
    or exists(select 1 from financial_transactions) then raise exception 'private COD or replay failed'; end if;
  begin
    insert into orders (store_id, customer_id, order_code)
      select store_id, customer_id, 'A999' from orders where id=first_id;
    raise exception 'missing legacy duplicate guard';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'EXISTING_NEW_ORDER' then raise; end if;
  end;
  update adora_order_echo_inbox set state='dry_run_ready' where mid='private-cash';

  perform pg_temp.receive_echo('mayar-prepaid', 0, 2, '[{"code":"D02","size":"L","quantity":1}]');
  select claim_token into strict claim from adora_claim_echo('1','2');
  document := jsonb_set(pg_temp.order_document(false,0,25,345),'{plan,cart,1}',
    '{"variant_id":"00000000-0000-0000-0000-000000000009","quantity":1,"sale_price":0,"cost_price":50}');
  begin
    perform adora_create_echo_order('1','mayar-prepaid',claim,actor,document);
    raise exception 'missing duplicate guard';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'EXISTING_NEW_ORDER' then raise; end if;
  end;
  update orders set status='delivered' where id=first_id;
  next_id := adora_create_echo_order('1','mayar-prepaid',claim,actor,document);
  if not exists(select 1 from orders where id=next_id and total_amount=0 and mayar_shipping_included
      and mayar_shipping_amount=25 and mayar_sent_pieces_count=3 and mayar_bank_transfer_recorded)
    or (select count(*) from order_items where order_id=next_id) <> 2
    or (select amount from financial_transactions where order_id=next_id) <> 345
    or (select completed_seen_at from adora_order_echo_inbox where mid='private-cash') is null
    then raise exception 'Mayar full prepayment or completion failed'; end if;
  update orders set status='delivered' where id=next_id;
  update adora_order_echo_inbox set state='dry_run_ready' where mid='mayar-prepaid';

  perform pg_temp.receive_echo('delivery-only',25);
  select claim_token into strict claim from adora_claim_echo('1','2');
  next_id := adora_create_echo_order('1','delivery-only',claim,actor,pg_temp.order_document(false,0,25,200));
  if not exists(select 1 from orders where id=next_id and total_amount=0 and not mayar_shipping_included)
    or (select amount from financial_transactions where order_id=next_id) <> 200
    then raise exception 'delivery only failed'; end if;
  update orders set status='delivered' where id=next_id;
  update adora_order_echo_inbox set state='dry_run_ready' where mid='delivery-only';

  perform pg_temp.receive_echo('rollback',15,8);
  select claim_token into strict claim from adora_claim_echo('1','2');
  begin
    perform adora_create_echo_order('1','rollback',claim,actor,pg_temp.order_document(true,0,15,800,8));
    raise exception 'missing stock guard';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'INVALID_VARIANT_OR_STOCK' then raise; end if;
  end;
  update adora_order_echo_inbox set state='review' where mid='rollback';
  perform pg_temp.receive_echo('late-rollback',0);
  select claim_token into strict claim from adora_claim_echo('1','2');
  begin
    perform adora_create_echo_order('1','late-rollback',claim,actor,pg_temp.order_document(true,0,15,215));
    raise exception 'expected financial write failure';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'TEST_FINANCE_FAILURE' then raise; end if;
  end;
  if (select count(*) from orders) <> 3 or (select count(*) from customers) <> 3
    or (select count(*) from financial_transactions) <> 2
    or (select count(*) from inventory_movements) <> 4
    or (select stock_quantity from product_variants where size='XL') <> 4
    or exists(select 1 from adora_order_echo_inbox where mid='late-rollback' and order_id is not null)
    then raise exception 'unexpected writes'; end if;
end;
$$;
\ir adoraEchoPilotReview.sql
\ir adoraTelegramOutbox.sql

do $$
declare
  actor uuid := '00000000-0000-0000-0000-000000000006';
  selection_id uuid;
  claim uuid;
  doc jsonb;
  outcome jsonb;
  before_other bigint;
  before_finance bigint;
  before_xl integer;
  before_2xl integer;
  msg text;
begin
  insert into product_variants values
    ('00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000007','black','2XL',true,10,100,65);
  select count(*) into before_other from orders;
  select count(*) into before_finance from financial_transactions;
  select stock_quantity into before_xl from product_variants where size='XL';
  select stock_quantity into before_2xl from product_variants where size='2XL';
  perform pg_temp.receive_echo('selection-sale', 105, 1, '[{"code":"D01","size":"2XL","quantity":1}]');
  update adora_order_echo_inbox set classification=classification || '{"selection":true}',
    psid='selection-user', sent_at=now() - interval '1 minute' where mid='selection-sale';
  select claim_token into strict claim from adora_claim_echo('1','selection-user');
  doc := jsonb_set(pg_temp.order_document(true,85,20,0,1),'{plan,cart,1}',
    '{"variant_id":"00000000-0000-0000-0000-000000000010","quantity":1,"sale_price":85,"cost_price":65}');
  -- ERP counts the first option even when a later option costs less.
  doc := jsonb_set(doc, '{plan,cart}', jsonb_build_array(doc#>'{plan,cart,1}', doc#>'{plan,cart,0}'));
  doc := jsonb_set(doc,'{plan,selectionIntendedQuantity}','1');
  selection_id := adora_create_echo_order('1','selection-sale',claim,actor,doc);
  update adora_order_echo_inbox set state='completed', claim_token=null where mid='selection-sale';
  if not exists (select 1 from orders where id=selection_id and is_trial_order and trial_status='open'
    and trial_due_at is not null and notes='[طلب اختيار] العدد المتوقع شراؤه: 1'
    and total_amount=85 and total_cost=65 and shipping_fee=20)
    or (select count(*) from order_items where order_id=selection_id and is_trial_item
      and trial_group_key like '%-black' and not trial_kept and unit_price=85) <> 2
    or (select stock_quantity from product_variants where size='XL') <> before_xl-1
    or (select stock_quantity from product_variants where size='2XL') <> before_2xl-1
    or (select count(*) from inventory_movements where movement_type='selection_send') <> 2
    or (select count(*) from financial_transactions) <> before_finance then
    raise exception 'Selection persistence, reservation, or cash ledger failed';
  end if;

  insert into adora_order_echo_inbox(page_id,mid,psid,sent_at,classification) values
    ('1','wrong-conversation-cancel','other-user',now(),'{"kind":"cancel"}'),
    ('1','selection-cancel','selection-user',now(),'{"kind":"cancel"}');
  select claim_token into strict claim from adora_claim_echo('1','other-user');
  begin
    perform adora_cancel_echo_order('1','wrong-conversation-cancel',claim,'selection-sale');
    raise exception 'Wrong conversation was permitted';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'CANCELLATION_TARGET_NOT_VERIFIED' then raise; end if;
  end;
  select claim_token into strict claim from adora_claim_echo('1','selection-user');
  outcome := adora_cancel_echo_order('1','selection-cancel',claim,'selection-sale');
  if outcome is distinct from adora_cancel_echo_order('1','selection-cancel',claim,'selection-sale')
    or not exists (select 1 from adora_order_echo_inbox where mid='selection-sale'
      and state='purged' and purged_order_id=selection_id and purged_order_code=outcome->>'orderCode')
    or exists (select 1 from orders where id=selection_id)
    or (select count(*) from orders) <> before_other
    or (select stock_quantity from product_variants where size='XL') <> before_xl
    or (select stock_quantity from product_variants where size='2XL') <> before_2xl
    or (select count(*) from financial_transactions) <> before_finance then
    raise exception 'Cancellation replay, target, inventory, or ledger failed';
  end if;
end;
$$;
\ir ../supabase/migrations/20261206230000_adora_execute_once.sql
do $$
declare
  claimed public.adora_order_echo_inbox%rowtype;
begin
  if exists (select 1 from adora_claim_echo_once('1','2','late-rollback')) then
    raise exception 'Legacy event replayed';
  end if;
  perform pg_temp.receive_echo('new-once', 195);
  select * into strict claimed from adora_claim_echo_once('1','2','new-once');
  if claimed.state <> 'processing' or claimed.attempts <> 1
    or exists (select 1 from adora_claim_echo_once('1','2','new-once')) then
    raise exception 'Event claim is not one-shot';
  end if;
  perform pg_temp.receive_echo('busy-once', 195);
  select * into strict claimed from adora_claim_echo_once('1','2','busy-once');
  if claimed.state <> 'review' or claimed.reason <> 'CONVERSATION_ALREADY_PROCESSING' then
    raise exception 'Concurrent events are not isolated';
  end if;
  update adora_order_echo_inbox set state='review', failure_stage='shipment',
    reason='MAYAR_CODE_SAVE_FAILED', label_id='123'
    where mid='new-once';
  if (select count(*) from adora_claim_telegram_alert_once('1','2','new-once','shipment','MAYAR_CODE_SAVE_FAILED')) <> 1
    or exists (select 1 from adora_claim_telegram_alert_once('1','2','new-once','shipment','MAYAR_CODE_SAVE_FAILED')) then
    raise exception 'Notification was not reserved once';
  end if;
  if not adora_reserve_label_removal('1','2','new-once') or adora_reserve_label_removal('1','2','new-once') then
    raise exception 'Label removal was not reserved once';
  end if;
end;
$$;
\ir mayarStatusBatch.sql
rollback;
