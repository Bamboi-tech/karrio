// Navigation between the shipments board and a single shipment: which order
// a draft belongs to, where "back to Shipments" lands, and which rows are
// voided drafts that only exist because the ERP rebuilt them. Pure
// functions (no browser, no React) so the board, the shipment page and the
// tests share one definition.

// The Needs Attention card's URL: the "draft" status plus the card's
// sentinel, and the metadata key the server filters on. Must stay equal to
// what the board's buildStatusFilter writes for that card, or the card
// would not light up when the link lands.
export const NEEDS_ATTENTION_STATUS = ["draft", "_address_review"];
export const NEEDS_ATTENTION_METADATA_KEY = "address_review_required";
export const NEEDS_ATTENTION_QUERY = `status=${NEEDS_ATTENTION_STATUS.join(",")}&metadata_key=${NEEDS_ATTENTION_METADATA_KEY}`;

// The board remembers its last filter in sessionStorage (per tab) under this
// key, so a shipment page opened from it can lead back to the same card.
export const LAST_SHIPMENTS_QUERY_KEY = "karrio_shipments_last_query";

// Params that belong to one visit, not to the filter: the preview sheet's
// shipment id and the rebuilt-draft marker. Kept out of a remembered query
// so going back never reopens a sheet or a banner.
const TRANSIENT_PARAMS = ["modal", "rebuilt"];

// The board's search string without the transient params. Returns "" for
// an empty or unusable input.
export function rememberableShipmentsQuery(search: string | null | undefined): string {
  if (!search) return "";
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  TRANSIENT_PARAMS.forEach((key) => params.delete(key));
  return params.toString();
}

// Where the shipment page's "Shipments" link leads: the remembered board
// filter when there is one, the plain board otherwise.
export function shipmentsBackHref(rememberedQuery: string | null | undefined): string {
  const query = rememberableShipmentsQuery(rememberedQuery);
  return query ? `/shipments?${query}` : "/shipments";
}

export const needsAttentionHref = () => `/shipments?${NEEDS_ATTENTION_QUERY}`;

// How many worklist rows "Next" looks at: the shipment on screen must be
// in the window to know which row follows it. Needs Attention rarely holds
// more than a few dozen rows.
export const NEXT_WINDOW_SIZE = 50;

// The filter for "the next order in Needs Attention": the card's own
// filter, in the order the board shows it (the operator's sort, if any).
export function nextInNeedsAttentionFilter(orderBy?: string | null) {
  return {
    status: NEEDS_ATTENTION_STATUS,
    metadata_key: NEEDS_ATTENTION_METADATA_KEY,
    offset: 0,
    first: NEXT_WINDOW_SIZE,
    ...(orderBy ? { order_by: orderBy } : {}),
  };
}

// The worklist row after the shipment on screen. When the shipment is not
// in the list (just fixed, or a rebuilt draft that left the worklist) the
// first row; when it is the last row, null: nothing follows it.
export function nextInWorklist(
  ids: ReadonlyArray<string>,
  currentId: string,
): string | null {
  const position = ids.indexOf(currentId);
  if (position === -1) return ids[0] ?? null;
  return ids[position + 1] ?? null;
}

// A draft still on the Needs Attention card: the ERP's review flag is
// present (key presence, like the card's server filter).
export function isInNeedsAttention(shipment: {
  status?: string | null;
  metadata?: unknown;
}): boolean {
  return (
    shipment.status === "draft" &&
    NEEDS_ATTENTION_METADATA_KEY in metadataOf(shipment.metadata)
  );
}

// The full shipment page learns it shows a rebuilt draft from ?rebuilt=1.
export const REBUILT_PARAM = "rebuilt";

// A URL's search string without one param, "?"-prefixed or "" when nothing
// is left: used to drop ?rebuilt=1 once the page has taken note of it, so a
// reload or a copied link does not show the banner again.
export function searchWithout(search: string | null | undefined, key: string): string {
  const params = new URLSearchParams((search || "").replace(/^\?/, ""));
  params.delete(key);
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}

const metadataOf = (metadata: unknown): Record<string, unknown> =>
  metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : {};

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

// The order a shipment ships, as the warehouse knows it: the Shopify order
// name the ERP mirrors onto the metadata, then the ERP sales order, then the
// shipment's own reference. Null when none is set (a fresh draft the ERP has
// not enriched yet).
export function shipmentOrderLabel(shipment: {
  metadata?: unknown;
  reference?: string | null;
}): string | null {
  const metadata = metadataOf(shipment.metadata);
  return (
    text(metadata.shopify_order_number) ||
    text(metadata.sales_order) ||
    text(shipment.reference) ||
    null
  );
}

// A draft the ERP voided and replaced by a rebuilt one (it links the new
// draft through metadata.replaced_by_shipment). Such rows are history, not
// work: the replacement carries the order from here on.
export function isReplacedDraft(shipment: {
  status?: string | null;
  metadata?: unknown;
}): boolean {
  return (
    shipment.status === "cancelled" &&
    Boolean(text(metadataOf(shipment.metadata).replaced_by_shipment))
  );
}
