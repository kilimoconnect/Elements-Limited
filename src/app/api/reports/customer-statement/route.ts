import { assertActiveUser } from "@/lib/auth/guards";
import { userHasPermission } from "@/lib/auth/session";
import { getActiveContext } from "@/lib/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { writeAuditLog } from "@/lib/audit";
import { customerStatement } from "@/lib/reports/subledger";
import { resolvePeriod } from "@/lib/reports/period";
import { renderStatement } from "@/lib/reports/statement-pdf";

/** GET a customer statement as a branded PDF (?customer=&start=&end=; &inline=1 opens it for printing). */
export async function GET(req: Request) {
  let user;
  try { user = await assertActiveUser(); } catch { return new Response("Not signed in.", { status: 401 }); }
  if (!userHasPermission(user, "reports.view_receivables")) return new Response("Not allowed.", { status: 403 });
  const ctx = await getActiveContext();
  const sp = new URL(req.url).searchParams;
  const customerId = sp.get("customer") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(customerId)) return new Response("Choose a customer.", { status: 400 });
  const { start, end } = resolvePeriod(Object.fromEntries(sp.entries()));
  const admin = createAdminClient();
  const [{ data: company }, { data: cust }] = await Promise.all([
    admin.from("companies").select("name, legal_name, address, phone, email").eq("id", ctx.companyId).single(),
    admin.from("customers").select("company_id, code, name, address, phone, email, tin, vat_number").eq("id", customerId).maybeSingle(),
  ]);
  if (!cust || cust.company_id !== ctx.companyId || !company) return new Response("Not found.", { status: 404 });
  const st = await customerStatement(ctx.companyId, customerId, start, end);
  const bytes = renderStatement({
    kind: "customer", company, party: cust, start, end,
    sections: [{ currency: "TZS", opening: st.opening, closing: st.closing,
      rows: st.rows.map((r) => ({ date: r.date, doc: r.doc, type: r.type, debit: r.debit, credit: r.credit, running: r.running, detail: r.detail })) }],
  });
  await writeAuditLog({ userId: user.id, companyId: ctx.companyId, action: "report.customer_statement_pdf", resourceType: "customer", resourceId: customerId, newValues: { start, end } });
  const name = `Statement-${cust.code}-${start}-${end}.pdf`.replace(/[^A-Za-z0-9._-]/g, "_");
  return new Response(new Blob([bytes as BlobPart], { type: "application/pdf" }), {
    headers: {
      "Content-Type": "application/pdf", "Content-Disposition": `${sp.get("inline") === "1" ? "inline" : "attachment"}; filename="${name}"`,
      "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    },
  });
}
