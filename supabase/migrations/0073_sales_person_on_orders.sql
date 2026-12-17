-- =========================================================================
-- Elements ERP - Migration 0073: the sales person who brought / sold the
-- cargo, typed on the sales request (every order is collected by the
-- customer). Copied to the sales order when the request is approved.
-- =========================================================================

alter table public.sales_requests add column if not exists salesperson_name text;
alter table public.sales_orders add column if not exists salesperson_name text;

create or replace function public._order_salesperson_from_request()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.salesperson_name is null and new.request_id is not null then
    select nullif(btrim(salesperson_name), '') into new.salesperson_name from public.sales_requests where id = new.request_id;
  end if;
  return new;
end; $$;
drop trigger if exists trg_order_salesperson_from_request on public.sales_orders;
create trigger trg_order_salesperson_from_request before insert on public.sales_orders
  for each row execute function public._order_salesperson_from_request();
revoke all on function public._order_salesperson_from_request() from public, anon, authenticated;
