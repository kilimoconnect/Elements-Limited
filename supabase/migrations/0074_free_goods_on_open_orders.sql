-- =========================================================================
-- Elements ERP - Migration 0074: free goods owed are added to the
-- customer's open order, so its trucks load them with the remaining bags.
--  * Target: the order that earned them while it is still open (approved /
--    in fulfilment, not on hold), otherwise the customer's latest open
--    order. With no open order they stay owed for the next new order.
--  * They become a free line on that order (price 0, value kept as the
--    original price), are reserved like any line, and leave stock on its
--    trucks. Only when the branch has the free stock.
--  * The reward is marked given, with the order it went on.
-- =========================================================================

alter table public.promotion_rewards add column if not exists redeemed_order_id uuid references public.sales_orders(id) on delete set null;

create or replace function public.apply_free_goods_to_open_orders(p_customer uuid, p_user uuid)
returns integer language plpgsql security definer set search_path = public as $$
declare r record; o public.sales_orders; p public.products; onhand numeric; reserved numeric; n integer := 0; ln integer;
begin
  perform pg_advisory_xact_lock(hashtext('free_goods:' || p_customer::text));
  for r in select pr.*, sp.name promo_name from public.promotion_rewards pr join public.sales_promotions sp on sp.id = pr.promotion_id
            where pr.customer_id = p_customer and pr.status = 'available' order by pr.earned_on nulls last, pr.created_at for update of pr loop
    -- The order that earned it, if still open; otherwise the customer's latest open order.
    select * into o from public.sales_orders where id = r.earned_order_id and status in ('approved', 'in_fulfilment') and not coalesce(on_hold, false);
    if not found then
      select * into o from public.sales_orders where customer_id = p_customer and company_id = r.company_id
         and status in ('approved', 'in_fulfilment') and not coalesce(on_hold, false)
       order by approved_at desc nulls last limit 1;
    end if;
    continue when o.id is null;
    select * into p from public.products where id = r.product_id;
    if p.track_inventory then
      select quantity into onhand from public.stock_balances where company_id = o.company_id and branch_id = o.branch_id and product_id = r.product_id;
      reserved := public.sales_reserved_qty(o.company_id, o.branch_id, r.product_id, null);
      continue when coalesce(onhand, 0) - reserved < r.quantity - 0.00005;   -- not enough free stock yet
    end if;
    select coalesce(max(line_no), 0) + 1 into ln from public.sales_order_lines where order_id = o.id;
    insert into public.sales_order_lines(order_id, line_no, product_id, description, quantity, unit_price, original_price, discount,
        tax_rate, tax_inclusive, track_inventory, is_free, promotion_id, net_amount, tax_amount, line_total)
      values (o.id, ln, r.product_id, p.name || ' - FREE (' || r.promo_name || ')', r.quantity, 0, coalesce(r.unit_value, 0), 0,
        0, false, p.track_inventory, true, r.promotion_id, 0, 0, 0);
    update public.promotion_rewards set status = 'redeemed', redeemed_at = now(), redeemed_order_id = o.id where id = r.id;
    perform public._sales_event(o.company_id, null, o.id, null, 'free_goods_added',
      trim(to_char(r.quantity, 'FM999999999990.####')) || ' ' || p.name || ' free (' || r.promo_name || ') added to the order', p_user);
    n := n + 1;
  end loop;
  return n;
end; $$;

revoke all on function public.apply_free_goods_to_open_orders(uuid, uuid) from public, anon, authenticated;
grant execute on function public.apply_free_goods_to_open_orders(uuid, uuid) to service_role;

-- Recalculating a promotion also puts the free goods owed on the customers' open orders.
create or replace function public.sync_promotion_rewards_and_apply(p_promotion uuid, p_user uuid)
returns integer language plpgsql security definer set search_path = public as $$
declare made integer; c uuid;
begin
  made := public.sync_promotion_rewards(p_promotion);
  for c in select distinct customer_id from public.promotion_rewards where promotion_id = p_promotion and status = 'available' loop
    perform public.apply_free_goods_to_open_orders(c, p_user);
  end loop;
  return made;
end; $$;
revoke all on function public.sync_promotion_rewards_and_apply(uuid, uuid) from public, anon, authenticated;
grant execute on function public.sync_promotion_rewards_and_apply(uuid, uuid) to service_role;

-- Free goods already owed go on the open orders now.
do $$
declare c uuid;
begin
  for c in select distinct customer_id from public.promotion_rewards where status = 'available' loop
    perform public.apply_free_goods_to_open_orders(c, null);
  end loop;
end $$;
