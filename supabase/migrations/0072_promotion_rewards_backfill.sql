-- =========================================================================
-- Elements ERP - Migration 0072: next-order free goods follow the promotion
-- dates, also for orders approved before the promotion was set up.
--  * An order earns free goods when its approval date (Dar es Salaam) is
--    inside the promotion's dates; its paid quantity of the product decides
--    how many (repeating per full multiple when the promotion says so).
--  * Each reward keeps the value of a free unit: the price the customer paid
--    for the product on the order that earned it. The customer statement
--    shows the value as a credit for free goods.
--  * sync_promotion_rewards() creates missing rewards and cancels unused
--    ones whose order no longer qualifies (dates changed, promotion off).
--    Rewards already given out are never touched.
-- =========================================================================

alter table public.promotion_rewards add column if not exists unit_value numeric(18,2);
alter table public.promotion_rewards add column if not exists earned_on date;

create or replace function public.sync_promotion_rewards(p_promotion uuid)
returns integer language plpgsql security definer set search_path = public as $$
declare pr public.sales_promotions; o record; q numeric; times numeric; n integer := 0;
begin
  select * into pr from public.sales_promotions where id = p_promotion for update;
  if not found then raise exception 'Promotion not found' using errcode = 'P0001'; end if;
  perform pg_advisory_xact_lock(hashtext('promotion_rewards:' || p_promotion::text));

  -- Unused rewards of this promotion that no longer qualify are cancelled.
  update public.promotion_rewards r set status = 'cancelled'
   where r.promotion_id = pr.id and r.status = 'available' and r.earned_order_id is not null
     and (not pr.is_active or pr.reward_timing <> 'next_order' or not exists (
       select 1 from public.sales_orders so where so.id = r.earned_order_id and so.status <> 'cancelled'
          and (so.approved_at at time zone 'Africa/Dar_es_Salaam')::date between pr.starts_on and coalesce(pr.ends_on, 'infinity'::date)));
  if not pr.is_active or pr.reward_timing <> 'next_order' then return 0; end if;

  -- Qualifying orders: approved in the promotion's dates, not cancelled, customers other than Walk-in.
  for o in
    select so.id, so.customer_id, (so.approved_at at time zone 'Africa/Dar_es_Salaam')::date approved_on,
           sum(l.quantity) qty, round(sum(l.quantity * l.unit_price) / nullif(sum(l.quantity), 0), 2) price
      from public.sales_orders so
      join public.customers c on c.id = so.customer_id and not c.is_protected
      join public.sales_order_lines l on l.order_id = so.id and l.product_id = pr.product_id and not l.is_free
     where so.company_id = pr.company_id and so.status <> 'cancelled' and so.approved_at is not null
       and (so.approved_at at time zone 'Africa/Dar_es_Salaam')::date between pr.starts_on and coalesce(pr.ends_on, 'infinity'::date)
     group by so.id, so.customer_id, so.approved_at
  loop
    if o.qty < pr.min_quantity then continue; end if;
    times := case when pr.repeat_per_multiple then floor(o.qty / pr.min_quantity + 1e-9) else 1 end;
    q := round(times * pr.free_quantity, 4);
    if q <= 0 then continue; end if;
    if exists (select 1 from public.promotion_rewards where promotion_id = pr.id and earned_order_id = o.id) then
      -- Keep the value and date up to date on rewards not given out yet; bring back one cancelled earlier.
      update public.promotion_rewards set unit_value = o.price, earned_on = o.approved_on, quantity = q,
        status = case when status = 'cancelled' then 'available' else status end
       where promotion_id = pr.id and earned_order_id = o.id and status <> 'redeemed';
    else
      insert into public.promotion_rewards(company_id, promotion_id, customer_id, product_id, quantity, earned_order_id, unit_value, earned_on)
        values (pr.company_id, pr.id, o.customer_id, pr.product_id, q, o.id, o.price, o.approved_on);
      n := n + 1;
    end if;
  end loop;
  return n;
end; $$;

revoke all on function public.sync_promotion_rewards(uuid) from public, anon, authenticated;
grant execute on function public.sync_promotion_rewards(uuid) to service_role;

-- Value and date of rewards created before this migration.
update public.promotion_rewards r set
  unit_value = coalesce(r.unit_value, (select round(sum(l.quantity * l.unit_price) / nullif(sum(l.quantity), 0), 2)
                 from public.sales_order_lines l where l.order_id = r.earned_order_id and l.product_id = r.product_id and not l.is_free)),
  earned_on = coalesce(r.earned_on, (select (so.approved_at at time zone 'Africa/Dar_es_Salaam')::date from public.sales_orders so where so.id = r.earned_order_id))
 where r.earned_order_id is not null and (r.unit_value is null or r.earned_on is null);

-- Every next-order promotion: free goods for the orders already approved in its dates.
do $$
declare p uuid;
begin
  for p in select id from public.sales_promotions where reward_timing = 'next_order' loop
    perform public.sync_promotion_rewards(p);
  end loop;
end $$;
