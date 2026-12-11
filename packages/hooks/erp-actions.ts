import {
  QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ManualShipmentStatusEnum } from "@karrio/types";
import { handleFailure } from "@karrio/lib";
import { useKarrio } from "./karrio";

// Bamboi fork: warehouse actions relayed to the ERP so the dashboard is a
// full workstation (Ship Today phase 2). The Karrio server forwards these to
// the ERP's Karrio Shipment document methods with server-held credentials;
// the ERP enforces its own gates (hold/refund/status/mode) and mirrors the
// resulting erp_status back onto the shipment metadata, so the pipeline
// cards follow after a refetch.

// Written into the shipment metadata by the ERP sync. Presence of either key
// means the shipment is ERP-managed; erp_status carries the ERP lifecycle
// (Synced / Picked / Out for Delivery / ...).
export const ERP_LINK_KEYS = ["karrio_shipment", "sales_order"] as const;

export type ERPShipmentAction =
  | "mark-picked"
  | "unmark-picked"
  | "mark-out-for-delivery"
  | "mark-shipped"
  | "mark-delivered"
  | "cancel-shipment"
  | "record-delivery-outcome"
  | "confirm-address"
  | "unmark-shipped"
  | "unmark-out-for-delivery"
  | "unmark-delivered"
  | "undo-delivery-outcome";

// How a post-purchase shipment actually ended. Karrio has no "returned"
// status, so the precise truth lives in the ERP and Karrio only carries the
// status that moves the row to the right card.
export type DeliveryOutcome = "exception" | "failed" | "delivered" | "returned";

// How a post-purchase row can end, offered from Label Created onward.
// Every option writes TWICE: the ERP records the outcome WITH its reason
// (the truth the office reads back), and Karrio's own status is flipped so
// the row actually moves card. Karrio has no "returned" status, so a return
// lands on delivery_failed here and stays a return only in the ERP.
// Shared by the bulk toolbar (core Shipments module) and the per-row menu.
export type DeliveryOutcomeOption = {
  outcome: DeliveryOutcome;
  label: string;
  status: ManualShipmentStatusEnum;
  requiresReason: boolean;
};

export const DELIVERY_OUTCOME_OPTIONS: DeliveryOutcomeOption[] = [
  {
    outcome: "exception",
    label: "Exception",
    status: ManualShipmentStatusEnum.needs_attention,
    requiresReason: true,
  },
  {
    outcome: "failed",
    label: "Failed",
    status: ManualShipmentStatusEnum.delivery_failed,
    requiresReason: true,
  },
  {
    // Delivered would speak for itself, but overriding a TRACKED shipment's
    // status requires a reason (the carrier owns that status; the override
    // is audited on metadata.status_override) — so it prompts like the rest.
    outcome: "delivered",
    label: "Delivered",
    status: ManualShipmentStatusEnum.delivered,
    requiresReason: true,
  },
  {
    outcome: "returned",
    label: "Returned",
    status: ManualShipmentStatusEnum.delivery_failed,
    requiresReason: true,
  },
];

// What confirm-address hands back next to its sentence: the id of the draft
// the ERP rebuilt while confirming. The release re-syncs the order before the
// ERP answers, so the draft the button was pressed on is cancelled by then and
// the page opens this one instead. Absent from an ERP that predates the key.
export type ConfirmAddressResult = {
  message: string;
  shipment_id?: string | null;
};

export function isERPLinked(metadata: unknown): boolean {
  const values = (metadata || {}) as Record<string, unknown>;
  return ERP_LINK_KEYS.some((key) => key in values);
}

export function getERPStatus(metadata: unknown): string | null {
  const values = (metadata || {}) as Record<string, unknown>;
  const status = values["erp_status"];
  return typeof status === "string" && status.length > 0 ? status : null;
}

// The only ERP status Mark Picked is defined to act from (the ERP's own
// _assert_status on mark_picked). Everything past it — Picked, Label Created,
// In Transit — is a shipment that has already been picked or has moved beyond
// picking, and asking again can only be refused.
export const ERP_PICKABLE_STATUS = "Synced";

// Would a Mark Picked on this row stand a chance? Only a mirrored status that
// positively says the row already moved on answers no; an unmirrored shipment
// still gets the call, because "we do not know" is not "we know it is too
// late" and the ERP is the one allowed to decide.
export function canMarkPicked(metadata: unknown): boolean {
  const status = getERPStatus(metadata);
  return status === null || status === ERP_PICKABLE_STATUS;
}

// Buy & print's first step, made survivable.
//
// Picking is bookkeeping: it moves an ERP status and writes a comment, and
// tells nobody anything. Buying the label is the act with consequences, and
// it carries the real gate — the ERP re-runs the whole composite label gate
// (hold / refund / address / mode) on every purchase and fails closed. So a
// pick that cannot be recorded must never cost the operator the label.
//
// It used to. mark-picked ran first and a refusal aborted the row, which made
// buy & print un-repeatable: the second press on a row whose pick had already
// landed (a print that jammed, a stale mirrored erp_status, a batch re-run)
// was refused with "Mark Picked needs a shipment that is Synced (is: Picked /
// Label Created)" and the label was never re-opened — 20 such refusals in
// four days, all of them from this button.
//
// Now the call is skipped when the mirrored status already says it is moot,
// and a refusal is handed back instead of thrown so the caller can buy the
// label anyway and mention what did not get recorded.
export async function pickForPurchase(
  markPicked: {
    mutateAsync: (variables: { id: string }) => Promise<{ message: string }>;
  },
  shipment: { id: string; metadata?: unknown },
): Promise<{ picked: boolean; error: unknown }> {
  if (!isERPLinked(shipment.metadata) || !canMarkPicked(shipment.metadata)) {
    return { picked: false, error: null };
  }
  try {
    await markPicked.mutateAsync({ id: shipment.id });
    return { picked: true, error: null };
  } catch (error) {
    return { picked: false, error };
  }
}

// Mark shipped used to be ERP bookkeeping only, and the UX said otherwise:
// the success toast spoke of In Transit while the row stayed on the Picked
// card, because the cards follow Karrio's OWN status and nothing in the flow
// changed it — only the carrier's first scan did, hours later. So the action
// now moves both, in the same order recordDeliveryOutcome settled on: ERP
// first (that write carries the gate and the truth), then Karrio's status so
// the row is on the Shipped card before the operator looks up.
//
// The status flip is guarded twice:
// - only from a pre-transit status — a row the tracker already advanced (or
//   finished: Delivered) must never be dragged back to In Transit by a late
//   click, which the ERP tolerates as a no-op ("already in transit");
// - tracked shipments require a reason for a manual override, so the click
//   supplies one; the server stamps who/when onto metadata.status_override.
export const MARK_SHIPPED_STATUS_REASON =
  "Mark shipped: handed to the carrier before the first tracker scan";

// "created" is what the REST list returns post-purchase, "purchased" what the
// GraphQL enum calls the same state; rows arrive here from both.
const PRE_TRANSIT_STATUSES = ["created", "purchased"];

export async function markShippedAndMove(
  markShipped: {
    mutateAsync: (variables: { id: string }) => Promise<{ message: string }>;
  },
  changeStatus: {
    mutateAsync: (variables: {
      id: string;
      status: ManualShipmentStatusEnum;
      reason?: string;
    }) => Promise<unknown>;
  },
  shipment: { id: string; status?: string },
): Promise<{ message: string; moved: boolean }> {
  const { message } = await markShipped.mutateAsync({ id: shipment.id });
  if (!PRE_TRANSIT_STATUSES.includes(shipment.status || "")) {
    // The tracker already moved the row off the Picked card — the ERP write
    // (or its "already in transit" no-op) was all there was left to do.
    return { message, moved: true };
  }
  try {
    await changeStatus.mutateAsync({
      id: shipment.id,
      status: ManualShipmentStatusEnum.in_transit,
      reason: MARK_SHIPPED_STATUS_REASON,
    });
    return { message, moved: true };
  } catch {
    // Same contract as recordDeliveryOutcome: the ERP has the hand-over on
    // record, so a status-change refusal downgrades the toast, never the
    // action — the row simply moves when the carrier scans.
    return { message, moved: false };
  }
}

// The ERP mirrors its new erp_status back onto the Karrio shipment via a
// background job, so a refetch fired straight from onSuccess races that
// mirror: it usually still sees the OLD status and the row stays on the
// wrong card until something else refreshes. Long enough for the ERP's RQ
// job to land, short enough that the row moves while the operator is still
// looking at the list.
export const ERP_MIRROR_GRACE_MS = 4000;

// Twice on purpose: immediately (cheap, and correct for everything the
// action changed server-side in Karrio itself) and once more after the
// mirror grace period, so the refetch that decides which card the row
// sits on sees the ERP-mirrored erp_status. No optimistic update — the
// ERP is the source of truth for its own status.
//
// ["shipments"] is a prefix: it matches the list, every detail entry and
// the badges. Per-row actions call this from their onSuccess; the bulk
// runners on the shipments board run their mutations silent (see the
// options below) and call it ONCE when the whole batch is done — fifty rows
// used to mean a hundred restarts of the heaviest query on the page.
export function invalidateShipmentsAroundMirror(
  queryClient: QueryClient,
  id?: string,
) {
  const invalidateCache = () => {
    queryClient.invalidateQueries(["shipments"]);
    if (id) queryClient.invalidateQueries(["shipments", id]);
  };
  invalidateCache();
  setTimeout(invalidateCache, ERP_MIRROR_GRACE_MS);
}

// Runs `fn` over `items` with at most `limit` in flight. Items that share a
// key (the same Sales Order, say) never overlap: the ERP locks per document
// and two colli of one order written at once would trip its row lock. `fn`
// must handle its own failures — a rejection here would stop the pump.
export async function runBounded<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
  keyOf?: (item: T) => string | null | undefined,
): Promise<void> {
  const queue = [...items];
  const active = new Set<string>();
  let running = 0;
  await new Promise<void>((resolve) => {
    const pump = () => {
      if (queue.length === 0 && running === 0) return resolve();
      while (running < Math.max(1, limit)) {
        const index = queue.findIndex((item) => {
          const key = keyOf?.(item);
          return !key || !active.has(key);
        });
        if (index === -1) return;
        const [item] = queue.splice(index, 1);
        const key = keyOf?.(item);
        if (key) active.add(key);
        running += 1;
        fn(item)
          .catch(() => undefined)
          .finally(() => {
            running -= 1;
            if (key) active.delete(key);
            pump();
          });
      }
    };
    pump();
  });
}

export function useShipmentERPActions(
  id?: string,
  // silent: no cache invalidation from the mutations themselves — the
  // caller runs a batch and refreshes once at the end (see
  // invalidateShipmentsAroundMirror).
  options: { silent?: boolean } = {},
) {
  const queryClient = useQueryClient();
  const karrio = useKarrio();
  const invalidateAroundMirror = () => {
    if (options.silent) return;
    invalidateShipmentsAroundMirror(queryClient, id);
  };

  // Most actions are a bare POST; an action that needs arguments (the
  // delivery outcome carries its recorded reason) declares them as its
  // payload type and they are sent as the JSON body. An empty payload still
  // posts no body, so the existing actions are unchanged on the wire.
  const runAction = <
    Payload extends object = {},
    Result extends { message: string } = { message: string },
  >(
    action: ERPShipmentAction,
  ) =>
    useMutation(
      ({ id, ...payload }: { id: string } & Payload) =>
        handleFailure(
          karrio.axios
            .post<Result>(
              `/v1/shipments/${id}/erp/${action}`,
              Object.keys(payload).length > 0 ? payload : undefined,
            )
            .then(({ data }) => data),
        ),
      { onSuccess: invalidateAroundMirror },
    );

  const markPicked = runAction("mark-picked");
  const unmarkPicked = runAction("unmark-picked");
  const markOutForDelivery = runAction("mark-out-for-delivery");
  // Moves the ERP row to "In Transit" once the carrier has the parcel.
  // Carrier path only, and the ERP requires status "Label Created" — a
  // purchased label, not a draft. Callers go through markShippedAndMove so
  // the Karrio status (and with it the dashboard card) follows immediately.
  const markShipped = runAction("mark-shipped");
  // Own-delivery only: the parcel was handed to the customer. The ERP is
  // strict (self_delivery + status "Out for Delivery") and this is the moment
  // the delivered write-back fires and Shopify mails the customer — which is
  // why the menu puts a confirmation dialog in front, not a reason prompt:
  // there is no carrier owning the status, so nothing is being overridden.
  const markDelivered = runAction("mark-delivered");
  // Deliberately NOT Karrio's own cancel: the ERP cancels the Karrio draft
  // itself, clears the address-review flag and reports back whether the Monta
  // order still has to be removed by hand — that note is the response
  // `message`, so callers should show it rather than a generic sentence.
  const cancelShipment = runAction("cancel-shipment");
  // Records how the delivery ended, with the operator's reason. The ERP is
  // where the reason is kept; the Karrio status is flipped separately by the
  // caller, and only after this write succeeded.
  const recordDeliveryOutcome = runAction<{
    outcome: DeliveryOutcome;
    note: string;
  }>("record-delivery-outcome");
  // The undo family only rewinds the ERP row — anything already sent stays
  // sent. The ERP spells out in its response message exactly what did NOT
  // get undone, so callers should surface that message, not a generic line.
  //
  // Mark-shipped was pure bookkeeping, so undoing it is too: In Transit →
  // Label Created, nothing customer-facing ever happened.
  const unmarkShipped = runAction("unmark-shipped");
  // Own-delivery only. Mark OFD created the Shopify fulfilment and mailed
  // the customer; this undo does NOT retract either — it only rewinds the
  // ERP status so the van run can be replanned.
  const unmarkOutForDelivery = runAction("unmark-out-for-delivery");
  // Own-delivery only. The delivered write-back and any customer mail stay
  // as they are; only the ERP's Delivered status is rewound.
  const unmarkDelivered = runAction("unmark-delivered");
  // Carrier path: erases the recorded outcome (and its reason) so a wrongly
  // filed delivery/failure/return can be re-recorded. The Karrio status is
  // NOT touched here — the caller moves the row back separately if needed.
  const undoDeliveryOutcome = runAction("undo-delivery-outcome");
  // Overrules Google's hint through the ERP's own Confirm-as-correct door:
  // the server re-validates live and only a Suspect verdict passes; the
  // release is Address-wide and audited with the mandatory reason.
  const confirmAddress = runAction<{ reason: string }, ConfirmAddressResult>(
    "confirm-address",
  );

  return {
    markPicked,
    unmarkPicked,
    markOutForDelivery,
    markShipped,
    markDelivered,
    cancelShipment,
    recordDeliveryOutcome,
    unmarkShipped,
    unmarkOutForDelivery,
    unmarkDelivered,
    undoDeliveryOutcome,
    confirmAddress,
  };
}

// Pick & Print's print batches (flag btn_print_batch). Each purchase used to
// make the ERP auto-print its one label straight away — ~6 s a label, serial,
// carriers interleaved. A batch asks the ERP to HOLD one popup row's labels
// while the row is bought, then print them as ONE merged PrintNode job, in
// the order the batch was opened with, once the row is released. The Karrio
// server relays all three calls (server-held credentials, like every ERP
// action above); the ERP owns the batch and answers `enabled: false` with no
// batch while its flag is off.
//
// No cache invalidation: a batch changes nothing Karrio shows. The printed_at
// mirror it eventually causes is what the popup polls for anyway.
export type PrintBatchOpened = {
  enabled: boolean;
  // null → no batch: every label prints one by one on its webhook, as before.
  batch: string | null;
  // Held for the merged print…
  held: string[];
  // …and not held (not ERP-linked, already printed): these print one by one.
  unknown: string[];
  // True only when the ERP really opened a pre-staged batch (it needs its
  // btn_prestage_labels flag too). Absent from an ERP that predates it —
  // which the popup treats exactly like false.
  prestaged?: boolean;
};

export type PrintBatchStatus = { batch: string; status: string };

// One batch as print_batch_status describes it (read-only, any flag state).
export type PrintBatchDetail = {
  batch: string;
  // Open | Queued | Printing | Printed | Partially Printed | Failed, or
  // Unknown for a name the ERP does not know.
  status: string;
  prestaged?: boolean;
  row_label?: string | null;
  opened_at?: string | null;
  released_at?: string | null;
  finished_at?: string | null;
  // When the ERP's safety net releases a still-open batch by itself.
  auto_release_at?: string | null;
  // Shipments in the batch, and how many already have their label.
  total?: number;
  attached?: number;
  items?: Array<{
    karrio_shipment_id: string;
    state: string;
    label_attached: boolean;
    // The item's note in the ERP's own words: for a Skipped one why it did
    // not print and what is left to do ("" when none). Absent from an ERP
    // that predates it.
    note?: string;
    // A Skipped one whose label came out anyway or still will (printed
    // before, or held by another unfinished batch). Absent from an ERP
    // that predates it.
    printed_elsewhere?: boolean;
    // The batch already sent its label to PrintNode (printer not necessarily
    // done). Absent from an ERP that predates it.
    sent_to_printer?: boolean;
  }>;
  error?: string | null;
};

export type PrintBatchOpenRequest = {
  // In print order: the ERP merges the labels in this order.
  shipment_ids: string[];
  // Pre-staged ("Labels klaarzetten"): the ERP holds the labels until the
  // row's own Print releases the batch, under this row name.
  prestaged?: boolean;
  row_label?: string | null;
};

// The open's request body. Without pre-staging it is exactly the body the
// dashboard always sent — an ERP that predates the option, and the normal
// Print path, see nothing new.
export const printBatchOpenBody = ({
  shipment_ids,
  prestaged,
  row_label,
}: PrintBatchOpenRequest) =>
  prestaged === true
    ? { shipment_ids, prestaged: true, row_label: row_label ?? null }
    : { shipment_ids };

// The release's request: failed_ids — every shipment the ERP must stop
// waiting for, as always — and, for a pre-staged row only,
// not_attempted_ids: those of them no purchase was ever tried for (a Stop, a
// popup that went away). They stay in failed_ids too, so an ERP that does
// not know the key releases exactly as before.
export type PrintBatchReleaseRequest = {
  failed_ids: string[];
  not_attempted_ids?: string[];
};

// Without not_attempted_ids the body is exactly the one the dashboard always
// sent: a plain Print's release sees nothing new.
export const printBatchReleaseBody = ({
  failed_ids,
  not_attempted_ids,
}: PrintBatchReleaseRequest) =>
  not_attempted_ids === undefined
    ? { failed_ids }
    : { failed_ids, not_attempted_ids };

// Read-only: the other orders "Address is correct" would release, so the
// dialog can name them before the press. One ERP query, no Google call;
// fetched fresh each time the dialog opens.
export type ConfirmationScope = {
  also_releases?: { sales_order: string; order_number?: string | null }[];
};

export function useConfirmationScope(id?: string, enabled = false) {
  const karrio = useKarrio();
  return useQuery<ConfirmationScope>({
    queryKey: ["erp-confirmation-scope", id],
    queryFn: () =>
      karrio.axios
        .post<ConfirmationScope>(
          `/v1/shipments/${id}/erp/get-confirmation-scope`,
        )
        .then(({ data }) => data),
    enabled: enabled && !!id,
    staleTime: 0,
    cacheTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

export function useERPPrintBatches() {
  const karrio = useKarrio();

  const openPrintBatch = useMutation((request: PrintBatchOpenRequest) =>
    handleFailure(
      karrio.axios
        .post<PrintBatchOpened>(
          "/v1/erp/print-batches",
          printBatchOpenBody(request),
        )
        .then(({ data }) => data),
    ),
  );
  // failed_ids: the purchases that failed, so the ERP stops waiting for
  // their labels. Idempotent, so callers may simply send it again. Release
  // even when every purchase failed: that is what closes the batch in the ERP.
  const releasePrintBatch = useMutation(
    ({ batch, ...request }: { batch: string } & PrintBatchReleaseRequest) =>
      handleFailure(
        karrio.axios
          .post<PrintBatchStatus>(
            `/v1/erp/print-batches/${encodeURIComponent(batch)}/release`,
            printBatchReleaseBody(request),
          )
          .then(({ data }) => data),
      ),
  );
  // Print again. The ERP refuses (409, its own sentence) when there is
  // nothing to retry or the previous PrintNode job is not dead yet.
  const retryPrintBatch = useMutation(({ batch }: { batch: string }) =>
    handleFailure(
      karrio.axios
        .post<PrintBatchStatus>(
          `/v1/erp/print-batches/${encodeURIComponent(batch)}/retry`,
        )
        .then(({ data }) => data),
    ),
  );

  // Where batches stand: named ones (the popup's rows, polled while labels
  // are still arriving), or — batches null — the recent pre-staged ones, so
  // the popup finds the rows it pre-staged before a reload. Read-only.
  const printBatchStatus = useMutation(
    ({ batches }: { batches: string[] | null }) =>
      handleFailure(
        karrio.axios
          .post<{ batches?: PrintBatchDetail[] }>(
            "/v1/erp/print-batches/status",
            { batches },
          )
          // Never trust the shape blindly: no list reads as no batches.
          .then(({ data }) => ({
            batches: Array.isArray(data?.batches) ? data.batches : [],
          })),
      ),
  );

  return { openPrintBatch, releasePrintBatch, retryPrintBatch, printBatchStatus };
}
