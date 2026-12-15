/**
 * Customer and supplier statements as branded A4 PDFs, laid out like the
 * invoice and delivery note: logo and company details, the party, a balance
 * summary, then every transaction of the period with the running balance.
 * A supplier statement has one section per currency (foreign ones also show
 * the TZS balance).
 */
import { brandedPdf, header, panel, kvRows, table, finish, wrapText, fmtDate, money, C, L, R, W, type Col, type Company } from "@/lib/pdf/brand";

export interface StatementSection {
  currency: string; opening: number; closing: number;
  rows: { date: string; doc: string; type: string; debit: number; credit: number; running: number; detail?: string | null }[];
  tzsOpening?: number; tzsClosing?: number; carrying?: number;
}
export interface StatementPdfData {
  kind: "customer" | "supplier";
  company: Company;
  party: { code: string; name: string; address: string | null; phone: string | null; email: string | null; tin: string | null; vat_number: string | null; contact?: string | null };
  start: string; end: string;
  sections: StatementSection[];
}

/** Customer: positive = the customer owes us. Supplier: negative = we owe the supplier. */
function balanceLabel(kind: "customer" | "supplier", v: number) {
  if (Math.abs(v) < 0.005) return "Balance";
  if (kind === "customer") return v < 0 ? "In credit (paid in advance)" : "Balance due";
  return v < 0 ? "Owed to supplier" : "Advance with supplier";
}

export function renderStatement(d: StatementPdfData): Uint8Array {
  const pdf = brandedPdf();
  const title = d.kind === "customer" ? "CUSTOMER STATEMENT" : "SUPPLIER STATEMENT";
  const who = d.kind === "customer" ? "Customer" : "Supplier";
  const top = () => header(pdf, d.company, title, d.party.code, `${fmtDate(d.start)} - ${fmtDate(d.end)}`, "elements", who);
  let y = top();

  // Party (left) and summary (right), like the invoice parties.
  const bw = W / 2 - 6;
  const p = d.party;
  const detail = [
    ...wrapText(p.address ?? "", bw - 18, 8.5),
    p.contact ? `Contact: ${p.contact}` : "",
    [p.phone ? `Tel ${p.phone}` : "", p.email ?? ""].filter(Boolean).join("   "),
    [p.tin ? `TIN ${p.tin}` : "", p.vat_number ? `VRN ${p.vat_number}` : ""].filter(Boolean).join("   "),
  ].filter(Boolean);
  const nameLines = wrapText(p.name, bw - 18, 11, "bold");
  const summary: [string, string][] = [["Period", `${fmtDate(d.start)} - ${fmtDate(d.end)}`]];
  for (const s of d.sections) {
    const cur = d.sections.length > 1 || s.currency !== "TZS" ? ` (${s.currency})` : "";
    summary.push([`Opening balance${cur}`, money(s.opening)], [`${balanceLabel(d.kind, s.closing)}${cur}`, money(Math.abs(s.closing))]);
  }
  // Name, the code line, then the details.
  const h = Math.max(96, 16 + nameLines.length * 13 + (detail.length + 1) * 11.5 + 14, 16 + summary.length * 13 + 12);
  const ci = panel(pdf, L, y, bw, h, d.kind === "customer" ? "Statement for" : "Supplier");
  nameLines.forEach((t, i) => pdf.text(L + 9, ci - 15 - i * 13, t, 11, "bold", C.green));
  const dy = ci - 15 - nameLines.length * 13 - 1;
  pdf.text(L + 9, dy, `${who} ${p.code}`, 8.5, "regular", C.muted);
  detail.forEach((t, i) => pdf.text(L + 9, dy - 11.5 * (i + 1), t, 8.5, "regular", C.text));
  const si = panel(pdf, L + bw + 12, y, bw, h, "Summary");
  kvRows(pdf, L + bw + 12, si, bw, summary);
  y -= h + 16;

  const cols: Col[] = [
    // The description wraps before the Debit amounts start (their widest values are about 65 pt).
    { h: "Date", x: L + 8, w: 52 }, { h: "Document", x: L + 64, w: 84 }, { h: "Description", x: L + 152, w: 116 },
    { h: "Debit", x: R - 172, w: 66, right: true }, { h: "Credit", x: R - 90, w: 66, right: true }, { h: "Balance", x: R - 8, w: 72, right: true },
  ];
  for (const s of d.sections) {
    if (y < 200) { pdf.addPage(); y = top(); }
    const heading = d.sections.length > 1 || s.currency !== "TZS"
      ? `TRANSACTIONS IN ${s.currency}` : "TRANSACTIONS";
    pdf.text(L, y, heading, 8, "bold", C.green);
    y -= 8;
    const debits = s.rows.reduce((a, r) => a + r.debit, 0), credits = s.rows.reduce((a, r) => a + r.credit, 0);
    y = table(pdf, y, cols, [
      ["", "", "Opening balance", "", "", money(s.opening)],
      // Truck details (registration / trailer, DN, truck, driver) under the invoice line.
      ...s.rows.map((r) => [fmtDate(r.date), r.doc, r.detail ? `${r.type}: ${r.detail.replace(/ · /g, ", ")}` : r.type, r.debit ? money(r.debit) : "", r.credit ? money(r.credit) : "", money(r.running)]),
    ], top, ["", "", "Closing balance", money(debits), money(credits), money(s.closing)]);
    if (s.currency !== "TZS" && s.tzsClosing !== undefined) {
      y -= 12;
      pdf.textFit(L, y, `TZS equivalent (at the invoice rates, updated by revaluations): ${money(Math.abs(s.tzsClosing))}`, W, 8, "regular", C.muted);
    }
    y -= 14;
    // Balance band, like the invoice total.
    if (y - 30 < 110) { pdf.addPage(); y = top(); }
    const tw = 260, tx = R - tw;
    pdf.fillRect(tx, y - 22, tw, 22, C.green);
    pdf.text(tx + 9, y - 14.5, `${balanceLabel(d.kind, s.closing).toUpperCase()} (${s.currency})`, 9, "bold", C.leaf);
    pdf.textRight(R - 9, y - 15, money(Math.abs(s.closing)), 11, "bold", C.white);
    y -= 40;
  }
  finish(pdf, d.company, `${title}  ${p.code}`, d.kind === "customer"
    ? "Invoices are debits; payments, returns and advances received are credits. Please report any difference within 14 days."
    : "Supplier invoices and charges are credits; payments, returns and advances are debits. Please report any difference within 14 days.");
  return pdf.toBytes({ title: `Statement ${p.code} ${d.start} ${d.end}` });
}
