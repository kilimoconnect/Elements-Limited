"use server";

import { revalidatePath } from "next/cache";
import { assertActiveUser, assertPermission } from "@/lib/auth/guards";
import { createAdminClient } from "@/lib/supabase/admin";
import { writeAuditLog } from "@/lib/audit";
import { getActiveContext } from "@/lib/context";
import { isFeatureEnabled } from "@/lib/features";
import { callPostingRpc, type RpcResult } from "@/lib/rpc";
import { round2 } from "@/lib/sales/calc";
import { todayISO } from "@/lib/format";
import { createTransferDraft } from "@/lib/inventory/actions";
import { canUseLicenceNumber } from "@/lib/transfers/licence";
import { normaliseRegistration, matchRecentTrucks, type RecentMatch, type TripRecord } from "@/lib/transfers/registration";

/*
 * Transfer trips, receipts, discrepancies, charges and the shared dispatch file.
 * Every posting runs in a database function that re-checks the user, the
 * permission and the sending / receiving branch; these actions add company
 * scoping, input checks and stable retry keys.
 */

type Admin = ReturnType<typeof createAdminClient>;
const fail = (e: unknown): RpcResult => ({ ok: false, error: e instanceof Error ? e.message : "Failed." });

async function ctxFor(permission: string) {
  const user = await assertActiveUser();
  assertPermission(user, permission);
  const ctx = await getActiveContext();
  return { user, ctx, admin: createAdminClient() };
}
type U = Awaited<ReturnType<typeof assertActiveUser>>;
async function loadTransfer(admin: Admin, id: string, companyId: string, user: U) {
  const { data } = await admin.from("stock_transfers").select("id, company_id, source_branch_id, destination_branch_id, status, posts_in_transit, document_number").eq("id", id).maybeSingle();
  if (!data || data.company_id !== companyId) throw new Error("Transfer not found.");
  if (!user.isOwner && !user.branchIds.includes(data.source_branch_id) && !user.branchIds.includes(data.destination_branch_id)) {
    throw new Error("Only the sending and receiving branches can work on this transfer.");
  }
  return data as { id: string; company_id: string; source_branch_id: string; destination_branch_id: string; status: string; posts_in_transit: boolean; document_number: string | null };
}
async function loadTrip(admin: Admin, tripId: string, companyId: string, user: U) {
  const { data } = await admin.from("stock_transfer_dispatches").select("id, transfer_id, status, document_number, trip_no").eq("id", tripId).maybeSingle();
  if (!data) throw new Error("Trip not found.");
  const t = await loadTransfer(admin, data.transfer_id, companyId, user);
  return { trip: data as { id: string; transfer_id: string; status: string; document_number: string | null; trip_no: number }, t };
}
function refresh(transferId: string) {
  ["/inventory/transfers", "/inventory", "/dashboard"].forEach((p) => revalidatePath(p));
  revalidatePath(`/inventory/transfers/${transferId}`);
}
const reqOk = (r: string) => typeof r === "string" && r.length >= 16;

export interface TripInput {
  transferId: string; dispatchDate: string; expectedArrivalAt?: string | null;
  driverName?: string; driverPhone?: string; driverLicence?: string; vehicleRegistration?: string; trailerRegistration?: string;
  transporterName?: string; transporterContact?: string; notes?: string; requestId: string;
  lines: { transfer_line_id: string; qty: number }[];
}

/** Create a draft trip (cargo + driver / vehicle): a truck waiting for loading. Confirming loading posts stock. */
export async function createTrip(input: TripInput): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_view");
    if (!(user.isOwner || user.permissions.has("inventory.transfer_create") || user.permissions.has("inventory.transfer_dispatch"))) return { ok: false, error: "You are not allowed to prepare transfer trucks." };
    const t = await loadTransfer(admin, input.transferId, ctx.companyId, user);
    if (!user.isOwner && !user.branchIds.includes(t.source_branch_id)) return { ok: false, error: "Only the sending branch prepares trips." };
    if (!t.posts_in_transit) return { ok: false, error: "This transfer was dispatched before the upgrade and cannot take new trips." };
    if (t.status === "voided") return { ok: false, error: "Transfer is voided." };
    if (!reqOk(input.requestId)) return { ok: false, error: "Missing request id; reload the page." };
    const { data: prior } = await admin.from("stock_transfer_dispatches").select("id").eq("company_id", ctx.companyId).eq("client_request_id", input.requestId).maybeSingle();
    if (prior) return { ok: true, id: prior.id };
    const lines = input.lines.filter((l) => l.qty > 0);
    if (lines.length === 0) return { ok: false, error: "Enter the quantity loaded on this trip." };
    if (!input.vehicleRegistration?.trim() || !input.driverName?.trim()) return { ok: false, error: "Enter the truck registration and the driver's name." };
    if ((input.driverPhone ?? "").replace(/\D/g, "").length < 9) return { ok: false, error: "Enter the driver's phone number." };
    if (canUseLicenceNumber(user) && !input.driverLicence?.trim()) return { ok: false, error: "Enter the driving licence number." };
    const { data: tl } = await admin.from("stock_transfer_lines").select("id, transfer_id, qty_requested, qty_dispatched").in("id", lines.map((l) => l.transfer_line_id));
    const tm = new Map((tl ?? []).map((x) => [x.id, x]));
    for (const l of lines) {
      const x = tm.get(l.transfer_line_id);
      if (!x || x.transfer_id !== t.id) return { ok: false, error: "A cargo line is not part of this transfer." };
    }
    const { data: last } = await admin.from("stock_transfer_dispatches").select("trip_no").eq("transfer_id", t.id).order("trip_no", { ascending: false }).limit(1);
    const { data: trip, error } = await admin.from("stock_transfer_dispatches").insert({
      company_id: ctx.companyId, transfer_id: t.id, trip_no: (last?.[0]?.trip_no ?? 0) + 1, dispatch_date: input.dispatchDate,
      expected_arrival_at: input.expectedArrivalAt || null, driver_name: input.driverName || null, driver_phone: input.driverPhone || null,
      driver_licence: input.driverLicence || null, vehicle_registration: input.vehicleRegistration || null, trailer_registration: input.trailerRegistration || null,
      transporter_name: input.transporterName || null, transporter_contact: input.transporterContact || null, notes: input.notes || null,
      client_request_id: input.requestId, created_by: user.id,
    }).select("id").single();
    if (error) return { ok: false, error: error.message };
    const { error: lErr } = await admin.from("stock_transfer_dispatch_lines").insert(lines.map((l) => ({
      company_id: ctx.companyId, dispatch_id: trip.id, transfer_line_id: l.transfer_line_id, qty: l.qty,
    })));
    if (lErr) { await admin.from("stock_transfer_dispatches").delete().eq("id", trip.id); return { ok: false, error: lErr.message }; }
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, branchId: t.source_branch_id, action: "transfer.trip_create", resourceType: "stock_transfer_dispatch", resourceId: trip.id });
    refresh(t.id);
    return { ok: true, id: trip.id };
  } catch (e) { return fail(e); }
}

export async function deleteDraftTrip(tripId: string): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_dispatch");
    const { trip, t } = await loadTrip(admin, tripId, ctx.companyId, user);
    if (trip.status !== "draft") return { ok: false, error: "Only a draft trip can be deleted." };
    const { error } = await admin.from("stock_transfer_dispatches").delete().eq("id", tripId).eq("status", "draft");
    if (error) return { ok: false, error: error.message };
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, action: "transfer.trip_delete", resourceType: "stock_transfer_dispatch", resourceId: tripId });
    refresh(t.id);
    return { ok: true };
  } catch (e) { return fail(e); }
}

/**
 * Book (accrue) the charge estimates entered on a trip, so they reach the cost
 * of the goods. Needs `inventory.transfer_cost` and the transfer_logistics
 * flag; otherwise they stay as estimates for an approver. Returns how many
 * were left unbooked.
 */
async function accrueTripEstimates(admin: Admin, user: U, companyId: string, tripId: string, date: string): Promise<number> {
  const { data } = await admin.from("cost_sources").select("id, estimated_amount")
    .eq("company_id", companyId).eq("transfer_dispatch_id", tripId).eq("status", "estimated").gt("estimated_amount", 0);
  const open = data ?? [];
  if (open.length === 0) return 0;
  if (!(user.isOwner || user.permissions.has("inventory.transfer_cost")) || !(await isFeatureEnabled(companyId, "transfer_logistics"))) return open.length;
  let left = 0;
  for (const s of open) {
    const res = await callPostingRpc("accrue_transfer_cost", {
      p_source: s.id, p_amount: round2(Number(s.estimated_amount)), p_date: date, p_user: user.id, p_idem: `accrue_transfer_cost:${s.id}`,
    });
    if (res.ok) await writeAuditLog({ userId: user.id, companyId, action: "transfer.charge_accrue", resourceType: "cost_source", resourceId: s.id, newValues: { amount: s.estimated_amount, date } });
    else left++;
  }
  return left;
}
const unbookedNote = (n: number) => n > 0 ? ` ${n} charge(s) left as estimates for an approver with transfer-cost rights.` : "";

/** Dispatch a trip: stock moves to in-transit and the trip's charges are booked. */
export async function dispatchTrip(tripId: string): Promise<RpcResult & { message?: string }> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_dispatch");
    const { t } = await loadTrip(admin, tripId, ctx.companyId, user);
    const res = await callPostingRpc("dispatch_transfer_trip", { p_dispatch: tripId, p_user: user.id, p_idem: `dispatch_transfer_trip:${tripId}` });
    if (!res.ok) return res;
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, branchId: t.source_branch_id, action: "transfer.trip_dispatch", resourceType: "stock_transfer_dispatch", resourceId: tripId });
    const { data: trip } = await admin.from("stock_transfer_dispatches").select("dispatch_date").eq("id", tripId).single();
    const left = await accrueTripEstimates(admin, user, ctx.companyId, tripId, trip?.dispatch_date ?? todayISO());
    refresh(t.id);
    return { ok: true, id: tripId, message: `Trip dispatched.${unbookedNote(left)}` };
  } catch (e) { return fail(e); }
}

/**
 * The warehouse manager confirms a truck is loaded (after checking it in two steps):
 * the trip is dispatched (stock leaves the sending branch, goods in transit),
 * then its delivery note and the transfer's GRNs are issued.
 * The truck registration typed from the truck must match the order.
 */
export async function confirmTripLoading(tripId: string, typedRegistration: string, expectedArrivalAt: string): Promise<RpcResult & { message?: string }> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_dispatch");
    const { trip, t } = await loadTrip(admin, tripId, ctx.companyId, user);
    if (!user.isOwner && !user.branchIds.includes(t.source_branch_id)) return { ok: false, error: "Only the sending branch confirms loading." };
    if (trip.status !== "draft") return { ok: false, error: "This truck was already confirmed as loaded." };
    const { data: tr } = await admin.from("stock_transfer_dispatches").select("vehicle_registration").eq("id", tripId).single();
    const want = normaliseRegistration(tr?.vehicle_registration);
    if (want && normaliseRegistration(typedRegistration) !== want) return { ok: false, error: "The truck registration does not match this order. Check you are loading the right truck." };
    const eta = new Date(expectedArrivalAt);
    if (!expectedArrivalAt || Number.isNaN(eta.getTime())) return { ok: false, error: "Enter the expected arrival." };
    if (eta.getTime() < Date.now() - 5 * 60_000) return { ok: false, error: "The expected arrival must be later than now." };
    // The dispatch date is the day loading is confirmed.
    const { error: upErr } = await admin.from("stock_transfer_dispatches").update({ dispatch_date: todayISO(), expected_arrival_at: eta.toISOString() }).eq("id", tripId).eq("status", "draft");
    if (upErr) return { ok: false, error: upErr.message };
    const d = await dispatchTrip(tripId);
    if (!d.ok) return d;
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, branchId: t.source_branch_id, action: "transfer.loading_confirm", resourceType: "stock_transfer_dispatch", resourceId: tripId });
    const issued: string[] = [];
    const dn = await admin.rpc("issue_delivery_note", { p_dispatch: tripId, p_user: user.id });
    if (dn.error) issued.push("the delivery note could not be issued yet");
    const { transferGrnGroups } = await import("@/lib/transfers/grn-data");
    const grns: string[] = [];
    for (const g of await transferGrnGroups(t.id)) {
      const { data: num } = await admin.rpc("issue_transfer_grn", { p_transfer: t.id, p_supplier: g.supplierId, p_user: user.id, p_issuer: g.issuer });
      if (num) grns.push(String(num));
    }
    const { data: after } = await admin.from("stock_transfer_dispatches").select("document_number, delivery_note_number").eq("id", tripId).single();
    refresh(t.id);
    const docs = [after?.delivery_note_number ? `delivery note ${after.delivery_note_number}` : null, grns.length ? `GRN ${grns.join(", ")}` : null].filter(Boolean).join(" and ");
    return { ok: true, id: tripId, message: `Loading confirmed${after?.document_number ? ` (${after.document_number})` : ""}${docs ? `; ${docs} issued` : ""}.${issued.length ? ` Note: ${issued.join("; ")}.` : ""}${d.message && d.message !== "Trip dispatched." ? ` ${d.message.replace("Trip dispatched. ", "")}` : ""}` };
  } catch (e) { return fail(e); }
}

/** An admin undoes a loading confirmation made by mistake: the dispatch is reversed and the truck waits for loading again. */
export async function undoTripLoading(tripId: string, reason: string, requestId: string): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("transactions.void");
    const { t } = await loadTrip(admin, tripId, ctx.companyId, user);
    if (!reason?.trim()) return { ok: false, error: "Enter the reason." };
    if (!reqOk(requestId)) return { ok: false, error: "Missing request id; reload the page." };
    const res = await callPostingRpc("undo_trip_loading", { p_dispatch: tripId, p_user: user.id, p_reason: reason.trim(), p_idem: `undo_trip_loading:${tripId}:${requestId}` });
    if (!res.ok) return res;
    const data = res.id;
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, branchId: t.source_branch_id, action: "transfer.loading_undo", resourceType: "stock_transfer_dispatch", resourceId: tripId, reason, newValues: { new_trip_id: data } });
    refresh(t.id);
    return { ok: true, id: data };
  } catch (e) { return fail(e); }
}

export interface ChargeInput { categoryId: string; description?: string; amount: number }

async function checkCharges(admin: Admin, companyId: string, charges: ChargeInput[]): Promise<string | null> {
  if (charges.length === 0) return null;
  if (!(await isFeatureEnabled(companyId, "transfer_logistics"))) return "Transfer costs need Transfer logistics switched on (Admin → Feature Flags).";
  if (charges.some((c) => !c.categoryId || !(c.amount > 0))) return "Each charge needs a type and an amount above zero.";
  const { data } = await admin.from("cost_categories").select("id").eq("company_id", companyId).eq("applies_to_transfer", true).eq("is_active", true)
    .in("id", [...new Set(charges.map((c) => c.categoryId))]);
  if ((data ?? []).length !== new Set(charges.map((c) => c.categoryId)).size) return "A charge type is not available for transfers.";
  return null;
}

export interface NewTransferInput {
  sourceBranchId: string; destinationBranchId: string; transferDate: string; expectedArrivalAt?: string | null;
  reference?: string; notes?: string; requestId: string; dispatch: boolean;
  lines: { product_id: string; qty: number }[];
  transport: {
    driverName?: string; driverPhone?: string; driverLicence?: string; vehicleRegistration?: string; trailerRegistration?: string;
    transporterName?: string; transporterContact?: string;
  };
  charges: ChargeInput[];
}

/**
 * The New Transfer screen: the transfer, its truck (driver, licence, phone,
 * vehicle, transporter) and loading / transport / other charges in one step,
 * optionally dispatched at once. A retried request returns the first transfer.
 */
export async function createTransferWithTrip(input: NewTransferInput): Promise<RpcResult & { message?: string }> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_create");
    if (!reqOk(input.requestId)) return { ok: false, error: "Missing request id; reload the page." };
    const { data: prior } = await admin.from("stock_transfer_dispatches").select("transfer_id").eq("company_id", ctx.companyId).eq("client_request_id", input.requestId).maybeSingle();
    if (prior) return { ok: true, id: prior.transfer_id };
    if (input.dispatch && !(user.isOwner || user.permissions.has("inventory.transfer_dispatch"))) return { ok: false, error: "You are not allowed to dispatch transfers." };
    const lines = input.lines.filter((l) => l.product_id && l.qty > 0);
    if (lines.length === 0) return { ok: false, error: "Add at least one product line." };
    if (!input.transport.vehicleRegistration?.trim() || !input.transport.driverName?.trim()) return { ok: false, error: "Enter the truck registration and the driver's name." };
    if ((input.transport.driverPhone ?? "").replace(/\D/g, "").length < 9) return { ok: false, error: "Enter the driver's phone number." };
    if (canUseLicenceNumber(user) && !input.transport.driverLicence?.trim()) return { ok: false, error: "Enter the driving licence number." };
    const chargeErr = await checkCharges(admin, ctx.companyId, input.charges);
    if (chargeErr) return { ok: false, error: chargeErr };

    const created = await createTransferDraft({
      sourceBranchId: input.sourceBranchId, destinationBranchId: input.destinationBranchId, transferDate: input.transferDate,
      expectedDate: input.expectedArrivalAt ? input.expectedArrivalAt.slice(0, 10) : undefined, reference: input.reference, notes: input.notes,
      lines: lines.map((l) => ({ product_id: l.product_id, qty_requested: l.qty })),
    });
    if (!created.ok || !created.id) return created;
    const transferId = created.id;
    const tp = input.transport;
    await admin.from("stock_transfers").update({
      driver_name: tp.driverName || null, driver_phone: tp.driverPhone || null, vehicle_registration: tp.vehicleRegistration || null,
      trailer_registration: tp.trailerRegistration || null, updated_by: user.id,
    }).eq("id", transferId);

    const { data: tl } = await admin.from("stock_transfer_lines").select("id, qty_requested").eq("transfer_id", transferId).order("line_no");
    const trip = await createTrip({
      transferId, dispatchDate: input.transferDate, expectedArrivalAt: input.expectedArrivalAt || null,
      driverName: tp.driverName, driverPhone: tp.driverPhone,
      driverLicence: canUseLicenceNumber(user) ? tp.driverLicence : undefined,
      vehicleRegistration: tp.vehicleRegistration, trailerRegistration: tp.trailerRegistration,
      transporterName: tp.transporterName, transporterContact: tp.transporterContact, notes: input.notes, requestId: input.requestId,
      lines: (tl ?? []).map((l) => ({ transfer_line_id: l.id, qty: Number(l.qty_requested) })),
    });
    if (!trip.ok || !trip.id) return { ok: false, id: transferId, error: `Transfer saved as a draft, but its trip could not be prepared: ${trip.error ?? "failed"}` };

    for (const c of input.charges) {
      const r = await addTransferCharge({ transferId, tripId: trip.id, categoryId: c.categoryId, description: c.description, amount: c.amount });
      if (!r.ok) return { ok: false, id: transferId, error: `Transfer saved as a draft, but a charge could not be added: ${r.error ?? "failed"}` };
    }

    if (!input.dispatch) { refresh(transferId); return { ok: true, id: transferId, message: "Transfer order created. The warehouse manager confirms loading, which issues the delivery note and GRN." }; }
    const d = await dispatchTrip(trip.id);
    if (!d.ok) return { ok: false, id: transferId, error: `Transfer saved, but dispatch failed: ${d.error ?? "failed"}` };
    return { ok: true, id: transferId, message: d.message };
  } catch (e) { return fail(e); }
}

/**
 * Offloading and other arrival charges, entered by the receiving branch on
 * the trip and booked on the arrival date (they follow the goods received).
 */
export async function addArrivalCharges(input: { transferId: string; tripId: string; date: string; charges: ChargeInput[] }): Promise<RpcResult & { message?: string }> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_receive");
    const { trip, t } = await loadTrip(admin, input.tripId, ctx.companyId, user);
    if (trip.transfer_id !== input.transferId) return { ok: false, error: "Trip not found." };
    if (!user.isOwner && !user.branchIds.includes(t.destination_branch_id)) return { ok: false, error: "Only the receiving branch records arrival charges." };
    const charges = input.charges.filter((c) => c.amount > 0 || c.categoryId);
    if (charges.length === 0) return { ok: true };
    const chargeErr = await checkCharges(admin, ctx.companyId, charges);
    if (chargeErr) return { ok: false, error: chargeErr };
    const ids: string[] = [];
    for (const c of charges) {
      const r = await addTransferCharge({ transferId: t.id, tripId: trip.id, categoryId: c.categoryId, description: c.description, amount: c.amount });
      if (!r.ok || !r.id) return { ok: false, error: r.error ?? "A charge could not be added." };
      ids.push(r.id);
    }
    const left = await accrueTripEstimates(admin, user, ctx.companyId, trip.id, input.date);
    refresh(t.id);
    return { ok: true, message: `${ids.length} arrival charge(s) recorded.${unbookedNote(left)}` };
  } catch (e) { return fail(e); }
}

export async function receiveTrip(input: {
  tripId: string; arrivedAt: string | null; notes?: string; signedBy?: string; requestId: string;
  lines: { dispatch_line_id: string; accepted: number; quarantined: number; short: number }[];
}): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_receive");
    const { t } = await loadTrip(admin, input.tripId, ctx.companyId, user);
    if (!reqOk(input.requestId)) return { ok: false, error: "Missing request id; reload the page." };
    const lines = input.lines.filter((l) => l.accepted + l.quarantined + l.short > 0);
    if (lines.length === 0) return { ok: false, error: "Enter what arrived." };
    if (lines.some((l) => [l.accepted, l.quarantined, l.short].some((v) => !(v >= 0)))) return { ok: false, error: "Quantities cannot be negative." };
    const res = await callPostingRpc("receive_transfer_trip", {
      p_dispatch: input.tripId, p_user: user.id, p_lines: lines, p_arrived_at: input.arrivedAt || null, p_notes: input.notes || null,
      p_signed_by: input.signedBy || null, p_request: input.requestId, p_idem: `receive_transfer_trip:${input.requestId}`,
    });
    if (!res.ok) return res;
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, branchId: t.destination_branch_id, action: "transfer.trip_receive", resourceType: "stock_transfer_receipt", resourceId: res.id ?? input.tripId });
    refresh(t.id);
    return res;
  } catch (e) { return fail(e); }
}

/** Admin: void a receipt recorded by mistake. Accepted goods go back into transit; the truck can be received again. */
export async function voidTransferReceipt(receiptId: string, reason: string, requestId: string): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("transactions.void");
    if (!reason?.trim()) return { ok: false, error: "Enter the reason." };
    if (!reqOk(requestId)) return { ok: false, error: "Missing request id; reload the page." };
    const { data: r } = await admin.from("stock_transfer_receipts").select("transfer_id").eq("id", receiptId).maybeSingle();
    if (!r) return { ok: false, error: "Receipt not found." };
    const t = await loadTransfer(admin, r.transfer_id, ctx.companyId, user);
    const res = await callPostingRpc("void_transfer_receipt", { p_receipt: receiptId, p_user: user.id, p_reason: reason.trim(), p_idem: `void_transfer_receipt:${receiptId}:${requestId}` });
    if (!res.ok) return res;
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, branchId: t.destination_branch_id, action: "transfer.receipt_void", resourceType: "stock_transfer_receipt", resourceId: receiptId, reason });
    refresh(t.id);
    return res;
  } catch (e) { return fail(e); }
}

export async function resolveDiscrepancy(input: {
  receiptLineId: string; kind: "quarantine" | "short"; resolution: "release" | "found" | "normal_loss" | "write_off" | "claim";
  qty: number; notes?: string; requestId: string;
}): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor(input.resolution === "found" ? "inventory.transfer_receive" : "inventory.transfer_resolve");
    const { data: rl } = await admin.from("stock_transfer_receipt_lines").select("id, company_id, receipt:stock_transfer_receipts(transfer_id)").eq("id", input.receiptLineId).maybeSingle();
    const transferId = (rl as unknown as { receipt: { transfer_id: string } | null } | null)?.receipt?.transfer_id;
    if (!rl || rl.company_id !== ctx.companyId || !transferId) return { ok: false, error: "Receipt line not found." };
    const t = await loadTransfer(admin, transferId, ctx.companyId, user);
    if (!reqOk(input.requestId)) return { ok: false, error: "Missing request id; reload the page." };
    const res = await callPostingRpc("resolve_transfer_discrepancy", {
      p_receipt_line: input.receiptLineId, p_kind: input.kind, p_resolution: input.resolution, p_qty: input.qty, p_notes: input.notes || null,
      p_user: user.id, p_idem: `resolve_transfer_discrepancy:${input.requestId}`,
    });
    if (!res.ok) return res;
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, branchId: t.destination_branch_id, action: "transfer.discrepancy_resolve",
      resourceType: "stock_transfer_receipt_line", resourceId: input.receiptLineId, newValues: { kind: input.kind, resolution: input.resolution, qty: input.qty } });
    refresh(t.id);
    return res;
  } catch (e) { return fail(e); }
}

export async function voidTrip(tripId: string, reason: string): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("transactions.void");
    const { t } = await loadTrip(admin, tripId, ctx.companyId, user);
    if (!reason?.trim()) return { ok: false, error: "Enter the reason." };
    const res = await callPostingRpc("void_transfer_trip", { p_dispatch: tripId, p_user: user.id, p_reason: reason.trim(), p_idem: `void_transfer_trip:${tripId}` });
    if (!res.ok) return res;
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, action: "transfer.trip_void", resourceType: "stock_transfer_dispatch", resourceId: tripId, reason });
    refresh(t.id);
    return res;
  } catch (e) { return fail(e); }
}

export async function changeTripTransport(tripId: string, changes: Record<string, string>, reason: string): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_dispatch");
    const { t } = await loadTrip(admin, tripId, ctx.companyId, user);
    const clean = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
    if (Object.keys(clean).length === 0) return { ok: false, error: "Nothing changed." };
    if ("driver_licence" in clean && !canUseLicenceNumber(user)) {
      return { ok: false, error: "Only users who dispatch transfers can change the licence number." };
    }
    const res = await callPostingRpc("change_transfer_trip_transport", { p_dispatch: tripId, p_user: user.id, p_changes: clean, p_reason: reason });
    if (!res.ok) return res;
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, action: "transfer.trip_transport_change", resourceType: "stock_transfer_dispatch", resourceId: tripId, reason });
    refresh(t.id);
    return res;
  } catch (e) { return fail(e); }
}

/**
 * Edit the truck details of a truck still waiting for loading (draft trip):
 * driver, phone, licence, truck, trailer, transporter. Same required fields as
 * a new order; the old and new values are kept in the audit log and timeline.
 */
export async function editDraftTripTransport(tripId: string, changes: Record<string, string>, reason?: string): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_view");
    if (!(user.isOwner || user.permissions.has("inventory.transfer_create") || user.permissions.has("inventory.transfer_dispatch"))) return { ok: false, error: "You are not allowed to change transfer trucks." };
    const { trip, t } = await loadTrip(admin, tripId, ctx.companyId, user);
    if (!user.isOwner && !user.branchIds.includes(t.source_branch_id)) return { ok: false, error: "Only the sending branch changes the truck." };
    if (trip.status !== "draft") return { ok: false, error: "The truck is already loaded; use Change driver / vehicle." };
    const allowed = ["driver_name", "driver_phone", "driver_licence", "vehicle_registration", "trailer_registration", "transporter_name", "transporter_contact"];
    const clean = Object.fromEntries(Object.entries(changes).filter(([k, v]) => allowed.includes(k) && typeof v === "string").map(([k, v]) => [k, v.trim()]));
    if ("driver_licence" in clean && !canUseLicenceNumber(user)) delete clean.driver_licence;
    if (Object.keys(clean).length === 0) return { ok: false, error: "Nothing changed." };
    const { data: before } = await admin.from("stock_transfer_dispatches").select(allowed.join(", ")).eq("id", tripId).single();
    const next = { ...(before as unknown as Record<string, string | null>), ...clean };
    if (!next.vehicle_registration?.trim() || !next.driver_name?.trim()) return { ok: false, error: "Enter the truck registration and the driver's name." };
    if ((next.driver_phone ?? "").replace(/\D/g, "").length < 9) return { ok: false, error: "Enter the driver's phone number." };
    if (canUseLicenceNumber(user) && !next.driver_licence?.trim()) return { ok: false, error: "Enter the driving licence number." };
    const { error } = await admin.from("stock_transfer_dispatches")
      .update(Object.fromEntries(Object.entries(clean).map(([k, v]) => [k, v || null]))).eq("id", tripId).eq("status", "draft");
    if (error) return { ok: false, error: error.message };
    const old = Object.fromEntries(Object.keys(clean).filter((k) => k !== "driver_licence").map((k) => [k, (before as unknown as Record<string, string | null>)[k]]));
    await admin.from("stock_transfer_events").insert({
      company_id: ctx.companyId, transfer_id: t.id, dispatch_id: tripId, event_type: "transport_changed", created_by: user.id,
      note: `Trip ${trip.trip_no} (waiting for loading): truck details changed${reason?.trim() ? ` — ${reason.trim()}` : ""}`,
    });
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, branchId: t.source_branch_id, action: "transfer.draft_trip_transport_change",
      resourceType: "stock_transfer_dispatch", resourceId: tripId, reason: reason?.trim() || undefined, oldValues: old,
      newValues: Object.fromEntries(Object.entries(clean).filter(([k]) => k !== "driver_licence")) });
    refresh(t.id);
    return { ok: true, id: tripId };
  } catch (e) { return fail(e); }
}

export async function addTransferUpdate(transferId: string, tripId: string | null, note: string): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_view");
    await loadTransfer(admin, transferId, ctx.companyId, user);
    const res = await callPostingRpc("add_transfer_update", { p_transfer: transferId, p_dispatch: tripId, p_user: user.id, p_note: note });
    if (!res.ok) return res;
    refresh(transferId);
    return { ok: true };
  } catch (e) { return fail(e); }
}

export async function addAgent(transferId: string, agent: { name: string; company?: string; phone?: string; role?: string }): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_view");
    const t = await loadTransfer(admin, transferId, ctx.companyId, user);
    if (!(user.isOwner || user.permissions.has("inventory.transfer_dispatch") || user.permissions.has("inventory.transfer_receive"))) {
      return { ok: false, error: "Only the people moving the cargo can add agents." };
    }
    if (!agent.name?.trim()) return { ok: false, error: "Enter the agent's name." };
    const { data, error } = await admin.from("stock_transfer_agents").insert({
      company_id: ctx.companyId, transfer_id: t.id, name: agent.name.trim(), company_name: agent.company || null, phone: agent.phone || null,
      role: agent.role || null, created_by: user.id,
    }).select("id").single();
    if (error) return { ok: false, error: error.message };
    await admin.rpc("add_transfer_update", { p_transfer: t.id, p_dispatch: null, p_user: user.id, p_note: `Agent added: ${agent.name.trim()}${agent.role ? ` (${agent.role})` : ""}` });
    refresh(t.id);
    return { ok: true, id: data.id };
  } catch (e) { return fail(e); }
}

/** Charge estimate on the transfer or one trip (sender or receiver). Estimates post nothing. */
export async function addTransferCharge(input: {
  transferId: string; tripId?: string | null; categoryId: string; description?: string; amount: number; basis?: string | null; supplierId?: string | null;
}): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_view");
    const t = await loadTransfer(admin, input.transferId, ctx.companyId, user);
    if (!(await isFeatureEnabled(ctx.companyId, "transfer_logistics"))) return { ok: false, error: "Transfer logistics is not enabled." };
    if (!(user.isOwner || user.permissions.has("inventory.transfer_cost") || user.permissions.has("inventory.transfer_create") || user.permissions.has("inventory.transfer_dispatch") || user.permissions.has("inventory.transfer_receive"))) {
      return { ok: false, error: "Not allowed to record transfer charges." };
    }
    if (!(input.amount >= 0)) return { ok: false, error: "Amount cannot be negative." };
    const { data, error } = await admin.from("cost_sources").insert({
      company_id: ctx.companyId, owner_type: "stock_transfer", stock_transfer_id: t.id, transfer_dispatch_id: input.tripId || null,
      cost_category_id: input.categoryId, description: input.description || null, estimated_amount: round2(input.amount),
      allocation_basis: input.basis || null, supplier_id: input.supplierId || null, created_by: user.id, updated_by: user.id,
    }).select("id").single();
    if (error) return { ok: false, error: error.message };
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, action: "transfer.charge_add", resourceType: "cost_source", resourceId: data.id });
    refresh(t.id);
    return { ok: true, id: data.id };
  } catch (e) { return fail(e); }
}

export async function accrueTransferCharge(sourceId: string, amount: number, date: string): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_cost");
    const { data: s } = await admin.from("cost_sources").select("company_id, stock_transfer_id").eq("id", sourceId).maybeSingle();
    if (!s || s.company_id !== ctx.companyId || !s.stock_transfer_id) return { ok: false, error: "Charge not found." };
    const res = await callPostingRpc("accrue_transfer_cost", { p_source: sourceId, p_amount: round2(amount), p_date: date, p_user: user.id, p_idem: `accrue_transfer_cost:${sourceId}` });
    if (!res.ok) return res;
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, action: "transfer.charge_accrue", resourceType: "cost_source", resourceId: sourceId, newValues: { amount, date } });
    refresh(s.stock_transfer_id);
    return res;
  } catch (e) { return fail(e); }
}

export async function voidTransferChargeEstimate(sourceId: string): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_view");
    const { data: s } = await admin.from("cost_sources").select("company_id, stock_transfer_id, status").eq("id", sourceId).maybeSingle();
    if (!s || s.company_id !== ctx.companyId || !s.stock_transfer_id) return { ok: false, error: "Charge not found." };
    await loadTransfer(admin, s.stock_transfer_id, ctx.companyId, user);
    if (s.status !== "estimated") return { ok: false, error: "Only an estimate can be removed; accrued or invoiced charges are corrected with credit notes." };
    const { error } = await admin.from("cost_sources").update({ status: "voided", updated_by: user.id }).eq("id", sourceId).eq("status", "estimated");
    if (error) return { ok: false, error: error.message };
    refresh(s.stock_transfer_id);
    return { ok: true };
  } catch (e) { return fail(e); }
}

/** Issue (or reuse) the delivery-note version for a trip. Posts nothing. */
export async function issueDeliveryNote(tripId: string): Promise<RpcResult & { version?: number }> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_view");
    const { t } = await loadTrip(admin, tripId, ctx.companyId, user);
    const { data, error } = await admin.rpc("issue_delivery_note", { p_dispatch: tripId, p_user: user.id });
    if (error) return { ok: false, error: error.message.replace(/^ERROR:\s*/i, "") };
    const row = (data as { version_id: string; version_no: number; is_new: boolean }[])[0];
    if (row?.is_new) {
      await writeAuditLog({ userId: user.id, companyId: ctx.companyId, action: "transfer.delivery_note_issue", resourceType: "document_version", resourceId: row.version_id });
      refresh(t.id);
    }
    return { ok: true, id: row.version_id, version: row.version_no };
  } catch (e) { return fail(e); }
}

/** Changes only the destination branch of a transfer that has not been received yet. */
export async function changeTransferRoute(transferId: string, destinationId: string, reason: string): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_dispatch");
    const { data: t } = await admin.from("stock_transfers").select("company_id, source_branch_id, destination_branch_id").eq("id", transferId).maybeSingle();
    if (!t || t.company_id !== ctx.companyId) return { ok: false, error: "Transfer not found." };
    if (!reason?.trim()) return { ok: false, error: "A reason is required." };
    const res = await callPostingRpc("change_transfer_destination", { p_transfer: transferId, p_user: user.id, p_destination: destinationId, p_reason: reason.trim() });
    if (res.ok) {
      await writeAuditLog({ userId: user.id, companyId: ctx.companyId, branchId: t.source_branch_id, action: "stock_transfer.change_route",
        resourceType: "stock_transfer", resourceId: transferId, reason: reason.trim(),
        oldValues: { destination_branch_id: t.destination_branch_id }, newValues: { destination_branch_id: destinationId } });
      revalidatePath("/inventory/transfers"); revalidatePath(`/inventory/transfers/${transferId}`);
    }
    return { ...res, id: transferId };
  } catch (e) { return fail(e); }
}

/**
 * A transfer charge with its supplier, posted in one step: the supplier's
 * invoice is recorded (Cr Accounts Payable to that supplier) and the charge
 * is added to the cargo (in transit, received stock, or cost of sales if sold).
 */
export async function postTransferCharge(input: {
  transferId: string; tripId?: string | null; categoryId: string; supplierId: string; supplierInvoiceNumber: string;
  date: string; dueDate?: string | null; amount: number; description?: string; basis?: string | null; requestId: string;
}): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("cost_invoices.post");
    const t = await loadTransfer(admin, input.transferId, ctx.companyId, user);
    if (!(await isFeatureEnabled(ctx.companyId, "transfer_logistics"))) return { ok: false, error: "Transfer logistics is not enabled." };
    if (!input.supplierId) return { ok: false, error: "Choose the supplier of this charge." };
    if (!input.supplierInvoiceNumber?.trim()) return { ok: false, error: "Enter the supplier's invoice number." };
    if (!(input.amount > 0)) return { ok: false, error: "Enter the amount." };
    if (!input.requestId || input.requestId.length < 16) return { ok: false, error: "Missing request id; reload the page." };
    const { data: sup } = await admin.from("suppliers").select("company_id").eq("id", input.supplierId).maybeSingle();
    if (!sup || sup.company_id !== ctx.companyId) return { ok: false, error: "Supplier not found." };
    const { data: prior } = await admin.from("cost_invoices").select("id, document_status").eq("company_id", ctx.companyId).eq("client_request_id", input.requestId).maybeSingle();
    if (prior?.document_status === "posted") return { ok: true, id: prior.id };
    if (prior) await admin.from("cost_invoices").delete().eq("id", prior.id).eq("document_status", "draft");

    const amount = round2(input.amount);
    const { data: src, error: sErr } = await admin.from("cost_sources").insert({
      company_id: ctx.companyId, owner_type: "stock_transfer", stock_transfer_id: t.id, transfer_dispatch_id: input.tripId || null,
      cost_category_id: input.categoryId, supplier_id: input.supplierId, description: input.description || null, estimated_amount: amount,
      allocation_basis: input.basis || null, created_by: user.id, updated_by: user.id,
    }).select("id").single();
    if (sErr) return { ok: false, error: sErr.message };
    const undo = async (ciId?: string) => {
      if (ciId) await admin.from("cost_invoices").delete().eq("id", ciId).eq("document_status", "draft");
      await admin.from("cost_sources").update({ status: "voided", updated_by: user.id }).eq("id", src.id).eq("status", "estimated");
    };
    const { data: ci, error: cErr } = await admin.from("cost_invoices").insert({
      company_id: ctx.companyId, branch_id: t.source_branch_id, supplier_id: input.supplierId, document_date: input.date,
      supplier_invoice_number: input.supplierInvoiceNumber.trim(), due_date: input.dueDate || null, document_kind: "invoice",
      notes: `Transfer charge on ${t.document_number ?? "transfer"}`, client_request_id: input.requestId, created_by: user.id, updated_by: user.id,
    }).select("id").single();
    if (cErr) { await undo(); return { ok: false, error: cErr.message.includes("unique") ? "This supplier invoice number is already recorded." : cErr.message }; }
    const { error: lErr } = await admin.from("cost_invoice_lines").insert({
      company_id: ctx.companyId, cost_invoice_id: ci.id, cost_category_id: input.categoryId, cost_source_id: src.id,
      description: input.description || null, net_amount: amount, tax_rate: 0, tax_amount: 0, is_recoverable: true, line_no: 1,
    });
    if (lErr) { await undo(ci.id); return { ok: false, error: lErr.message }; }
    const res = await callPostingRpc("post_cost_invoice", { p_id: ci.id, p_user: user.id, p_idem: `post_cost_invoice:${ci.id}` });
    if (!res.ok) { await undo(ci.id); return res; }
    await writeAuditLog({ userId: user.id, companyId: ctx.companyId, branchId: t.source_branch_id, action: "transfer.charge_post", resourceType: "cost_invoice", resourceId: ci.id,
      newValues: { transfer_id: t.id, supplier_id: input.supplierId, amount } });
    refresh(t.id);
    return { ok: true, id: ci.id };
  } catch (e) { return fail(e); }
}

/**
 * Advisory: stock-transfer trips in the last three days that used the same
 * truck or trailer, compared without formatting (see registration.ts).
 * Existing records are normalised when read, so older entries match too.
 */
export async function checkRecentTruckUse(input: { vehicle?: string | null; trailer?: string | null; excludeTransferId?: string | null; excludeTripId?: string | null }):
  Promise<{ ok: true; matches: RecentMatch[] } | { ok: false; error: string }> {
  try {
    const user = await assertActiveUser();
    if (!user.isOwner && !user.permissions.has("inventory.transfer_view") && !user.permissions.has("inventory.transfer_create")) return { ok: true, matches: [] };
    const ctx = await getActiveContext();
    if (!normaliseRegistration(input.vehicle) && !normaliseRegistration(input.trailer)) return { ok: true, matches: [] };
    const admin = createAdminClient();
    const since = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    const sinceDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Dar_es_Salaam" }).format(since);
    const [{ data: trips }, { data: headers }] = await Promise.all([
      admin.from("stock_transfer_dispatches").select("id, trip_no, dispatch_date, created_at, vehicle_registration, trailer_registration, status, transfer_id, transfer:stock_transfers!inner(document_number, status)")
        .eq("company_id", ctx.companyId).neq("status", "voided").or(`dispatch_date.gte.${sinceDate},created_at.gte.${since.toISOString()}`).limit(500),
      // Transfers with truck details but no trip yet (drafts).
      admin.from("stock_transfers").select("id, document_number, transfer_date, created_at, vehicle_registration, trailer_registration, status")
        .eq("company_id", ctx.companyId).neq("status", "voided").gte("created_at", since.toISOString()).limit(500),
    ]);
    type T = { id: string; trip_no: number; dispatch_date: string; vehicle_registration: string | null; trailer_registration: string | null; status: string; transfer_id: string;
      transfer: { document_number: string | null; status: string } | null };
    const tripRows = ((trips ?? []) as unknown as T[]).filter((t) => t.id !== input.excludeTripId && t.transfer_id !== input.excludeTransferId && t.transfer?.status !== "voided");
    const withTrips = new Set(tripRows.map((t) => t.transfer_id));
    const records: TripRecord[] = [
      ...tripRows.map((t) => ({ transferNumber: t.transfer?.document_number ?? null, tripNo: t.trip_no, date: t.dispatch_date, vehicle: t.vehicle_registration, trailer: t.trailer_registration,
        transferId: t.transfer_id, status: t.status })),
      ...((headers ?? []) as { id: string; document_number: string | null; transfer_date: string; vehicle_registration: string | null; trailer_registration: string | null; status: string }[])
        .filter((h) => h.id !== input.excludeTransferId && !withTrips.has(h.id))
        .map((h) => ({ transferNumber: h.document_number, tripNo: null, date: h.transfer_date, vehicle: h.vehicle_registration, trailer: h.trailer_registration, transferId: h.id, status: h.status })),
    ];
    return { ok: true, matches: matchRecentTrucks(input, records).sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 10) };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : "Failed." }; }
}

/** Change the requested quantity of a transfer line (never below what is on trips). */
export async function changeTransferLineQuantity(lineId: string, qty: number, reason: string): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_view");
    if (!user.isOwner && !user.permissions.has("inventory.transfer_dispatch") && !user.permissions.has("inventory.transfer_quantity")) return { ok: false, error: "You are not allowed to change transfer quantities." };
    const { data: l } = await admin.from("stock_transfer_lines").select("transfer_id").eq("id", lineId).maybeSingle();
    if (!l) return { ok: false, error: "Line not found." };
    const t = await loadTransfer(admin, l.transfer_id, ctx.companyId, user);
    const res = await callPostingRpc("change_transfer_line_quantity", { p_line: lineId, p_user: user.id, p_qty: qty, p_reason: reason });
    if (res.ok) { await writeAuditLog({ userId: user.id, companyId: ctx.companyId, action: "transfer.quantity_change", resourceType: "stock_transfer", resourceId: t.id, reason, newValues: { line_id: lineId, qty } }); refresh(t.id); }
    return res;
  } catch (e) { return fail(e); }
}

/** Correct the quantity on a trip (draft, or dispatched and not yet received). */
export async function changeTripLineQuantity(dispatchLineId: string, qty: number, reason: string, requestId: string): Promise<RpcResult> {
  try {
    const { user, ctx, admin } = await ctxFor("inventory.transfer_view");
    if (!user.isOwner && !user.permissions.has("inventory.transfer_dispatch") && !user.permissions.has("inventory.transfer_quantity")) return { ok: false, error: "You are not allowed to change transfer quantities." };
    const { data: dl } = await admin.from("stock_transfer_dispatch_lines").select("dispatch:stock_transfer_dispatches(transfer_id)").eq("id", dispatchLineId).maybeSingle();
    const transferId = (dl?.dispatch as unknown as { transfer_id: string } | null)?.transfer_id;
    if (!transferId) return { ok: false, error: "Trip line not found." };
    const t = await loadTransfer(admin, transferId, ctx.companyId, user);
    const res = await callPostingRpc("change_trip_line_quantity", { p_dispatch_line: dispatchLineId, p_user: user.id, p_qty: qty, p_reason: reason, p_idem: `trip_qty:${dispatchLineId}:${requestId}` });
    if (res.ok) { await writeAuditLog({ userId: user.id, companyId: ctx.companyId, action: "transfer.trip_quantity_change", resourceType: "stock_transfer", resourceId: t.id, reason, newValues: { dispatch_line_id: dispatchLineId, qty } }); refresh(t.id); }
    return res;
  } catch (e) { return fail(e); }
}
