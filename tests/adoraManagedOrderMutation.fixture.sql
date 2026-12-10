-- Load into an isolated PostgreSQL instance before the managed-order migration.
create role anon;
create role authenticated;
create role service_role;
create type public.order_status as enum ('new','shipped','delivered','returned');
create table profiles(id uuid primary key, role text, store_id uuid, is_active boolean);
create table customers(id uuid primary key default gen_random_uuid(), name text, phone text, phone2 text, city_id uuid, area_id uuid, address text, meta_link text, whatsapp_link text);
create table orders(
  id uuid primary key, status order_status, adora_echo_managed boolean, store_id uuid, customer_id uuid,
  courier_id uuid, order_code text, total_amount numeric, total_cost numeric, notes text, printed_at timestamptz, shipping_fee numeric default 0,
  mayar_status text, mayar_delivery_result text, exchange_original_order_id uuid, is_trial_order boolean,
  mayar_parcel_type text, mayar_bank_transfer_amount numeric, mayar_bank_transfer_recorded boolean,
  mayar_id int, mayar_shipment_id int, mayar_code text, mayar_shipment_code text, mayar_price numeric,
  mayar_returned_value numeric, mayar_customer_due numeric, mayar_live_status_code text, mayar_live_status_name text,
  mayar_status_updated_at timestamptz
);
create table adora_order_echo_inbox(
  order_id uuid, state text, shipment_started_at timestamptz, shipment_confirmed_at timestamptz,
  page_id text default 'page', mid text default 'sale', purged_order_id uuid, purged_order_code text,
  purged_at timestamptz, claim_token uuid, failure_stage text, reason text, result jsonb,
  psid text default 'customer', sent_at timestamptz default now(), classification jsonb, finished_at timestamptz
);
create table order_returns(order_id uuid);
create table cities(id uuid primary key, name text, is_active boolean, mayar_zone_id integer);
create table areas(id uuid primary key, city_id uuid, name text, is_active boolean, mayar_subzone_id integer);
create table inventory_return_guards(return_key text);
create table products(id uuid primary key, is_active boolean);
create table product_variants(id uuid primary key, product_id uuid, store_id uuid, is_active boolean, stock_quantity integer, cost_price numeric);
create table order_items(order_id uuid references orders on delete cascade, variant_id uuid, quantity integer, unit_price numeric, unit_cost numeric);
create table inventory_movements(variant_id uuid, movement_type text, quantity_change int, quantity_before int, quantity_after int, reason text);
create table financial_transactions(
  id uuid default gen_random_uuid(), store_id uuid, order_id uuid, transaction_type text, direction text, category text, amount numeric,
  description text, source_key text unique, is_system_generated boolean, occurred_at timestamptz, metadata jsonb,
  reversed_transaction_id uuid
);
create function mayar_financial_report_revision() returns text language sql as 'select ''fixture''::text';
create function restore_inventory_once(p_key text,p_variant uuid,p_quantity integer,p_type text,p_reason text)
returns boolean language plpgsql as $$
begin
  if exists(select 1 from public.inventory_return_guards where return_key=p_key) then return false; end if;
  insert into public.inventory_return_guards values(p_key);
  update public.product_variants set stock_quantity=stock_quantity+p_quantity where id=p_variant;
  return true;
end;
$$;
