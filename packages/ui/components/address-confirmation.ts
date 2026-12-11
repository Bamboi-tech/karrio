// How an operator verified an address Google hesitates over. The reason the
// "Address is correct" dialog sends must say *how* it was checked: in the
// recording of 3-12-2026 it was twice just "check", which tells the next
// person nothing. The source goes in front of the free text, inside the
// existing `reason` string, so the ERP contract stays as it is.

export const CONFIRMATION_SOURCES = [
  "Kadaster/BAG",
  "Street View",
  "Customer called",
  "Customer emailed",
  "Other",
] as const;

export type ConfirmationSource = (typeof CONFIRMATION_SOURCES)[number];

export type ConfirmationReason =
  { ok: true; reason: string } | { ok: false; error: string };

// "Other" says nothing on its own, so it needs the free text; the named
// sources may carry a note but do not need one.
export function composeConfirmationReason(
  source: string | null | undefined,
  detail: string | null | undefined,
): ConfirmationReason {
  const picked = CONFIRMATION_SOURCES.find((option) => option === source);
  const note = (detail || "").replace(/\s+/g, " ").trim();
  if (!picked) {
    return { ok: false, error: "Pick how the address was verified" };
  }
  if (picked === "Other" && !note) {
    return { ok: false, error: "Say how the address was verified" };
  }
  return {
    ok: true,
    reason: note ? `Verified via ${picked}: ${note}` : `Verified via ${picked}`,
  };
}

// One order that confirming this address would release too, as the ERP's
// get-confirmation-scope returns it. The Shopify number is what the
// warehouse recognises; the Sales Order name is the fallback.
export interface ReleasedOrder {
  sales_order: string;
  order_number?: string | null;
}

// The line under the dialog's description. Null while the scope is unknown
// (loading, or an ERP without the action), so the dialog shows nothing
// rather than a wrong "No other orders".
// Same cap as the ERP's audit line, so a shared business address does not
// turn the dialog into a wall of order numbers.
export const MAX_RELEASED_NAMED = 10;

export function describeAlsoReleases(
  orders: ReleasedOrder[] | null | undefined,
): string | null {
  if (!Array.isArray(orders)) return null;
  if (orders.length === 0) return "No other orders";
  const names = orders
    .slice(0, MAX_RELEASED_NAMED)
    .map((order) => order.order_number || order.sales_order);
  const more = orders.length - names.length;
  const tail = more > 0 ? ` … and ${more} more` : "";
  return `This also releases: ${names.join(", ")}${tail}`;
}
