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
