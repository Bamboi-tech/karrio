"use client";
import { AddressReviewPopover } from "@karrio/ui/components/address-review-popover";
import {
  errorToMessages,
  formatAddressShort,
  formatDate,
  formatDateTime,
  formatRef,
  getURLSearchParams,
  gqlstr,
  isNone,
  isNoneOrEmpty,
  formatCarrierSlug,
  p,
  preventPropagation,
} from "@karrio/lib";
import {
  ShipmentPreviewSheet,
  ShipmentPreviewSheetContext,
} from "@karrio/ui/components/shipment-preview-sheet";
import { FailedShipmentSheet } from "@karrio/ui/components/failed-shipment-sheet";
import dynamic from "next/dynamic";
import { useSystemConnections } from "@karrio/hooks/system-connection";
import { useDocumentTemplates } from "@karrio/hooks/document-template";
import { useCarrierConnections } from "@karrio/hooks/user-connection";
import { useDocumentPrinter, FormatType } from "@karrio/hooks/resource-token";
import { ShipmentsFilter } from "@karrio/ui/components/shipments-filter";
import { PrestageSuggestion } from "@karrio/ui/components/prestage-suggestion";
import {
  AddressType,
  ShipmentFilter,
  ShipmentType,
  ShipmentColumnId,
  ShipmentsPageSeed,
  get_shipments_badge,
  get_shipments_list_shipments_edges_node,
  GET_SHIPMENTS_BADGE,
} from "@karrio/types";
import { ShipmentMenu } from "@karrio/ui/components/shipment-menu";
import { FiltersCard } from "@karrio/ui/components/filters-card";
import { ShipmentListSettings } from "@karrio/ui/components/shipment-list-settings";
import { useShipmentListPreferences } from "@karrio/hooks/shipment-list-preferences";
import { SHIPMENT_COLUMNS } from "@karrio/lib/shipment-list-preferences";
import {
  LAST_SHIPMENTS_QUERY_KEY,
  isReplacedDraft,
  rememberableShipmentsQuery,
} from "@karrio/lib/shipment-navigation";
import { Input } from "@karrio/ui/components/ui/input";
import { StatusTimeline } from "@karrio/ui/components/status-timeline";
import { ListPagination } from "@karrio/ui/components/list-pagination";
import { StickyTableWrapper } from "@karrio/ui/components/sticky-table-wrapper";
import {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from "@karrio/ui/components/ui/table";
import { Button } from "@karrio/ui/components/ui/button";
import { Checkbox } from "@karrio/ui/components/ui/checkbox";
import { Skeleton } from "@karrio/ui/components/ui/skeleton";
import {
  GitCommitHorizontal,
  LayoutGrid,
  ChevronDown,
  Search,
  X,
  ArrowDown,
  ArrowUp,
  Loader2,
  Package,
} from "lucide-react";
import { CarrierImage } from "@karrio/ui/core/components/carrier-image";
import { ShipmentsStatusBadge } from "@karrio/ui/components/shipments-status-badge";
import {
  AddressValidationBadge,
  getAddressReview,
  isCorrected,
  ADDRESS_REVIEW_FLAG,
} from "@karrio/ui/components/address-validation-badge";
import {
  getShopifyHold,
  SHOPIFY_HOLD_KEY,
} from "@karrio/ui/components/shipment-hold";
import { useAPIMetadata } from "@karrio/hooks/api-metadata";
import { AppLink } from "@karrio/ui/core/components/app-link";
import { useShipments, useShipmentBadgeCounts, useShipmentMutation } from "@karrio/hooks/shipment";
import {
  ALL_STATUSES,
  FAILED_SENTINEL,
  SHIPMENT_PAGE_SIZE,
  SHIPMENT_PAGE_SIZE_OPTIONS,
  ShipmentListView,
  isFailedShipmentsView,
  shipmentDeliveryRoute,
  shipmentListDefaults,
  shipmentOrderReferences,
  writeShipmentListCookie,
} from "@karrio/lib/shipment-list";
import { useShipmentListScope } from "@karrio/hooks/shipment-list-preferences";
import {
  DELIVERY_OUTCOME_OPTIONS,
  DeliveryOutcomeOption,
  useShipmentERPActions,
  useERPPrintBatches,
  invalidateShipmentsAroundMirror,
  markShippedAndMove,
  pickForPurchase,
  runBounded,
  isERPLinked,
  canMarkPicked,
  getERPStatus,
} from "@karrio/hooks/erp-actions";
import { useBamboiFeatures } from "@karrio/hooks/bamboi-features";
import { useBrowserIdle } from "@karrio/hooks/browser-idle";
import { ConfirmationDialog } from "@karrio/ui/components/confirmation-dialog";
import { ReasonPromptDialog } from "@karrio/ui/components/reason-prompt-dialog";
import type {
  BuyOptions,
  BuyResult,
  PicklistShipmentLike,
  PrintConfirmation,
  RecoveredPreload,
} from "@karrio/ui/components/picklist-dialog";
import {
  awaitPrintConfirmation,
  hasErpError,
  prestagedEarlier,
  prestageUnavailable,
  retrying,
} from "@karrio/ui/components/picklist";
import { useKarrio } from "@karrio/hooks/karrio";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@karrio/ui/components/ui/dropdown-menu";
import { useToast } from "@karrio/ui/hooks/use-toast";
import { useQueryClient } from "@tanstack/react-query";
import { Spinner } from "@karrio/ui/components/spinner";
import React, { useContext, useEffect } from "react";
import { useSearchParams } from "next/navigation";

const FailedShipmentsList = dynamic(
  () => import("@karrio/core/modules/Shipments/failed-shipments-list").then((module) => module.FailedShipmentsList),
);
const PicklistDialog = dynamic(
  () => import("@karrio/ui/components/picklist-dialog").then((module) => module.PicklistDialog),
);

// Keeps the Needs Attention card highlighted while the real filtering happens
// via metadata_key (see onFilterChange); stripped from the outgoing query by
// useShipments like every "_"-prefixed sentinel.
const ADDRESS_REVIEW_SENTINEL = "_address_review";
// URL sentinels map to the API warehouse_view filter before pagination.
const COMPLETE_SENTINEL = "_review_clear";
const PLANNED_SENTINEL = "_print_planned";
const TODAY_SENTINEL = "_print_today";
const PICKED_SENTINEL = "_picked";
// The On hold card is the exception among the draft views: hold is a plain
// metadata-key presence, which the API's metadata_key filter CAN test — so
// this card filters server-side (like Needs Attention) and its pagination
// count is exact. The sentinel only keeps the card highlighted.
const HOLD_SENTINEL = "_on_hold";

// Planning metadata mirrored onto every draft by the ERP (karrio_shipping):
// the day the parcel leaves (shipment_date), where that day came from
// (shipment_date_source: "monta" = Monta's planned day, anything else is a
// fallback derived from the delivery date) and the day the warehouse must
// print/prep (print_date).
const SHIP_DATE_KEY = "shipment_date";
const SHIP_DATE_SOURCE_KEY = "shipment_date_source";
const PRINT_DATE_KEY = "print_date";
// The day the customer expects the parcel (ISO date), mirrored by the ERP.
const DELIVERY_DATE_KEY = "delivery_date";

// The warehouse plans in Amsterdam wall-clock days; the browser (or a
// traveling laptop) must not shift the worklist by comparing in local time.
const amsterdamToday = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(
    new Date(),
  );

// Metadata values are untrusted JSON: accept "YYYY-MM-DD" with or without a
// time suffix, reject everything else. ISO date strings compare correctly as
// plain strings.
const asISODate = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const match = value.match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : null;
};

// Client-side mirror of the Needs Attention card's server filter
// (metadata_key=address_review_required tests key presence).
const hasAddressReviewFlag = (metadata: unknown) =>
  ADDRESS_REVIEW_FLAG in ((metadata || {}) as Record<string, unknown>);

const getPrintDate = (metadata: unknown) =>
  asISODate(((metadata || {}) as Record<string, unknown>)[PRINT_DATE_KEY]);

// The status badge on the All card speaks card language, not Karrio
// language. Five cards — Needs Attention, Complete, On hold, Planned,
// Today — are all Karrio status "draft" under the hood (deliberately: we
// never renamed the Karrio status itself, that would ripple through the
// server), so the raw badge said "draft" on rows the warehouse knows by
// their card name. Same predicates as the card narrowing in
// visibleShipments, so the label always names the card the row lives on.
// Complete never appears: it is the roll-up of Planned + Today, and the
// more specific of the two wins on a single row.
const cardStatus = (shipment: Pick<ShipmentType, "status" | "metadata">) => {
  const status = shipment.status as string;
  if (status === "draft") {
    if (hasAddressReviewFlag(shipment.metadata)) return "needs_attention";
    if (getShopifyHold(shipment.metadata).held) return "on_hold";
    // A draft the ERP already moved on (own delivery: picked, on the van,
    // delivered) is named by its erp_status — see ERP_DRAFT_CARDS.
    const erpCard = erpDraftCard(shipment.metadata);
    if (erpCard) return erpCard;
    const printDate = getPrintDate(shipment.metadata);
    if (printDate && printDate > amsterdamToday()) return "planned";
    return "today";
  }
  // "created" (REST) / "purchased" (GraphQL) is the labeled-not-scanned
  // state the board calls Picked.
  if (status === "created" || status === "purchased") return "picked";
  if (["shipped", "in_transit", "out_for_delivery"].includes(status))
    return "shipped";
  if (["needs_attention", "delivery_failed"].includes(status))
    return "exception";
  // delivered / cancelled already carry the card's name.
  return status;
};

// Amsterdam calendar days between two ISO dates. Both parse as UTC midnight,
// so the difference is an exact whole number of days.
const daysBetween = (fromISODate: string, toISODate: string) =>
  Math.round((Date.parse(toISODate) - Date.parse(fromISODate)) / 86400000);

// How the parcel leaves the warehouse, mirrored onto every shipment by the
// ERP sync. Own delivery rides our own van and never buys a carrier label.
const FULFILMENT_MODE_KEY = "fulfilment_mode";
const isSelfDelivery = (metadata: unknown) =>
  ((metadata || {}) as Record<string, unknown>)[FULFILMENT_MODE_KEY] ===
  "self_delivery";

// Own delivery never buys a label, so its Karrio status stays "draft" for the
// parcel's whole life — but the board must still move those rows: a picked
// parcel belongs on Picked, a van on the road on Shipped. For drafts the
// mirrored erp_status therefore decides the card. Anything unmapped (Synced,
// no mirror yet) stays in the print worklist; a terminal/exception erp_status
// (Returned, Delivery Failed) at least leaves the worklist instead of posing
// as work — seen live: two Returned test rows from 7 Aug squatting on Today.
const ERP_DRAFT_CARDS: Record<string, string> = {
  Picked: "picked",
  "Out for Delivery": "shipped",
  Delivered: "delivered",
  "Delivery Failed": "exception",
  Returned: "exception",
  Cancelled: "cancelled",
};
const erpDraftCard = (metadata: unknown): string | null =>
  ERP_DRAFT_CARDS[getERPStatus(metadata) || ""] || null;

// The name the warehouse actually works with. Karrio ids mean nothing on the
// floor, so batch reports quote the Shopify order number and fall back to the
// id only when the ERP has not mirrored one.
const SHOPIFY_ORDER_NUMBER_KEY = "shopify_order_number";
const shipmentLabel = (shipment: Pick<ShipmentType, "id" | "metadata">) => {
  const value = ((shipment.metadata || {}) as Record<string, unknown>)[
    SHOPIFY_ORDER_NUMBER_KEY
  ];
  return typeof value === "string" || typeof value === "number"
    ? `${value}`
    : shipment.id;
};

// The operator's page-size choice for the worklist. Remembered across
// sessions in localStorage; the URL (setVariablesToURL) carries it within
// one. The first render takes the server's cookie mirror of it (the view
// prop), never localStorage: the rows may already be in the HTML, and the
// hydrating client must ask for the same page the server fetched.
const PAGE_SIZE_OPTIONS = SHIPMENT_PAGE_SIZE_OPTIONS;
const PAGE_SIZE_STORAGE_KEY = "shipments_page_size";
const storedPageSize = () => {
  try {
    const stored = parseInt(
      window.localStorage.getItem(PAGE_SIZE_STORAGE_KEY) || "",
      10,
    );
    return PAGE_SIZE_OPTIONS.includes(stored) ? stored : SHIPMENT_PAGE_SIZE;
  } catch {
    return SHIPMENT_PAGE_SIZE;
  }
};
const browserTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
};


type ViewMode = "timeline" | "cards";
const VIEW_MODE_STORAGE_KEY = "shipments_view_mode";
const DEFAULT_VIEW_MODE: ViewMode = "timeline";
const readStoredViewMode = (): ViewMode => {
  try {
    const stored = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    return stored === "cards" || stored === "timeline"
      ? stored
      : DEFAULT_VIEW_MODE;
  } catch {
    return DEFAULT_VIEW_MODE;
  }
};

// errorToMessages yields either strings or API message objects; flatten both
// into one operator-readable line (same shape shipment-menu.tsx renders).
const describeError = (error: unknown) =>
  errorToMessages(error)
    .map((message: unknown) =>
      typeof message === "string"
        ? message
        : (message as { message?: string })?.message || JSON.stringify(message),
    )
    .join("; ");

// How a post-purchase row can end, offered from the Shipped card onward.
// The options (and the double-write contract) live in
// @karrio/hooks/erp-actions so the per-row menu offers the exact same list.
type OutcomeOption = DeliveryOutcomeOption;

const OUTCOME_OPTIONS = DELIVERY_OUTCOME_OPTIONS;

// One row of the board, as GET_SHIPMENTS_LIST returns it.
type ListShipment = get_shipments_list_shipments_edges_node;
type ListRate =
  | ListShipment["rates"][number]
  | NonNullable<ListShipment["selected_rate"]>;
// A carrier connection as the two connection hooks hand it over: only the
// three fields the row reads (matching id / carrier_id, avatar colours).
type ConnectionLike = {
  id?: string | null;
  carrier_id?: string | null;
  config?: { text_color?: string; brand_color?: string } | null;
};

// How many ERP-relayed rows a bulk run keeps in flight. The Karrio API has
// two request slots in production (gunicorn, 2 sync workers) and every ERP
// relay call holds one for its whole round trip, so more than this only
// queues at the server and starves the list refetch behind the batch.
// Purchases are NOT run this way — see buyPicklistShipments.
const BULK_CONCURRENCY = 3;
// Pick & Print's printer verdict (awaitPrinted): red after 90 s without a
// new confirmation — at the ERP's ~6 s per label that is ~15 labels of
// silence — and never later than 15 minutes into a row (~140 labels), so
// the popup, which stays locked while a row waits, always frees up.
const PRINT_CONFIRM_IDLE_MS = 90_000;
// A row printed as an ERP print batch (btn_print_batch) prints nothing until
// the whole row is bought and released, then comes out as ONE merged job:
// its first confirmation only lands once the ERP merged the labels and
// PrintNode delivered that job, so the printer may stay silent longer. The
// hard ceiling stays the same.
const PRINT_CONFIRM_IDLE_MS_BATCH = 180_000;
const PRINT_CONFIRM_MAX_MS = 15 * 60_000;
const PRINT_CONFIRM_POLL_MS = 3_000;
// A pre-staged row's Print also watches what it released as failed (a
// purchase that timed out here can have printed all the same, in the same
// merged job): once the bought labels are confirmed, those get this much
// longer for their printed_at mirror to land — a few polls, never the idle
// window.
const PRINT_CONFIRM_GRACE_MS = 15_000;
// Releasing a print batch is idempotent in the ERP, so a failed release is
// sent again this many times, this far apart, before the operator hears that
// the ERP's own fallback will print the row instead.
const PRINT_BATCH_RELEASE_RETRIES = 2;
const PRINT_BATCH_RELEASE_RETRY_MS = 2_000;
// Rows of one ERP order must never be written concurrently (the ERP locks
// per document; multi-colli orders are several rows of one Sales Order).
const erpLockKey = (shipment: Pick<ListShipment, "id" | "metadata">) => {
  const values = (shipment.metadata || {}) as Record<string, unknown>;
  const key = values["sales_order"] ?? values[SHOPIFY_ORDER_NUMBER_KEY];
  return typeof key === "string" || typeof key === "number"
    ? `${key}`
    : shipment.id;
};

const getRate = (shipment: ListShipment): ListRate | ListShipment =>
  shipment.selected_rate ||
  (shipment.rates || []).find(
    (rate) => rate.service === shipment?.options?.preferred_service,
  ) ||
  (shipment.rates || [])[0] ||
  shipment;
const getCarrier = (
  rate: ListRate | ListShipment,
  userConnections: ConnectionLike[],
  systemConnections: ConnectionLike[],
) =>
  userConnections.find(
    (_) =>
      _.id === (rate?.meta as any)?.carrier_connection_id ||
      _.carrier_id === rate?.carrier_id,
  ) ||
  systemConnections.find(
    (_) =>
      _.id === (rate?.meta as any)?.carrier_connection_id ||
      _.carrier_id === rate?.carrier_id,
  );

// Address drafts held for correction carry the ERP's Google verdict in
// their metadata. Rendered as its own column so the operator sees the whole
// "needs a corrected address" worklist in one pass over the Draft view.
const renderAddressReview = (metadata: unknown, meta: unknown) => {
  const review = getAddressReview(metadata, meta);
  if (!review) return <span className="text-gray-300">-</span>;
  return (
    <div style={{ lineHeight: "16px", maxWidth: "220px" }}>
      <AddressValidationBadge
        status={review.status}
        title={review.note || ""}
      />
      {review.pending && (
        <p className="text-gray-500 font-medium mt-1 flex items-center gap-1">
          <Loader2 className="h-3 w-3 animate-spin" />
          validating in ERPNext
        </p>
      )}
      {isCorrected(review.status) && review.note && (
        <p
          className="text-gray-500 font-medium text-ellipsis mt-1"
          title={review.note}
        >
          {review.note.split("\n")[0]}
        </p>
      )}
      {review.suggestion && (
        <p
          className="text-gray-500 font-medium text-ellipsis mt-1"
          title={review.suggestion}
        >
          Google: {review.suggestion}
        </p>
      )}
    </div>
  );
};

// Colli at a glance: how many labels a buy on this row is going to
// produce. parcels is filled by the ERP sync and, once the label is
// bought, equals the label count exactly. One collo is the norm and
// stays silent — only multi-colli rows get the chip, with the parcel
// contents (product title × quantity, no parsing of the titles) in the
// native title tooltip this file already uses everywhere.
const renderColli = (shipment: Pick<ListShipment, "parcels">) => {
  const parcels = shipment.parcels || [];
  if (parcels.length <= 1) return null;
  const contents = parcels
    .flatMap((parcel) => parcel.items || [])
    .map(
      (item) =>
        `${item.quantity ?? 1} × ${item.title || item.description || item.sku || "item"}`,
    );
  const title =
    contents.length > 0 ? contents.join("\n") : `${parcels.length} colli`;
  return (
    <span
      className="inline-flex items-center gap-0.5 rounded bg-gray-100 text-gray-600 text-xs font-semibold px-1 py-0.5 mr-1 shrink-0"
      title={title}
    >
      <Package className="h-3 w-3" />
      {parcels.length}×
    </span>
  );
};

// The day the parcel is planned to leave, mirrored by the ERP. A value
// whose source isn't "monta" is only derived from the delivery date, so it
// is rendered muted with a "~" prefix until Monta's planned day arrives.
const renderShipDate = (metadata: unknown) => {
  const values = (metadata || {}) as Record<string, unknown>;
  const shipDate = asISODate(values[SHIP_DATE_KEY]);
  if (!shipDate) return <span className="text-gray-300">—</span>;
  const fromMonta = values[SHIP_DATE_SOURCE_KEY] === "monta";
  if (fromMonta) {
    return (
      <p className="text-xs font-semibold text-gray-700">
        {formatDate(shipDate)}
      </p>
    );
  }
  return (
    <p
      className="text-xs font-medium text-gray-400"
      title="afgeleid van leverdatum; Monta's geplande dag nog niet binnen"
    >
      ~{formatDate(shipDate)}
    </p>
  );
};

// The customer-facing delivery day. Sits next to SHIP DATE so that on a
// Friday a label "for Monday" reads in one glance: leaves Friday,
// delivers Monday. Date-only; rows the ERP has not stamped show "—".
const renderDeliveryDate = (metadata: unknown) => {
  const deliveryDate = asISODate(
    ((metadata || {}) as Record<string, unknown>)[DELIVERY_DATE_KEY],
  );
  if (!deliveryDate) return <span className="text-gray-300">—</span>;
  return (
    <p className="text-xs font-semibold text-gray-700">
      {formatDate(deliveryDate)}
    </p>
  );
};

// Today-only: how long a row has been waiting. print_date < today (in
// Amsterdam wall-clock days) → red "N d te laat"; == today → neutral, no
// marker; missing → "—" so the fail-visible dateless rows stay
// recognizable as "unknown", not "on time".
const renderPrintOverdue = (metadata: unknown) => {
  const printDate = getPrintDate(metadata);
  if (!printDate) return <p className="text-xs font-medium text-gray-400">—</p>;
  const today = amsterdamToday();
  if (printDate >= today) return null;
  const daysLate = daysBetween(printDate, today);
  return (
    <span className="inline-block rounded bg-red-100 text-red-700 text-xs font-semibold px-1.5 py-0.5 mt-1">
      {daysLate} d te laat
    </span>
  );
};

// One table row. Memoized: at page size 100 the board re-renders on every
// selection click, filter change and refetch, and a row's inputs (its
// node — structurally shared by react-query across refetches — and the
// view flags) rarely change. The handlers are stable callbacks (refs
// underneath) so the memo actually holds.
const ShipmentRow = React.memo(function ShipmentRow({
  shipment,
  selected,
  columns,
  isTodayView,
  appName,
  userConnections,
  systemConnections,
  timeZone,
  onPreview,
  actionState,
  onPrefetch,
  onToggle,
  onSelectorClick,
}: {
  shipment: ListShipment;
  selected: boolean;
  columns: ShipmentColumnId[];
  isTodayView: boolean;
  appName: string;
  userConnections: ConnectionLike[];
  systemConnections: ConnectionLike[];
  // Timestamps are printed in this zone on the server and in the browser
  // alike; null (no cookie yet) means the browser's own, as before.
  timeZone: string | null;
  actionState?: string;
  onPreview: (id: string) => void;
  onPrefetch?: (id: string) => void;
  onToggle: (checked: boolean, id: string) => void;
  onSelectorClick: (event: React.MouseEvent, id: string) => void;
}) {
  const rate = getRate(shipment);
  const carrier =
    shipment.selected_rate_carrier ||
    getCarrier(rate, userConnections, systemConnections);
  const preview = () => onPreview(shipment.id);
  const prefetchTimer = React.useRef<ReturnType<typeof setTimeout>>();
  const cancelPrefetch = () => clearTimeout(prefetchTimer.current);
  const schedulePrefetch = () => {
    cancelPrefetch();
    prefetchTimer.current = setTimeout(() => onPrefetch?.(shipment.id), 150);
  };
  React.useEffect(() => () => clearTimeout(prefetchTimer.current), []);
  const metadata = (shipment.metadata || {}) as Record<string, string>;
  const route = shipmentDeliveryRoute(metadata);
  const orderRefs = shipmentOrderReferences(metadata, shipment.reference, shipment.id);
  const orderRef = orderRefs[0];
  const review = getAddressReview(shipment.metadata, shipment.meta);
  // A draft the ERP voided and rebuilt after an address correction. It is
  // history, not a second cancellation: named as such and pushed further
  // into the background than an ordinary cancelled row. The board hides
  // these server-side by default (hide_replaced); this marks them wherever
  // they still show, e.g. with ?hide_replaced=false.
  const replaced = isReplacedDraft(shipment);
  const cells: Record<ShipmentColumnId, React.ReactNode> = {
    // Two lines: the order number, then the ERP and Karrio numbers in grey.
    // The address pin lives in the Address check column; it only shows here
    // when that column is hidden.
    reference: <div className="flex items-center gap-2"><button type="button" onClick={preview} title={orderRefs.join(" · ")} className="block min-w-0 max-w-[180px] text-left text-gray-900 hover:underline" style={{ lineHeight: "15px" }}>
      <span className="block truncate text-xs font-semibold">{orderRefs[0]}</span>
      {orderRefs.length > 1 && <span className="block truncate text-[11px] font-normal text-gray-500">{orderRefs.slice(1).join(" · ")}</span>}
    </button>{review && !columns.includes("address") && <AddressReviewPopover shipment={shipment} onEdit={preview} />}</div>,
    date: <span title={formatDateTime(shipment.created_at, timeZone)}>{formatDateTime(shipment.created_at, timeZone)}</span>,
    updated: <span>{formatDateTime(shipment.updated_at, timeZone)}</span>,
    recipient: <span className="block max-w-[220px] truncate" title={formatAddressShort(shipment.recipient as AddressType)}>{shipment.recipient?.person_name || shipment.recipient?.company_name || "—"}</span>,
    status: replaced
      ? <span className="whitespace-nowrap rounded-full border border-gray-200 px-2 py-0.5 text-xs font-medium text-gray-400" title="Voided after an address correction; the rebuilt draft carries the order">replaced</span>
      : <ShipmentsStatusBadge status={cardStatus(shipment)} className="whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium" />,
    service: <div className="flex items-center gap-2">
      {isSelfDelivery(shipment.metadata)
        ? <img src={p`/bamboi_icon.png`} width={20} height={20} alt="Own delivery" className="rounded" />
        : <CarrierImage carrier_name={shipment.meta?.custom_carrier_name || shipment.meta?.carrier || rate.meta?.rate_provider || rate.carrier_name || formatCarrierSlug(appName)} height={20} width={20} containerClassName="shrink-0" text_color={(carrier as ConnectionLike)?.config?.text_color} background={(carrier as ConnectionLike)?.config?.brand_color} />}
      {/* Two lines like the Order cell: the checkout choice, then the broker
          in grey. shrink-0 keeps the table from squeezing the text into an
          ellipsis; only a name past 180px is cut, the tooltip has it all.
          Plain divs, not span.block: Bulma's .block adds a bottom margin. */}
      <div className="shrink-0 max-w-[180px]" title={route?.label || rate.service || ""}>
        <div className="truncate leading-[15px]">{route?.method || (rate.service ? formatRef(rate.service) : "Not assigned")}</div>
        {route?.broker && <div className="truncate text-[11px] leading-[14px] text-gray-500">via {route.broker}</div>}
      </div>
    </div>,
    address: review ? <AddressReviewPopover shipment={shipment} onEdit={preview} /> : <span className="text-gray-400">—</span>,
    destination: <span>{[shipment.recipient?.city, shipment.recipient?.country_code].filter(Boolean).join(", ") || "—"}</span>,
    "ship-date": <>{renderShipDate(shipment.metadata)}{isTodayView && renderPrintOverdue(shipment.metadata)}</>,
    "delivery-date": renderDeliveryDate(shipment.metadata),
    rate: shipment.selected_rate ? <span>{shipment.selected_rate.total_charge} {shipment.selected_rate.currency}</span> : <span className="text-gray-400">—</span>,
    tracking: <span className="max-w-[220px] truncate block" title={shipment.tracking_number || ""}>{shipment.tracking_number || "—"}</span>,
    parcels: <span title={`${shipment.parcels?.length || 0} parcels`}>{shipment.parcels?.length || 0} parcels</span>,
    "erp-reference": <span title={metadata.karrio_shipment}>{metadata.sales_order || metadata.karrio_shipment || "—"}</span>,
  };
  return (
    <TableRow
      onMouseEnter={schedulePrefetch}
      onMouseLeave={cancelPrefetch}
      onFocus={schedulePrefetch}
      onBlur={cancelPrefetch}
      data-state={selected ? "selected" : undefined}
      className={`cursor-pointer ${selected ? "bg-blue-50 hover:bg-blue-50" : shipment.status === "cancelled" ? "bg-gray-50/70 text-gray-400 hover:bg-gray-100" : "hover:bg-gray-50"}${replaced && !selected ? " opacity-50" : ""}`}
    >
      <TableCell className="selector sticky-left select-none p-0">
        <div className="flex items-center justify-center">
          <Checkbox aria-label={`Select ${orderRef}`} checked={selected} onCheckedChange={(checked) => onToggle(checked as boolean, shipment.id)} onClick={(event) => onSelectorClick(event, shipment.id)} />
        </div>
      </TableCell>
      {columns.map((column) => <TableCell key={column} className={`column-${column}`} onClick={column === "reference" || column === "address" ? undefined : preview}>{cells[column]}</TableCell>)}
      <TableCell className="action sticky-right">
        {actionState && <span className="mr-2 text-xs">{actionState}</span>}
        <ShipmentMenu shipment={shipment as unknown as ShipmentType} className="shipment-menu" />
      </TableCell>
    </TableRow>
  );
});

export type ShipmentsPageProps = {
  // Set by the server page on a document request (see Shipments/page.tsx).
  seed: ShipmentsPageSeed | null;
  // How this browser shows the list, from the cookie the board keeps.
  view: ShipmentListView;
};

// What the HTML shows until the server's first page has streamed in: the
// same shapes as the route's loading state, so the two blend.
const BoardSkeleton = () => (
  <div className="animate-pulse space-y-6" aria-busy="true" aria-label="Loading shipments">
    <div className="h-7 w-40 rounded bg-slate-200" />
    <div className="flex gap-2">{[0, 1, 2, 3].map((card) => <div key={card} className="h-8 w-20 rounded bg-slate-200" />)}</div>
    <div className="rounded-lg border border-slate-200 bg-white">
      <div className="h-10 border-b border-slate-200 bg-slate-50" />
      {[0, 1, 2, 3, 4, 5, 6, 7].map((row) => <div key={row} className="h-11 border-b border-slate-100 last:border-b-0" />)}
    </div>
  </div>
);

export default function Page({ seed, view }: ShipmentsPageProps) {
  return (
    <FailedShipmentSheet>
      <ShipmentPreviewSheet>
        <React.Suspense fallback={<BoardSkeleton />}>
          <ShipmentsBoard seed={seed} view={view} />
        </React.Suspense>
      </ShipmentPreviewSheet>
    </FailedShipmentSheet>
  );
}

// Module scope, not a closure inside Page: a component type created per
// Page render is a new element type each time, which remounts the whole
// board (and re-fires every query) whenever Page re-renders.
function ShipmentsBoard({ seed, view }: ShipmentsPageProps): JSX.Element {
  // Suspends (into the boundary above) until the server's fetches have
  // streamed in. Only a document request carries them, so an in-app
  // navigation never waits here; it reads the react-query cache instead.
  const listSeed = seed?.list ? React.use(seed.list) : null;
  const badgeSeed = seed?.badges ? React.use(seed.badges) : null;
  const searchParams = useSearchParams();
  const { references } = useAPIMetadata();
  const [allChecked, setAllChecked] = React.useState(false);
  const [initialized, setInitialized] = React.useState(false);
  const [selection, setSelection] = React.useState<string[]>([]);
  // Rows per page (20/50/100), fed into the query as filter.first.
  const [pageSize, setPageSize] = React.useState<number>(view.first);
  const [timeZone, setTimeZone] = React.useState<string | null>(view.timeZone);
  const { preferences: listPreferences, update: updateListPreferences, ready: preferencesReady } = useShipmentListPreferences(view.preferences);
  const viewScope = useShipmentListScope();
  const [viewMode, setViewMode] = React.useState<ViewMode>(DEFAULT_VIEW_MODE);
  useEffect(() => {
    setViewMode(readStoredViewMode());
  }, []);
  const switchViewMode = (mode: ViewMode) => {
    setViewMode(mode);
    try {
      window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
    } catch {
      // Private mode / blocked storage: the choice just lives for this page.
    }
  };

  const columns = React.useMemo(() => listPreferences.columns.filter((id) => !listPreferences.hidden.includes(id)), [listPreferences.columns, listPreferences.hidden]);
  // Anchor of the last individually clicked row checkbox, for shift+click
  // range selection. Stored as a shipment id, not an index: ids survive
  // refetches and the client-side re-narrowing/sorting of visibleShipments
  // where positions do not.
  const lastCheckedRef = React.useRef<string | null>(null);
  // Which sequential bulk run (if any) is in flight — the buttons disable
  // each other so two batches can never interleave over one selection.
  const [bulkRows, setBulkRows] = React.useState<Record<string, string>>({});
  const failedBulkIds = React.useRef(new Set<string>());
  const recordBulkFailure = (id: string) => {
    failedBulkIds.current.add(id);
    setBulkRows((current) => ({ ...current, [id]: "Failed" }));
  };
  const runWithProgress = async (
    targets: ListShipment[], limit: number,
    action: (shipment: ListShipment) => Promise<void>, keyOf: typeof erpLockKey,
  ) => {
    failedBulkIds.current.clear();
    setBulkRows(Object.fromEntries(targets.map(({ id }) => [id, "Waiting"])));
    await runBounded<ListShipment>(targets, limit, async (shipment) => {
      setBulkRows((current) => ({ ...current, [shipment.id]: "Processing" }));
      try {
        await action(shipment);
      } catch (error) {
        recordBulkFailure(shipment.id);
        throw error;
      } finally {
        if (!failedBulkIds.current.has(shipment.id)) {
          setBulkRows((current) => ({ ...current, [shipment.id]: "Done" }));
          setSelection((current) => current.filter((id) => id !== shipment.id));
        }
      }
    }, keyOf);
  };
  const [bulkAction, setBulkAction] = React.useState<
    | "buy_and_print"
    | "mark_picked"
    | "mark_shipped"
    | "mark_out_for_delivery"
    | "cancel_shipment"
    | "record_outcome"
    | null
  >(null);
  // Cancelling cannot be undone, and the outcome actions record a reason —
  // both go through a dialog before the batch starts.
  const [cancelDialogOpen, setCancelDialogOpen] = React.useState(false);
  // Mark out for delivery creates the Shopify fulfillment and mails the
  // customer — irreversible, so it is confirmed like Cancel is.
  const [ofdDialogOpen, setOfdDialogOpen] = React.useState(false);
  const [outcomePrompt, setOutcomePrompt] =
    React.useState<OutcomeOption | null>(null);
  // The pick list: null = closed, otherwise the frozen shipment scope it
  // was opened over (frozen so a refetch mid-pick cannot reshuffle the
  // rack walk under the picker's feet). Structurally typed: the list rows
  // (edges nodes) are not the full ShipmentType, and the dialog only reads
  // id/metadata/parcels anyway.
  const [picklistShipments, setPicklistShipments] = React.useState<
    PicklistShipmentLike[] | null
  >(null);
  // Labels bought in the popup so far, for its "open the PDFs" fallback
  // (the day PrintNode or the printer is down).
  const [picklistPurchasedIds, setPicklistPurchasedIds] = React.useState<
    string[]
  >([]);
  // The frozen scope as FULL rows: the popup's structural type strips the
  // fields buyLabel needs (rates, options, ...), so the buy handler reads
  // the originals from here instead of casting the narrowed state back up.
  const picklistRowsRef = React.useRef<ReturnType<typeof selectedShipments>>(
    [],
  );
  // The pre-staged batch list the empty-selection entry already asked the
  // ERP for, handed to the popup so it does not ask again.
  const [recoveredPreload, setRecoveredPreload] =
    React.useState<RecoveredPreload | null>(null);
  const { previewShipment, prefetchShipment } = useContext(ShipmentPreviewSheetContext);
  // Everything the first paint of the table does not need waits until the
  // rows are on screen and the browser is idle: the list goes first, alone,
  // on an API with two workers. Until then the connections are empty (a
  // row only reads avatar colours from them) and the flags answer from
  // their defaults; see settled below.
  const idle = useBrowserIdle();
  const documentPrinter = useDocumentPrinter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  // Both silent: every mutation here runs inside a bulk loop, and the loop
  // refreshes the board once when it is done (invalidateShipmentsAroundMirror)
  // instead of once per row.
  const mutation = useShipmentMutation(undefined, { silent: true });
  const karrio = useKarrio();
  // Bamboi fork: warehouse actions relayed to the ERP (Ship Today phase 2).
  const erpActions = useShipmentERPActions(undefined, { silent: true });
  // Pick & Print's per-row merged print (btn_print_batch).
  const printBatches = useERPPrintBatches();
  const context = useShipments({
    // The same defaults the server page fetched with, so the seed below
    // lands on the key this hook derives from the URL.
    ...shipmentListDefaults(view),
    setVariablesToURL: true,
    preloadNextPage: true,
    variant: "list",
    initial: listSeed && seed ? { ...listSeed, filter: seed.filter, scope: seed.scope } : null,
    // The Failed card renders FailedShipmentsList instead of this list;
    // fetching a page of every other status behind it is wasted.
    isDisabled: isFailedShipmentsView,
  });
  const {
    query: { data: { shipments } = {}, ...query },
    filter,
    setFilter,
  } = context;
  const badgeCounts = useShipmentBadgeCounts(badgeSeed && seed ? { ...badgeSeed, scope: seed.scope } : null);
  // A page that came with the HTML counts as fetched: react-query reports
  // seeded data as never fetched, and the rows must not wait for a refetch.
  const listReady = query.isFetched || shipments !== undefined;
  const settled = idle && (listReady || query.isError || isFailedShipmentsView(filter));
  const { user_connections } = useCarrierConnections({ enabled: settled });
  const { system_connections } = useSystemConnections(undefined, { enabled: settled });
  // Same flags as the per-row menu: until the ERP registry loads, the
  // identical client-side defaults answer, so the toolbar never flickers.
  const { isEnabled } = useBamboiFeatures({ enabled: settled });
  const {
    query: { data: { document_templates } = {} },
  } = useDocumentTemplates({
    related_object: "shipment" as any,
    active: true,
  }, selection.length > 0);
  const updateFilter = (extra: Partial<any> = {}) => {
    const query = {
      ...filter,
      ...getURLSearchParams(),
      ...extra,
    };

    setFilter(query);
  };
  const [searchText, setSearchText] = React.useState(filter.keyword || "");
  useEffect(() => { setSearchText(filter.keyword || ""); }, [filter.keyword]);
  useEffect(() => {
    if (searchText === (filter.keyword || "")) return;
    const timer = setTimeout(() => updateFilter({ keyword: searchText || undefined, offset: 0 }), 300);
    return () => clearTimeout(timer);
  }, [searchText, filter.keyword]);
  // Once the stores are read, bring the view in line with them: the server
  // rendered from the cookie mirror, which is empty on a first visit and
  // may lag a change made elsewhere. One filter update at most, and none
  // when the mirror was right — the common case, and no second fetch.
  const viewReconciled = React.useRef(false);
  const [viewReady, setViewReady] = React.useState(false);
  useEffect(() => {
    if (!preferencesReady || viewReconciled.current) return;
    viewReconciled.current = true;
    const first = storedPageSize();
    const zone = browserTimeZone();
    const sort = searchParams.has("order_by") ? filter.order_by : listPreferences.sort;
    setPageSize(first);
    if (zone !== timeZone) setTimeZone(zone);
    setViewReady(true);
    const changes = {
      ...((sort || undefined) !== filter.order_by ? { order_by: sort || undefined } : {}),
      ...(!searchParams.has("first") && first !== filter.first ? { first } : {}),
    };
    if (Object.keys(changes).length > 0) updateFilter({ ...changes, offset: 0 });
  }, [preferencesReady, listPreferences.sort]);
  // The cookie mirror the server page renders from, kept current.
  useEffect(() => {
    if (!viewReady || !viewScope) return;
    writeShipmentListCookie(viewScope, { preferences: listPreferences, first: pageSize, timeZone });
  }, [viewReady, viewScope, listPreferences, pageSize, timeZone]);
  const changeSort = (sort: string) => {
    updateListPreferences({ sort });
    updateFilter({ order_by: sort || undefined, offset: 0 });
  };
  const updatedSelection = (
    selectedShipments: string[],
    current: { node: Pick<ShipmentType, "id"> }[],
  ) => {
    const shipment_ids = current.map(({ node: shipment }) => shipment.id);
    const selection = selectedShipments.filter((id) =>
      shipment_ids.includes(id),
    );
    const selected =
      selection.length > 0 && selection.length === (shipment_ids || []).length;
    setAllChecked(selected);
    if (
      selectedShipments.filter((id) => !shipment_ids.includes(id)).length > 0
    ) {
      setSelection(selection);
    }
  };
  // Applied on the next render via filter.first; localStorage remembers
  // the choice across sessions, the URL carries it within one. Back to
  // offset 0 — the old offset may not even exist under the new page size.
  const changePageSize = (size: number) => {
    setPageSize(size);
    try {
      window.localStorage.setItem(PAGE_SIZE_STORAGE_KEY, `${size}`);
    } catch {
      // Storage refused (private mode) — the choice still applies now.
    }
    updateFilter({ first: size, offset: 0 });
  };
  // The row handlers read the latest selection/visible rows through refs
  // so they can be stable callbacks — a new handler per render would
  // defeat React.memo on every row.
  const selectionRef = React.useRef(selection);
  selectionRef.current = selection;
  const visibleRef = React.useRef<{ node: ListShipment }[]>([]);
  const handleCheckboxChange = React.useCallback(
    (checked: boolean, name: string) => {
      if (name === "all") {
        lastCheckedRef.current = null;
        setSelection(
          !checked ? [] : visibleRef.current.map(({ node: { id } }) => id),
        );
      } else {
        lastCheckedRef.current = name;
        setSelection((selection) =>
          checked
            ? [...selection, name]
            : selection.filter((id) => id !== name),
        );
      }
    },
    [],
  );
  // Shift+click selects (or deselects — the clicked checkbox's own
  // direction decides) every row between the previous click and this one.
  // Radix's onCheckedChange carries no modifier keys, so the shift
  // detection lives on the checkbox's click event; preventDefault() stops
  // Radix from also toggling (its composed handlers bail on
  // defaultPrevented), making the range write below the only state change.
  const handleSelectorClick = React.useCallback(
    (event: React.MouseEvent, id: string) => {
      const anchor = lastCheckedRef.current;
      if (!event.shiftKey || !anchor || anchor === id) return;
      const ids = visibleRef.current.map(({ node: shipment }) => shipment.id);
      const from = ids.indexOf(anchor);
      const to = ids.indexOf(id);
      // Anchor no longer on this page/view — fall back to a plain toggle.
      if (from === -1 || to === -1) return;
      event.preventDefault();
      const range = ids.slice(Math.min(from, to), Math.max(from, to) + 1);
      const selection = selectionRef.current;
      const selecting = !selection.includes(id);
      setSelection(
        selecting
          ? Array.from(new Set([...selection, ...range]))
          : selection.filter((selected) => !range.includes(selected)),
      );
      lastCheckedRef.current = id;
    },
    [],
  );
  const computeDocFormat = (selection: string[]) => {
    const _shipment = (shipments?.edges || []).find(
      ({ node: shipment }) => shipment.id == selection[0],
    );
    return (_shipment?.node || {}).label_type;
  };
  const compatibleTypeSelection = (selection: string[]) => {
    const format = computeDocFormat(selection);
    return (
      (shipments?.edges || []).filter(
        ({ node: shipment }) =>
          selection.includes(shipment.id) && shipment.label_type == format,
      ).length === selection.length
    );
  };
  const draftSelection = (selection: string[]) => {
    return (
      (shipments?.edges || []).filter(
        ({ node: shipment }) =>
          selection.includes(shipment.id) && shipment.status == "draft",
      ).length === selection.length
    );
  };
  // The All card carries drafts since it learned card language, and a
  // draft has no label to print — one in the selection would poison the
  // whole batch, so Print Labels greys out instead of failing halfway.
  const selectionHasDraft = (selection: string[]) =>
    (shipments?.edges || []).some(
      ({ node: shipment }) =>
        selection.includes(shipment.id) && shipment.status === "draft",
    );
  const todayCount = badgeCounts.data?.today.page_info.count;
  const todayBadge = todayCount == null ? undefined : `${todayCount}`;
  const holdCount = badgeCounts.data?.hold.page_info.count;
  const holdBadgeLabel = holdCount == null ? undefined : `${holdCount}`;
  const reviewCount = badgeCounts.data?.review.page_info.count;
  const reviewBadgeLabel = reviewCount == null ? undefined : `${reviewCount}`;
  // The pipeline cards after the print run. They had no count because the
  // consolidated badge query only covered the three worklists; it now
  // counts these with the same filters the cards query.
  const countBadge = (count?: number) => (count == null ? undefined : `${count}`);
  const pickedBadge = countBadge(badgeCounts.data?.picked?.page_info.count);
  const shippedBadge = countBadge(badgeCounts.data?.shipped?.page_info.count);
  const deliveredBadge = countBadge(badgeCounts.data?.delivered?.page_info.count);

  // The cards follow the shipment lifecycle left-to-right: fix addresses
  // (Needs Attention) → clean drafts (Complete) → parked drafts (On hold) →
  // print later (Planned) → print now (Today) → labeled, waiting for the
  // carrier (Picked) → on the road (Shipped) → Delivered, with the failure
  // buckets at the end.
  const getFilterOptions = () => [
    {
      label: "All",
      value: ALL_STATUSES,
      kind: "all" as const,
    },
    {
      // The address worklist: every DRAFT whose delivery address is
      // flagged Suspect/Invalid and waits on a human decision. Keyed on the
      // metadata flag the ERP stamps (the status filter alone cannot
      // isolate it — flagged drafts are ordinary "draft" rows), but the
      // "draft" status still rides along: an address-review flag is by
      // definition a property of a draft, and once the shipment is
      // purchased or cancelled it is no longer actionable here. Without it
      // the sentinel is stripped before the query (useShipments) and the
      // card would send NO status constraint at all, so cancelled and
      // delivered rows that still carry the flag would show up. Filtering
      // fully server-side also makes this card's pagination count exact.
      label: "Needs Attention",
      value: ["draft", ADDRESS_REVIEW_SENTINEL],
      badge: reviewBadgeLabel,
      hint: "Drafts whose delivery address needs a human decision",
    },
    {
      // Every draft whose address review is done or was never needed —
      // status "draft" minus the Needs Attention worklist. (Renames the old
      // Draft card; the backend status is still "draft".)
      label: "Complete",
      value: ["draft", COMPLETE_SENTINEL],
      hint: "Every clean draft (Planned + Today)",
    },
    {
      // Drafts whose Shopify order is on hold (metadata.shopify_hold,
      // stamped by the ERP): parked, not forgotten. They are excluded from
      // Complete/Planned/Today — even with an elapsed print_date — and live
      // here until the hold is released. Filtered server-side on key
      // presence (see onFilterChange), like Needs Attention.
      label: "On hold",
      value: ["draft", HOLD_SENTINEL],
      badge: holdBadgeLabel,
      hint: "Parked: the Shopify order is on hold",
    },
    {
      // Clean drafts whose print day is still ahead.
      label: "Planned",
      value: ["draft", PLANNED_SENTINEL],
      hint: "Clean drafts whose print day is still ahead",
    },
    {
      // Rico's printlist: clean drafts due today — including overdue
      // print dates (forgotten work must stay visible) and drafts without a
      // print_date (fail-visible: better one row too many here than one
      // silently missing). A shipment fresh off a Shopify hold (key already
      // removed, ERP recalculation not yet run) lands here through the
      // elapsed-print_date branch — visibility must not wait for the
      // recalculation.
      label: "Today",
      value: ["draft", TODAY_SENTINEL],
      badge: todayBadge,
      hint: "The printlist: due and overdue drafts",
    },
    {
      // Labeled but not yet handed to the carrier ("purchased" is aliased
      // to "created" by useShipments) — plus own-delivery drafts whose
      // mirrored erp_status says Picked: own delivery never buys a label,
      // so "draft" rides along. The API's warehouse_view narrows the drafts
      // to the picked ones before pagination, so the count holds only rows
      // the card shows (it used to count every draft, then hide most).
      label: "Picked",
      value: ["created", "draft", PICKED_SENTINEL],
      badge: pickedBadge,
      hint: "Labeled, waiting for the carrier",
    },
    {
      label: "Shipped",
      value: ["shipped", "in_transit", "out_for_delivery"],
      badge: shippedBadge,
      hint: "On the road",
    },
    {
      label: "Delivered",
      value: ["delivered"],
      badge: deliveredBadge,
    },
    // The three buckets below are where shipments end up when they leave
    // the line — the timeline draws them on a branch under the track.
    {
      label: "Exception",
      value: ["needs_attention", "delivery_failed"],
      kind: "outcome" as const,
      hint: "Carrier exceptions and failed deliveries",
    },
    {
      label: "Cancelled",
      value: ["cancelled"],
      kind: "outcome" as const,
    },
    {
      label: "Failed",
      value: [FAILED_SENTINEL],
      kind: "outcome" as const,
      hint: "Shipments that could not be created",
    },
  ];

  const statusFilter = ([] as string[]).concat((filter?.status as any) || []);
  const isFailedView = statusFilter.includes(FAILED_SENTINEL);
  const isCompleteView = statusFilter.includes(COMPLETE_SENTINEL);
  const isPlannedView = statusFilter.includes(PLANNED_SENTINEL);
  const isTodayView = statusFilter.includes(TODAY_SENTINEL);
  const isHoldView = statusFilter.includes(HOLD_SENTINEL);
  // Keyed on the sentinel, not on "created"/"draft": the All card contains
  // both too, and the bulk buttons must only light up on Picked itself.
  const isPickedView = statusFilter.includes(PICKED_SENTINEL);
  const isNeedsAttentionView = statusFilter.includes(ADDRESS_REVIEW_SENTINEL);
  // The five draft-stage cards. A row on any of them is still a draft — a
  // purchased shipment is no longer "draft" — so it can never have a label
  // (Print Labels is dead there) and cancelling it is always meaningful.
  const isDraftStageView =
    isNeedsAttentionView ||
    isCompleteView ||
    isHoldView ||
    isPlannedView ||
    isTodayView;
  // Exact set match, for the same reason isPickedView is exact: the All
  // card contains every one of these statuses, so membership alone would
  // light the outcome dropdown up there too.
  const matchesCard = (statuses: string[]) =>
    statusFilter.length === statuses.length &&
    statuses.every((status) => statusFilter.includes(status));
  // The one view where the status column renders: every other card IS a
  // status, so a per-row badge there repeats the card header at best — and
  // at worst says "draft" on five differently-named cards, which is
  // exactly the confusion that got the column hidden.
  const isAllView = matchesCard(ALL_STATUSES);
  // Shipped / Delivered / Exception — the post-purchase cards, where a
  // delivery can still turn out differently than the carrier reported.
  const isPostPurchaseView =
    matchesCard(["shipped", "in_transit", "out_for_delivery"]) ||
    matchesCard(["delivered"]) ||
    matchesCard(["needs_attention", "delivery_failed"]);

  const [showRefresh, setShowRefresh] = React.useState(false);
  const [slowRefresh, setSlowRefresh] = React.useState(false);
  useEffect(() => {
    if (!query.isFetching) {
      setShowRefresh(false);
      setSlowRefresh(false);
      return;
    }
    const indicator = setTimeout(() => setShowRefresh(true), 150);
    const slow = setTimeout(() => setSlowRefresh(true), 8000);
    return () => { clearTimeout(indicator); clearTimeout(slow); };
  }, [query.isFetching]);

  // Warehouse views are filtered and ordered before pagination by the API.
  const visibleShipments = React.useMemo(() => {
    const edges = shipments?.edges || [];
    if (isHoldView) {
      // The server already narrowed to metadata_key=shopify_hold; this
      // mirror only guards against a hold released between refetches.
      return edges.filter(
        ({ node: shipment }) => getShopifyHold(shipment.metadata).held,
      );
    }
    return edges;
  }, [shipments, isHoldView]);
  visibleRef.current = visibleShipments;

  // The selected rows of the current page, in the order the operator sees
  // them. Bulk actions work over visibleShipments (not shipments.edges), so
  // a client-side narrowed view can never act on a row it does not show.
  const selectedShipments = () =>
    visibleShipments
      .filter(({ node: shipment }) => selection.includes(shipment.id))
      .map(({ node: shipment }) => shipment);

  // One destructive toast per batch, listing the rows by the number the
  // warehouse recognises — mirrors the ERP's own mark_picked_bulk report.
  const reportBulkFailures = (title: string, failures: string[]) => {
    if (failures.length === 0) return;
    toast({
      variant: "destructive",
      title: `${title}: ${failures.length} failed`,
      description: failures.join(" | "),
    });
  };

  // Pick & Print opens the run popup and nothing else: no purchase leaves
  // this handler anymore. Buying moved into the popup's per-row Print so
  // the labels always come out next to the stack of boxes they belong to.
  // The scope is frozen at open — purchases move rows off this card, and a
  // live scope would shrink the list while the picker is walking it. Own
  // delivery rides along: it buys no label, but its items must be picked
  // for the van all the same.
  //
  // With pre-staging on, the popup also opens over an EMPTY selection when
  // the ERP still holds rows pre-staged earlier (a reload, a closed popup):
  // their Print lives in there. Only Open batches wait to be printed (and a
  // finished one that did not print a label it holds needs its Print
  // again); a list that could not be loaded opens the popup all the same,
  // which says so — never "nothing waiting" on a guess.
  const prestageEnabled =
    isEnabled("btn_print_batch") && isEnabled("btn_prestage_labels");
  // The banner's button (PrestageSuggestion): Pick & Print over today's
  // orders on the page, with "Pre-stage labels" started by that click.
  const [autoPrestage, setAutoPrestage] = React.useState(false);
  const prestageToday = () => {
    const today = visibleShipments
      .map(({ node: shipment }) => shipment)
      .filter((shipment) => !hasErpError(shipment));
    picklistRowsRef.current = today;
    setAutoPrestage(true);
    setRecoveredPreload(null);
    setPicklistPurchasedIds([]);
    setPicklistShipments([...today]);
  };
  const openPickAndPrint = async () => {
    const selected = selectedShipments();
    let preload: RecoveredPreload | null = null;
    if (selected.length === 0) {
      if (!prestageEnabled) return;
      preload = await printBatches.printBatchStatus
        .mutateAsync({ batches: null })
        .then(
          ({ batches }): RecoveredPreload => ({ batches }),
          (): RecoveredPreload => ({ error: true }),
        );
      if ("batches" in preload) {
        const { waiting, unprinted } = prestagedEarlier(preload.batches);
        if (waiting + unprinted === 0) {
          toast({ title: "No pre-staged rows waiting to be printed" });
          return;
        }
      }
    }
    picklistRowsRef.current = selected;
    setAutoPrestage(false);
    setRecoveredPreload(preload);
    setPicklistPurchasedIds([]);
    setPicklistShipments([...selected]);
  };

  // The ERP print batch one batched popup row's labels are held in, or null
  // — and the row prints one by one, as before print batches. A null batch
  // is the ERP's own answer (its flag is off) and stays quiet; a failed call
  // is said out loud, but never stops the row: the labels simply print on
  // their purchase webhooks.
  //
  // rowLabel asks for a PRE-STAGED batch, named after the popup row.
  // prestaged is true only when the ERP says so; without rowLabel the open is
  // the exact call it always was. enabled is the ERP's own word (false when
  // the call failed): enabled without a batch means it holds none of these
  // shipments, not that batches are off.
  const openPrintBatch = async (
    targets: ListShipment[],
    rowLabel?: string,
  ): Promise<{ enabled: boolean; batch: string | null; prestaged: boolean }> => {
    const shipment_ids = targets.map(({ id }) => id);
    try {
      const { enabled, batch, prestaged } =
        await printBatches.openPrintBatch.mutateAsync(
          rowLabel === undefined
            ? { shipment_ids }
            : { shipment_ids, prestaged: true, row_label: rowLabel },
        );
      return {
        enabled: enabled === true,
        batch: batch || null,
        prestaged: rowLabel !== undefined && prestaged === true && Boolean(batch),
      };
    } catch (error) {
      toast({
        title: "Batch printing unavailable — labels print one by one",
        description: describeError(error),
      });
      return { enabled: false, batch: null, prestaged: false };
    }
  };

  // Hands the held labels to the printer. Idempotent in the ERP, so a
  // hiccup is simply sent again; when it keeps failing the ERP's own
  // fallback (a cron over batches left open) prints the row later, and the
  // operator hears so instead of watching the printer stay silent. A
  // pre-staged batch waits far longer for that cron than a plain one, so its
  // caller says when (fallback). Resolves whether the ERP took the release.
  //
  // notAttemptedIds (pre-staged rows only): those of failedIds no purchase
  // was ever tried for — sent apart as not_attempted_ids, and still in
  // failed_ids, so an ERP that does not know the key releases as before.
  // Without it the release is the exact call it always was.
  const releasePrintBatch = async (
    batch: string,
    failedIds: string[],
    fallback = "The labels start printing automatically within 20 minutes.",
    notAttemptedIds?: string[],
  ): Promise<boolean> => {
    try {
      await retrying(
        () =>
          printBatches.releasePrintBatch.mutateAsync({
            batch,
            failed_ids: failedIds,
            not_attempted_ids: notAttemptedIds,
          }),
        {
          retries: PRINT_BATCH_RELEASE_RETRIES,
          delayMs: PRINT_BATCH_RELEASE_RETRY_MS,
        },
      );
      return true;
    } catch (error) {
      toast({
        variant: "destructive",
        title: "Print batch not released",
        description: `${fallback} ${describeError(error)}`,
      });
      return false;
    }
  };

  // The popup's view of the ERP's batches (pre-staged rows: labels attached
  // so far, when the ERP prints them by itself). Read-only; a failure is the
  // popup's "status unknown", never a toast — it polls every few seconds.
  const printBatchStatus = (batches: string[] | null) =>
    printBatches.printBatchStatus.mutateAsync({ batches });

  // The popup's Print again on a red batch row: the ERP re-sends the merged
  // job. Its refusal (nothing to retry, the previous job is still alive)
  // comes back as a plain Error carrying the ERP's own sentence, which the
  // row shows as is.
  const retryPrintBatch = async (batch: string) => {
    try {
      await printBatches.retryPrintBatch.mutateAsync({ batch });
    } catch (error) {
      throw new Error(describeError(error));
    }
  };

  // One popup row's purchase run (a SKU stack, or one mixed order).
  // Strictly SEQUENTIAL: parallel purchases would race Monta's
  // verification window and the ERP's row locks. A failing shipment is
  // collected and the row continues, exactly like the ERP's
  // mark_picked_bulk.
  //
  // With btn_print_batch on, the row comes out of the printer as ONE merged
  // ERP job instead of label by label: the purchases run in the row's print
  // order (options.printOrder, grouped by carrier), every pick is recorded
  // UPFRONT — bounded like the other ERP bulk runs, instead of one round
  // trip in front of each purchase — and the ERP holds the labels in a print
  // batch until the row is released below. With the flag off this is the
  // one-by-one path, unchanged.
  //
  // Pre-staging (options.prestage, both flags on) opens the batch pre-staged
  // and does NOT release it: the row's own Print does, later. A Stop is
  // honoured between purchases (notAttempted), and a Retry buys into the
  // batch it names without new picks. Whenever the ERP does not answer
  // prestaged, the batch is released right after the purchases as above —
  // a row is never left held because the dashboard expected something else.
  const buyPicklistShipments = async (
    ids: string[],
    options?: BuyOptions,
  ): Promise<BuyResult> => {
    const batched = isEnabled("btn_print_batch");
    // A Retry names a batch the ERP already holds pre-staged: it buys into
    // it whatever the flags say now, so that batch never ends up orphaned.
    const prestage =
      options?.prestage && (options.prestage.batch || prestageEnabled)
        ? options.prestage
        : null;
    const byId = new Map(picklistRowsRef.current.map((row) => [row.id, row]));
    const targets = (
      batched || prestage ? (options?.printOrder ?? ids) : ids
    ).flatMap((id) => byId.get(id) ?? []);

    setBulkAction("buy_and_print");
    const purchased: string[] = [];
    const failures: string[] = [];
    const failedIds: string[] = [];
    const notAttempted: string[] = [];
    const unrecordedPicks: string[] = [];
    let printBatch: string | null = null;
    let prestaged = false;
    let printBatchEnabled = false;

    failedBulkIds.current.clear();
    setBulkRows(Object.fromEntries(targets.map(({ id }) => [id, "Waiting"])));
    if (prestage?.batch) {
      // Retry before Print: the row's picks were recorded and its batch
      // opened when it was pre-staged — buy what is missing into it.
      printBatch = prestage.batch;
      prestaged = true;
      printBatchEnabled = true;
      options?.onPhase("buying");
    } else if (batched && targets.length > 0) {
      options?.onPhase("picking");
      // Every pick before the first purchase, for the same reason the
      // one-by-one path picks right before each one (mark_picked only
      // accepts "Synced", a label moves the ERP row past it), with the same
      // best-effort semantics (pickForPurchase): skipped when moot, a
      // refusal collected, never a blocker for the purchase.
      await runBounded<ListShipment>(
        targets,
        BULK_CONCURRENCY,
        async (shipment) => {
          setBulkRows((current) => ({ ...current, [shipment.id]: "Picking" }));
          const pick = await pickForPurchase(erpActions.markPicked, shipment);
          if (pick.error) {
            unrecordedPicks.push(
              `${shipmentLabel(shipment)}: ${describeError(pick.error)}`,
            );
          }
          setBulkRows((current) => ({ ...current, [shipment.id]: "Waiting" }));
        },
        erpLockKey,
      );
      // A Stop during the picks opens nothing: the loop below then leaves
      // every shipment notAttempted and the row goes back to grey.
      if (!prestage?.shouldStop()) {
        const opened = await openPrintBatch(targets, prestage?.rowLabel);
        printBatch = opened.batch;
        prestaged = opened.prestaged;
        printBatchEnabled = opened.enabled;
        // Enabled without a batch is no failure: the ERP holds none of the
        // row's shipments, which print on their purchase as they always did,
        // and the run goes on (see prestageUnavailable).
        if (prestage && prestageUnavailable(opened)) {
          toast({
            title: "Pre-staging unavailable — this row prints right away",
            description:
              "The ERP did not hold the labels for a later Print, so this row is printed as soon as it is bought.",
          });
        }
      }
      options?.onPhase("buying");
    }
    // Progress of a pre-staged row (and nothing else): names its batch to the
    // popup from the first moment, so the batch is never lost track of.
    const reportProgress = () => {
      if (prestage && prestaged && printBatch) {
        prestage.onProgress({
          batch: printBatch,
          bought: [...purchased],
          failedIds: [...failedIds],
        });
      }
    };
    reportProgress();
    for (const shipment of targets) {
      if (prestage?.shouldStop()) {
        notAttempted.push(
          ...targets.slice(targets.indexOf(shipment)).map(({ id }) => id),
        );
        break;
      }
      setBulkRows((current) => ({ ...current, [shipment.id]: "Processing" }));
      try {
        // BEFORE the purchase on purpose: the ERP's mark_picked only
        // accepts a shipment in status "Synced", and buying the label moves
        // the ERP row to "Label Created" — pick after buy would always be
        // refused. This ordering is the whole reason the two calls are not
        // swapped. (A batched row recorded its picks upfront, above.)
        //
        // Best-effort, though (pickForPurchase): a row that is already
        // picked is skipped rather than asked again, and a refused pick is
        // collected instead of costing the row its label — the purchase
        // runs the ERP's real gate by itself and fails closed.
        const pick =
          batched || prestage
            ? { error: null }
            : await pickForPurchase(erpActions.markPicked, shipment);
        if (pick.error) {
          unrecordedPicks.push(
            `${shipmentLabel(shipment)}: ${describeError(pick.error)}`,
          );
        }
        await mutation.buyLabel.mutateAsync({
          ...shipment,
          id: shipment.id,
          selected_rate_id:
            shipment.selected_rate?.id ?? shipment.rates?.[0]?.id,
        } as ShipmentType);
        purchased.push(shipment.id);
        setBulkRows((current) => ({ ...current, [shipment.id]: "Done" }));
        setSelection((current) => current.filter((id) => id !== shipment.id));
      } catch (error) {
        recordBulkFailure(shipment.id);
          failures.push(`${shipmentLabel(shipment)}: ${describeError(error)}`);
        failedIds.push(shipment.id);
      }
      reportProgress();
    }
    // Released even when every purchase failed: that is what closes the
    // batch in the ERP. A pre-staged batch stays held for the row's Print;
    // anything else is released here, Stop's leftovers included.
    if (printBatch && !prestaged) {
      await releasePrintBatch(
        printBatch,
        [...failedIds, ...notAttempted],
        undefined,
        prestage ? notAttempted : undefined,
      );
    }

    setBulkAction(null);
    invalidateShipmentsAroundMirror(queryClient);

    // The physical print is PrintNode's job (the ERP auto-prints on the
    // purchase webhook); the popup's footer keeps a PDF fallback over
    // everything bought so far for the day the printer is down.
    if (purchased.length > 0) {
      setPicklistPurchasedIds((current) => [...current, ...purchased]);
    }
    // Said out loud, not swallowed: the labels are bought, but these rows
    // carry no pick in the ERP and the office should know which.
    if (unrecordedPicks.length > 0) {
      toast({
        title: `${unrecordedPicks.length} pick(s) not recorded`,
        description: `The label was bought anyway: ${unrecordedPicks.join(" | ")}`,
      });
    }
    reportBulkFailures("Pick & Print", failures);
    if (prestage) {
      return {
        purchased,
        failures,
        failedIds,
        printBatch,
        prestaged,
        printBatchEnabled,
        notAttempted,
      };
    }
    return batched
      ? { purchased, failures, failedIds, printBatch }
      : { purchased, failures, failedIds };
  };

  // The popup's green tick: poll the bought shipments until the ERP has
  // mirrored printed_at — stamped only after PrintNode reported the jobs
  // DELIVERED to the printer host ("done"), not merely accepted — or give
  // up. Behind it sit the purchase webhook (short queue, re-enqueued up to
  // 5× on row locks), the ERP's auto-print and its own delivery-confirmation
  // poll, one label at a time. The window is an IDLE window (see
  // awaitPrintConfirmation): every confirmation restarts it, so a big stack
  // stays green as long as the printer keeps talking, up to a hard ceiling
  // (PRINT_CONFIRM_MAX_MS). The first check runs immediately — the mirror
  // often already landed by the time the purchase returns.
  //
  // One request per tick, not one per shipment: the GraphQL list takes an
  // id filter, and GET_SHIPMENTS_BADGE selects just id + metadata. Fifty
  // rows used to be fifty serial GETs per tick, so one tick took 50 × RTT.
  const fetchPrinted = async (wanted: string[]): Promise<string[]> => {
    const { shipments } = await Promise.race([
      karrio.graphql.request<get_shipments_badge>(
        gqlstr(GET_SHIPMENTS_BADGE),
        { variables: { filter: { id: wanted, first: wanted.length } } },
      ),
      // Every tick carries its own timeout so one stalled connection
      // cannot hold the dialog past the deadline.
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), 10_000),
      ),
    ]);
    return (shipments?.edges || [])
      .filter(({ node }) => (node.metadata || {})["printed_at"])
      .map(({ node }) => node.id);
  };
  const awaitPrinted = (
    ids: string[],
    onProgress?: (printed: string[]) => void,
    signal?: AbortSignal,
    batched?: boolean,
    alsoIds?: string[],
    fetchSkipped?: (wanted: string[]) => Promise<string[]>,
  ): Promise<PrintConfirmation> =>
    awaitPrintConfirmation({
      ids,
      // Only a pre-staged row's Print passes these (see awaitPrintConfirmation).
      ...(alsoIds?.length
        ? { alsoIds, graceMs: PRINT_CONFIRM_GRACE_MS }
        : {}),
      // Only a row printed as an ERP print batch: what the batch skipped
      // (an order refunded since its label was bought) is not waited for.
      ...(fetchSkipped ? { fetchSkipped } : {}),
      fetchPrinted,
      idleTimeoutMs: batched
        ? PRINT_CONFIRM_IDLE_MS_BATCH
        : PRINT_CONFIRM_IDLE_MS,
      maxWaitMs: PRINT_CONFIRM_MAX_MS,
      pollMs: PRINT_CONFIRM_POLL_MS,
      onProgress,
      signal,
    });

  // The popup's closing confirmation. Carrier rows recorded their pick at
  // purchase; the own-delivery rows get theirs here, so "alles bevestigd"
  // also means "alles geregistreerd". Best-effort, same as everywhere: a
  // refused pick is reported, never a blocker.
  const confirmPicklistRun = async (ownIds: string[], summary?: string) => {
    const byId = new Map(picklistRowsRef.current.map((row) => [row.id, row]));
    const targets = ownIds
      .flatMap((id) => byId.get(id) ?? [])
      .filter(
        ({ metadata }) => isERPLinked(metadata) && canMarkPicked(metadata),
      );

    const failures: string[] = [];
    let recorded = 0;
    await runWithProgress(
      targets,
      BULK_CONCURRENCY,
      async (shipment) => {
        try {
          await erpActions.markPicked.mutateAsync({ id: shipment.id });
          recorded += 1;
        } catch (error) {
          recordBulkFailure(shipment.id);
          failures.push(`${shipmentLabel(shipment)}: ${describeError(error)}`);
        }
      },
      erpLockKey,
    );
    invalidateShipmentsAroundMirror(queryClient);

    toast({
      title: "Pick & Print run confirmed",
      description: [
        summary,
        recorded > 0
          ? `${recorded} own-delivery pick(s) recorded in the ERP.`
          : "All rows confirmed.",
      ]
        .filter(Boolean)
        .join(" — "),
    });
    reportBulkFailures("Own-delivery picks", failures);
  };

  // Today's own-delivery (and pick-without-print) run: record the pick in
  // the ERP, nothing else — no label, no Shopify call, no customer mail.
  // The ERP mirrors erp_status=Picked back onto the metadata, which is what
  // moves the row to the Picked card on the delayed refetch
  // (invalidateAroundMirror in the mutation hook). Rows the mirrored status
  // already rules out are named up front instead of refused one by one.
  const runMarkPicked = async () => {
    const selected = selectedShipments();
    const pickable = ({ metadata }: { metadata?: unknown }) =>
      isERPLinked(metadata) && canMarkPicked(metadata);
    const skipped = selected.filter((shipment) => !pickable(shipment));
    const targets = selected.filter(pickable);

    if (skipped.length > 0) {
      toast({
        title: `${skipped.length} row(s) skipped`,
        description: `Niet pickbaar (geen ERP-koppeling, of al voorbij Synced): ${skipped
          .map(shipmentLabel)
          .join(", ")}`,
      });
    }
    if (targets.length === 0) return;

    setBulkAction("mark_picked");
    const failures: string[] = [];
    let succeeded = 0;

    await runWithProgress(
      targets,
      BULK_CONCURRENCY,
      async (shipment) => {
        try {
          await erpActions.markPicked.mutateAsync({ id: shipment.id });
          succeeded += 1;
        } catch (error) {
          recordBulkFailure(shipment.id);
          failures.push(`${shipmentLabel(shipment)}: ${describeError(error)}`);
        }
      },
      erpLockKey,
    );

    setBulkAction(null);
    invalidateShipmentsAroundMirror(queryClient);

    if (succeeded > 0) {
      toast({
        title: `${succeeded} shipment(s) marked picked`,
        description:
          "De rijen verhuizen naar de Picked-kaart. Er is niets naar Shopify of de klant gestuurd.",
      });
    }
    reportBulkFailures("Mark picked", failures);
  };

  // Own delivery's departure: the ERP creates the Shopify fulfillment and
  // notifies the customer, so this only ever runs behind the confirmation
  // dialog. Self-delivery rows only — a carrier row's hand-over is Mark
  // shipped — and the ERP re-checks its own gates per row.
  const runMarkOutForDelivery = async () => {
    const selected = selectedShipments();
    const skipped = selected.filter(
      ({ metadata }) => !isSelfDelivery(metadata),
    );
    const targets = selected.filter(({ metadata }) => isSelfDelivery(metadata));

    if (skipped.length > 0) {
      toast({
        title: `${skipped.length} carrier shipment(s) skipped`,
        description: `Vervoerderszendingen vertrekken met Mark shipped: ${skipped
          .map(shipmentLabel)
          .join(", ")}`,
      });
    }
    if (targets.length === 0) return;

    setBulkAction("mark_out_for_delivery");
    const failures: string[] = [];
    let succeeded = 0;

    await runWithProgress(
      targets,
      BULK_CONCURRENCY,
      async (shipment) => {
        try {
          await erpActions.markOutForDelivery.mutateAsync({
            id: shipment.id,
          });
          succeeded += 1;
        } catch (error) {
          recordBulkFailure(shipment.id);
          failures.push(`${shipmentLabel(shipment)}: ${describeError(error)}`);
        }
      },
      erpLockKey,
    );

    setBulkAction(null);
    invalidateShipmentsAroundMirror(queryClient);

    if (succeeded > 0) {
      toast({
        title: `${succeeded} shipment(s) out for delivery`,
        description:
          "De Shopify-fulfillment is aangemaakt en de klant is op de hoogte. De rijen verhuizen naar de Shipped-kaart.",
      });
    }
    reportBulkFailures("Mark out for delivery", failures);
  };

  // Picked → In Transit in the ERP AND on the board: markShippedAndMove
  // flips Karrio's own status too, so the rows leave the Picked card on
  // the refetch instead of waiting for the carrier's first scan. No
  // confirmation; same bounded loop and per-row error collection.
  // Own-delivery rows are named and skipped — their departure is Mark out
  // for delivery, and the ERP would refuse them one by one anyway.
  const runMarkShipped = async () => {
    const selected = selectedShipments();
    const skipped = selected.filter(({ metadata }) => isSelfDelivery(metadata));
    const targets = selected.filter(
      ({ metadata }) => !isSelfDelivery(metadata),
    );

    if (skipped.length > 0) {
      toast({
        title: `${skipped.length} own-delivery shipment(s) skipped`,
        description: `Eigen bezorging vertrekt met Mark out for delivery: ${skipped
          .map(shipmentLabel)
          .join(", ")}`,
      });
    }
    if (targets.length === 0) return;

    setBulkAction("mark_shipped");
    const failures: string[] = [];
    const unmoved: string[] = [];
    let succeeded = 0;

    await runWithProgress(
      targets,
      BULK_CONCURRENCY,
      async (shipment) => {
        try {
          const { moved } = await markShippedAndMove(
            erpActions.markShipped,
            mutation.changeStatus,
            shipment,
          );
          if (!moved) unmoved.push(shipmentLabel(shipment));
          succeeded += 1;
        } catch (error) {
          recordBulkFailure(shipment.id);
          failures.push(`${shipmentLabel(shipment)}: ${describeError(error)}`);
        }
      },
      erpLockKey,
    );

    setBulkAction(null);
    invalidateShipmentsAroundMirror(queryClient);

    if (succeeded > 0) {
      toast({
        title: `${succeeded} shipment(s) marked shipped`,
        description: "De rijen verhuizen naar de Shipped-kaart.",
      });
    }
    // ERP recorded the hand-over but Karrio refused the status flip — the
    // row stays on Picked until the carrier scans. Named, not swallowed.
    if (unmoved.length > 0) {
      toast({
        title: `${unmoved.length} row(s) not moved`,
        description: `In het ERP verwerkt, maar de rij blijft op Picked tot de eerste carrier-scan: ${unmoved.join(", ")}`,
      });
    }
    reportBulkFailures("Mark shipped", failures);
  };

  // Draft cards only: the ERP cancels the Karrio draft itself, clears the
  // address-review flag and reports back whether the Monta order still has
  // to be removed by hand. That note is the response message — it is worth
  // more than a generic success line, so the toast quotes it per row.
  // Same bounded loop and per-row error collection as the other runners.
  const runCancelShipments = async () => {
    const targets = selectedShipments();
    if (targets.length === 0) return;

    setBulkAction("cancel_shipment");
    const notes: string[] = [];
    const failures: string[] = [];
    let succeeded = 0;

    await runWithProgress(
      targets,
      BULK_CONCURRENCY,
      async (shipment) => {
        try {
          const { message } = await erpActions.cancelShipment.mutateAsync({
            id: shipment.id,
          });
          if (message) notes.push(`${shipmentLabel(shipment)}: ${message}`);
          succeeded += 1;
        } catch (error) {
          recordBulkFailure(shipment.id);
          failures.push(`${shipmentLabel(shipment)}: ${describeError(error)}`);
        }
      },
      erpLockKey,
    );

    setBulkAction(null);
    invalidateShipmentsAroundMirror(queryClient);

    if (succeeded > 0) {
      toast({
        title: `${succeeded} shipment(s) cancelled`,
        description:
          notes.length > 0
            ? notes.join(" | ")
            : "De zending is geannuleerd; de Sales Order blijft staan.",
      });
    }
    reportBulkFailures("Cancel", failures);
  };

  // Post-purchase cards: record how the delivery ended. Two writes per row,
  // ERP first — the ERP is where the reason is kept, and a row that moved
  // card without a recorded reason is worse than one that did not move, so
  // the Karrio status only follows a successful ERP write.
  const runRecordOutcome = async (option: OutcomeOption, note = "") => {
    const targets = selectedShipments();
    if (targets.length === 0) return;

    setBulkAction("record_outcome");
    const failures: string[] = [];
    let succeeded = 0;
    let moved = 0;
    let stuck = 0;

    await runWithProgress(
      targets,
      BULK_CONCURRENCY,
      async (shipment) => {
        try {
          await erpActions.recordDeliveryOutcome.mutateAsync({
            id: shipment.id,
            outcome: option.outcome,
            note,
          });
          // A tracked shipment's status belongs to the carrier; the
          // operator may override it only with a reason (recorded
          // server-side onto metadata.status_override for the audit). The
          // reason from the dialog is passed along, so the override is
          // allowed — but a refusal here must never fail the row: the ERP
          // already has the outcome on the record, and reporting it as
          // lost would be a lie.
          try {
            await mutation.changeStatus.mutateAsync({
              id: shipment.id,
              status: option.status,
              ...(note ? { reason: note } : {}),
            });
            moved += 1;
          } catch {
            stuck += 1;
          }
          succeeded += 1;
        } catch (error) {
          recordBulkFailure(shipment.id);
          failures.push(`${shipmentLabel(shipment)}: ${describeError(error)}`);
        }
      },
      erpLockKey,
    );

    setBulkAction(null);
    invalidateShipmentsAroundMirror(queryClient);

    if (succeeded > 0) {
      toast({
        title: `${succeeded} shipment(s) marked ${option.label.toLowerCase()}`,
        description: stuck
          ? `Recorded in the ERP. ${moved} row(s) moved card; ${stuck} stayed put because Karrio tracks them itself — the ERP has the outcome either way.`
          : `Recorded in the ERP and moved to ${formatRef(option.status.toString())}.`,
      });
    }
    reportBulkFailures(`Record ${option.label.toLowerCase()}`, failures);
  };

  // Delivered speaks for itself; the other three must carry a reason, so
  // they detour through the prompt dialog first.
  const selectOutcome = (option: OutcomeOption) =>
    option.requiresReason ? setOutcomePrompt(option) : runRecordOutcome(option);

  // useShipments seeds its filter from the URL, so the params present at
  // mount are already applied and need no second fetch. Only a LATER
  // change of the URL (back/forward, a link opened in this tab) has to be
  // pushed into the filter; our own setFilter → pushState round trip
  // yields an identical filter and therefore no refetch.
  const searchParamsString = searchParams?.toString() ?? "";
  const appliedSearchParams = React.useRef(searchParamsString);
  useEffect(() => {
    if (appliedSearchParams.current === searchParamsString) return;
    appliedSearchParams.current = searchParamsString;
    updateFilter();
  }, [searchParamsString]);
  // Remember the card for the shipment page's "Shipments" link (per tab),
  // so going back lands on the same filter instead of All.
  useEffect(() => {
    try {
      window.sessionStorage.setItem(
        LAST_SHIPMENTS_QUERY_KEY,
        rememberableShipmentsQuery(searchParamsString),
      );
    } catch {
      // Storage unavailable (private mode, blocked): back goes to All.
    }
  }, [searchParamsString]);
  useEffect(() => {
    updatedSelection(selection, visibleShipments);
  }, [selection, visibleShipments]);
  useEffect(() => {
    if (
      listReady &&
      !initialized &&
      !isNoneOrEmpty(searchParams.get("modal"))
    ) {
      previewShipment(searchParams.get("modal") as string);
      setInitialized(true);
    }
  }, [searchParams.get("modal"), listReady]);

  // Shared by both presentations. Needs Attention and On hold both filter
  // on an ERP-stamped metadata key server-side; every other view must
  // clear it or its status filter would intersect with those worklists.
  const buildStatusFilter = (status: string[]) => ({
      status,
      metadata_key: status.includes(ADDRESS_REVIEW_SENTINEL)
        ? ADDRESS_REVIEW_FLAG
        : status.includes(HOLD_SENTINEL)
          ? SHOPIFY_HOLD_KEY
          : undefined,
      offset: 0,
    });
  const onStatusFilterChange = (status: string[]) => updateFilter(buildStatusFilter(status));
  const onStatusFilterIntent = (status: string[]) => { void context.prefetch({ ...filter, ...buildStatusFilter(status) } as ShipmentFilter); };

  return (
    <>
      <header className="flex items-center justify-between gap-4 pt-2 pb-4">
        <h1 className="text-xl font-semibold tracking-tight text-gray-900">Shipments</h1>
        <div className="flex items-center gap-2">
          <Button asChild variant="outline" size="sm"><AppLink href="/manifests/create_manifests">Manage manifests</AppLink></Button>
          <Button asChild size="sm" className="bg-gray-900 text-white hover:bg-gray-800"><AppLink href="/create_label?shipment_id=new">Create label</AppLink></Button>

          {/* Timeline / cards: two presentations of the same status views. */}
          <div
            role="group"
            aria-label="Status view"
            className="mx-1 inline-flex rounded-md border border-gray-200 bg-white p-0.5"
          >
            {(
              [
                {
                  mode: "timeline",
                  Icon: GitCommitHorizontal,
                  label: "Timeline",
                },
                { mode: "cards", Icon: LayoutGrid, label: "Cards" },
              ] as const
            ).map(({ mode, Icon, label }) => (
              <button
                key={mode}
                type="button"
                title={`${label} view`}
                aria-pressed={viewMode === mode}
                onClick={() => switchViewMode(mode)}
                className={
                  "rounded-[5px] p-1.5 transition-colors duration-200 " +
                  (viewMode === mode
                    ? "bg-blue-600 text-white shadow-sm"
                    : "text-gray-500 hover:bg-gray-100 hover:text-gray-800")
                }
              >
                <Icon className="h-4 w-4" />
                <span className="sr-only">{label}</span>
              </button>
            ))}
          </div>
        </div>
      </header>
      {viewMode === "timeline" ? (
        <StatusTimeline
          filters={getFilterOptions()}
          activeFilter={filter?.status || []}
          onFilterChange={onStatusFilterChange}
          onFilterIntent={onStatusFilterIntent}
        />
      ) : (
        <FiltersCard
          filters={getFilterOptions()}
          activeFilter={filter?.status || []}
          onFilterChange={onStatusFilterChange}
          onFilterIntent={onStatusFilterIntent}
        />
      )}

      <div className="rounded-xl border border-gray-200 bg-white shadow-sm overflow-hidden shipment-list-panel" data-density={listPreferences.density}>
        {!isFailedView && <div className="flex items-center gap-3 border-b px-3 py-2">
          <form className="flex min-w-0 flex-1 items-center gap-2" onSubmit={(event) => { event.preventDefault(); updateFilter({ keyword: searchText || undefined, offset: 0 }); }}>
            <Search className="h-4 w-4 shrink-0 text-gray-400" />
            <Input aria-label="Search shipments" placeholder="Search orders, customers, tracking…" value={searchText} onChange={(event) => setSearchText(event.target.value)} className="h-8 border-0 p-0 shadow-none focus-visible:ring-0 text-sm" />
            {(searchText || filter.keyword) && <button type="button" aria-label="Clear shipment search" className="p-1 text-gray-500" onClick={() => { setSearchText(""); updateFilter({ keyword: undefined, offset: 0 }); }}><X className="h-4 w-4" /></button>}
          </form>
          {/* Pre-staged rows outlive the popup and a reload: with nothing
              selected, this reopens the popup over the rows the ERP still
              holds (Pick & Print in the selection bar covers the rest). */}
          {isTodayView && prestageEnabled && selection.length === 0 && isEnabled("btn_buy_label_dashboard") && (
            <Button variant="outline" size="sm" className="h-8 px-3" disabled={bulkAction !== null} onClick={openPickAndPrint}>
              Pre-staged rows
            </Button>
          )}
          <span className="hidden sm:block whitespace-nowrap text-xs text-gray-400">{shipments?.page_info?.count ?? "—"} shipments</span>
          <ShipmentsFilter context={context as unknown as ReturnType<typeof useShipments>} />
          <ShipmentListSettings preferences={listPreferences} onChange={updateListPreferences} sort={filter.order_by || ""} onSort={changeSort} />
        </div>}

      <PrestageSuggestion
        view={{ prestageEnabled: prestageEnabled && isEnabled("btn_buy_label_dashboard"), isTodayView, erpErrors: visibleShipments.filter(({ node }) => hasErpError(node)).length, needsAttention: reviewCount, today: todayCount, visible: visibleShipments.length, selected: selection.length, busy: bulkAction !== null || picklistShipments !== null }}
        onStart={prestageToday}
      />
      {Object.keys(bulkRows).length > 0 && (
        <div role="status" aria-live="polite" className="my-3 rounded-md border bg-blue-50 p-3 text-sm">
          {Object.values(bulkRows).filter((state) => state === "Done" || state === "Failed").length} of {Object.keys(bulkRows).length} processed · {Object.values(bulkRows).filter((state) => state === "Failed").length} failed
          {!bulkAction && <span> · Completed items are deselected; failed items remain selected for retry.</span>}
        </div>
      )}
      {showRefresh && query.isFetching && !isFailedView && (
        <div role="status" className="flex items-center gap-2 py-2 text-sm text-gray-500"><Spinner /> {slowRefresh ? "Taking longer than usual…" : query.isPreviousData ? "Loading this view…" : "Updating shipments…"}</div>
      )}
      {query.isError && !isFailedView && (
        <div role="alert" className="my-3 rounded-md border border-red-200 bg-red-50 p-3 text-sm">Could not load shipments. Please try again. <button className="underline" onClick={() => query.refetch()}>Retry</button></div>
      )}
      {isFailedView && <FailedShipmentsList />}

      {!isFailedView && !listReady && (
        <div className="bg-white rounded-lg shadow-sm border my-6 p-6">
          <div className="space-y-4">
            {[...Array(5)].map((_, i) => (
              <div key={i} className="flex items-center space-x-4">
                <Skeleton className="h-4 w-4" />
                <Skeleton className="h-4 w-[100px]" />
                <Skeleton className="h-4 w-[80px]" />
                <Skeleton className="h-4 w-[120px]" />
                <Skeleton className="h-4 w-[100px]" />
                <Skeleton className="h-4 w-[80px]" />
                <Skeleton className="h-4 w-6" />
              </div>
            ))}
          </div>
        </div>
      )}

      {!isFailedView && listReady && visibleShipments.length > 0 && (
        <>
          <div aria-busy={query.isFetching} inert={query.isPreviousData || bulkAction !== null ? true : undefined} className={query.isPreviousData ? "opacity-60 transition-opacity" : "transition-opacity"}>
          <StickyTableWrapper>
            <Table className="shipment-list-table">
              <TableHeader>
                <TableRow>
                  <TableHead
                    className="selector sticky-left p-0"
                    onClick={preventPropagation}
                  >
                    {/* Same box as the row cells (ShipmentRow), so the
                        header checkbox sits on the rows' vertical line. */}
                    <div className="flex items-center justify-center">
                      <Checkbox
                        aria-label="Select all shipments on this page"
                        checked={allChecked}
                        onCheckedChange={(checked) =>
                          handleCheckboxChange(checked as boolean, "all")
                        }
                      />
                    </div>
                  </TableHead>

                  {selection.length > 0 && (
                    <TableHead className="p-2" colSpan={columns.length + 1}>
                      <div className="flex items-center gap-2 flex-wrap">
                        {/* Hidden on the five draft-stage cards: no row
                            there can have a label yet (buying one moves the
                            shipment out of "draft"), so the button would be
                            dead. Its slot is taken by the outcome dropdown
                            on the post-purchase cards. */}
                        {!isDraftStageView && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={
                              !compatibleTypeSelection(selection) ||
                              selectionHasDraft(selection) ||
                              documentPrinter.isLoading
                            }
                            className="px-3"
                            onClick={() =>
                              documentPrinter.openBatchLabels(selection, {
                                format: (
                                  computeDocFormat(selection) || "pdf"
                                )?.toLowerCase() as FormatType,
                                doc: "label",
                              })
                            }
                          >
                            {documentPrinter.isLoading && (
                              <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                            )}
                            Print Labels
                          </Button>
                        )}
                        {/* Shipped card onward: what the carrier reported is
                            not always what happened. Each option writes the
                            outcome (with its reason) to the ERP and then
                            moves the row to the matching Karrio card. */}
                        {isPostPurchaseView &&
                          isEnabled("btn_record_delivery_outcome") && (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={bulkAction !== null}
                                  className="px-3"
                                >
                                  {bulkAction === "record_outcome" && (
                                    <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                                  )}
                                  Record outcome
                                  <ChevronDown className="h-3 w-3 ml-1" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent
                                align="start"
                                className="w-48"
                              >
                                {OUTCOME_OPTIONS.map((option) => (
                                  <DropdownMenuItem
                                    key={option.outcome}
                                    onClick={() => selectOutcome(option)}
                                  >
                                    {option.label}
                                  </DropdownMenuItem>
                                ))}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          )}
                        {/* Pick without printing: own delivery never buys a
                            label, and a carrier row may be picked before its
                            label run too. ERP bookkeeping only — the rows
                            move to the Picked card via the mirrored
                            erp_status. */}
                        {isTodayView && isEnabled("btn_mark_picked") && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={bulkAction !== null}
                            className="px-3"
                            onClick={runMarkPicked}
                          >
                            {bulkAction === "mark_picked" && (
                              <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                            )}
                            Mark picked
                          </Button>
                        )}
                        {/* Today's warehouse run: opens the Pick & Print
                            popup over the selection. Picking, buying and
                            printing all happen in there, per SKU stack (see
                            buyPicklistShipments) — only offered on the Today
                            card, where the operator is working the printlist. */}
                        {isTodayView &&
                          isEnabled("btn_buy_label_dashboard") && (
                            <Button
                              variant="default"
                              size="sm"
                              disabled={
                                bulkAction !== null || documentPrinter.isLoading
                              }
                              className="px-3"
                              onClick={openPickAndPrint}
                            >
                              {bulkAction === "buy_and_print" && (
                                <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                              )}
                              Pick &amp; Print
                            </Button>
                          )}
                        {/* Picked card only: the parcel is with the carrier,
                            so the ERP row moves to In Transit. Own-delivery
                            rows in the selection are skipped by name. */}
                        {isPickedView && isEnabled("btn_mark_shipped") && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={bulkAction !== null}
                            className="px-3"
                            onClick={runMarkShipped}
                          >
                            {bulkAction === "mark_shipped" && (
                              <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                            )}
                            Mark shipped
                          </Button>
                        )}
                        {/* Picked card, own delivery's departure. Creates the
                            Shopify fulfillment and notifies the customer, so
                            it is confirmed first (dialog at the bottom);
                            carrier rows in the selection are skipped by name. */}
                        {isPickedView &&
                          isEnabled("btn_mark_out_for_delivery") && (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={bulkAction !== null}
                              className="px-3"
                              onClick={() => setOfdDialogOpen(true)}
                            >
                              {bulkAction === "mark_out_for_delivery" && (
                                <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                              )}
                              Mark out for delivery
                            </Button>
                          )}
                        {/* Draft cards only: hand the cancel to the ERP,
                            which cancels the Karrio draft itself and cleans
                            up behind it. Irreversible, so it is confirmed
                            first (see the dialog at the bottom). */}
                        {isDraftStageView &&
                          isEnabled("btn_cancel_shipment") && (
                            <Button
                              variant="destructive"
                              size="sm"
                              disabled={bulkAction !== null}
                              className="px-3"
                              onClick={() => setCancelDialogOpen(true)}
                            >
                              {bulkAction === "cancel_shipment" && (
                                <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                              )}
                              Cancel
                            </Button>
                          )}
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={documentPrinter.isLoading}
                          className="px-3"
                          onClick={() =>
                            documentPrinter.openBatchLabels(selection, {
                              format: "pdf",
                              doc: "invoice",
                            })
                          }
                        >
                          {documentPrinter.isLoading && (
                            <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                          )}
                          Print Invoices
                        </Button>
                        {(document_templates?.edges || []).map(
                          ({ node: template }) => (
                            <Button
                              key={template.id}
                              variant="outline"
                              size="sm"
                              disabled={documentPrinter.isLoading}
                              className="px-3"
                              onClick={() =>
                                documentPrinter.openTemplate(template.id, {
                                  shipments: selection.join(","),
                                })
                              }
                            >
                              {documentPrinter.isLoading && (
                                <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                              )}
                              Print {template.name}
                            </Button>
                          ),
                        )}
                      </div>
                    </TableHead>
                  )}

                  {selection.length === 0 && (
                    <>
                      {columns.map((column) => {
                        const orderBy = ({ date: "created_at", reference: "reference", recipient: "recipient", status: "status" } as Partial<Record<ShipmentColumnId, string>>)[column];
                        const active = orderBy && filter.order_by?.replace("-", "") === orderBy;
                        return <TableHead key={column} className={`column-${column}`} aria-sort={active ? filter.order_by?.startsWith("-") ? "descending" : "ascending" : undefined}>
                          {orderBy ? <button type="button" className="flex items-center gap-1 hover:text-gray-900" onClick={() => changeSort(filter.order_by === orderBy ? `-${orderBy}` : orderBy)}>{SHIPMENT_COLUMNS.find(({ id }) => id === column)?.label}{active && (filter.order_by?.startsWith("-") ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />)}</button> : SHIPMENT_COLUMNS.find(({ id }) => id === column)?.label}
                        </TableHead>;
                      })}
                      <TableHead className="action sticky-right"></TableHead>
                    </>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleShipments.map(({ node: shipment }) => (
                  <ShipmentRow
                    key={shipment.id}
                    shipment={shipment}
                    selected={selection.includes(shipment.id)}
                    columns={columns}
                    isTodayView={isTodayView}
                    timeZone={timeZone}
                    appName={references.APP_NAME}
                    userConnections={user_connections || []}
                    systemConnections={system_connections || []}
                    actionState={bulkRows[shipment.id]}
                    onPreview={previewShipment}
                    onPrefetch={prefetchShipment}
                    onToggle={handleCheckboxChange}
                    onSelectorClick={handleSelectorClick}
                  />
                ))}
              </TableBody>
            </Table>
          </StickyTableWrapper>
          </div>

          {/* Sticky Footer */}
          <div className="sticky bottom-0 left-0 right-0 z-10 bg-white border-t border-gray-200 pb-16 md:pb-0">
            <ListPagination
              currentOffset={(filter.offset as number) || 0}
              pageSize={(filter.first as number) || pageSize}
              totalCount={shipments?.page_info?.count || 0}
              hasNextPage={shipments?.page_info?.has_next_page || false}
              onPageChange={(offset) => updateFilter({ offset })}
              pageSizeOptions={PAGE_SIZE_OPTIONS}
              onPageSizeChange={changePageSize}
              className="px-2 py-3"
            />
          </div>
        </>
      )}

      {!isFailedView && listReady && !query.isFetching && !query.isError && visibleShipments.length == 0 && (
        <div className="bg-white rounded-lg shadow-sm border my-6">
          <div className="p-6 text-center">
            <p>No shipment found.</p>
          </div>
        </div>
      )}

      </div>

      <ConfirmationDialog
        open={ofdDialogOpen}
        onOpenChange={setOfdDialogOpen}
        title="Mark out for delivery?"
        description={`De eigen-bezorgingsrijen in de selectie gaan de bus op: voor elk wordt de Shopify-fulfillment aangemaakt en de klant op de hoogte gebracht. Dit kan niet ongedaan gemaakt worden. Vervoerderszendingen in de selectie worden overgeslagen.`}
        confirmLabel="Mark out for delivery"
        cancelLabel="Terug"
        onConfirm={runMarkOutForDelivery}
        isLoading={bulkAction === "mark_out_for_delivery"}
      />

      <ConfirmationDialog
        open={cancelDialogOpen}
        onOpenChange={setCancelDialogOpen}
        title="Cancel shipment(s)?"
        description={`${selectedShipments().length} zending(en) worden geannuleerd in Karrio en in het ERP. Dit kan niet ongedaan gemaakt worden. Let op: de Sales Order zelf wordt NIET geannuleerd — alleen de zending.`}
        confirmLabel="Cancel shipment(s)"
        cancelLabel="Terug"
        onConfirm={runCancelShipments}
        isLoading={bulkAction === "cancel_shipment"}
      />

      {picklistShipments !== null && <PicklistDialog
        open={picklistShipments !== null}
        onOpenChange={(open) => !open && setPicklistShipments(null)}
        shipments={picklistShipments || []}
        onBuyShipments={buyPicklistShipments}
        onAwaitPrinted={awaitPrinted}
        onRetryPrintBatch={retryPrintBatch}
        onConfirmAll={confirmPicklistRun}
        prestage={prestageEnabled}
        autoStartPrestage={autoPrestage}
        onReleasePrintBatch={releasePrintBatch}
        onPrintBatchStatus={printBatchStatus}
        recoveredPreload={recoveredPreload}
        onOpenLabels={
          picklistPurchasedIds.length > 0
            ? () =>
                documentPrinter.openBatchLabels(picklistPurchasedIds, {
                  // Format from the FROZEN rows, not the live page: the
                  // purchase moved these rows off the Today card, so
                  // computeDocFormat's page lookup would miss and default
                  // a ZPL batch to pdf exactly when the fallback matters.
                  format: (
                    picklistRowsRef.current.find(({ id }) =>
                      picklistPurchasedIds.includes(id),
                    )?.label_type || "pdf"
                  ).toLowerCase() as FormatType,
                  doc: "label",
                })
            : null
        }
      />}

      {/* Mounted only while an outcome is pending, so the reason field is
            empty again on every run. */}
      {outcomePrompt && (
        <ReasonPromptDialog
          open={true}
          onOpenChange={(open) => !open && setOutcomePrompt(null)}
          title={`Mark as ${outcomePrompt.label}`}
          description={`De reden wordt vastgelegd in het ERP voor ${selectedShipments().length} zending(en) en bepaalt hoe de rij verder wordt afgehandeld.`}
          fieldLabel="Reason"
          placeholder="bijv. pakket beschadigd retour ontvangen"
          confirmLabel={outcomePrompt.label}
          cancelLabel="Terug"
          onConfirm={(reason) => runRecordOutcome(outcomePrompt, reason)}
          isLoading={bulkAction === "record_outcome"}
        />
      )}
    </>
  );
}
