import "server-only";

import { createAdminClient } from "@/lib/supabase/admin";
import type { CurrentUser } from "@/lib/auth/session";

const NONE = "none";

/** Head Office users (Owner, or anyone assigned to the head-office branch) issue GRNs. */
export async function isHeadOfficeUser(user: CurrentUser, companyId: string): Promise<boolean> {
  if (user.isOwner) return true;
  if (user.branchIds.length === 0) return false;
  const admin = createAdminClient();
  const { count } = await admin.from("branches").select("id", { count: "exact", head: true })
    .eq("company_id", companyId).eq("is_head_office", true).in("id", user.branchIds);
  return (count ?? 0) > 0;
}

export type GrnIssuer = "elements" | "primestone";
export interface GrnGroup {
  key: string; issuer: GrnIssuer; supplierId: string | null; supplierName: string; lineIds: string[]; number: string | null;
  /** Shown on the button, e.g. "Elements → Primestone" for the UREA chain. */
  route: string | null;
}

/** UREA goes through Primestone Engineering Co. Limited (two GRNs). */
export const isChainProduct = (name: string | null | undefined) => /urea/i.test(name ?? "");

async function supplierNamed(companyId: string, prefix: string): Promise<{ id: string; code: string; name: string } | null> {
  const { data } = await createAdminClient().from("suppliers").select("id, code, name").eq("company_id", companyId).ilike("name", `${prefix}%`).order("created_at").limit(1);
  return (data?.[0] as { id: string; code: string; name: string } | undefined) ?? null;
}
/** The supplier record of Primestone Engineering Co. Limited, if the company has one. */
export const primestoneSupplier = (companyId: string) => supplierNamed(companyId, "primestone");
/** ETG (ETG INPUTS LTD), to whom Primestone issues its UREA GRN. */
export const etgSupplier = (companyId: string) => supplierNamed(companyId, "etg");

/**
 * Group lines into GRNs: one per supplier, issued by Elements; a UREA line (when
 * Primestone exists) goes on two: Elements → Primestone, and Primestone → its supplier.
 */
async function buildGroups(companyId: string, rows: { lineId: string; supplierId: string | null; product: string | null }[],
  issued: { supplier_id: string | null; document_number: string; issuer?: string | null }[]): Promise<GrnGroup[]> {
  const admin = createAdminClient();
  const chain = rows.some((r) => isChainProduct(r.product));
  const [prime, etg] = chain ? await Promise.all([primestoneSupplier(companyId), etgSupplier(companyId)]) : [null, null];
  const ids = [...new Set([...rows.map((r) => r.supplierId), prime?.id, etg?.id].filter(Boolean))] as string[];
  const { data: sups } = ids.length
    ? await admin.from("suppliers").select("id, code, name").in("id", ids)
    : { data: [] as { id: string; code: string; name: string }[] };
  const nameOf = (id: string | null) => { const x = (sups ?? []).find((v) => v.id === id); return x ? `${x.code} - ${x.name}` : "Supplier not recorded"; };
  const short = (id: string | null) => (sups ?? []).find((v) => v.id === id)?.name ?? "supplier";
  const groups = new Map<string, GrnGroup>();
  const add = (issuer: GrnIssuer, supplierId: string | null, lineId: string, route: string | null) => {
    const key = `${issuer}:${supplierId ?? NONE}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key, issuer, supplierId, supplierName: nameOf(supplierId), lineIds: [], route,
        number: issued.find((i) => (i.issuer ?? "elements") === issuer && (i.supplier_id ?? NONE) === (supplierId ?? NONE))?.document_number ?? null,
      });
    }
    groups.get(key)!.lineIds.push(lineId);
  };
  for (const r of rows) {
    // UREA: Elements → Primestone, then Primestone → ETG (or the purchase supplier when there is no ETG record).
    const second = etg?.id ?? (r.supplierId !== prime?.id ? r.supplierId : null);
    if (prime && isChainProduct(r.product) && second) {
      add("elements", prime.id, r.lineId, `Elements → ${prime.name}`);
      add("primestone", second, r.lineId, `${prime.name} → ${short(second)}`);
    } else add("elements", r.supplierId, r.lineId, null);
  }
  return [...groups.values()].sort((a, b) => (a.supplierId ? 0 : 1) - (b.supplierId ? 0 : 1)
    || (a.issuer === b.issuer ? 0 : a.issuer === "elements" ? -1 : 1) || a.supplierName.localeCompare(b.supplierName));
}

/** The transfer's lines grouped into GRNs, with any GRN number already issued. */
export async function transferGrnGroups(transferId: string): Promise<GrnGroup[]> {
  const admin = createAdminClient();
  const [{ data: map }, { data: issued }, { data: lines }] = await Promise.all([
    admin.rpc("transfer_line_suppliers", { p_transfer: transferId }),
    admin.from("transfer_grns").select("supplier_id, document_number, issuer").eq("transfer_id", transferId),
    admin.from("stock_transfer_lines").select("id, company_id, product:products(name)").eq("transfer_id", transferId),
  ]);
  const ls = (lines ?? []) as unknown as { id: string; company_id: string; product: { name: string } | null }[];
  if (!ls.length) return [];
  const rows = ((map ?? []) as { transfer_line_id: string; supplier_id: string | null }[])
    .map((r) => ({ lineId: r.transfer_line_id, supplierId: r.supplier_id, product: ls.find((l) => l.id === r.transfer_line_id)?.product?.name ?? null }));
  return buildGroups(ls[0].company_id, rows, (issued ?? []) as never);
}

/** A Head Office truck's goods grouped into GRNs, with any GRN number already issued. */
export async function salesShipmentGrnGroups(shipmentId: string): Promise<GrnGroup[]> {
  const admin = createAdminClient();
  const [{ data: map }, { data: issued }, { data: lines }] = await Promise.all([
    admin.rpc("sales_shipment_line_suppliers", { p_shipment: shipmentId }),
    admin.from("sales_shipment_grns").select("supplier_id, document_number, issuer").eq("shipment_id", shipmentId),
    admin.from("sales_shipment_lines").select("id, shipment:sales_shipments(company_id), order_line:sales_order_lines(product:products(name))").eq("shipment_id", shipmentId),
  ]);
  const ls = (lines ?? []) as unknown as { id: string; shipment: { company_id: string } | null; order_line: { product: { name: string } | null } | null }[];
  if (!ls.length) return [];
  const rows = ((map ?? []) as { shipment_line_id: string; supplier_id: string | null }[])
    .map((r) => ({ lineId: r.shipment_line_id, supplierId: r.supplier_id, product: ls.find((l) => l.id === r.shipment_line_id)?.order_line?.product?.name ?? null }));
  return buildGroups(ls[0].shipment?.company_id ?? "", rows, (issued ?? []) as never);
}
