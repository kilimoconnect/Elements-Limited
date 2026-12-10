-- =========================================================================
-- Elements ERP - Migration 0070: GRNs have an issuer.
-- UREA moves through Primestone Engineering Co. Limited, so a transfer or a
-- Head Office sale of UREA has two GRNs:
--   1. issued by Elements to Primestone (Elements' GRN-... series),
--   2. issued by Primestone to the original supplier (Primestone's own
--      PGRN-... series).
-- Every other GRN is issued by Elements, as before. One GRN per supplier
-- per issuer per transfer / truck; numbers are kept once given.
-- =========================================================================

alter table public.transfer_grns add column if not exists issuer text not null default 'elements';
alter table public.sales_shipment_grns add column if not exists issuer text not null default 'elements';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'transfer_grns_issuer_check') then
    alter table public.transfer_grns add constraint transfer_grns_issuer_check check (issuer in ('elements', 'primestone'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'sales_shipment_grns_issuer_check') then
    alter table public.sales_shipment_grns add constraint sales_shipment_grns_issuer_check check (issuer in ('elements', 'primestone'));
  end if;
end $$;

drop index if exists public.transfer_grns_one_per_supplier;
create unique index if not exists transfer_grns_one_per_supplier_issuer
  on public.transfer_grns(transfer_id, coalesce(supplier_id, '00000000-0000-0000-0000-000000000000'::uuid), issuer);
drop index if exists public.sales_shipment_grns_one_per_supplier;
create unique index if not exists sales_shipment_grns_one_per_supplier_issuer
  on public.sales_shipment_grns(shipment_id, coalesce(supplier_id, '00000000-0000-0000-0000-000000000000'::uuid), issuer);

-- Next GRN number of an issuer: Elements' GRN-... or Primestone's PGRN-... series.
create or replace function public._grn_number(p_company uuid, p_branch uuid, p_issuer text)
returns text language plpgsql security definer set search_path = public as $$
begin
  if p_issuer = 'primestone' then
    perform public._ensure_doc_sequence(p_company, 'goods_received_note_primestone', 'PGRN');
    return public.next_document_number(p_company, p_branch, 'goods_received_note_primestone');
  end if;
  perform public._ensure_doc_sequence(p_company, 'goods_received_note', 'GRN');
  return public.next_document_number(p_company, p_branch, 'goods_received_note');
end; $$;

create or replace function public.issue_transfer_grn(p_transfer uuid, p_supplier uuid, p_user uuid, p_issuer text)
returns text language plpgsql security definer set search_path = public as $$
declare t public.stock_transfers; num text; hq uuid;
begin
  if p_issuer not in ('elements', 'primestone') then raise exception 'Unknown GRN issuer' using errcode = 'P0001'; end if;
  select * into t from public.stock_transfers where id = p_transfer;
  if not found then raise exception 'Transfer not found' using errcode = 'P0001'; end if;
  if t.status = 'voided' then raise exception 'The transfer is voided' using errcode = 'P0001'; end if;
  if p_supplier is not null and not exists (select 1 from public.suppliers where id = p_supplier and company_id = t.company_id) then
    raise exception 'Supplier not found' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtext('transfer_grn:' || p_transfer::text));
  select document_number into num from public.transfer_grns
   where transfer_id = p_transfer and issuer = p_issuer
     and coalesce(supplier_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce(p_supplier, '00000000-0000-0000-0000-000000000000'::uuid);
  if num is not null then return num; end if;
  select id into hq from public.branches where company_id = t.company_id and is_head_office order by created_at limit 1;
  num := public._grn_number(t.company_id, coalesce(hq, t.source_branch_id), p_issuer);
  insert into public.transfer_grns(company_id, transfer_id, supplier_id, document_number, created_by, issuer)
    values (t.company_id, p_transfer, p_supplier, num, p_user, p_issuer);
  return num;
end; $$;

-- The original call: an Elements GRN.
create or replace function public.issue_transfer_grn(p_transfer uuid, p_supplier uuid, p_user uuid)
returns text language sql security definer set search_path = public as $$
  select public.issue_transfer_grn(p_transfer, p_supplier, p_user, 'elements');
$$;

create or replace function public.issue_sales_shipment_grn(p_shipment uuid, p_supplier uuid, p_user uuid, p_issuer text)
returns text language plpgsql security definer set search_path = public as $$
declare s public.sales_shipments; num text; hq uuid;
begin
  if p_issuer not in ('elements', 'primestone') then raise exception 'Unknown GRN issuer' using errcode = 'P0001'; end if;
  select * into s from public.sales_shipments where id = p_shipment;
  if not found then raise exception 'Truck not found' using errcode = 'P0001'; end if;
  select id into hq from public.branches where company_id = s.company_id and is_head_office order by created_at limit 1;
  if hq is null or s.branch_id <> hq then raise exception 'GRNs are issued for sales dispatched from Head Office' using errcode = 'P0001'; end if;
  if not (public._user_is_owner(p_user) or public._user_has_branch(p_user, hq)) then
    raise exception 'Only Head Office can issue GRNs' using errcode = '42501';
  end if;
  perform public.assert_actor(p_user, s.company_id, 'sales.view');
  if s.status not in ('dispatched', 'in_transit', 'delivered', 'collected') then
    raise exception 'The GRN is available once the truck is dispatched' using errcode = 'P0001';
  end if;
  if p_supplier is not null and not exists (select 1 from public.suppliers where id = p_supplier and company_id = s.company_id) then
    raise exception 'Supplier not found' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtext('sales_grn:' || p_shipment::text));
  select document_number into num from public.sales_shipment_grns
   where shipment_id = p_shipment and issuer = p_issuer
     and coalesce(supplier_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce(p_supplier, '00000000-0000-0000-0000-000000000000'::uuid);
  if num is not null then return num; end if;
  num := public._grn_number(s.company_id, hq, p_issuer);
  insert into public.sales_shipment_grns(company_id, shipment_id, supplier_id, document_number, created_by, issuer)
    values (s.company_id, p_shipment, p_supplier, num, p_user, p_issuer);
  return num;
end; $$;

create or replace function public.issue_sales_shipment_grn(p_shipment uuid, p_supplier uuid, p_user uuid)
returns text language sql security definer set search_path = public as $$
  select public.issue_sales_shipment_grn(p_shipment, p_supplier, p_user, 'elements');
$$;

do $$
declare f text;
begin
  foreach f in array array['public._grn_number(uuid,uuid,text)', 'public.issue_transfer_grn(uuid,uuid,uuid,text)', 'public.issue_transfer_grn(uuid,uuid,uuid)',
                           'public.issue_sales_shipment_grn(uuid,uuid,uuid,text)', 'public.issue_sales_shipment_grn(uuid,uuid,uuid)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
