/**
 * Customer statement as a branded A4 PDF, laid out like the invoice and
 * delivery note: logo and company details, the customer, a balance summary,
 * then every transaction of the period with the running balance.
 */
import { brandedPdf, header, panel, kvRows, table, finish, wrapText, fmtDate, money, C, L, R, W, type Col, type Company } from "@/lib/pdf/brand";

export interface StatementPdfData {
  company: Company;
  customer: { code: string; name: string; address: string | null; phone: string | null; email: string | null; tin: string | null; vat_number: string | null };
  start: string; end: string; issuedAt: string;
  opening: number; closing: number;
  rows: { date: string; doc: string; type: string; debit: number; credit: number; running: number }[];
}

export function renderCustomerStatement(d: StatementPdfData): Uint8Array {
  const pdf = brandedPdf();
  const title = "CUSTOMER STATEMENT";
  const top = () => header(pdf, d.company, title, d.customer.code, `${fmtDate(d.start)} - ${fmtDate(d.end)}`, "elements", "Customer");
  let y = top();

  // Customer (left) and summary (right), side by side like the invoice parties.
  const bw = W / 2 - 6;
  const c = d.customer;
  const detail = [
    ...wrapText(c.address ?? "", bw - 18, 8.5),
    [c.phone ? `Tel ${c.phone}` : "", c.email ?? ""].filter(Boolean).join("   "),
    [c.tin ? `TIN ${c.tin}` : "", c.vat_number ? `VRN ${c.vat_number}` : ""].filter(Boolean).join("   "),
  ].filter(Boolean);
  const nameLines = wrapText(c.name, bw - 18, 11, "bold");
  const debits = d.rows.reduce((a, r) => a + r.debit, 0), credits = d.rows.reduce((a, r) => a + r.credit, 0);
  const h = Math.max(96, 16 + nameLines.length * 13 + detail.length * 11.5 + 12);
  const ci = panel(pdf, L, y, bw, h, "Statement for");
  nameLines.forEach((t, i) => pdf.text(L + 9, ci - 15 - i * 13, t, 11, "bold", C.green));
  const dy = ci - 15 - nameLines.length * 13 - 1;
  pdf.text(L + 9, dy, `Customer ${c.code}`, 8.5, "regular", C.muted);
  detail.forEach((t, i) => pdf.text(L + 9, dy - 11.5 * (i + 1), t, 8.5, "regular", C.text));
  const si = panel(pdf, L + bw + 12, y, bw, h, "Summary (TZS)");
  kvRows(pdf, L + bw + 12, si, bw, [
    ["Period", `${fmtDate(d.start)} - ${fmtDate(d.end)}`], ["Opening balance", money(d.opening)],
    ["Invoiced (debits)", money(debits)], ["Paid / credited", money(credits)],
    [d.closing < 0 ? "In credit (paid in advance)" : "Balance due", money(Math.abs(d.closing))],
  ]);
  y -= h + 16;

  pdf.text(L, y, "TRANSACTIONS", 8, "bold", C.green);
  y -= 8;
  const cols: Col[] = [
    { h: "Date", x: L + 8, w: 56 }, { h: "Document", x: L + 68, w: 92 }, { h: "Description", x: L + 164, w: 120 },
    { h: "Debit", x: R - 190, w: 70, right: true }, { h: "Credit", x: R - 104, w: 70, right: true }, { h: "Balance", x: R - 8, w: 80, right: true },
  ];
  const body = [
    ["", "", "Opening balance", "", "", money(d.opening)],
    ...d.rows.map((r) => [fmtDate(r.date), r.doc, r.type, r.debit ? money(r.debit) : "", r.credit ? money(r.credit) : "", money(r.running)]),
  ];
  y = table(pdf, y, cols, body, top, ["", "", "Closing balance", money(debits), money(credits), money(d.closing)]);
  y -= 14;

  // Amount due, in a band like the invoice total.
  const tw = 240, tx = R - tw;
  if (y - 40 > 110) {
    pdf.fillRect(tx, y - 22, tw, 22, C.green);
    pdf.text(tx + 9, y - 14.5, d.closing < 0 ? "IN CREDIT (TZS)" : "BALANCE DUE (TZS)", 9, "bold", C.leaf);
    pdf.textRight(R - 9, y - 15, money(Math.abs(d.closing)), 11, "bold", C.white);
  }
  finish(pdf, d.company, `${title}  ${c.code}`,
    "Invoices are debits; payments, returns and advances received are credits. Please report any difference within 14 days.");
  return pdf.toBytes({ title: `Statement ${c.code} ${d.start} ${d.end}` });
}
