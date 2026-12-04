"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Plus, X } from "lucide-react";
import { createTransferWithTrip } from "@/lib/transfers/actions";
import { todayISO } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { normaliseRegistration } from "@/lib/transfers/registration";
import { RecentTruckWarning } from "@/components/transfers/recent-truck-warning";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { StockLineEditor, newLine, type ProductOption, type StockLine } from "@/components/inventory/stock-line-editor";
import { ChargeRows, newCharge, parseCharges, type ChargeCategory, type ChargeRow } from "@/components/inventory/charge-rows";
import { PhoneInput } from "@/components/common/phone-input";

type Branch = { id: string; name: string; code: string };
const rid = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}-transfer`);

export function NewTransferForm({
  products, stockByBranch, sourceBranches, allBranches, sourceBranchId, canDispatch, canLicence, chargesEnabled, categories,
}: {
  products: ProductOption[]; stockByBranch: Record<string, Record<string, number>>; sourceBranches: Branch[]; allBranches: Branch[]; sourceBranchId: string;
  canDispatch: boolean; canLicence: boolean; chargesEnabled: boolean; categories: ChargeCategory[];
}) {
  const router = useRouter();
  const [source, setSource] = React.useState(sourceBranches.some((b) => b.id === sourceBranchId) ? sourceBranchId : sourceBranches[0]?.id ?? "");
  const [dest, setDest] = React.useState("");
  const [lines, setLines] = React.useState<StockLine[]>([newLine()]);
  const available = stockByBranch[source] ?? {};
  // Another sending branch has different stock: drop lines for products it does not hold.
  function changeSource(id: string) {
    setSource(id);
    const there = stockByBranch[id] ?? {};
    const kept = lines.filter((l) => !l.product_id || (there[l.product_id] ?? 0) > 0);
    setLines(kept.length ? kept : [newLine()]);
  }
  const [tp, setTp] = React.useState({
    driverName: "", driverPhone: "", driverLicence: "", vehicleRegistration: "", trailerRegistration: "", transporterName: "", transporterContact: "",
  });
  const byCode = (code: string) => categories.find((c) => c.code === code)?.id ?? "";
  // Transfer costs are optional: hidden until the user chooses to add them.
  const [showCharges, setShowCharges] = React.useState(false);
  const [charges, setCharges] = React.useState<ChargeRow[]>([]);
  function openCharges() {
    setShowCharges(true);
    if (charges.length === 0) setCharges([newCharge(byCode("LOADING")), newCharge(byCode("TRANSPORT"))]);
  }
  function closeCharges() { setShowCharges(false); setCharges([]); }
  const [requestId] = React.useState(rid);
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const setT = (k: keyof typeof tp) => (e: React.ChangeEvent<HTMLInputElement>) => setTp({ ...tp, [k]: e.target.value });

  // Mandatory: route, at least one product with a quantity, truck, driver name, phone and licence.
  const phoneDigits = tp.driverPhone.replace(/\D/g, "").length;
  const missing = [
    !source || !dest || dest === source ? "route (from and to branch)" : null,
    !lines.some((l) => l.product_id && Number(l.quantity) > 0) ? "product and quantity" : null,
    lines.some((l) => l.product_id && !(Number(l.quantity) > 0)) ? "a quantity for every product" : null,
    !tp.vehicleRegistration.trim() ? "truck registration" : null,
    !tp.driverName.trim() ? "driver name" : null,
    phoneDigits < 9 ? "driver phone" : null,
    canLicence && !tp.driverLicence.trim() ? "driving licence number" : null,
  ].filter(Boolean) as string[];
  const ready = missing.length === 0;

  async function submit(dispatch: boolean) {
    setError(null);
    if (!dest) { setError("Choose the receiving branch."); return; }
    if (dest === source) { setError("Sending and receiving branches must differ."); return; }
    const parsed = lines.filter((l) => l.product_id && Number(l.quantity) > 0).map((l) => ({ product_id: l.product_id, qty: Number(l.quantity) }));
    if (parsed.length === 0) { setError("Add at least one product line."); return; }
    const want = new Map<string, number>();
    for (const l of parsed) want.set(l.product_id, (want.get(l.product_id) ?? 0) + l.qty);
    const short = [...want].filter(([pid, q]) => q > (available[pid] ?? 0) + 1e-9);
    if (short.length) {
      setError(`Not enough stock at the sending branch for: ${short.map(([pid]) => { const p = products.find((x) => x.id === pid); return `${p?.sku ?? "product"} (in stock ${available[pid] ?? 0})`; }).join(", ")}.`);
      return;
    }
    if (!ready) { setError(`Fill in: ${missing.join(", ")}.`); return; }
    const parsedCharges = parseCharges(charges);
    if (!parsedCharges) { setError("Each charge needs a type and an amount above zero (remove empty rows)."); return; }
    setPending(true);
    const res = await createTransferWithTrip({
      sourceBranchId: source, destinationBranchId: dest, transferDate: todayISO(),
      expectedArrivalAt: null, reference: "", notes: "", requestId, dispatch,
      lines: parsed, transport: { ...tp, driverLicence: canLicence ? tp.driverLicence : undefined }, charges: parsedCharges,
    });
    setPending(false);
    if (res.ok && res.id) {
      toast.success(res.message ?? (dispatch ? "Transfer dispatched." : "Transfer saved."));
      router.push(`/inventory/transfers/${res.id}`);
    } else if (res.id) {
      toast.error(res.error ?? "Failed.");
      router.push(`/inventory/transfers/${res.id}`);
    } else setError(res.error ?? "Failed.");
  }

  return (
    <div className="space-y-4">
      <Card><CardContent className="space-y-4 p-5">
        <h3 className="font-semibold">Route</h3>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5"><Label>From branch</Label>
            <Select value={source} onValueChange={changeSource}>
              <SelectTrigger><SelectValue placeholder="Sending branch" /></SelectTrigger>
              <SelectContent>{sourceBranches.map((b) => <SelectItem key={b.id} value={b.id}>{b.code} — {b.name}</SelectItem>)}</SelectContent>
            </Select></div>
          <div className="space-y-1.5"><Label>To branch</Label>
            <Select value={dest} onValueChange={setDest}>
              <SelectTrigger><SelectValue placeholder="Receiving branch" /></SelectTrigger>
              <SelectContent>{allBranches.filter((b) => b.id !== source).map((b) => <SelectItem key={b.id} value={b.id}>{b.code} — {b.name}</SelectItem>)}</SelectContent>
            </Select></div>
        </div>
        <p className="text-xs text-muted-foreground">The warehouse manager enters the expected arrival when confirming loading; the dispatch date is set then automatically.</p>
      </CardContent></Card>

      <Card><CardContent className="space-y-3 p-5">
        <h3 className="font-semibold">Goods</h3>
        <StockLineEditor products={products} lines={lines} setLines={setLines} showCost={false} qtyLabel="Qty to send" available={available} />
      </CardContent></Card>

      <Card><CardContent className="space-y-4 p-5">
        <h3 className="font-semibold">Truck and driver</h3>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="space-y-1.5"><Label>Truck registration *</Label><Input value={tp.vehicleRegistration} onChange={(e) => setTp({ ...tp, vehicleRegistration: normaliseRegistration(e.target.value) })} placeholder="e.g. T760DWG" /><p className="text-[11px] text-muted-foreground">Saved without spaces or dots, e.g. T760DWG</p></div>
          <div className="space-y-1.5"><Label>Trailer registration</Label><Input value={tp.trailerRegistration} onChange={(e) => setTp({ ...tp, trailerRegistration: normaliseRegistration(e.target.value) })} /></div>
          <div />
          <RecentTruckWarning vehicle={tp.vehicleRegistration} trailer={tp.trailerRegistration} />
          <div className="space-y-1.5"><Label>Driver name *</Label><Input value={tp.driverName} onChange={setT("driverName")} /></div>
          <div className="space-y-1.5"><Label>Driver phone *</Label><PhoneInput value={tp.driverPhone} onChange={setT("driverPhone")} placeholder="e.g. 0712 345 678" /></div>
          {canLicence
            ? <div className="space-y-1.5"><Label>Driving licence number *</Label><Input value={tp.driverLicence} onChange={setT("driverLicence")} /></div>
            : <p className="text-xs text-muted-foreground sm:pt-7">The licence number is recorded by users allowed to see licences.</p>}
          <div className="space-y-1.5"><Label>Transporter company</Label><Input value={tp.transporterName} onChange={setT("transporterName")} /></div>
          <div className="space-y-1.5"><Label>Transporter phone / contact</Label><Input value={tp.transporterContact} onChange={setT("transporterContact")} /></div>
        </div>
        <p className="text-xs text-muted-foreground">Licence photos, loading photos and weighbridge tickets can be attached on the transfer after saving.</p>
      </CardContent></Card>

      {chargesEnabled && !showCharges && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border px-4 py-3">
          <p className="text-sm text-muted-foreground">Transfer costs (loading, transport and other fees) are optional.</p>
          <Button type="button" variant="outline" size="sm" onClick={openCharges}><Plus className="h-4 w-4" /> Add transfer cost</Button>
        </div>
      )}
      {chargesEnabled && showCharges && (
        <Card><CardContent className="space-y-3 p-5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="font-semibold">Transfer costs</h3>
              <p className="text-xs text-muted-foreground">Loading, transport and any other fees for this move. They are added to the inventory cost of these goods at the receiving branch (shared by weight). Offloading is entered when the goods are received.</p>
            </div>
            <Button type="button" variant="ghost" size="sm" onClick={closeCharges}><X className="h-4 w-4" /> Remove costs</Button>
          </div>
          <ChargeRows categories={categories} rows={charges} setRows={setCharges} />
        </CardContent></Card>
      )}


      <div className="flex flex-wrap items-center justify-end gap-2">
        {error && <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
        {!ready && !error && <p className="text-xs text-muted-foreground">Still needed: {missing.join(", ")}</p>}
        <Button variant="outline" onClick={() => router.push("/inventory/transfers")} disabled={pending}>Cancel</Button>
        <Button onClick={() => submit(false)} disabled={pending || !ready}>{pending ? "Working..." : "Create transfer order"}</Button>
        {canDispatch && <Button onClick={() => submit(true)} disabled={pending}>{pending ? "Working..." : "Save & Dispatch"}</Button>}
      </div>
    </div>
  );
}
