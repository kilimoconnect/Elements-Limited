-- =========================================================================
-- Elements ERP - Migration 0071: the transaction reference of a payment
-- recorded on a sales request is optional (the proof of payment is the
-- evidence). A reference that is given must not be blank.
-- =========================================================================

alter table public.sales_request_payments alter column reference drop not null;
do $$
declare c text;
begin
  for c in select conname from pg_constraint where conrelid = 'public.sales_request_payments'::regclass and contype = 'c'
           and pg_get_constraintdef(oid) ilike '%reference%' loop
    execute format('alter table public.sales_request_payments drop constraint %I', c);
  end loop;
end $$;
alter table public.sales_request_payments add constraint sales_request_payments_reference_not_blank
  check (reference is null or btrim(reference) <> '');
