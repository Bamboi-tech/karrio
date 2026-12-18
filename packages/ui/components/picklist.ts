// The Pick & Print popup's pure core: grouping a frozen shipment selection
// into the pick list the warehouse walks. No React in here — this module is
// unit-tested on its own (see packages/ui/tests/picklist.test.ts).
//
// Buying is grouped the way boxes are packed, because that is what puts the
// right label on the right box. The Monta flow seeds one parcel per product
// unit, so within one SKU every box is identical and any label of the batch
// fits any box of the stack. That invariant is CHECKED per shipment, not
// assumed: a direct-carrier order packs all units into one parcel
// (parcels ≠ units), so its one label covers a box with different contents —
// its labels get a row of their own, never pooled into a stack. Picking is
// another matter: every unit, mixed orders included, is counted in the pick
// columns of its SKU row.

const SELF_DELIVERY = "self_delivery";
export const OWN_DELIVERY_METHOD = "Own delivery";
// A Monta-flow row without a mirrored checkout choice (older drafts miss the
// shipping_method key until their next metadata mirror) still needs a column
// to land in — the honest name is the broker, not a guessed carrier.
const FALLBACK_METHOD = "Monta";

export interface PicklistShipmentLike {
  id: string;
  metadata?: unknown;
  parcels?: Array<{
    items?: Array<{
      sku?: string | null;
      title?: string | null;
      quantity?: number | null;
    }> | null;
  }> | null;
}

export interface ShipmentSummary {
  id: string;
  orderLabel: string;
  method: string;
  own: boolean;
  units: number;
  // One label per PARCEL — which equals units only on the per-unit Monta
  // flow. A direct-carrier order is one parcel however many units it holds.
  labels: number;
}

export interface SkuGroup {
  sku: string;
  title: string;
  // The pick list: units of this SKU to take off the shelf, per method
  // column and in all — the stack's own units PLUS this SKU's units in the
  // orders that mix SKUs (or pack several units in one parcel), so the
  // picker reads one complete count per SKU. Units, never labels or boxes:
  // label and box counts come from shipments/buyable (labelCount), which
  // hold the stack's own shipments only — a mixed order's labels stay on
  // its own row.
  pickUnits: number;
  pickPerMethod: Record<string, number>;
  // The stack: single-SKU orders whose every unit is its own parcel. Empty
  // for a SKU that only occurs in mixed orders — a pick-only row.
  shipments: ShipmentSummary[];
  // What Print buys: carrier shipments only — own delivery never buys a
  // label, its boxes go on the van and the row is pick-only.
  buyable: ShipmentSummary[];
}

export interface MixedOrder extends ShipmentSummary {
  lines: Array<{ sku: string; qty: number }>;
}

export interface Picklist {
  groups: SkuGroup[];
  mixed: MixedOrder[];
  methods: string[];
  // Fail-visible: rows without order lines cannot be aggregated, and a pick
  // list that silently omits them would read as "nothing to pick" for
  // exactly the orders that need attention.
  shipmentsWithoutItems: number;
}

export interface BuyResult {
  purchased: string[];
  failures: string[];
  failedIds: string[];
  // The ERP print batch the row's labels were held in (see rowPrintOrder),
  // or null/absent when they printed one by one on their purchase webhook —
  // the btn_print_batch flag is off, or opening the batch failed.
  printBatch?: string | null;
  // Pre-staging only (BuyOptions.prestage): true when the ERP holds the
  // row's labels in a pre-staged batch the page did NOT release — the row's
  // own Print does that later. Anything else was released (or printed one
  // by one) the moment the purchases were done, exactly as Print does.
  prestaged?: boolean;
  // Pre-staging only: the ERP's print batches were on when the row's batch
  // was asked for (its answer's `enabled`). Without a batch that means the
  // ERP holds none of the row's shipments — they print on their purchase —
  // not that pre-staging is unavailable (see prestageUnavailable).
  printBatchEnabled?: boolean;
  // Pre-staging only: the shipments a Stop left unbought.
  notAttempted?: string[];
}

// What the page reports back while it runs one row's purchase: with ERP
// print batches on, the row's picks are recorded upfront (picking) before
// the sequential purchases start (buying). Without them it never calls.
export type BuyPhase = "picking" | "buying";

// Where a pre-staged row's purchases stand: reported after its batch opened
// and after every purchase, so a Stop — or a run that breaks off — never
// loses track of the batch (see interruptedRow).
export interface PurchaseProgress {
  batch: string | null;
  bought: string[];
  failedIds: string[];
}

// A row bought into a pre-staged ERP batch and not printed yet: the ERP holds
// its labels until the row's Print releases the batch (or its own safety net
// does, hours later). failedIds are purchases that failed, notAttempted the
// ones a Stop never reached — both are what Retry buys into the same batch.
export interface PrestagedRow {
  batch: string;
  bought: string[];
  failedIds: string[];
  notAttempted: string[];
}

// Pre-staging asks the page for a little more than a plain Print.
export interface PrestageRequest {
  // The row's name in the ERP batch: what the popup shows for it after a
  // reload ("previously pre-staged").
  rowLabel: string;
  // Retry before Print: buy into this open pre-staged batch instead of
  // picking and opening a new one.
  batch?: string | null;
  // Asked before every purchase. A Stop ends the row after the purchase in
  // flight; what is left comes back as notAttempted.
  shouldStop: () => boolean;
  onProgress: (progress: PurchaseProgress) => void;
}

export interface BuyOptions {
  // The row's ids in the order its labels should come out of the printer
  // (rowPrintOrder) — used by the page only when it prints the row as one
  // ERP print batch; the one-by-one path keeps the row's own order.
  printOrder: string[];
  onPhase: (phase: BuyPhase) => void;
  // Absent: the row prints as soon as it is bought, as always.
  prestage?: PrestageRequest;
}

export interface PrintConfirmation {
  printed: string[];
  unconfirmed: string[];
  // Only when the wait was given fetchSkipped (see awaitPrintConfirmation):
  // the labels the ERP's print batch skipped, no longer waited for.
  skipped?: string[];
}

const metadataOf = (shipment: PicklistShipmentLike): Record<string, unknown> =>
  (shipment.metadata || {}) as Record<string, unknown>;

const shipmentMethod = (shipment: PicklistShipmentLike): string => {
  const values = metadataOf(shipment);
  if (values["fulfilment_mode"] === SELF_DELIVERY) return OWN_DELIVERY_METHOD;
  const method = (values["shipping_method"] as string | undefined)?.trim();
  return method || FALLBACK_METHOD;
};

// The name the warehouse works with (same doctrine as the shipments table):
// the Shopify order number, falling back to the Karrio id.
const orderLabelOf = (shipment: PicklistShipmentLike): string =>
  (metadataOf(shipment)["shopify_order_number"] as string | undefined) ||
  shipment.id;

export const labelCount = (shipments: ShipmentSummary[]): number =>
  shipments.reduce((total, shipment) => total + shipment.labels, 0);

// The waiting row's "12/29": labels (boxes), not orders, and over what was
// bought — a failed purchase prints nothing, so the count never waits for it.
export const progressLabels = (
  targets: ShipmentSummary[],
  purchased: string[],
  printed: string[],
): { labels: number; confirmedLabels: number } => {
  const bought = targets.filter((target) => purchased.includes(target.id));
  return {
    labels: labelCount(bought),
    confirmedLabels: labelCount(
      bought.filter((shipment) => printed.includes(shipment.id)),
    ),
  };
};

const emptyGroup = (sku: string, title: string): SkuGroup => ({
  sku,
  title,
  pickUnits: 0,
  pickPerMethod: {},
  shipments: [],
  buyable: [],
});

// Adds units to a SKU row's pick columns only: its stack (shipments,
// buyable) and with it every label count stay as they are.
const withPick = (
  group: SkuGroup,
  method: string,
  qty: number,
  title: string,
): SkuGroup => ({
  ...group,
  title: group.title || title,
  pickUnits: group.pickUnits + qty,
  pickPerMethod: {
    ...group.pickPerMethod,
    [method]: (group.pickPerMethod[method] || 0) + qty,
  },
});

// An order whose address was resolved late (the ERP stamps
// address_resolved_at on its new draft) is grouped like any other: it joins
// the stack of its SKU, or gets a label row of its own when it is mixed.
//
// Every unit is counted in the pick columns of its SKU row, mixed orders
// included: for picking it does not matter how an order is boxed. A SKU that
// only occurs in mixed orders still gets a row — pick-only, nothing to buy.
export function buildPicklist(shipments: PicklistShipmentLike[]): Picklist {
  const groups = new Map<string, SkuGroup>();
  const mixed: MixedOrder[] = [];
  const methods = new Set<string>();
  let shipmentsWithoutItems = 0;

  for (const shipment of shipments) {
    const perSku = new Map<string, { qty: number; title: string }>();
    for (const item of (shipment.parcels || []).flatMap((p) => p.items || [])) {
      const sku = (item.sku || "").trim();
      const quantity = item.quantity || 0;
      if (!sku || quantity <= 0) continue;
      const line = perSku.get(sku) || { qty: 0, title: item.title || "" };
      perSku.set(sku, {
        qty: line.qty + quantity,
        title: line.title || item.title || "",
      });
    }

    if (perSku.size === 0) {
      shipmentsWithoutItems += 1;
      continue;
    }

    const method = shipmentMethod(shipment);
    const own = method === OWN_DELIVERY_METHOD;
    methods.add(method);
    const lines = Array.from(perSku, ([sku, { qty }]) => ({ sku, qty }));
    const units = lines.reduce((total, line) => total + line.qty, 0);
    const summary: ShipmentSummary = {
      id: shipment.id,
      orderLabel: orderLabelOf(shipment),
      method,
      own,
      units,
      labels: (shipment.parcels || []).length || 1,
    };

    // A stack row promises "any label of this batch fits any box of this
    // stack". That holds only for a single-SKU order whose every unit is its
    // own parcel (Monta seeds one parcel per unit). A single-SKU order boxed
    // as one parcel for several units (the direct-carrier layout) breaks the
    // promise — its label states that box's weight and contents — so, like
    // the genuinely mixed orders, its units are picked with the SKU rows but
    // its labels print from its own per-order line.
    if (perSku.size > 1 || summary.labels !== units) {
      perSku.forEach(({ qty, title }, sku) =>
        groups.set(
          sku,
          withPick(
            groups.get(sku) || emptyGroup(sku, title),
            method,
            qty,
            title,
          ),
        ),
      );
      mixed.push({ ...summary, lines });
      continue;
    }

    const [sku, { qty, title }] = Array.from(perSku)[0];
    const group = withPick(
      groups.get(sku) || emptyGroup(sku, title),
      method,
      qty,
      title,
    );
    groups.set(sku, {
      ...group,
      shipments: [...group.shipments, summary],
      buyable: own ? group.buyable : [...group.buyable, summary],
    });
  }

  return {
    groups: Array.from(groups.values()).sort((a, b) =>
      a.sku.localeCompare(b.sku),
    ),
    mixed: mixed.sort((a, b) => a.orderLabel.localeCompare(b.orderLabel)),
    methods: Array.from(methods).sort(compareMethods),
    shipmentsWithoutItems,
  };
}

// One popup row as the dialog walks it, top to bottom.
export interface PicklistRow {
  key: string;
  // The row's name in an ERP print batch: the stack's SKU or the order
  // number — what the warehouse calls the row.
  label: string;
  // What Print buys: carrier shipments only (own delivery is pick-only, and
  // so is a SKU row without a stack of its own: empty).
  targets: ShipmentSummary[];
  // Boxes to pack for the row: every parcel of its own shipments, own
  // delivery included — a SKU row never counts mixed orders' boxes.
  boxes: number;
}

// Frappe's Data field that keeps the row's name on the ERP batch.
const ROW_LABEL_MAX_LENGTH = 140;

export const stackKey = (sku: string): string => `sku:${sku}`;
export const orderKey = (id: string): string => `order:${id}`;

// The popup's rows in display order: SKU rows, then mixed orders. A
// "pre-stage labels" run walks them in exactly this order, skipping rows
// with nothing to buy (prestageQueue) — a pick-only SKU row among them.
export function picklistRows({ groups, mixed }: Picklist): PicklistRow[] {
  return [
    ...groups.map((group) => ({
      key: stackKey(group.sku),
      label: group.sku.slice(0, ROW_LABEL_MAX_LENGTH),
      targets: group.buyable,
      boxes: labelCount(group.shipments),
    })),
    ...mixed.map((order) => ({
      key: orderKey(order.id),
      label: order.orderLabel.slice(0, ROW_LABEL_MAX_LENGTH),
      targets: order.own ? [] : [order],
      boxes: order.labels,
    })),
  ];
}

// The popup's column order, shared with rowPrintOrder so a merged print comes
// out in the order the picker reads the columns. Own delivery closes the
// walk: the van is loaded after the parcels.
function compareMethods(a: string, b: string): number {
  return a === OWN_DELIVERY_METHOD
    ? 1
    : b === OWN_DELIVERY_METHOD
      ? -1
      : a.localeCompare(b);
}

// The order one row's labels come out of the printer when they are printed as
// ONE merged job (the ERP print batch). Printed one by one, labels of a mixed
// row came out interleaved — DHL, PostNL, DHL, GLS — and the picker sorted the
// sheets by carrier by hand before sticking them. Grouped by method (the
// popup's column order), then by order number, numeric-aware so #999 comes
// before #1000. Stable: ties keep the row's own order. Purchases run in this
// order too, and the ERP merges in the order the batch was opened with.
export const rowPrintOrder = (targets: ShipmentSummary[]): ShipmentSummary[] =>
  [...targets].sort(
    (a, b) =>
      compareMethods(a.method, b.method) ||
      a.orderLabel.localeCompare(b.orderLabel, undefined, { numeric: true }),
  );

// Why a row ended red, or null when it is green: every purchase landed and
// the printer confirmed every bought label. retryIds are the shipments that
// still need a label (the purchase Retry); unconfirmedIds were bought but the
// printer never confirmed them — the ones Print again waits for, which it can
// only ask for when the row was printed as an ERP print batch.
export interface PrintFailure {
  reason: string;
  retryIds: string[];
  retryLabels: number;
  printBatch: string | null;
  unconfirmedIds: string[];
}

export const PRINTER_UNCONFIRMED_REASON =
  "Printer did not confirm — check PrintNode, or use Open label PDFs";

export function printFailure(
  targets: ShipmentSummary[],
  failedIds: string[],
  unconfirmed: string[],
  printBatch?: string | null,
): PrintFailure | null {
  if (failedIds.length + unconfirmed.length === 0) return null;
  const retrySummaries = targets.filter((t) => failedIds.includes(t.id));
  return {
    // The printer's silence wins the headline: a failed purchase is plain to
    // see (its Retry button), a label that never came out is not.
    reason:
      unconfirmed.length > 0
        ? PRINTER_UNCONFIRMED_REASON
        : `${failedIds.length} purchase(s) failed`,
    retryIds: retrySummaries.map((t) => t.id),
    retryLabels: labelCount(retrySummaries),
    printBatch: printBatch ?? null,
    unconfirmedIds: unconfirmed,
  };
}

// The row's verdict once the printer has had its say. A purchase counted as
// failed whose label came out all the same (watched as alsoIds, see
// awaitPrintConfirmation) went through after all: it is no failure, and no
// Retry is offered for paper that is already in the warehouse — a second
// purchase there is how a shipment ends up with two labels.
export const printVerdict = (
  targets: ShipmentSummary[],
  failedIds: string[],
  confirmation: PrintConfirmation,
  printBatch?: string | null,
): PrintFailure | null =>
  printFailure(
    targets,
    failedIds.filter((id) => !confirmation.printed.includes(id)),
    confirmation.unconfirmed,
    printBatch,
  );

// Print again re-sends the row's merged job from the ERP; a row whose labels
// printed one by one has no job to re-send (Open label PDFs covers it).
export const canPrintAgain = (failure: {
  printBatch?: string | null;
  unconfirmedIds?: string[];
}): boolean =>
  Boolean(failure.printBatch) && (failure.unconfirmedIds || []).length > 0;

// Runs `fn`, and on a rejection up to `retries` more times, `delayMs` apart;
// the last rejection is what the caller sees. For calls that are idempotent
// on the other end (releasing a print batch) — nothing else belongs here.
export async function retrying<T>(
  fn: () => Promise<T>,
  {
    retries,
    delayMs,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }: {
    retries: number;
    delayMs: number;
    sleep?: (ms: number) => Promise<unknown>;
  },
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= retries) throw error;
      await sleep(delayMs);
    }
  }
}

// The popup's green tick: poll until the ERP has mirrored printed_at on every
// bought shipment, or give up. The ERP confirms ONE label at a time (purchase
// webhook → auto-print → PrintNode "done" → stamp → mirror, ~6 s a label)
// while a purchase takes ~3 s, so on a big stack the confirmations trail the
// last purchase by well over a minute — 23-09: one 28-box stack, the last
// four confirmed 98–108 s after their purchase and a fixed 90 s window
// turned a fully printed row red. The window therefore slides: it is the
// longest the printer may stay SILENT, restarted by every new confirmation,
// not a budget for the whole row. A dead printer or PrintNode still turns
// the row red one idle window after its last sign of life.
//
// The popup cannot be closed while a row waits for the printer, so a hard
// ceiling (maxWaitMs, counted from the start) bounds that lock even when
// confirmations keep trickling in just inside the idle window.
//
// onProgress feeds the row's "Waiting for printer… 12/29": a big stack waits
// for minutes, and a bare spinner reads like a hung printer.
//
// alsoIds (a pre-staged row's Print): shipments released as failed that may
// print all the same — a purchase that timed out in the browser but went
// through at Karrio, whose label the ERP holds and prints in the same job.
// They are watched and reported in `printed` when they come out, and never
// `unconfirmed`. Once every one of `ids` is confirmed the wait goes on for
// at most graceMs (their mirror may trail the job's by a few seconds), never
// for the idle window. With no `ids` at all — every purchase of the row
// failed here — nothing tells how far the job is, so they get the normal
// idle window (and hard stop), ending as soon as all of them printed: a
// one-order row whose purchase went through after all must not turn red
// with a Retry while its paper is on its way.
//
// fetchSkipped (a row printed as an ERP print batch): the subset of `wanted`
// — always some of `ids`, the bought labels — whose label the ERP says will
// not come out at all (skipWatcher): an order refunded or cancelled since its
// label was bought (30-11). They are not waited for: they come back in
// `skipped`, never in `unconfirmed`, and the row does not blame a silent
// printer for them. `alsoIds` are never asked about: one released as failed
// may print on its own after all, and must count as printed when it does.
// The job decides what it skips before it prints anything, so the batch is
// asked at the first confirmation, then at most every skipCheckMs, and once
// more right before a verdict would call labels unconfirmed — never after.
// A failed ask is asked again later. Without it the answer is exactly the
// one it always was.
export const SKIP_CHECK_MS = 15_000;

export async function awaitPrintConfirmation({
  ids,
  alsoIds = [],
  graceMs = 0,
  fetchPrinted,
  fetchSkipped,
  skipCheckMs = SKIP_CHECK_MS,
  idleTimeoutMs,
  maxWaitMs,
  pollMs,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onProgress,
  signal,
}: {
  ids: string[];
  alsoIds?: string[];
  graceMs?: number;
  // The subset of `wanted` whose printed_at is mirrored. May throw: a
  // transient read failure keeps the poll going — the verdict is the
  // printer's, not the network's.
  fetchPrinted: (wanted: string[]) => Promise<string[]>;
  fetchSkipped?: (wanted: string[]) => Promise<string[]>;
  skipCheckMs?: number;
  idleTimeoutMs: number;
  maxWaitMs: number;
  pollMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  // Every id confirmed so far, called only after a tick that confirmed new
  // ones — never on a silent tick, never after the verdict.
  onProgress?: (printed: string[]) => void;
  // Aborted when the popup unmounts: stop polling for a row nobody sees.
  // The rest then comes back as unconfirmed — not a verdict; only the
  // unmounted popup reads it.
  signal?: AbortSignal;
}): Promise<PrintConfirmation> {
  const pending = new Set(ids);
  const extra = new Set(alsoIds.filter((id) => !pending.has(id)));
  const printed: string[] = [];
  const skipped: string[] = [];
  const hardStop = now() + maxWaitMs;
  let deadline = now() + idleTimeoutMs;
  // Set when the last of `ids` is confirmed: how long `extra` still gets.
  let graceEnd: number | null = null;
  const started = now();
  let lastSkipCheck: number | null = null;
  const watched = () => [...Array.from(pending), ...Array.from(extra)];
  const checkSkipped = async () => {
    if (!fetchSkipped || pending.size === 0) return;
    lastSkipCheck = now();
    try {
      const gone = (await fetchSkipped(Array.from(pending))).filter((id) =>
        pending.has(id),
      );
      gone.forEach((id) => pending.delete(id));
      skipped.push(...gone);
    } catch {
      // Asked again on the next occasion.
    }
  };
  while ((pending.size > 0 || extra.size > 0) && !signal?.aborted) {
    let confirmedNew = false;
    try {
      const confirmed = await fetchPrinted(watched());
      const fresh = confirmed.filter((id) => pending.has(id) || extra.has(id));
      if (fresh.length > 0) {
        fresh.forEach((id) => {
          pending.delete(id);
          extra.delete(id);
        });
        printed.push(...fresh);
        confirmedNew = true;
        // Any label coming out is a sign of life from the printer.
        deadline = now() + idleTimeoutMs;
        // Inside the try on purpose: a listener that throws is swallowed
        // like a failed read — the display must never break the verdict.
        onProgress?.([...printed]);
      }
    } catch {
      // Keep polling until the (idle) deadline.
    }
    const sinceSkipCheck = now() - (lastSkipCheck ?? started);
    const askNow =
      (confirmedNew && lastSkipCheck === null) || sinceSkipCheck >= skipCheckMs;
    if (askNow) await checkSkipped();
    const time = now();
    if (ids.length > 0 && pending.size === 0 && graceEnd === null) {
      graceEnd = time + graceMs;
    }
    if (pending.size === 0 && extra.size === 0) break;
    const verdict =
      time >= hardStop ||
      (graceEnd !== null ? time >= graceEnd : time >= deadline);
    if (verdict) {
      // One last look before labels are called unconfirmed.
      if (pending.size > 0 && !askNow && !signal?.aborted) {
        await checkSkipped();
      }
      break;
    }
    await sleep(pollMs);
  }
  const unconfirmed = Array.from(pending);
  return fetchSkipped
    ? { printed, unconfirmed, skipped }
    : { printed, unconfirmed };
}

// --------------------------------------------------------------------------
// Pre-staged rows ("Labels klaarzetten", flag btn_prestage_labels)
//
// A run buys the popup's rows one after the other into pre-staged ERP print
// batches and prints nothing: the ERP holds every label until that row's
// Print releases its batch, so the paper comes out in ~10 s next to the
// stack it belongs to. The ERP's batch is the source of truth; the row states
// below are the popup's own view of it, and a reload finds the batches again
// through the ERP (print_batch_status in list mode).
// --------------------------------------------------------------------------

// Grey (idle) → [queued →] [picking →] buying → ready (pre-staged, held in
// the ERP) → waiting for the printer → green (PrintNode confirmed) or red
// (purchase failed / printer never confirmed). Red keeps a Retry over exactly
// the shipments that still need a label, and — for a row printed as an ERP
// print batch — a Print again that re-sends the merged job, with the ERP's
// refusal (printError) shown in the row. While waiting, the row counts the
// labels the printer confirmed so far.
export type RowState =
  | { phase: "idle" }
  | { phase: "queued" }
  | { phase: "picking" }
  | {
      phase: "buying";
      // ids: the shipments this purchase run buys (a Retry: only the
      // missing ones of the row).
      progress?: PurchaseProgress & { total: number; ids?: string[] };
    }
  | ({ phase: "ready" } & PrestagedRow)
  | {
      phase: "confirming";
      labels: number;
      confirmedLabels: number;
      // The ERP print batch the row printed as, when it did: polled while
      // the row waits, for "sent to the printer" (printerStage).
      batch?: string | null;
    }
  | { phase: "printed"; labels: number }
  | ({ phase: "failed"; printError?: string } & PrintFailure);

const phaseOf = (state?: RowState) => (state ?? { phase: "idle" }).phase;

// Purchases are strictly sequential (Monta's verification window, the ERP's
// row locks): a row picking or buying — or a pre-stage run that will buy the
// next queued row — blocks every other purchase. A ready row buys nothing.
export const isPurchasing = (
  states: Record<string, RowState>,
  running: boolean,
): boolean =>
  running ||
  Object.values(states).some((state) =>
    ["queued", "picking", "buying"].includes(state.phase),
  );

// What keeps the popup open: a purchase, or a row waiting for the printer.
export const isBusy = (
  states: Record<string, RowState>,
  running: boolean,
): boolean =>
  isPurchasing(states, running) ||
  Object.values(states).some((state) => state.phase === "confirming");

// The rows a run walks: every row with something to buy that nothing has
// happened to yet, in display order.
export const prestageQueue = (
  rows: PicklistRow[],
  states: Record<string, RowState>,
): PicklistRow[] =>
  rows.filter(
    (row) => row.targets.length > 0 && phaseOf(states[row.key]) === "idle",
  );

export const queueRows = (
  states: Record<string, RowState>,
  keys: string[],
): Record<string, RowState> => ({
  ...states,
  ...Object.fromEntries(keys.map((key) => [key, { phase: "queued" } as RowState])),
});

// Stop (and the end of every run): rows still waiting their turn go back to
// grey. Whatever was bought stays bought.
export const unqueueRows = (
  states: Record<string, RowState>,
): Record<string, RowState> =>
  Object.fromEntries(
    Object.entries(states).map(([key, state]) => [
      key,
      state.phase === "queued" ? ({ phase: "idle" } as RowState) : state,
    ]),
  );

export const readyRows = (states: Record<string, RowState>): PrestagedRow[] =>
  Object.values(states).flatMap((state) =>
    state.phase === "ready"
      ? [
          {
            batch: state.batch,
            bought: state.bought,
            failedIds: state.failedIds,
            notAttempted: state.notAttempted,
          },
        ]
      : [],
  );

// A Retry's result over the row it retried (previous). A purchase that
// failed before and that a Stop kept the Retry from reaching again stays a
// failed one: it was tried, and may have gone through at the carrier — it
// is never "not attempted" (see releaseNotAttemptedIds).
export const prestagedRow = (
  batch: string,
  result: { purchased: string[]; failedIds: string[]; notAttempted?: string[] },
  previous?: PrestagedRow,
): PrestagedRow => {
  const notAttempted = result.notAttempted ?? [];
  const triedBefore = previous?.failedIds ?? [];
  return {
    batch,
    bought: Array.from(new Set([...(previous?.bought ?? []), ...result.purchased])),
    failedIds: Array.from(
      new Set([
        ...result.failedIds,
        ...triedBefore.filter((id) => notAttempted.includes(id)),
      ]),
    ),
    notAttempted: notAttempted.filter((id) => !triedBefore.includes(id)),
  };
};

// Whether the ERP's answer to a pre-staged open means pre-staging is not
// available: its print batches are off (or the open failed), or it opened a
// batch that is not pre-staged (an ERP that predates it, its flag off). An
// enabled answer WITHOUT a batch is not that: the ERP holds none of the
// row's shipments (not ERP-linked, printed before), so there was nothing to
// hold — their labels print on their purchase, as they always did.
export const prestageUnavailable = (opened: {
  enabled: boolean;
  batch: string | null;
  prestaged?: boolean;
}): boolean =>
  !opened.enabled || (Boolean(opened.batch) && opened.prestaged !== true);

// How a pre-stage purchase run ended for its row:
// - ready: the ERP holds the labels in a pre-staged batch;
// - abandoned: a Stop left the pre-staged batch without a single label —
//   release it over all its shipments as failed, so the ERP does not hold an
//   empty batch for two hours, and the row goes back to grey. `notAttempted`
//   are those of them no purchase was ever tried for (the release's
//   not_attempted_ids). `uncertain` are the purchases of this run that
//   failed in the browser: any of them may still have gone through at
//   Karrio, and its label then prints by itself — the operator should hear
//   so;
// - stopped: Stop came before the batch was opened — nothing bought;
// - unheld: the ERP holds none of the row's shipments; their labels printed
//   on their purchase, the row settles like a plain Print and the run goes on;
// - degraded: the ERP did not pre-stage (prestageUnavailable). The page
//   already released the batch right after the purchases, so the row prints
//   the normal way.
export type PrestageOutcome =
  | { kind: "ready"; row: PrestagedRow }
  | {
      kind: "abandoned";
      batch: string;
      failedIds: string[];
      notAttempted: string[];
      uncertain: string[];
    }
  | { kind: "stopped" }
  | { kind: "unheld" }
  | { kind: "degraded" };

export function prestageOutcome(
  result: BuyResult,
  previous?: PrestagedRow,
): PrestageOutcome {
  const notAttempted = result.notAttempted ?? [];
  if (result.prestaged === true && result.printBatch) {
    const row = prestagedRow(result.printBatch, result, previous);
    if (row.bought.length === 0 && notAttempted.length > 0) {
      const unbought = {
        failedIds: [...(previous?.failedIds ?? []), ...row.failedIds],
        notAttempted: [...(previous?.notAttempted ?? []), ...row.notAttempted],
      };
      return {
        kind: "abandoned",
        batch: row.batch,
        failedIds: releaseFailedIds(unbought),
        notAttempted: releaseNotAttemptedIds(unbought),
        uncertain: result.failedIds,
      };
    }
    return { kind: "ready", row };
  }
  const nothingHappened =
    !result.printBatch &&
    result.purchased.length === 0 &&
    result.failedIds.length === 0 &&
    notAttempted.length > 0;
  if (nothingHappened) return { kind: "stopped" };
  const unavailable = prestageUnavailable({
    enabled: result.printBatchEnabled === true,
    batch: result.printBatch ?? null,
    prestaged: result.prestaged,
  });
  return unavailable ? { kind: "degraded" } : { kind: "unheld" };
}

// A pre-stage run that broke off with an exception still leaves its batch
// open in the ERP. The last progress report names it, so the row turns ready
// over it instead of being forgotten; null when no pre-staged batch opened.
export function interruptedRow(
  progress: PurchaseProgress | undefined,
  targets: ShipmentSummary[],
): PrestagedRow | null {
  if (!progress?.batch) return null;
  const attempted = new Set([...progress.bought, ...progress.failedIds]);
  return {
    batch: progress.batch,
    bought: progress.bought,
    failedIds: progress.failedIds,
    notAttempted: targets
      .map((target) => target.id)
      .filter((id) => !attempted.has(id)),
  };
}

// What the ERP must stop waiting for when a pre-staged row is printed — and
// what Retry buys into the same batch before that.
export const releaseFailedIds = (
  row: Pick<PrestagedRow, "failedIds" | "notAttempted">,
): string[] => Array.from(new Set([...row.failedIds, ...row.notAttempted]));

// The release's not_attempted_ids: those of releaseFailedIds no purchase was
// ever tried for (a Stop, a popup that went away, a run that broke off before
// them) — sure to have no label. A purchase that was tried and failed is
// never in it, even when a later Stop kept a Retry from it: it may have gone
// through at the carrier. They stay in failed_ids as well, so an ERP that
// does not know the key still stops waiting for them.
export const releaseNotAttemptedIds = (
  row: Pick<PrestagedRow, "failedIds" | "notAttempted">,
): string[] =>
  Array.from(new Set(row.notAttempted)).filter(
    (id) => !row.failedIds.includes(id),
  );

// What a pre-staged row's Print would leave without a label, and why:
// failedIds were tried and failed, notAttemptedIds never tried. orders are
// the operator's names for them (order numbers, in print order), labels the
// boxes they stand for. Null when nothing is missing. Read it over a
// reconciled row (reconcileRow): a purchase whose label the batch holds
// after all is bought.
export interface UnboughtLabels {
  failedIds: string[];
  notAttemptedIds: string[];
  orders: string[];
  labels: number;
}

export function unboughtLabels(
  row: Pick<PrestagedRow, "failedIds" | "notAttempted">,
  targets: ShipmentSummary[],
): UnboughtLabels | null {
  const ids = releaseFailedIds(row);
  if (ids.length === 0) return null;
  const onRow = rowPrintOrder(targets).filter((target) => ids.includes(target.id));
  const elsewhere = ids.filter((id) => !onRow.some((target) => target.id === id));
  const notAttemptedIds = releaseNotAttemptedIds(row);
  return {
    failedIds: ids.filter((id) => !notAttemptedIds.includes(id)),
    notAttemptedIds,
    orders: [...onRow.map((target) => target.orderLabel), ...elsewhere],
    // A shipment that is not on the row is named by its id, one label.
    labels: labelCount(onRow) + elsewhere.length,
  };
}

// What a print_batch_status answer says about one batch, reduced to what
// the popup reads.
export interface BatchSnapshot {
  batch: string;
  status: string;
  row_label?: string | null;
  auto_release_at?: string | null;
  total?: number;
  attached?: number;
  items?: Array<{
    karrio_shipment_id: string;
    label_attached: boolean;
    // Waiting | Skipped | Printed | Late | Failed
    state?: string;
    // The item's note in the ERP's own words — for a Skipped item why it
    // did not print and what is left to do ("" when none). Absent from an
    // ERP that predates it.
    note?: string;
    // A Skipped item whose label came out anyway or still will: printed
    // before, or held by another unfinished batch ("Moved to ..."). Read by
    // the ERP from the shipment and that batch, not from the note. Absent
    // from an ERP that predates it.
    printed_elsewhere?: boolean;
    // The batch already sent this item's label to PrintNode; the printer has
    // not necessarily confirmed it. Absent from an ERP that predates it.
    sent_to_printer?: boolean;
  }>;
}

// Snapshots by batch name: null when the last poll failed (status unknown),
// absent before the first answer.
export type BatchSnapshots = Record<string, BatchSnapshot | null | undefined>;

// The list of batches pre-staged earlier as the page already asked for it
// (the empty-selection entry), so the popup does not ask again: the answer,
// or that it could not be loaded.
export type RecoveredPreload = { batches: BatchSnapshot[] } | { error: true };

// The items a batch really holds: not the Skipped ones (moved on to another
// batch, cancelled, printed before). A skipped item can show
// label_attached — the label is the shipment's — but this batch will not
// print it, so it is neither held nor attached here, anywhere.
const SKIPPED = "Skipped";
const heldItems = (snapshot: BatchSnapshot | null | undefined) =>
  (snapshot?.items ?? []).filter((item) => item.state !== SKIPPED);

const knownItems = (snapshot: BatchSnapshot | null | undefined): boolean =>
  Boolean(snapshot) &&
  snapshot?.status !== "Unknown" &&
  Array.isArray(snapshot?.items);

// The shipments whose label the batch holds; null while its status is
// unknown.
export const attachedIds = (
  snapshot: BatchSnapshot | null | undefined,
): string[] | null =>
  knownItems(snapshot)
    ? heldItems(snapshot)
        .filter((item) => item.label_attached)
        .map((item) => item.karrio_shipment_id)
    : null;

// The shipments the batch holds at all (attached or still waiting for their
// label); null while its status is unknown.
const heldIds = (snapshot: BatchSnapshot | null | undefined): string[] | null =>
  knownItems(snapshot)
    ? heldItems(snapshot).map((item) => item.karrio_shipment_id)
    : null;

// "27/29" for a batch: attached over held, counted from its items without
// the skipped ones — the ERP's own counts only when it sent no items.
export const heldCounts = (
  snapshot: BatchSnapshot,
): { attached: number; total: number } =>
  Array.isArray(snapshot.items)
    ? {
        attached: heldItems(snapshot).filter((item) => item.label_attached).length,
        total: heldItems(snapshot).length,
      }
    : { attached: snapshot.attached ?? 0, total: snapshot.total ?? 0 };

// A label of a printed row the ERP's batch left out, and why: what the popup
// lists after Print until it is closed (30-11: a refunded order's label was
// left out of its stack and nobody saw why). orderLabel is the warehouse's
// name for it, labels the boxes it stands for, reason the ERP's note as is.
export interface SkippedLabel {
  id: string;
  orderLabel: string;
  labels: number;
  reason: string;
}

// For a Skipped item whose note is empty.
export const SKIPPED_WITHOUT_REASON = "Not printed; the ERP gave no reason.";

// The items the batch skipped whose label comes out nowhere, each with the
// ERP's note as it wrote it — the ERP says so (printed_elsewhere false),
// never the note's wording. One printed before or held by another batch is
// not among them: the row keeps waiting for it and counts it printed when it
// is. An ERP that does not say sends nothing here, and the popup is what it
// was.
export const skippedReasons = (
  snapshot: BatchSnapshot | null | undefined,
): Map<string, string> =>
  new Map(
    (snapshot?.items ?? [])
      .filter(
        (item) => item.state === SKIPPED && item.printed_elsewhere === false,
      )
      .map((item) => [
        item.karrio_shipment_id,
        (item.note ?? "").trim() || SKIPPED_WITHOUT_REASON,
      ]),
  );

// Those of `ids` with a reason, named in print order (rowPrintOrder) — a
// shipment that is not on the row by its id, as one label.
export function skippedLabels(
  skipped: ReadonlyMap<string, string>,
  ids: string[],
  targets: ShipmentSummary[],
): SkippedLabel[] {
  const reasons = new Map(
    Array.from(skipped).filter(([id]) => ids.includes(id)),
  );
  const onRow = rowPrintOrder(targets).filter((target) =>
    reasons.has(target.id),
  );
  const elsewhere = Array.from(reasons.keys()).filter(
    (id) => !onRow.some((target) => target.id === id),
  );
  return [
    ...onRow.map((target) => ({
      id: target.id,
      orderLabel: target.orderLabel,
      labels: target.labels,
      reason: reasons.get(target.id) ?? SKIPPED_WITHOUT_REASON,
    })),
    ...elsewhere.map((id) => ({
      id,
      orderLabel: id,
      labels: 1,
      reason: reasons.get(id) ?? SKIPPED_WITHOUT_REASON,
    })),
  ];
}

// A row's skipped labels over every Print of it: what was listed stays
// listed (a later answer for the same label replaces it in place).
export const mergeSkipped = (
  previous: SkippedLabel[],
  next: SkippedLabel[],
): SkippedLabel[] => [
  ...previous.map(
    (label) => next.find((fresh) => fresh.id === label.id) ?? label,
  ),
  ...next.filter((fresh) => !previous.some((label) => label.id === fresh.id)),
];

// The row with every target its run never saw added to notAttempted (see
// reconcileRow); the row itself when there is none.
const withUnseenTargets = (
  row: PrestagedRow,
  targets: ShipmentSummary[],
): PrestagedRow => {
  const seen = new Set([...row.bought, ...row.failedIds, ...row.notAttempted]);
  const unseen = targets
    .map((target) => target.id)
    .filter((id) => !seen.has(id));
  return unseen.length === 0
    ? row
    : { ...row, notAttempted: [...row.notAttempted, ...unseen] };
};

// A ready row as the ERP's latest snapshot has it. A purchase the popup saw
// fail — or never saw finish, the run having broken off — can still have
// gone through at Karrio (a browser timeout, "already purchased"); once the
// batch holds its label, that shipment is bought. Released as failed it
// would be skipped and never printed, and a Retry would buy it twice. What
// Print releases, what Retry buys and what the row counts all read the row
// through this. The snapshot changes nothing while the batch's status is
// unknown.
//
// targets: the row's shipments as the popup lists them. One the row's run
// never saw — neither bought, failed nor left by a Stop — is not in its
// batch: an order that joined the stack after it was pre-staged (a late
// resolved address). It counts as never bought, so Print asks first and
// Retry buys it, instead of the row turning green over a box without a
// label. The popup rebuilds its rows per opening, so today this adds nothing.
export function reconcileRow(
  state: PrestagedRow,
  snapshot: BatchSnapshot | null | undefined,
  targets: ShipmentSummary[] = [],
): PrestagedRow {
  const row = withUnseenTargets(state, targets);
  const attached = attachedIds(snapshot);
  if (attached === null) return row;
  const held = (id: string) => attached.includes(id);
  return {
    batch: row.batch,
    bought: Array.from(
      new Set([...row.bought, ...releaseFailedIds(row).filter(held)]),
    ),
    failedIds: row.failedIds.filter((id) => !held(id)),
    notAttempted: row.notAttempted.filter((id) => !held(id)),
  };
}

// A ready row's Print, decided over the batch's latest snapshot. A row with
// labels nobody bought is never released silently (30-11: a Stop left five
// labels of a 54-box stack unbought, Print released them as failed, and the
// warehouse found out at packing): it asks first — confirm — and the
// operator either buys them (the row's Retry) or leaves them out on purpose
// (leaveOut). release carries what the ERP is told: failed_ids (everything
// it must stop waiting for, as always) and not_attempted_ids apart.
export type ReadyPrint =
  | { kind: "confirm"; row: PrestagedRow; missing: UnboughtLabels }
  | {
      kind: "release";
      row: PrestagedRow;
      failedIds: string[];
      notAttemptedIds: string[];
    };

export function readyPrint(
  state: PrestagedRow,
  snapshot: BatchSnapshot | null | undefined,
  targets: ShipmentSummary[],
  { leaveOut = false }: { leaveOut?: boolean } = {},
): ReadyPrint {
  const row = reconcileRow(state, snapshot, targets);
  const missing = unboughtLabels(row, targets);
  if (missing && !leaveOut) return { kind: "confirm", row, missing };
  return {
    kind: "release",
    row,
    failedIds: releaseFailedIds(row),
    notAttemptedIds: releaseNotAttemptedIds(row),
  };
}

// What of a ready row's purchases is ready to print: the labels the batch
// holds attached, plus bought shipments the batch does not hold (not
// ERP-linked, printed before, moved on to another batch — they print
// elsewhere, so they wait for nothing here). Null while the batch's status
// is unknown.
export const readyIds = (
  snapshot: BatchSnapshot | null | undefined,
  bought: string[],
): string[] | null => {
  const attached = attachedIds(snapshot);
  const held = heldIds(snapshot);
  if (attached === null || held === null) return null;
  return bought.filter((id) => attached.includes(id) || !held.includes(id));
};

// Whether a ready row still waits for a label the batch may yet receive: a
// bought one not attached yet, or a purchase it saw fail (or never reach)
// that the batch holds — a browser timeout can hide a purchase that went
// through, and its label lands late. True while the status is unknown.
const awaitsLabels = (
  row: PrestagedRow,
  snapshot: BatchSnapshot | null | undefined,
): boolean => {
  const current = reconcileRow(row, snapshot);
  const ready = readyIds(snapshot, current.bought);
  const held = heldIds(snapshot);
  if (ready === null || held === null) return true;
  return (
    ready.length < current.bought.length ||
    releaseFailedIds(current).some((id) => held.includes(id))
  );
};

// What Print and Retry decide on: one fresh status of this batch, asked
// right then, or what was known when the ERP fails, does not know the
// batch, or does not answer within timeoutMs — Print never needs the
// status API to work.
export const PRINT_STATUS_TIMEOUT_MS = 3_000;

export function freshSnapshot({
  batch,
  known,
  fetchStatus,
  timeoutMs,
  timeout = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: {
  batch: string;
  known: BatchSnapshot | null | undefined;
  fetchStatus: (batches: string[]) => Promise<{ batches: BatchSnapshot[] }>;
  timeoutMs: number;
  timeout?: (ms: number) => Promise<unknown>;
}): Promise<BatchSnapshot | null | undefined> {
  const asked = Promise.resolve()
    .then(() => fetchStatus([batch]))
    .then(
    ({ batches }) =>
      batches.find(
        (snapshot) => snapshot.batch === batch && snapshot.status !== "Unknown",
      ) ?? known,
    () => known,
  );
  return Promise.race([asked, timeout(timeoutMs).then(() => known)]);
}

// The fetchSkipped of one Print (awaitPrintConfirmation): asks the batch
// fresh each time (freshSnapshot — a failed or slow ERP answers with the
// last status known, so nothing new is dropped) and names those of `wanted`
// the batch skipped. A label dropped keeps the reason it was dropped with:
// the row's count leaves it out for good, so the notice must keep naming it,
// whatever a later answer says about it.
export function skipWatcher({
  batch,
  fetchStatus,
  timeoutMs,
  timeout,
}: {
  batch: string;
  fetchStatus: (batches: string[]) => Promise<{ batches: BatchSnapshot[] }>;
  timeoutMs: number;
  timeout?: (ms: number) => Promise<unknown>;
}): {
  fetchSkipped: (wanted: string[]) => Promise<string[]>;
  reasons: () => Map<string, string>;
} {
  let last: BatchSnapshot | null | undefined;
  const dropped = new Map<string, string>();
  return {
    fetchSkipped: async (wanted) => {
      last = await freshSnapshot({
        batch,
        known: last,
        fetchStatus,
        timeoutMs,
        ...(timeout ? { timeout } : {}),
      });
      const skipped = Array.from(skippedReasons(last)).filter(([id]) =>
        wanted.includes(id),
      );
      skipped
        .filter(([id]) => !dropped.has(id))
        .forEach(([id, reason]) => dropped.set(id, reason));
      return skipped.map(([id]) => id);
    },
    reasons: () => new Map(dropped),
  };
}

// The ready row's "27/29": labels (boxes) the ERP already holds over the
// labels bought; attachedLabels null while the ERP's status is unknown.
export const readyLabels = (
  targets: ShipmentSummary[],
  bought: string[],
  attached: string[] | null,
): { labels: number; attachedLabels: number | null } => {
  const boughtTargets = targets.filter((target) => bought.includes(target.id));
  return {
    labels: labelCount(boughtTargets),
    attachedLabels:
      attached === null
        ? null
        : labelCount(boughtTargets.filter((t) => attached.includes(t.id))),
  };
};

// The ready row's badge. "Ready" only once every bought label is attached
// in the ERP, so Print sends the whole stack; until then "Preparing 15/26"
// (3-12: rows read Ready while their Print still said 15/26 for ~50 s).
// Unknown while the ERP's status cannot be read: never claim Ready then.
export type ReadyBadge =
  | { kind: "ready" }
  | { kind: "preparing"; attached: number; labels: number }
  | { kind: "unknown" };

export const readyBadge = (count: {
  labels: number;
  attachedLabels: number | null;
}): ReadyBadge => {
  if (count.attachedLabels === null) return { kind: "unknown" };
  return count.attachedLabels >= count.labels
    ? { kind: "ready" }
    : { kind: "preparing", attached: count.attachedLabels, labels: count.labels };
};

// The buying row's "Buying… 16/26": labels (boxes) tried so far over the
// row's labels, the same unit as its total and its Print — not shipments
// (3-12: a 26-box row with a two-box order counted "x/25"). orders is the
// number of shipments being bought, for the tooltip. A shipment that is not
// on the row counts as one label.
export const buyingCount = (
  targets: ShipmentSummary[],
  progress: { bought: string[]; failedIds: string[] },
): { done: number; labels: number; orders: number } => {
  const tried = new Set([...progress.bought, ...progress.failedIds]);
  const onRow = targets.filter((target) => tried.has(target.id));
  const elsewhere = Array.from(tried).filter(
    (id) => !targets.some((target) => target.id === id),
  );
  return {
    done: labelCount(onRow) + elsewhere.length,
    labels: labelCount(targets),
    orders: targets.length,
  };
};

// When each waiting row started waiting for the printer (its elapsed
// seconds). A row that starts waiting gets now, one that keeps waiting keeps
// its start, and any other phase — or a cleared row (phase undefined) —
// forgets it, so the next Print starts at zero. Returns a new map.
export const trackWaitStart = (
  starts: Record<string, number>,
  key: string,
  phase: RowState["phase"] | undefined,
  now: number,
): Record<string, number> => {
  if (phase === "confirming") {
    return key in starts ? starts : { ...starts, [key]: now };
  }
  if (!(key in starts)) return starts;
  const { [key]: _forgotten, ...rest } = starts;
  return rest;
};

// After this long without a confirmed label the waiting row says why.
export const WAITING_EXPLAIN_AFTER_MS = 15_000;
const WAITING_ELAPSED_AFTER_MS = 5_000;

// The line under "Waiting for printer… 0/26": the seconds since Print, and —
// while nothing is confirmed yet — that the ERP confirms a batch's labels
// together, after PrintNode reported every job done (3-12: 0/26 for 75 s,
// then 24/26 and 26/26 in one go). Null when there is nothing to add.
export const waitingNote = (
  confirmed: number,
  labels: number,
  elapsedMs: number,
): string | null => {
  if (labels > 0 && confirmed >= labels) return null;
  if (elapsedMs < WAITING_ELAPSED_AFTER_MS) return null;
  const seconds = `${Math.floor(elapsedMs / 1000)} s`;
  return confirmed === 0 && elapsedMs >= WAITING_EXPLAIN_AFTER_MS
    ? `${seconds} · the printer confirms the stack at once`
    : seconds;
};

// What the popup reports once the run is over (before "All picked &
// labeled"): orders and labels on the list, labels printed, rows printed,
// rows red, rows never printed and labels the ERP skipped. rowKeys are the
// rows that have labels to print.
export interface RunSummary {
  orders: number;
  labels: number;
  printedLabels: number;
  printedRows: number;
  failedRows: number;
  notPrintedRows: number;
  skippedLabels: number;
  rows: number;
}

// A red row counts what it is known to have printed: its labels minus the
// purchases to retry and the labels the printer never confirmed.
// Labels the ERP skipped (skippedIds) did not come out either.
const failedRowPrinted = (
  state: Extract<RowState, { phase: "failed" }>,
  targets: ShipmentSummary[],
  skippedIds: string[] = [],
): number =>
  labelCount(
    targets.filter(
      (target) =>
        !state.retryIds.includes(target.id) &&
        !state.unconfirmedIds.includes(target.id) &&
        !skippedIds.includes(target.id),
    ),
  );

export const runSummary = (
  states: Record<string, RowState>,
  rows: Array<{ key: string; targets: ShipmentSummary[]; skippedIds?: string[] }>,
  totals: { orders: number; labels: number; skippedLabels: number },
): RunSummary => {
  let printedLabels = 0;
  let printedRows = 0;
  let failedRows = 0;
  for (const { key, targets, skippedIds } of rows) {
    const state = states[key];
    if (state?.phase === "printed") {
      printedRows += 1;
      printedLabels += state.labels;
    } else if (state?.phase === "failed") {
      failedRows += 1;
      printedLabels += failedRowPrinted(state, targets, skippedIds);
    }
  }
  return {
    orders: totals.orders,
    labels: totals.labels,
    printedLabels,
    printedRows,
    failedRows,
    notPrintedRows: rows.length - printedRows - failedRows,
    skippedLabels: totals.skippedLabels,
    rows: rows.length,
  };
};

// Customers can cancel today's orders until 18:00, Amsterdam time (decision
// 10-12): a label bought before then may pay for a parcel that never leaves.
// The page's banner waits for it; the popup's own "Pre-stage labels" asks
// first (EARLY_PRESTAGE_QUESTION). "HH:MM", 24 h.
export const CUSTOMER_CANCEL_CUTOFF = "18:00";
const WAREHOUSE_TIME_ZONE = "Europe/Amsterdam";

// The warehouse's wall clock, "HH:MM" (24 h): never the browser's own zone,
// so a laptop set to another zone does not move the cutoff.
export const warehouseClock = (now: number): string => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: WAREHOUSE_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "00";
  return `${part("hour")}:${part("minute")}`;
};

// From midnight until the cutoff today's orders can still be cancelled.
// Zero-padded "HH:MM" strings compare like the times they name.
export const beforeCancelCutoff = (now: number): boolean =>
  warehouseClock(now) < CUSTOMER_CANCEL_CUTOFF;

export const EARLY_PRESTAGE_QUESTION = `Customers can still cancel until ${CUSTOMER_CANCEL_CUTOFF}. Buy labels now anyway?`;

// The Shipments page's "Pre-stage today's labels now?" banner: on the Today
// view, once no address waits for a decision (Needs Attention 0) and today's
// orders are all on the page — its button runs Pick & Print over the page,
// never over part of today. Nothing selected, no bulk action running,
// pre-staging switched on, and not before the customers' cancel cutoff.
// Unknown counts never suggest anything. It only suggests: the purchase
// starts with the operator's click.
export const shouldSuggestPrestage = (view: {
  prestageEnabled: boolean;
  isTodayView: boolean;
  // Rows of today whose mirrored erp_status is an ERP error (hasErpError):
  // not in Needs Attention, and a run breaks off at them.
  erpErrors: number;
  needsAttention: number | null | undefined;
  today: number | null | undefined;
  visible: number;
  selected: number;
  busy: boolean;
  // Date.now() of the render asking.
  now: number;
}): boolean =>
  view.prestageEnabled &&
  !beforeCancelCutoff(view.now) &&
  view.isTodayView &&
  view.needsAttention === 0 &&
  view.erpErrors === 0 &&
  typeof view.today === "number" &&
  view.today > 0 &&
  view.visible === view.today &&
  view.selected === 0 &&
  !view.busy;

// The ERP statuses a row cannot be bought in: the address or the sync failed
// in the ERP. Read from the mirrored erp_status on the shipment's metadata.
const ERP_ERROR_STATUSES = ["Error", "Address Error"];
export const hasErpError = (shipment: { metadata?: unknown }): boolean =>
  ERP_ERROR_STATUSES.includes(
    String(((shipment.metadata || {}) as Record<string, unknown>)["erp_status"] ?? ""),
  );

// Print again on a batch the ERP reported Failed: the last snapshot says
// Failed, which keeps the batch out of the poll (batchesToPoll) — the re-sent
// batch is on its way again until the ERP says otherwise.
export const reprintSnapshot = (
  snapshot: BatchSnapshot | undefined,
): BatchSnapshot | undefined =>
  snapshot ? { ...snapshot, status: "Queued" } : snapshot;

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

// One line for the run: "33 orders · 34/34 labels printed", then only what
// did not come out (failed rows, rows never printed, labels the ERP skipped).
export const runSummaryText = (summary: RunSummary): string =>
  [
    plural(summary.orders, "order"),
    `${summary.printedLabels}/${plural(summary.labels, "label")} printed`,
    summary.failedRows > 0 && `${plural(summary.failedRows, "row")} failed`,
    summary.notPrintedRows > 0 &&
      `${plural(summary.notPrintedRows, "row")} not printed`,
    summary.skippedLabels > 0 &&
      `${plural(summary.skippedLabels, "label")} skipped`,
  ]
    .filter(Boolean)
    .join(" · ");

// Where a row's print batch stands while the row waits for the printer —
// the ERP confirms the whole stack only after PrintNode reported every job
// done (3-12: "0/26" for 75 s): still collecting labels (Queued), or labels
// (boxes) of `wanted` already sent to the printer. Null when the batch's
// status is unknown, done, or from an ERP that does not say what it sent.
export type PrinterStage =
  | { kind: "collecting" }
  | { kind: "sent"; sentLabels: number; labels: number };

export function printerStage(
  snapshot: BatchSnapshot | null | undefined,
  targets: ShipmentSummary[],
  wanted: string[],
): PrinterStage | null {
  if (!snapshot) return null;
  if (snapshot.status === "Queued") return { kind: "collecting" };
  if (snapshot.status !== "Printing") return null;
  const items = snapshot.items ?? [];
  if (!items.some((item) => typeof item.sent_to_printer === "boolean")) {
    return null;
  }
  const sent = new Set(
    items
      .filter((item) => item.sent_to_printer)
      .map((item) => item.karrio_shipment_id),
  );
  const rowTargets = targets.filter((target) => wanted.includes(target.id));
  return {
    kind: "sent",
    sentLabels: labelCount(rowTargets.filter((target) => sent.has(target.id))),
    labels: labelCount(rowTargets),
  };
}

// One status call covers every batch the ERP accepts in one request.
const STATUS_MAX_BATCHES = 50;

// One status poll for every watched batch, every few seconds.
export const PRESTAGE_POLL_MS = 5_000;
// A batch whose answer has not changed for two minutes is paused: labels
// that have not arrived by then are not about to, and a popup left open
// over lunch must not poll the ERP all afternoon. Any action on its row
// resumes it (resumePoll); Print never waits for the poll.
export const POLL_STALL_TICKS = 120_000 / PRESTAGE_POLL_MS;

// Consecutive polls without news, per batch.
export type PollStall = Record<string, number>;

// What of a snapshot the popup reads: a change in any of it is news.
const snapshotSignature = (snapshot: BatchSnapshot | null | undefined): string =>
  JSON.stringify(
    snapshot
      ? [
          snapshot.status,
          snapshot.attached ?? null,
          snapshot.total ?? null,
          (snapshot.items ?? []).map((item) => [
            item.karrio_shipment_id,
            item.label_attached,
            item.state ?? null,
            // A label handed to the printer is news too: "sent x/N" must not
            // freeze while PrintNode works through a big stack.
            item.sent_to_printer ?? null,
          ]),
        ]
      : null,
  );

// After a poll over `polled`: a batch whose snapshot changed starts over at
// zero, one that did not — or whose poll failed (before === after) — counts
// one more. Batches not polled keep their count.
export function pollStall(
  stall: PollStall,
  polled: string[],
  before: BatchSnapshots,
  after: BatchSnapshots,
): PollStall {
  return {
    ...stall,
    ...Object.fromEntries(
      polled.map((name) => [
        name,
        snapshotSignature(before[name]) === snapshotSignature(after[name])
          ? (stall[name] ?? 0) + 1
          : 0,
      ]),
    ),
  };
}

export const resumePoll = (stall: PollStall, batch: string): PollStall => ({
  ...stall,
  [batch]: 0,
});

export const isPollPaused = (stall: PollStall, batch: string): boolean =>
  (stall[batch] ?? 0) >= POLL_STALL_TICKS;

// The batches worth a status poll: rows being bought into a pre-staged
// batch, ready rows that may still receive a label (awaitsLabels — or whose
// status is unknown), and previously pre-staged batches still open and
// incomplete or on their way to the printer (Queued, Printing — until
// Printed or Failed). Paused batches are left out (POLL_STALL_TICKS).
// Empty → no poll.
export function batchesToPoll(
  states: Record<string, RowState>,
  snapshots: BatchSnapshots,
  recovered: string[] = [],
  stall: PollStall = {},
): string[] {
  const rows = Object.values(states).flatMap((state) => {
    if (state.phase === "buying") {
      return state.progress?.batch ? [state.progress.batch] : [];
    }
    if (state.phase === "confirming") {
      // On its way to the printer: followed until the ERP says it is done.
      const status = state.batch ? snapshots[state.batch]?.status : undefined;
      return state.batch && status !== "Printed" && status !== "Failed"
        ? [state.batch]
        : [];
    }
    if (state.phase !== "ready") return [];
    return awaitsLabels(state, snapshots[state.batch]) ? [state.batch] : [];
  });
  const earlier = recovered.filter((name) => {
    const snapshot = snapshots[name];
    if (snapshot?.status === "Queued" || snapshot?.status === "Printing") {
      return true;
    }
    if (snapshot?.status !== "Open") return false;
    const { attached, total } = heldCounts(snapshot);
    return attached < total;
  });
  return Array.from(new Set([...rows, ...earlier]))
    .filter((name) => !isPollPaused(stall, name))
    .slice(0, STATUS_MAX_BATCHES);
}

// Print on a previously pre-staged batch: the same rule as a ready row's
// Print (reconcileRow) over what the batch holds — what has a label is
// printed, the rest the ERP stops waiting for. Skipped items are left out
// of both.
export const recoveredRelease = (
  snapshot: BatchSnapshot,
): { bought: string[]; failedIds: string[] } => {
  const { bought, failedIds } = reconcileRow(
    {
      batch: snapshot.batch,
      bought: [],
      failedIds: heldItems(snapshot).map((item) => item.karrio_shipment_id),
      notAttempted: [],
    },
    snapshot,
  );
  return { bought, failedIds };
};

// What the empty-selection entry finds among the batches pre-staged
// earlier: rows waiting to be printed (Open — nothing else is), and finished
// batches that did not print a label they hold (their Print again). Queued
// and Printing are on their way and need nobody.
export const prestagedEarlier = (
  batches: BatchSnapshot[],
): { waiting: number; unprinted: number } => ({
  waiting: batches.filter((snapshot) => snapshot.status === "Open").length,
  unprinted: batches.filter((snapshot) => recoveredFailure(snapshot) !== null)
    .length,
});

// A batch found again after a reload has no rows on this list: the ERP names
// its shipments, not their parcels, so each counts as one label. Only what
// the batch holds — a skipped item prints elsewhere, if at all.
export const recoveredTargets = (snapshot: BatchSnapshot): ShipmentSummary[] =>
  heldItems(snapshot).map((item) => ({
    id: item.karrio_shipment_id,
    orderLabel: item.karrio_shipment_id,
    method: "",
    own: false,
    units: 1,
    labels: 1,
  }));

// A batch found again that finished without printing everything it holds:
// Print again (the ERP's retry) over the labels that did not come out.
// Nothing for a batch that is open, on its way, printed or unknown.
export function recoveredFailure(snapshot: BatchSnapshot): PrintFailure | null {
  if (!["Failed", "Partially Printed"].includes(snapshot.status)) return null;
  const unconfirmed = heldItems(snapshot)
    .filter((item) => item.label_attached && item.state !== "Printed")
    .map((item) => item.karrio_shipment_id);
  return printFailure(recoveredTargets(snapshot), [], unconfirmed, snapshot.batch);
}

// When the ERP's safety net prints these batches by itself: the earliest of
// their auto_release_at, or null when the ERP has not said.
export const autoReleaseAt = (
  batches: string[],
  snapshots: BatchSnapshots,
): string | null =>
  batches
    .map((batch) => snapshots[batch]?.auto_release_at)
    .filter((at): at is string => Boolean(at))
    .sort((a, b) => clockValue(a) - clockValue(b))[0] ?? null;

// Frappe writes "2026-11-26 16:05:00"; not every browser parses the space.
const parseTime = (iso: string): Date => new Date(iso.replace(" ", "T"));
const clockValue = (iso: string): number => parseTime(iso).getTime();

// "16:05". A time without an offset is the ERP's own local time — the
// warehouse clock — and reads as such in the browser.
export function clockTime(
  iso: string | null | undefined,
  timeZone?: string,
): string | null {
  if (!iso) return null;
  const time = parseTime(iso);
  if (Number.isNaN(time.getTime())) return null;
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone,
  }).format(time);
}

// When the ERP's safety net prints a held batch by itself, as the operator
// reads it: "at 16:05" — or "any moment now" once that time has passed,
// never a time in the past. Null when the ERP has not said.
export function autoPrintWhen(
  iso: string | null | undefined,
  now: number,
  timeZone?: string,
): string | null {
  const time = clockTime(iso, timeZone);
  if (!iso || !time) return null;
  return clockValue(iso) <= now ? "any moment now" : `at ${time}`;
}
