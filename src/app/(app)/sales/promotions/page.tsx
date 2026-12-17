import type { Metadata } from "next";
import Link from "next/link";
import { requirePermissionPage } from "@/lib/auth/guards";
import { getActiveContext, can } from "@/lib/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { flattenProducts } from "@/lib/products";
import { PageHeader } from "@/components/ui/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { formatQuantity, formatDate, formatMoney } from "@/lib/format";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { PromotionsManager, type PromotionRow } from "./promotions-manager";

export const metadata: Metadata = { title: "Sales Promotions" };

export default async function SalesPromotionsPage() {
  await requirePermissionPage("promotions.view");
  const ctx = await getActiveContext();
  const admin = createAdminClient();

  const [{ data: promos }, { data: products }, { data: rewards }] = await Promise.all([
    admin.from("sales_promotions")
      .select("id, name, product_id, min_quantity, free_quantity, repeat_per_multiple, reward_timing, starts_on, ends_on, is_active, product:products(sku, name)")
      .eq("company_id", ctx.companyId).order("is_active", { ascending: false }).order("created_at", { ascending: false }),
    admin.from("products").select("id, sku, barcode, name, selling_price, tax_code_id, track_inventory, category:product_categories(name), brand:brands(name)")
      .eq("company_id", ctx.companyId).eq("is_active", true).order("name"),
    admin.from("promotion_rewards")
      .select("id, quantity, unit_value, earned_on, earned_order_id, product_id, created_at, customer:customers(name), product:products(sku, name), promotion:sales_promotions(name), earned:sales!promotion_rewards_earned_sale_id_fkey(id, document_number)")
      .eq("company_id", ctx.companyId).eq("status", "available").order("created_at", { ascending: false }).limit(200),
  ]);

  const rows = (promos ?? []).map((p) => {
    const pr = p as unknown as PromotionRow & { product: { sku: string; name: string } | null };
    return { ...pr, min_quantity: Number(pr.min_quantity), free_quantity: Number(pr.free_quantity), product_label: pr.product ? `${pr.product.sku} — ${pr.product.name}` : "—" };
  });
  const owed = (rewards ?? []) as unknown as Array<{
    id: string; quantity: number; unit_value: number | null; earned_on: string | null; earned_order_id: string | null; product_id: string; created_at: string;
    customer: { name: string } | null; product: { sku: string; name: string } | null;
    promotion: { name: string } | null; earned: { id: string; document_number: string | null } | null;
  }>;
  const orderIds = [...new Set(owed.map((r) => r.earned_order_id).filter(Boolean))] as string[];
  const { data: orders } = orderIds.length ? await admin.from("sales_orders").select("id, document_number").in("id", orderIds) : { data: [] };
  const orderOf = new Map(((orders ?? []) as { id: string; document_number: string }[]).map((o) => [o.id, o]));
  // Goods bought on the order that earned the free goods (paid quantity of the promotion product).
  const { data: soldLines } = orderIds.length
    ? await admin.from("sales_order_lines").select("order_id, product_id, quantity").in("order_id", orderIds).eq("is_free", false)
    : { data: [] };
  const soldOf = new Map<string, number>();
  for (const l of (soldLines ?? []) as { order_id: string; product_id: string; quantity: number }[]) {
    const k = `${l.order_id}|${l.product_id}`; soldOf.set(k, (soldOf.get(k) ?? 0) + Number(l.quantity));
  }
  const bought = (r: { earned_order_id: string | null; product_id: string }) => (r.earned_order_id ? soldOf.get(`${r.earned_order_id}|${r.product_id}`) ?? null : null);
  const totalValue = owed.reduce((a, r) => a + Number(r.quantity) * Number(r.unit_value ?? 0), 0);

  return (
    <div className="space-y-6">
      <PageHeader title="Sales Promotions" description="Free goods for customers who buy enough of a product in one order. Walk-in customers never qualify." />

      <PromotionsManager rows={rows} products={flattenProducts(products)} canManage={can(ctx.user, "promotions.manage")} />

      <div>
        <h2 className="mb-1 text-sm font-semibold">Free goods owed to customers (next order)</h2>
        <p className="mb-2 text-xs text-muted-foreground">Earned by every order approved in a promotion&apos;s dates, earlier orders included. They are added free to the customer&apos;s next sales order and loaded with it; the value shows on the customer statement.</p>
        {owed.length === 0 ? (
          <Card><CardContent className="p-5 text-sm text-muted-foreground">No free goods are waiting for a next order.</CardContent></Card>
        ) : (
          <div className="rounded-lg border border-border bg-card">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Earned</TableHead>
                  <TableHead>Customer</TableHead>
                  <TableHead>Product</TableHead>
                  <TableHead className="text-right">Bought</TableHead>
                  <TableHead className="text-right">Free quantity</TableHead>
                  <TableHead className="text-right">Value (TZS)</TableHead>
                  <TableHead>Promotion</TableHead>
                  <TableHead>Earned on</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {owed.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="text-sm">{formatDate(r.earned_on ?? r.created_at.slice(0, 10))}</TableCell>
                    <TableCell className="text-sm">{r.customer?.name}</TableCell>
                    <TableCell className="text-sm">{r.product ? `${r.product.sku} — ${r.product.name}` : "—"}</TableCell>
                    <TableCell className="text-right tabular-nums">{bought(r) == null ? "—" : formatQuantity(bought(r)!)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatQuantity(r.quantity)}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.unit_value == null ? "—" : formatMoney(Number(r.quantity) * Number(r.unit_value))}
                      {r.unit_value != null && <span className="block text-xs text-muted-foreground">@ {formatMoney(r.unit_value)}</span>}</TableCell>
                    <TableCell className="text-sm">{r.promotion?.name}</TableCell>
                    <TableCell className="text-sm">
                      {r.earned_order_id && orderOf.get(r.earned_order_id)
                        ? <Link href={`/sales/orders/${r.earned_order_id}`} className="text-primary hover:underline">{orderOf.get(r.earned_order_id)!.document_number}</Link>
                        : r.earned ? <Link href={`/sales/${r.earned.id}`} className="text-primary hover:underline">{r.earned.document_number}</Link> : "—"}
                    </TableCell>
                  </TableRow>
                ))}
                <TableRow className="border-t-2 bg-muted/40 font-semibold hover:bg-muted/40">
                  <TableCell colSpan={3}>Total owed ({owed.length})</TableCell>
                  <TableCell className="text-right tabular-nums">{formatQuantity(owed.reduce((a, r) => a + (bought(r) ?? 0), 0))}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatQuantity(owed.reduce((a, r) => a + Number(r.quantity), 0))}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatMoney(totalValue)}</TableCell>
                  <TableCell colSpan={2} />
                </TableRow>
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </div>
  );
}
