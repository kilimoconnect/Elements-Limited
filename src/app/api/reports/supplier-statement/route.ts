import { assertActiveUser } from "@/lib/auth/guards";
import { userHasPermission } from "@/lib/auth/session";
import { getActiveContext } from "@/lib/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { writeAuditLog } from "@/lib/audit";
import { supplierStatement } from "@/lib/reports/subledger";
import { resolvePeriod } from "@/lib/reports/period";
import { renderStatement, type StatementSection } from "@/lib/reports/statement-pdf";

type Row = { date: string; doc: string; type: string; debit: number; credit: number; running: number };
const rows = (rs: Row[]) => rs.map((r) => ({ date: r.date, doc: r.doc, type: r.type, debit: r.debit, credit: r.credit, running: r.running }));

/** GET a supplier statement as a branded PDF (?supplier=&start=&end=; &inline=1 opens it for printing). One section per currency. */
export async function GET(req: Request) {
  let user;
  try { user = await assertActiveUser(); } catch { return new Response("Not signed in.", { status: 401 }); }
  if (!userHasPermission(user, "reports.view_payables")) return new Response("Not allowed.", { status: 403 });
  const ctx = await getActiveContext();
  const sp = new URL(req.url).searchParams;
  const supplierId = sp.get("supplier") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(supplierId)) return new Response("Choose a supplier.", { status: 400 });
  const { start, end } = resolvePeriod(Object.fromEntries(sp.entries()));
  const admin = createAdminClient();
  const [{ data: company }, { data: sup }] = await Promise.all([
    admin.from("companies").select("name, legal_name, address, phone, email").eq("id", ctx.companyId).single(),
    admin.from("suppliers").select("company_id, code, name, address, phone, email, tin, vat_number, contact_person").eq("id", supplierId).maybeSingle(),
  ]);
  if (!sup || sup.company_id !== ctx.companyId || !company) return new Response("Not found.", { status: 404 });
  const st = await supplierStatement(ctx.companyId, supplierId, start, end);
  const sections: StatementSection[] = [];
  // The TZS section unless the supplier only deals in a foreign currency.
  if (st.rows.length || Math.abs(st.opening) > 0.005 || !st.foreign.length) sections.push({ currency: "TZS", opening: st.opening, closing: st.closing, rows: rows(st.rows) });
  for (const f of st.foreign) {
    sections.push({ currency: f.currency, opening: f.opening, closing: f.closing, rows: rows(f.rows), tzsOpening: f.tzsOpening, tzsClosing: f.tzsClosing, carrying: f.carryingOpenInvoices });
  }
  const bytes = renderStatement({
    kind: "supplier", company, start, end, sections,
    party: { code: sup.code, name: sup.name, address: sup.address, phone: sup.phone, email: sup.email, tin: sup.tin, vat_number: sup.vat_number, contact: sup.contact_person },
  });
  await writeAuditLog({ userId: user.id, companyId: ctx.companyId, action: "report.supplier_statement_pdf", resourceType: "supplier", resourceId: supplierId, newValues: { start, end } });
  const name = `Statement-${sup.code}-${start}-${end}.pdf`.replace(/[^A-Za-z0-9._-]/g, "_");
  return new Response(new Blob([bytes as BlobPart], { type: "application/pdf" }), {
    headers: {
      "Content-Type": "application/pdf", "Content-Disposition": `${sp.get("inline") === "1" ? "inline" : "attachment"}; filename="${name}"`,
      "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    },
  });
}
