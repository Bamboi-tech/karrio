"use client";

import React from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "./ui/dialog";
import { Checkbox } from "./ui/checkbox";
import { Button } from "./ui/button";
import { toast } from "@karrio/ui/hooks/use-toast";
import {
  CheckCircle2,
  Layers,
  Loader2,
  Printer,
  RotateCcw,
  Square,
  XCircle,
} from "lucide-react";

// The Pick & Print popup: the whole warehouse run happens in here.
//
// Buying is grouped the way boxes are packed, because that is what puts the
// right label on the right box (the grouping rules live in ./picklist, which
// is pure and unit-tested):
//
// - Single-SKU orders whose every unit is its own parcel are interchangeable
//   within their SKU: pick the stack, hit Print on that row, and any label of
//   that batch fits any box of that stack.
// - Orders mixing SKUs — and single-SKU orders boxed as ONE parcel for
//   several units (the direct-carrier layout), whose label states that box's
//   contents — are picked with the SKU rows (their units count in each SKU's
//   columns), but their labels come from a list of their own under the
//   table, one Print per order, so they never mingle with a stack.
//
// A row's status is the printer's truth, not the purchase's: it turns green
// only when the ERP has mirrored `printed_at` — which it stamps after
// PrintNode reported every job delivered to the printer host — and red when
// the purchase failed or the printer never confirmed. Grey is "no action
// yet".
//
// With pre-staging on (btn_print_batch + btn_prestage_labels) the header's
// "Pre-stage labels" buys every row up front, one after the other, into
// pre-staged ERP print batches that print nothing yet (before 18:00
// Amsterdam, while customers can still cancel, only after a second click:
// EarlyPrestageConfirm); each row's Print then only releases its batch,
// and the stack's labels come out in seconds. An
// order whose address was resolved late is on its stack like any other. The
// run logic (order, Stop, Retry, what a release skips) lives in ./picklist
// too.
//
// A bought label the ERP's print batch leaves out for good (an order refunded
// or cancelled after its label was bought) is no silent printer: after Print
// the row says "N skipped", and a notice above the list names each such
// label by its order number with the ERP's own reason, until the popup is
// closed — however the rest of the row went. A label the ERP says came out
// before or prints in another batch is waited for as always.
//
// The operator confirms every row (picked + labeled); the closing button
// only unlocks when everything is confirmed.

import {
  autoPrintWhen,
  autoReleaseAt,
  batchesToPoll,
  beforeCancelCutoff,
  buildPicklist,
  canPrintAgain,
  freshSnapshot,
  heldCounts,
  interruptedRow,
  isBusy,
  isPollPaused,
  isPurchasing,
  labelCount,
  mergeSkipped,
  orderKey,
  picklistRows,
  pollStall,
  prestagedRow,
  prestageOutcome,
  prestageQueue,
  printFailure,
  printVerdict,
  progressLabels,
  queueRows,
  readyIds,
  readyLabels,
  readyBadge,
  buyingCount,
  waitingNote,
  runSummary,
  runSummaryText,
  printerStage,
  trackWaitStart,
  reprintSnapshot,
  readyPrint,
  readyRows,
  reconcileRow,
  recoveredFailure,
  recoveredRelease,
  recoveredTargets,
  releaseFailedIds,
  resumePoll,
  rowPrintOrder,
  skippedLabels,
  skipWatcher,
  stackKey,
  unboughtLabels,
  unqueueRows,
  BatchSnapshot,
  BuyOptions,
  BuyPhase,
  BuyResult,
  MixedOrder,
  Picklist,
  PicklistRow,
  PicklistShipmentLike,
  PollStall,
  PrestagedRow,
  PRESTAGE_POLL_MS,
  PRINT_STATUS_TIMEOUT_MS,
  PrintConfirmation,
  PrintFailure,
  PurchaseProgress,
  RecoveredPreload,
  RowState,
  ShipmentSummary,
  SkippedLabel,
  SkuGroup,
  UnboughtLabels,
} from "./picklist";
import { EarlyPrestageConfirm } from "./prestage-suggestion";

export {
  buildPicklist,
  type BuyOptions,
  type BuyPhase,
  type BuyResult,
  type MixedOrder,
  type Picklist,
  type PicklistShipmentLike,
  type PrintConfirmation,
  type RecoveredPreload,
  type SkuGroup,
};

// A Retry before Print buys outside a run, so it has a stop flag of its own;
// leaving the page raises it like the run's.
type StopFlag = { stopped: boolean };

const recoveredKey = (batch: string) => `batch:${batch}`;

// A ready row's Print held back because labels of it were never bought
// (readyPrint): what is missing, and the row as it stood when Print was
// pressed. allowRetry is off for a batch found again after a reload —
// nothing on this list buys its shipments.
type PrintConfirm = {
  key: string;
  label: string;
  targets: ShipmentSummary[];
  row: PrestagedRow;
  missing: UnboughtLabels;
  allowRetry: boolean;
};

// Why a row's labels are missing, in the operator's words. A batch found
// again after a reload cannot tell a failed purchase from one never tried:
// all the ERP knows is that it holds no label for them.
const unboughtWhy = (missing: UnboughtLabels, recovered = false): string => {
  const never = missing.notAttemptedIds.length;
  const failed = missing.failedIds.length;
  if (recovered) {
    return `${never + failed} without a label in the batch`;
  }
  return [
    never > 0 &&
      `${never} never bought — the run stopped before ${never === 1 ? "it" : "them"}`,
    failed > 0 && `${failed} purchase${failed === 1 ? "" : "s"} failed`,
  ]
    .filter(Boolean)
    .join(" · ");
};

export function PicklistDialog({
  open,
  onOpenChange,
  shipments,
  onBuyShipments,
  onAwaitPrinted,
  onRetryPrintBatch,
  onConfirmAll,
  onOpenLabels,
  prestage = false,
  autoStartPrestage = false,
  onReleasePrintBatch,
  onPrintBatchStatus,
  recoveredPreload = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  shipments: PicklistShipmentLike[];
  // Buys (pick + purchase, sequentially) the given shipments. Provided by
  // the page, which owns the mutation hooks and the toasts.
  onBuyShipments: (ids: string[], options?: BuyOptions) => Promise<BuyResult>;
  // Polls the bought shipments until the ERP mirrors printed_at (stamped
  // after PrintNode reported the jobs delivered to the printer host) or
  // gives up — the green/red verdict. onProgress gets every id confirmed so
  // far; signal stops the poll. batched: the labels come out as one merged
  // ERP job, so the first confirmation lands only once the whole job printed.
  // alsoIds: released as failed, watched but never waited for (see
  // awaitPrintConfirmation) — only a pre-staged row's Print passes them.
  // fetchSkipped: which of the watched shipments the row's ERP print batch
  // skipped — no longer waited for, reported back in `skipped`.
  onAwaitPrinted: (
    ids: string[],
    onProgress?: (printed: string[]) => void,
    signal?: AbortSignal,
    batched?: boolean,
    alsoIds?: string[],
    fetchSkipped?: (wanted: string[]) => Promise<string[]>,
  ) => Promise<PrintConfirmation>;
  // Print again: asks the ERP to re-send a print batch's merged job. Rejects
  // with an Error carrying the ERP's own sentence (nothing to retry, the
  // previous job is still alive), which the row shows as is.
  onRetryPrintBatch?: (batch: string) => Promise<void>;
  // Fired once when the operator confirms the whole run (every row ticked).
  // The page uses it to record the own-delivery picks.
  // summary: the run in one line (runSummaryText), for the closing toast.
  onConfirmAll?: (ownIds: string[], summary?: string) => void;
  // PDF fallback over everything bought so far — for the day the printer or
  // PrintNode is down. Absent until something was bought.
  onOpenLabels?: (() => void) | null;
  // Pre-staging ("Labels klaarzetten"): both ERP flags are on. Without it —
  // or without the two callbacks below — the popup is exactly the one-click
  // Print popup it always was.
  prestage?: boolean;
  // Opened from the page's "Pre-stage today's labels now?" button: that click
  // is the go-ahead, so the run starts as soon as the popup has its rows (the
  // same run as its own "Pre-stage labels"). Once per opening.
  autoStartPrestage?: boolean;
  // A ready row's Print: release its pre-staged batch. Resolves true once the
  // ERP took the release, false when it did not (the page said why, and the
  // row stays ready). fallback: what to tell the operator about the ERP's
  // own safety net in that case. notAttemptedIds: those of failedIds no
  // purchase was ever tried for (the release's not_attempted_ids).
  onReleasePrintBatch?: (
    batch: string,
    failedIds: string[],
    fallback: string,
    notAttemptedIds?: string[],
  ) => Promise<boolean>;
  // The ERP's print_batch_status: named batches, or null for the recent
  // pre-staged ones (how the popup finds them again after a reload).
  onPrintBatchStatus?: (
    batches: string[] | null,
  ) => Promise<{ batches: BatchSnapshot[] }>;
  // That recent list, when the page already asked for it to decide whether
  // to open the popup at all: used as is instead of asking again.
  recoveredPreload?: RecoveredPreload | null;
}) {
  const prestageOn = Boolean(prestage && onReleasePrintBatch && onPrintBatchStatus);
  const picklist = React.useMemo(() => buildPicklist(shipments), [shipments]);
  const displayRows = React.useMemo(() => picklistRows(picklist), [picklist]);
  const [ticked, setTicked] = React.useState<string[]>([]);
  const [rows, setRows] = React.useState<Record<string, RowState>>({});
  // A pre-stage run in progress, and whether Stop was pressed on it. The
  // ref is what the page's purchase loop asks between two purchases.
  const [running, setRunning] = React.useState(false);
  const [stopping, setStopping] = React.useState(false);
  const stopRef = React.useRef(false);
  const [runNote, setRunNote] = React.useState<string | null>(null);
  // "Pre-stage labels" pressed before the customers' cancel cutoff: the run
  // waits for the operator's second click (EarlyPrestageConfirm).
  const [earlyAsk, setEarlyAsk] = React.useState(false);
  // Each pre-staged row's last progress report: names its batch even when
  // its purchase run breaks off (interruptedRow).
  const progressRef = React.useRef<Record<string, PurchaseProgress>>({});
  // The ERP's last word per batch, the batches whose last poll failed, and
  // the pre-staged batches found when the popup opened (null: not asked).
  const [snapshots, setSnapshots] = React.useState<Record<string, BatchSnapshot>>({});
  const snapshotsRef = React.useRef(snapshots);
  snapshotsRef.current = snapshots;
  // Polls without news per batch: a batch quiet for two minutes is paused
  // until the operator acts on its row (see POLL_STALL_TICKS).
  const [stall, setStall] = React.useState<PollStall>({});
  const resume = (batch: string) => setStall((current) => resumePoll(current, batch));
  const [statusUnknown, setStatusUnknown] = React.useState<string[]>([]);
  // The stop flags of Retries in flight (see StopFlag).
  const retryStops = React.useRef(new Set<StopFlag>());
  const [recovered, setRecovered] = React.useState<string[] | null>(null);
  const [recoveredError, setRecoveredError] = React.useState(false);
  const [closeIntent, setCloseIntent] = React.useState<
    "close" | "confirm-all" | null
  >(null);
  // A ready row's Print that would leave labels unbought waits here for the
  // operator's choice: buy them first, or print without them on purpose.
  const [printConfirm, setPrintConfirm] = React.useState<PrintConfirm | null>(
    null,
  );
  // Per row, the labels its print batch left out and why (the ERP's note):
  // listed until the popup is closed, whatever the row does next.
  const [skipped, setSkipped] = React.useState<
    Record<string, { label: string; labels: SkippedLabel[] }>
  >({});
  // Any action on a row settles its open question.
  const dropConfirm = (key: string) =>
    setPrintConfirm((current) => (current?.key === key ? null : current));
  // Two different locks. Purchases are strictly sequential (Monta's
  // verification window, the ERP's row locks), so ONE row buying blocks
  // every other Print — and so does one recording its picks, the first half
  // of the same run, and a pre-stage run as a whole. Waiting for the printer
  // is not a purchase: while row A polls for its confirmation, row B may
  // start buying — the picker packs the next stack while the first one
  // prints. A pre-staged (ready) row is neither: its Print only releases.
  const purchasing = isPurchasing(rows, running);
  const busy = isBusy(rows, running);
  // A waiting row shows its seconds since Print: tick while one waits, so a
  // long wait never looks frozen (3-12: "0/26" for 75 s without a sign).
  const waitStart = React.useRef<Record<string, number>>({});
  const [now, setNow] = React.useState(() => Date.now());
  const waiting = Object.values(rows).some(
    (state) => state.phase === "confirming",
  );
  React.useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [waiting]);
  // Leaving the page mid-wait unmounts the popup: stop its printer polls.
  // Made in the effect, not at render — StrictMode's mount → unmount → mount
  // would otherwise hand every later poll an already aborted signal.
  const abortRef = React.useRef<AbortController | null>(null);
  // Leaving mid-run stops the run too, and any Retry: no row may be bought
  // into a held batch nobody is looking at (the purchase in flight still
  // finishes).
  React.useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    // StrictMode's simulated unmount raised the stop flag; the (re)mount is
    // live again, or an auto-started run would stop after its first row.
    stopRef.current = false;
    const stops = retryStops.current;
    return () => {
      controller.abort();
      stopRef.current = true;
      stops.forEach((flag) => {
        flag.stopped = true;
      });
    };
  }, []);

  // A fresh run is a fresh sheet: confirmations are about THIS run's boxes,
  // never yesterday's.
  React.useEffect(() => {
    if (open) {
      setTicked([]);
      setRows({});
      setSnapshots({});
      setStall({});
      setStatusUnknown([]);
      setRunNote(null);
      setEarlyAsk(false);
      setCloseIntent(null);
      setPrintConfirm(null);
      setSkipped({});
      progressRef.current = {};
      waitStart.current = {};
    }
  }, [open, shipments]);

  // The callbacks come from the page's render; the effects below keep
  // running across renders and read the latest one through this ref.
  const statusRef = React.useRef(onPrintBatchStatus);
  statusRef.current = onPrintBatchStatus;
  const preloadRef = React.useRef(recoveredPreload);
  preloadRef.current = recoveredPreload;

  // Rows pre-staged before a reload (or before the popup was last closed):
  // the ERP still holds them, and the popup offers their Print again. A list
  // that could not be loaded says so — it never reads as "nothing there".
  React.useEffect(() => {
    setRecovered(null);
    setRecoveredError(false);
    if (!open || !prestageOn) return;
    let cancelled = false;
    const found = ({ batches }: { batches: BatchSnapshot[] }) => {
      if (cancelled) return;
      setRecovered(batches.map((snapshot) => snapshot.batch));
      setSnapshots((current) => ({
        ...current,
        ...Object.fromEntries(batches.map((snapshot) => [snapshot.batch, snapshot])),
      }));
    };
    const preload = preloadRef.current;
    if (preload) {
      if ("error" in preload) setRecoveredError(true);
      else found(preload);
      return;
    }
    statusRef.current?.(null)
      .then(found)
      .catch(() => {
        if (!cancelled) setRecoveredError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open, prestageOn]);

  // One status call for every watched batch, every few seconds, only while
  // labels are still arriving (a row buying, a ready row not complete yet)
  // or an earlier batch is on its way to the printer — and not for a batch
  // that has had nothing new for two minutes (paused until its row is acted
  // on). A failed poll keeps the last known count and says "status
  // unknown"; Print never depends on it.
  const pollKey = prestageOn
    ? batchesToPoll(rows, snapshots, recovered ?? [], stall).join("|")
    : "";
  React.useEffect(() => {
    if (!pollKey) return;
    const names = pollKey.split("|");
    let cancelled = false;
    let inFlight = false;
    const tick = async () => {
      if (inFlight || !statusRef.current) return;
      inFlight = true;
      const before = snapshotsRef.current;
      try {
        const { batches } = await statusRef.current(names);
        if (cancelled) return;
        // An "Unknown" answer never overwrites what the ERP said before.
        const known = Object.fromEntries(
          batches
            .filter((snapshot) => snapshot.status !== "Unknown")
            .map((snapshot) => [snapshot.batch, snapshot]),
        );
        const knownNames = Object.keys(known);
        setSnapshots((current) => ({ ...current, ...known }));
        setStall((current) =>
          pollStall(current, names, before, { ...before, ...known }),
        );
        setStatusUnknown((current) =>
          Array.from(
            new Set([
              ...current.filter((name) => !names.includes(name)),
              ...names.filter((name) => !knownNames.includes(name)),
            ]),
          ),
        );
      } catch {
        if (!cancelled) {
          setStatusUnknown((current) => Array.from(new Set([...current, ...names])));
          setStall((current) => pollStall(current, names, before, before));
        }
      } finally {
        inFlight = false;
      }
    };
    void tick();
    const timer = setInterval(tick, PRESTAGE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pollKey]);

  const rowKeys = displayRows.map((row) => row.key);
  const rowByKey = new Map(displayRows.map((row) => [row.key, row]));
  const orderLabels = new Map(
    displayRows.flatMap((row) => row.targets).map((t) => [t.id, t.orderLabel]),
  );
  const allConfirmed =
    rowKeys.length > 0 && rowKeys.every((key) => ticked.includes(key));
  const totalLabels = labelCount(displayRows.flatMap((row) => row.targets));
  const queue = prestageOn ? prestageQueue(displayRows, rows) : [];

  const setRow = (key: string, state: RowState) => {
    // When the row started waiting for the printer: its elapsed seconds.
    waitStart.current = trackWaitStart(waitStart.current, key, state.phase, Date.now());
    setRows((current) => ({ ...current, [key]: state }));
  };
  // Back to no state of its own: a batch found again shows the ERP's view.
  const clearRow = (key: string) => {
    waitStart.current = trackWaitStart(waitStart.current, key, undefined, Date.now());
    setRows((current) =>
      Object.fromEntries(Object.entries(current).filter(([name]) => name !== key)),
    );
  };

  const toggle = (key: string, checked: boolean) =>
    setTicked((current) =>
      checked ? [...current, key] : current.filter((k) => k !== key),
    );

  // Nothing of the row got a label: every shipment goes back on the Retry.
  const purchaseFailed = (targets: ShipmentSummary[]): RowState => ({
    phase: "failed",
    reason: "Purchase failed",
    retryIds: targets.map((t) => t.id),
    retryLabels: labelCount(targets),
    printBatch: null,
    unconfirmedIds: [],
  });

  // A row printed as an ERP print batch asks, while it waits for the
  // printer, which of its labels the batch skipped (skipWatcher: one fresh
  // status of that batch per ask), and keeps each dropped label's reason as
  // it was dropped. Null without a batch or a status API: the wait is what
  // it always was.
  const skipWatch = (batch: string | null | undefined) => {
    const fetchStatus = statusRef.current;
    if (!batch || !fetchStatus) return null;
    return skipWatcher({
      batch,
      fetchStatus,
      timeoutMs: PRINT_STATUS_TIMEOUT_MS,
    });
  };

  // What a row's batch skipped stays in sight until the popup is closed:
  // the labels the row's count left out, with the reason each was dropped
  // with — never a later answer, so count and notice always agree.
  const noteSkipped = (
    key: string,
    targets: ShipmentSummary[],
    batch: string,
    reasons: ReadonlyMap<string, string> | undefined,
    ids: string[],
  ) => {
    const labels = skippedLabels(reasons ?? new Map(), ids, targets);
    if (labels.length === 0) return;
    const label =
      rowByKey.get(key)?.label ||
      snapshotsRef.current[batch]?.row_label ||
      batch ||
      key;
    setSkipped((current) => ({
      ...current,
      [key]: {
        label,
        labels: mergeSkipped(current[key]?.labels ?? [], labels),
      },
    }));
  };

  // From a finished purchase to the printer's verdict: wait for the bought
  // labels to be confirmed, then green, or red with what still needs doing.
  // watchFailed (a released pre-staged row): the purchases released as
  // failed are watched too — one whose label prints after all is no
  // failure, and gets no Retry (printVerdict) — without ever holding the
  // row up past a short grace. A label the row's batch skipped (skipWatch)
  // is not waited for: the row counts it apart and the notice names it.
  const settle = async (
    key: string,
    targets: ShipmentSummary[],
    result: BuyResult,
    watchFailed = false,
  ) => {
    const failedIds = releaseFailedIds({
      failedIds: result.failedIds,
      notAttempted: result.notAttempted ?? [],
    });
    if (result.purchased.length === 0 && !(watchFailed && failedIds.length > 0)) {
      setRow(key, purchaseFailed(targets));
      return;
    }

    const progress = (printed: string[]) =>
      setRow(key, {
        phase: "confirming",
        ...progressLabels(targets, result.purchased, printed),
        batch: result.printBatch ?? null,
      });
    progress([]);
    const watch = skipWatch(result.printBatch);
    const confirmation = await onAwaitPrinted(
      result.purchased,
      progress,
      abortRef.current?.signal,
      Boolean(result.printBatch),
      watchFailed ? failedIds : undefined,
      watch?.fetchSkipped,
    );
    // Only bought labels: one released as failed is never dropped from the
    // wait (it may print on its own), and its own Retry names it.
    const skippedNow = confirmation.skipped ?? [];
    noteSkipped(
      key,
      targets,
      result.printBatch ?? "",
      watch?.reasons(),
      skippedNow,
    );
    const failure = printVerdict(
      targets,
      failedIds,
      confirmation,
      result.printBatch,
    );
    if (failure) {
      setRow(key, { phase: "failed", ...failure });
      return;
    }
    setRow(key, {
      phase: "printed",
      labels: labelCount(targets.filter((t) => !skippedNow.includes(t.id))),
    });
  };

  const buy = async (key: string, targets: ShipmentSummary[]) => {
    dropConfirm(key);
    setRow(key, { phase: "buying" });
    try {
      const result = await onBuyShipments(
        targets.map((t) => t.id),
        {
          printOrder: rowPrintOrder(targets).map((t) => t.id),
          onPhase: (phase) => setRow(key, { phase }),
        },
      );
      await settle(key, targets, result);
    } catch {
      // The page already toasts the failure; the row goes back to printable.
      setRow(key, purchaseFailed(targets));
    }
  };

  // Buys one row into a pre-staged batch: picks, open, purchases — and no
  // release. `previous` is the ready row a Retry buys the missing labels
  // into (same batch, no new picks). Whatever happens, a batch the ERP
  // opened pre-staged ends up on a ready row, never forgotten — or, when a
  // Stop left it without a single label, released at once (abandoned). If
  // the ERP did not pre-stage, the page released the batch itself and the
  // row prints the normal way (degraded); if it held none of the row's
  // shipments, they printed on their purchase (unheld) and the run goes on.
  // "failed": the purchase run broke off with an error.
  const prestageRow = async (
    row: PicklistRow,
    targets: ShipmentSummary[],
    previous: PrestagedRow | undefined,
    shouldStop: () => boolean,
  ): Promise<"ready" | "unheld" | "stopped" | "degraded" | "failed"> => {
    const { key } = row;
    const ids = targets.map((t) => t.id);
    progressRef.current[key] = {
      batch: previous?.batch ?? null,
      bought: [],
      failedIds: [],
    };
    setRow(key, { phase: previous ? "buying" : "picking" });
    try {
      const result = await onBuyShipments(ids, {
        printOrder: rowPrintOrder(targets).map((t) => t.id),
        onPhase: (phase) => setRow(key, { phase }),
        prestage: {
          rowLabel: row.label,
          batch: previous?.batch ?? null,
          shouldStop,
          onProgress: (progress) => {
            progressRef.current[key] = progress;
            setRow(key, {
              phase: "buying",
              progress: { ...progress, total: ids.length, ids },
            });
          },
        },
      });
      const outcome = prestageOutcome(result, previous);
      if (outcome.kind === "ready") {
        // New labels in the batch: whatever paused its poll is over.
        resume(outcome.row.batch);
        setRow(key, { phase: "ready", ...outcome.row });
        return "ready";
      }
      if (outcome.kind === "abandoned") {
        // Not one label in it: the ERP must not hold an empty batch for two
        // hours. A release it does not take changes nothing on paper — the
        // row is back to grey either way.
        await onReleasePrintBatch?.(
          outcome.batch,
          outcome.failedIds,
          "It holds no labels; the ERP closes it by itself later.",
          outcome.notAttempted,
        ).catch(() => false);
        setRow(key, { phase: "idle" });
        if (outcome.uncertain.length > 0) {
          toast({
            title: `Stopped — ${row.label}: a purchase may still have gone through`,
            description:
              "It failed here, but it may have reached the carrier. If so, its label prints by itself.",
          });
        }
        return "stopped";
      }
      if (outcome.kind === "stopped") {
        setRow(key, { phase: "idle" });
        return "stopped";
      }
      // Not held: released already (degraded) or never batched (unheld), so
      // it prints like a plain Print. Not awaited — the printer wait is no
      // purchase and must not hold the run's lock.
      void settle(key, targets, result).catch(() =>
        setRow(key, purchaseFailed(targets)),
      );
      return outcome.kind;
    } catch {
      const interrupted = interruptedRow(progressRef.current[key], targets);
      if (interrupted) {
        // Never forgotten: the row is ready over its batch. The run stops
        // all the same — something is wrong.
        setRow(key, {
          phase: "ready",
          ...prestagedRow(
            interrupted.batch,
            {
              purchased: interrupted.bought,
              failedIds: interrupted.failedIds,
              notAttempted: interrupted.notAttempted,
            },
            previous,
          ),
        });
        return "failed";
      }
      setRow(key, previous ? { phase: "ready", ...previous } : purchaseFailed(targets));
      return "failed";
    }
  };

  // "Pre-stage labels": every untouched row, in display order, one after the
  // other. Starts only from the button, never by itself.
  // One run at a time, also across renders: a click handled by an older
  // render (purchasing still false there) must not start a second loop over
  // the same rows — two batches, every purchase tried twice.
  const runningRef = React.useRef(false);
  const startRun = async () => {
    if (runningRef.current || purchasing || queue.length === 0) return;
    runningRef.current = true;
    stopRef.current = false;
    setStopping(false);
    setRunNote(null);
    setRunning(true);
    setRows((current) => queueRows(current, queue.map((row) => row.key)));
    try {
      for (const row of queue) {
        if (stopRef.current) break;
        const outcome = await prestageRow(
          row,
          row.targets,
          undefined,
          () => stopRef.current,
        );
        if (outcome === "degraded") {
          // The ERP does not pre-stage (yet): this row printed the normal
          // way, and the rest of the list must not print in one go.
          setRunNote(
            "Pre-staging is not available — this row printed right away and the run stopped.",
          );
        }
        if (outcome === "failed") {
          setRunNote(
            `The run stopped: buying ${row.label} broke off with an error. Ready rows can still be printed.`,
          );
        }
        // Ready, or nothing to hold (its labels printed on their purchase):
        // on to the next row. Anything else ends the run.
        if (outcome !== "ready" && outcome !== "unheld") break;
      }
    } finally {
      runningRef.current = false;
      setRows((current) => unqueueRows(current));
      setRunning(false);
      setStopping(false);
    }
  };

  const stopRun = () => {
    stopRef.current = true;
    setStopping(true);
  };

  // Before 18:00 Amsterdam customers can still cancel (decision 10-12):
  // every start of a run — the header's button or the page's banner — asks
  // first, so no label is bought early without a second click.
  const requestRun = () => {
    if (beforeCancelCutoff(Date.now())) {
      setEarlyAsk(true);
      return;
    }
    void startRun();
  };
  const confirmEarlyRun = () => {
    setEarlyAsk(false);
    void startRun();
  };

  // autoStartPrestage: the page's button was the click; start the run once
  // the rows are there, once per opening (StrictMode runs effects twice).
  const autoStarted = React.useRef(false);
  React.useEffect(() => {
    if (!open) autoStarted.current = false;
  }, [open]);
  React.useEffect(() => {
    if (!open || !autoStartPrestage || !prestageOn || autoStarted.current) return;
    if (queue.length === 0 || purchasing) return;
    autoStarted.current = true;
    requestRun();
    // startRun reads this render's queue; the guards above are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, autoStartPrestage, prestageOn, queue.length, purchasing]);

  // One fresh status of a batch, right before Print or Retry decides on it
  // (freshSnapshot): the last poll may be minutes old, or paused. What the
  // ERP said is kept for the row's count; when it fails or is slow, the last
  // known snapshot decides — Print never needs the status API.
  const latestSnapshot = async (batch: string) => {
    const known = snapshotsRef.current[batch];
    if (!statusRef.current) return known;
    const fresh = await freshSnapshot({
      batch,
      known,
      fetchStatus: statusRef.current,
      timeoutMs: PRINT_STATUS_TIMEOUT_MS,
    });
    if (fresh && fresh !== known) {
      setSnapshots((current) => ({ ...current, [batch]: fresh }));
    }
    return fresh;
  };

  // A ready row's Print: release the held batch — telling the ERP which
  // purchases never happened — then wait for the printer as any batch row.
  // What never happened is read against a fresh status of the batch
  // (latestSnapshot, reconcileRow): a purchase that timed out here but whose
  // label the batch holds is printed and waited for, never released as
  // failed. What is released as failed is still watched (settle's
  // watchFailed). A release the ERP did not take leaves the row ready, Print
  // still there.
  //
  // A row with labels nobody bought is not released silently (readyPrint):
  // Print stops at a question — buy them first, or print without them
  // (leaveOut). The release then names the ones never tried apart
  // (not_attempted_ids), next to failed_ids as always.
  const printReady = async (
    key: string,
    targets: ShipmentSummary[],
    state: PrestagedRow,
    {
      allowRetry = true,
      leaveOut = false,
    }: { allowRetry?: boolean; leaveOut?: boolean } = {},
  ) => {
    if (!onReleasePrintBatch) return;
    const before = rows[key];
    dropConfirm(key);
    resume(state.batch);
    // The spinner at once: the row is taken while its status is read.
    setRow(key, {
      phase: "confirming",
      ...progressLabels(targets, state.bought, []),
      batch: state.batch,
    });
    const latest = await latestSnapshot(state.batch);
    const decision = readyPrint(state, latest, targets, { leaveOut });
    if (decision.kind === "confirm") {
      // The row as it was (a batch found again keeps the ERP's view), with
      // the question underneath.
      if (before) setRow(key, { phase: "ready", ...decision.row });
      else clearRow(key);
      setPrintConfirm({
        key,
        label: rowByKey.get(key)?.label || latest?.row_label || state.batch,
        targets,
        row: decision.row,
        missing: decision.missing,
        allowRetry,
      });
      return;
    }
    const { row, failedIds, notAttemptedIds } = decision;
    const when = autoPrintWhen(latest?.auto_release_at, Date.now());
    setRow(key, {
      phase: "confirming",
      ...progressLabels(targets, row.bought, []),
      batch: state.batch,
    });
    const released = await onReleasePrintBatch(
      state.batch,
      failedIds,
      when
        ? `Its labels print automatically ${when}.`
        : "Its labels print automatically once the ERP releases the batch.",
      notAttemptedIds,
    ).catch(() => false);
    if (!released) {
      setRow(key, { phase: "ready", ...row });
      return;
    }
    await settle(
      key,
      targets,
      {
        purchased: row.bought,
        failures: [],
        failedIds,
        printBatch: state.batch,
      },
      true,
    ).catch(() => setRow(key, purchaseFailed(targets)));
  };

  // Retry before Print: buy what is missing into the same held batch — not
  // what a fresh status shows the batch holds after all (reconcileRow): a
  // second purchase there is a second label. It has a stop flag of its own,
  // raised when the popup goes away.
  const retryReady = async (
    key: string,
    targets: ShipmentSummary[],
    state: PrestagedRow,
  ) => {
    const row = rowByKey.get(key);
    if (!row || purchasing) return;
    dropConfirm(key);
    const flag: StopFlag = { stopped: false };
    retryStops.current.add(flag);
    resume(state.batch);
    // Takes the purchase lock at once: nothing else buys while it looks.
    setRow(key, { phase: "buying" });
    try {
      const latest = await latestSnapshot(state.batch);
      const current = reconcileRow(state, latest, targets);
      const missing = releaseFailedIds(current);
      if (missing.length === 0 || flag.stopped) {
        setRow(key, { phase: "ready", ...current });
        return;
      }
      await prestageRow(
        row,
        targets.filter((target) => missing.includes(target.id)),
        current,
        () => flag.stopped,
      );
    } catch {
      // Never left holding the purchase lock: back to the row it was.
      setRow(key, { phase: "ready", ...state });
    } finally {
      retryStops.current.delete(flag);
    }
  };

  // Print again: the ERP re-sends the row's merged job, and the row waits for
  // the labels the printer never confirmed — the purchase Retry (retryIds)
  // stays on the row untouched. An ERP refusal keeps the row red with the
  // ERP's own sentence next to it; Open label PDFs remains the way out.
  const printAgain = async (
    key: string,
    targets: ShipmentSummary[],
    failure: PrintFailure,
  ) => {
    const batch = failure.printBatch;
    if (!batch || !onRetryPrintBatch) return;
    // Followed again: the last snapshot said Failed, which keeps the batch
    // out of the poll, and its poll may have paused meanwhile.
    resume(batch);
    setSnapshots((current) =>
      current[batch]
        ? { ...current, [batch]: reprintSnapshot(current[batch]) as BatchSnapshot }
        : current,
    );
    const { unconfirmedIds } = failure;
    const progress = (printed: string[]) =>
      setRow(key, {
        phase: "confirming",
        ...progressLabels(targets, unconfirmedIds, printed),
        batch,
      });
    progress([]);
    try {
      await onRetryPrintBatch(batch);
    } catch (error) {
      setRow(key, {
        phase: "failed",
        ...failure,
        printError:
          error instanceof Error && error.message
            ? error.message
            : "The ERP refused to print this batch again.",
      });
      return;
    }
    // Never leaves the row spinning: the popup stays locked while it does.
    const watch = skipWatch(batch);
    const confirmation = await onAwaitPrinted(
      unconfirmedIds,
      progress,
      abortRef.current?.signal,
      true,
      undefined,
      watch?.fetchSkipped,
    ).catch((): PrintConfirmation => ({
      printed: [],
      unconfirmed: unconfirmedIds,
    }));
    const skippedNow = confirmation.skipped ?? [];
    noteSkipped(key, targets, batch, watch?.reasons(), skippedNow);
    const next = printFailure(
      targets,
      failure.retryIds,
      confirmation.unconfirmed,
      batch,
    );
    // Skipped now or at the row's first Print: neither came out.
    const notPrinted = [
      ...skippedNow,
      ...(skipped[key]?.labels ?? []).map((label) => label.id),
    ];
    setRow(
      key,
      next
        ? { phase: "failed", ...next }
        : {
            phase: "printed",
            labels: labelCount(
              targets.filter((t) => !notPrinted.includes(t.id)),
            ),
          },
    );
  };

  const confirmAll = () => {
    onConfirmAll?.(
      [
        ...picklist.groups.flatMap((group) => group.shipments),
        ...picklist.mixed,
      ]
        .filter((shipment) => shipment.own)
        .map((shipment) => shipment.id),
      summaryLine,
    );
    onOpenChange(false);
  };

  // Closing over pre-staged rows that were not printed asks first: the ERP
  // prints them by itself later, unattended, and the operator should know
  // when.
  const unprinted = prestageOn ? readyRows(rows) : [];
  const finishClose = (intent: "close" | "confirm-all") => {
    setCloseIntent(null);
    if (busy) return;
    if (intent === "confirm-all") confirmAll();
    else onOpenChange(false);
  };
  const requestClose = (intent: "close" | "confirm-all") => {
    if (busy) return;
    if (unprinted.length > 0) {
      setCloseIntent(intent);
      return;
    }
    finishClose(intent);
  };
  const autoPrint = autoPrintWhen(
    autoReleaseAt(
      unprinted.map((row) => row.batch),
      snapshots,
    ),
    Date.now(),
  );

  // A batch whose poll is paused says so, with the way to look again.
  const pausedNote = (batch: string) =>
    isPollPaused(stall, batch) && (
      <Button
        variant="link"
        size="sm"
        className="h-auto p-0 text-xs text-muted-foreground"
        title="Nothing changed in the ERP for two minutes, so the popup stopped asking. Print works regardless."
        onClick={() => resume(batch)}
      >
        check again
      </Button>
    );

  // Labels (boxes) a row's batch skipped; the notice above the list names them.
  const skippedCount = (labels: SkippedLabel[]) =>
    labels.reduce((total, label) => total + label.labels, 0);
  const skippedNote = (key: string) => {
    const labels = skipped[key]?.labels ?? [];
    if (labels.length === 0) return null;
    return (
      <span
        className="text-xs font-medium text-amber-800 tabular-nums"
        title={labels
          .map((label) => `${label.orderLabel}: ${label.reason}`)
          .join("\n")}
      >
        {skippedCount(labels)} skipped
      </span>
    );
  };

  // One cell tells the row's whole story: grey button (nothing happened),
  // spinner (picking / buying / waiting for the printer, with its count so
  // far), blue (pre-staged: held in the ERP, Print releases it), green
  // (printer confirmed), red (failed, with a retry over what is still
  // unlabeled and, for a print batch, a Print again). allowRetry is off for
  // batches found again after a reload: their shipments are not on this
  // list, so there is nothing here to buy them with.
  const statusCell = (
    key: string,
    targets: ShipmentSummary[],
    allowRetry = true,
  ) => {
    const state = rows[key] || { phase: "idle" };
    const labels = labelCount(targets);

    if (targets.length === 0) {
      return <span className="text-xs text-muted-foreground">pick only</span>;
    }
    switch (state.phase) {
      case "queued":
        return (
          <span className="text-xs text-muted-foreground">Queued</span>
        );
      case "picking":
        return (
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Picking…
          </span>
        );
      case "buying": {
        // Labels (boxes), like the row's total; the tooltip names the orders.
        // A Retry buys only part of the row: count over what it buys.
        const buying =
          state.progress &&
          buyingCount(
            state.progress.ids
              ? targets.filter((t) => state.progress?.ids?.includes(t.id))
              : targets,
            state.progress,
          );
        return (
          <span
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums"
            title={
              buying
                ? `${buying.orders} order${buying.orders === 1 ? "" : "s"} · ${buying.labels} label${buying.labels === 1 ? "" : "s"} to buy`
                : undefined
            }
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Buying…
            {buying &&
              ` ${buying.done}/${buying.labels} label${buying.labels === 1 ? "" : "s"}`}
            {state.progress && state.progress.failedIds.length > 0 && (
              <span className="text-red-700">
                · {state.progress.failedIds.length} failed
              </span>
            )}
          </span>
        );
      }
      case "ready": {
        const latest = snapshots[state.batch];
        const current = reconcileRow(state, latest, targets);
        const count = readyLabels(
          targets,
          current.bought,
          readyIds(latest, current.bought),
        );
        // Persistent, not a toast: labels of this row nobody bought stay
        // in sight until they are bought or printed without on purpose.
        const missing = unboughtLabels(current, targets);
        const unknown = statusUnknown.includes(state.batch);
        const badge = readyBadge(count);
        const stalled = isPollPaused(stall, state.batch);
        return (
          <span className="inline-flex items-center gap-2">
            {missing && (
              <span
                className="text-xs font-medium text-amber-800 tabular-nums"
                title={`${unboughtWhy(missing, !allowRetry)}: ${missing.orders.join(", ")}`}
              >
                {missing.labels} not bought
              </span>
            )}
            {badge.kind === "ready" ? (
              <span
                className="inline-flex items-center gap-1.5 rounded-full bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-700"
                title="Bought, every label attached and held in the ERP — nothing printed yet"
              >
                <Layers className="h-3.5 w-3.5" /> Ready
              </span>
            ) : (
              <span
                className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600 tabular-nums"
                title={
                  badge.kind === "unknown"
                    ? "Bought; the ERP's status could not be read. Print works regardless."
                    : stalled
                      ? "No new label in the ERP for two minutes. Print anyway: the ERP waits for late labels and prints what it has."
                      : "Bought; the ERP is still attaching label files. Print now waits for them before the stack goes to the printer."
                }
              >
                {/* Spins only while labels are still coming in. */}
                {badge.kind === "preparing" && !stalled && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                )}
                {badge.kind === "preparing"
                  ? `Preparing ${badge.attached}/${badge.labels}${stalled ? " · still waiting for the ERP, you can print anyway" : ""}`
                  : "Bought"}
              </span>
            )}
            {allowRetry && missing && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={purchasing}
                title="Buy the missing labels into the same held batch"
                onClick={() => retryReady(key, targets, state)}
              >
                <RotateCcw className="h-3 w-3 mr-1" /> Retry {missing.labels}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs tabular-nums"
              title={`${count.attachedLabels ?? "?"} of ${count.labels} label(s) attached in the ERP — Print sends the stack to the printer`}
              onClick={() => printReady(key, targets, state, { allowRetry })}
            >
              <Printer className="h-3.5 w-3.5 mr-1.5" />
              Print {count.attachedLabels ?? "?"}/{count.labels}
            </Button>
            {unknown && (
              <span className="text-xs text-muted-foreground">
                status unknown
              </span>
            )}
            {pausedNote(state.batch)}
          </span>
        );
      }
      case "confirming": {
        const started = waitStart.current[key];
        const note =
          started !== undefined
            ? waitingNote(state.confirmedLabels, state.labels, now - started)
            : null;
        // The batch's own view while the printer has not confirmed: still
        // collecting labels, or how many already went to the printer.
        const latest = state.batch ? snapshots[state.batch] : undefined;
        const held = new Set(
          (latest?.items ?? [])
            .filter((item) => item.state !== "Skipped")
            .map((item) => item.karrio_shipment_id),
        );
        const stage = printerStage(
          latest,
          targets,
          targets.map((t) => t.id).filter((id) => held.has(id)),
        );
        return (
          <span
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums"
            title="Sent to the ERP. The count rises once PrintNode reports the stack's print jobs done; a big stack is confirmed in one go."
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Waiting for
            printer… {state.confirmedLabels}/{state.labels}
            {stage?.kind === "collecting" && (
              <span className="text-muted-foreground/80">
                · ERP collecting labels
              </span>
            )}
            {stage?.kind === "sent" && (
              <span className="text-sky-700">
                · sent {stage.sentLabels}/{stage.labels}
              </span>
            )}
            {note && <span className="text-muted-foreground/80">· {note}</span>}
          </span>
        );
      }
      case "printed": {
        const printed = (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700">
            <CheckCircle2 className="h-3.5 w-3.5" />
            {state.labels} label{state.labels === 1 ? "" : "s"} printed
          </span>
        );
        const note = skippedNote(key);
        return note ? (
          <span className="inline-flex items-center gap-2">
            {printed}
            {note}
          </span>
        ) : (
          printed
        );
      }
      case "failed":
        return (
          <span className="inline-flex items-center gap-2">
            {state.printError && (
              <span className="max-w-[16rem] whitespace-normal text-left text-xs text-red-700">
                {state.printError}
              </span>
            )}
            <span
              className="inline-flex items-center gap-1.5 rounded-full bg-red-50 px-2.5 py-1 text-xs font-medium text-red-700"
              title={state.reason}
            >
              <XCircle className="h-3.5 w-3.5" /> Failed
            </span>
            {skippedNote(key)}
            {onRetryPrintBatch && canPrintAgain(state) && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                title="Send this row's labels to the printer again"
                onClick={() => printAgain(key, targets, state)}
              >
                <Printer className="h-3 w-3 mr-1" /> Print again
              </Button>
            )}
            {allowRetry && state.retryIds.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={purchasing}
                onClick={() =>
                  buy(
                    key,
                    targets.filter((t) => state.retryIds.includes(t.id)),
                  )
                }
              >
                <RotateCcw className="h-3 w-3 mr-1" /> Retry
              </Button>
            )}
          </span>
        );
      default:
        return (
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={purchasing}
            onClick={() => buy(key, targets)}
          >
            <Printer className="h-3.5 w-3.5 mr-1.5" />
            Print {labels} label{labels === 1 ? "" : "s"}
          </Button>
        );
    }
  };

  // A batch pre-staged earlier: Print while the ERP still holds it, its
  // progress once printing from here, or where the ERP says it is.
  const recoveredCell = (snapshot: BatchSnapshot) => {
    const key = recoveredKey(snapshot.batch);
    // Named by their order number when they are on this list too (the
    // question before Print lists them); otherwise by their id.
    const targets = recoveredTargets(snapshot).map((target) => ({
      ...target,
      orderLabel: orderLabels.get(target.id) ?? target.orderLabel,
    }));
    if (rows[key]) return statusCell(key, targets, false);
    if (snapshot.status === "Open") {
      const { bought, failedIds } = recoveredRelease(snapshot);
      const counts = heldCounts(snapshot);
      const when = autoPrintWhen(snapshot.auto_release_at, Date.now());
      return (
        <span className="inline-flex items-center gap-2">
          {pausedNote(snapshot.batch)}
          {counts.total > counts.attached && (
            <span className="text-xs font-medium text-amber-800 tabular-nums">
              {counts.total - counts.attached} without a label
            </span>
          )}
          {when && (
            <span className="text-xs text-muted-foreground">
              prints automatically {when}
            </span>
          )}
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs tabular-nums"
            title="Send this row's held labels to the printer"
            onClick={() =>
              printReady(
                key,
                targets,
                { batch: snapshot.batch, bought, failedIds, notAttempted: [] },
                { allowRetry: false },
              )
            }
          >
            <Printer className="h-3.5 w-3.5 mr-1.5" />
            Print {counts.attached}/{counts.total}
          </Button>
        </span>
      );
    }
    const failure = recoveredFailure(snapshot);
    if (failure) {
      return (
        <span className="inline-flex items-center gap-2">
          <span
            className="inline-flex items-center gap-1.5 rounded-full bg-red-50 px-2.5 py-1 text-xs font-medium text-red-700"
            title={failure.reason}
          >
            <XCircle className="h-3.5 w-3.5" /> {snapshot.status}
          </span>
          {onRetryPrintBatch && canPrintAgain(failure) && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              title="Send this row's labels to the printer again"
              onClick={() => printAgain(key, targets, failure)}
            >
              <Printer className="h-3 w-3 mr-1" /> Print again
            </Button>
          )}
        </span>
      );
    }
    if (snapshot.status === "Printed") {
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700">
          <CheckCircle2 className="h-3.5 w-3.5" /> Printed
        </span>
      );
    }
    // Queued or Printing: on its way, followed until it is done.
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
        {["Queued", "Printing"].includes(snapshot.status) && (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        )}
        {snapshot.status}
        {pausedNote(snapshot.batch)}
      </span>
    );
  };

  const rowTone = (key: string, isTicked: boolean) => {
    const state = rows[key] || { phase: "idle" };
    if (state.phase === "printed") {
      // Labels of it the ERP left out: amber, not the all-clear green.
      return skipped[key]?.labels.length
        ? "bg-amber-50/60"
        : "bg-emerald-50/50";
    }
    if (state.phase === "failed") return "bg-red-50/50";
    if (state.phase === "ready") {
      // Labels nobody bought: amber, not the calm blue of a full stack.
      const current = reconcileRow(
        state,
        snapshots[state.batch],
        rowByKey.get(key)?.targets,
      );
      return releaseFailedIds(current).length > 0
        ? "bg-amber-50/60"
        : "bg-sky-50/40";
    }
    return isTicked ? "bg-muted/40" : "";
  };

  const headerCell =
    "py-2 px-3 text-xs font-medium uppercase tracking-wide text-muted-foreground";
  const numberCell = "py-2.5 px-3 text-right tabular-nums";
  const boxesNote = (boxes: number) =>
    prestageOn && (
      <span className="block text-xs text-muted-foreground tabular-nums">
        {boxes} box{boxes === 1 ? "" : "es"}
      </span>
    );

  const stackTable = (groups: SkuGroup[]) => (
    <table className="w-full text-sm">
      <thead className="sticky top-0 bg-background shadow-[0_1px_0_0_hsl(var(--border))]">
        <tr className="text-left">
          <th className={`${headerCell} w-10`}></th>
          <th className={headerCell}>SKU</th>
          {picklist.methods.map((method) => (
            <th
              key={method}
              className={`${headerCell} text-right whitespace-nowrap`}
            >
              {method}
            </th>
          ))}
          <th className={`${headerCell} text-right`}>Total</th>
          <th className={`${headerCell} text-right pr-3`}>Labels</th>
        </tr>
      </thead>
      <tbody>
        {groups.map((group) => {
          const row = rowByKey.get(stackKey(group.sku));
          if (!row) return null;
          const isTicked = ticked.includes(row.key);
          return (
            <tr key={row.key} className={`border-t ${rowTone(row.key, isTicked)}`}>
              <td className="py-2.5 px-3">
                <Checkbox
                  checked={isTicked}
                  onCheckedChange={(checked) => toggle(row.key, checked === true)}
                />
              </td>
              <td
                className={`py-2.5 px-3 ${isTicked ? "text-muted-foreground line-through" : ""}`}
              >
                {/* The SKU alone: the warehouse picks by SKU, and the row's
                    Print already names its label count, so neither the
                    product title nor a boxes note adds anything here. */}
                <span className="font-medium">{group.sku}</span>
              </td>
              {/* Units to pick, mixed orders included; the Labels cell
                  buys and prints this SKU's own stack only. */}
              {picklist.methods.map((method) => (
                <td key={method} className={numberCell}>
                  {group.pickPerMethod[method] || ""}
                </td>
              ))}
              <td className={`${numberCell} font-semibold`}>
                {group.pickUnits}
              </td>
              <td className="py-2.5 px-3 text-right whitespace-nowrap">
                {statusCell(row.key, row.targets)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );

  // The labels of orders with several SKUs (or several units in one
  // parcel): one line per order. Their units are already counted in the SKU
  // rows above, so no SKU lines here — only what to print and where it goes.
  const mixedTable = (orders: MixedOrder[]) => (
    <table className="w-full text-sm">
      <tbody>
        {orders.map((order) => {
          const row = rowByKey.get(orderKey(order.id));
          if (!row) return null;
          const isTicked = ticked.includes(row.key);
          return (
            <tr key={row.key} className={`border-t ${rowTone(row.key, isTicked)}`}>
              <td className="py-2 px-3 w-10">
                <Checkbox
                  checked={isTicked}
                  onCheckedChange={(checked) => toggle(row.key, checked === true)}
                />
              </td>
              <td
                className={`py-2 px-3 ${isTicked ? "text-muted-foreground line-through" : ""}`}
              >
                <span className="font-medium">{order.orderLabel}</span>
                {/* Print names the label count; a row without one (own
                    delivery, pick only) keeps its boxes note. */}
                {row.targets.length === 0 && boxesNote(row.boxes)}
              </td>
              <td className="py-2 px-3 text-right text-xs text-muted-foreground whitespace-nowrap">
                {order.method}
              </td>
              <td className="py-2 px-3 text-right whitespace-nowrap">
                {statusCell(row.key, row.targets)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );

  const sectionTitle = (text: string) => (
    <p className="px-3 pt-3 pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
      {text}
    </p>
  );

  const recoveredSnapshots = (recovered ?? []).flatMap((name) =>
    snapshots[name] ? [snapshots[name]] : [],
  );
  const queueLabels = labelCount(queue.flatMap((row) => row.targets));
  const skippedRows = Object.entries(skipped);
  const skippedTotal = skippedRows.reduce(
    (total, [, entry]) => total + skippedCount(entry.labels),
    0,
  );
  // The run in one line, shown once every row is ticked and handed to the
  // closing toast, so "All picked & labeled" ends with what came out.
  const summaryLine = runSummaryText(
    runSummary(
      rows,
      displayRows
        .filter((row) => row.targets.length > 0)
        .map((row) => ({
          ...row,
          skippedIds: (skipped[row.key]?.labels ?? []).map((label) => label.id),
        })),
      { orders: shipments.length, labels: totalLabels, skippedLabels: skippedTotal },
    ),
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : requestClose("close"))}
    >
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle className="flex items-center justify-between pr-6">
            <span>Pick &amp; Print</span>
            <span className="text-sm font-normal text-muted-foreground">
              {shipments.length} order{shipments.length === 1 ? "" : "s"} ·{" "}
              {totalLabels} label{totalLabels === 1 ? "" : "s"} ·{" "}
              {ticked.length}/{rowKeys.length} confirmed
            </span>
          </DialogTitle>
          <DialogDescription>
            Pick per row, hit Print once the stack of boxes is packed — any
            label from that batch fits any box in the row. Stick the labels,
            tick the row. Orders with several SKUs are counted in the SKU rows
            and print their labels from the list below.
          </DialogDescription>
        </DialogHeader>

        {prestageOn && rowKeys.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-sky-200 bg-sky-50/60 px-3 py-2">
            {running ? (
              <Button
                variant="outline"
                size="sm"
                disabled={stopping}
                title="Stops after the label being bought now. Labels already bought stay bought — print each ready row with its own Print."
                onClick={stopRun}
              >
                <Square className="h-3.5 w-3.5 mr-1.5" />
                {stopping ? "Stopping…" : "Stop"}
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={purchasing || queue.length === 0}
                title="Buys the labels of every row now, one row after the other, and holds them in the ERP. Nothing prints until you press a row's Print."
                onClick={requestRun}
              >
                <Layers className="h-3.5 w-3.5 mr-1.5" />
                Pre-stage labels
                {queue.length > 0 && ` (${queueLabels})`}
              </Button>
            )}
            <span className="text-xs text-sky-900">
              {running
                ? "Buying row after row — Print any ready row meanwhile."
                : "Buys every row now; each row prints when you press its Print."}
            </span>
            {runNote && (
              <span className="basis-full text-xs text-amber-800">{runNote}</span>
            )}
          </div>
        )}

        {prestageOn && earlyAsk && !running && (
          <EarlyPrestageConfirm
            disabled={purchasing || queue.length === 0}
            onConfirm={confirmEarlyRun}
            onCancel={() => setEarlyAsk(false)}
          />
        )}

        {/* Labels the ERP left out of a printed row, with its own reason:
            stays until the popup is closed, also when the rest printed. */}
        {skippedRows.length > 0 && (
          <div
            role="alert"
            aria-labelledby="picklist-skipped-title"
            className="space-y-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900"
          >
            <p id="picklist-skipped-title" className="text-sm font-medium">
              {skippedTotal} label{skippedTotal === 1 ? "" : "s"} not printed —
              the ERP skipped {skippedTotal === 1 ? "it" : "them"}
            </p>
            {skippedRows.map(([key, entry]) => {
              const state = rows[key];
              return (
                <div key={key} className="space-y-0.5">
                  <p className="font-medium tabular-nums">
                    {entry.label}:{" "}
                    {state?.phase === "printed" && `${state.labels} printed, `}
                    {skippedCount(entry.labels)} skipped
                  </p>
                  <ul className="space-y-0.5">
                    {entry.labels.map((label) => (
                      <li key={label.id} className="break-words">
                        <span className="font-medium tabular-nums">
                          {label.orderLabel}
                        </span>
                        {label.labels > 1 && ` (${label.labels} labels)`} —{" "}
                        {label.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        )}

        {picklist.shipmentsWithoutItems > 0 && (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            {picklist.shipmentsWithoutItems} shipment(s) carry no order lines —
            they are not on this list and need handling from the order itself.
          </p>
        )}

        {rowKeys.length === 0 ? (
          prestageOn && recovered === null && !recoveredError ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              Loading rows pre-staged earlier…
            </p>
          ) : (
            recoveredSnapshots.length === 0 &&
            !recoveredError && (
              <p className="py-6 text-center text-sm text-muted-foreground">
                Nothing to pick in this selection.
              </p>
            )
          )
        ) : (
          <div className="max-h-[60vh] overflow-y-auto rounded-md border">
            {picklist.groups.length > 0 && stackTable(picklist.groups)}

            {picklist.mixed.length > 0 && (
              <div className={picklist.groups.length > 0 ? "border-t" : ""}>
                {sectionTitle("Labels per order (several SKUs)")}
                {mixedTable(picklist.mixed)}
              </div>
            )}
          </div>
        )}

        {prestageOn && (recoveredSnapshots.length > 0 || recoveredError) && (
          <div className="rounded-md border">
            {sectionTitle("Pre-staged earlier")}
            {recoveredError ? (
              <p className="px-3 pb-3 text-xs text-muted-foreground">
                Rows pre-staged earlier could not be loaded — the ERP still
                prints them by itself.
              </p>
            ) : (
              <table className="w-full text-sm">
                <tbody>
                  {recoveredSnapshots.map((snapshot) => (
                    <tr
                      key={snapshot.batch}
                      className={`border-t ${rowTone(recoveredKey(snapshot.batch), false)}`}
                    >
                      <td className="py-2.5 px-3">
                        <span className="font-medium">
                          {snapshot.row_label || snapshot.batch}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {snapshot.batch}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        {recoveredCell(snapshot)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        {printConfirm && (
          <div
            role="alertdialog"
            aria-labelledby="picklist-unbought-title"
            className="space-y-1.5 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900"
          >
            <p id="picklist-unbought-title" className="text-sm font-medium">
              {printConfirm.label}: {printConfirm.missing.labels} label
              {printConfirm.missing.labels === 1 ? "" : "s"} not bought
            </p>
            <p>
              {unboughtWhy(printConfirm.missing, !printConfirm.allowRetry)}.
              Printed now, {printConfirm.missing.orders.length === 1
                ? "this order gets"
                : "these orders get"}{" "}
              no label from this row:
            </p>
            <p className="break-words font-medium tabular-nums">
              {printConfirm.missing.orders.join(", ")}
            </p>
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <Button
                variant="outline"
                size="sm"
                autoFocus={!printConfirm.allowRetry}
                onClick={() => setPrintConfirm(null)}
              >
                Cancel
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  printReady(
                    printConfirm.key,
                    printConfirm.targets,
                    printConfirm.row,
                    { allowRetry: printConfirm.allowRetry, leaveOut: true },
                  )
                }
              >
                <Printer className="h-3.5 w-3.5 mr-1.5" />
                Print without these {printConfirm.missing.labels}
              </Button>
              {printConfirm.allowRetry && (
                <Button
                  size="sm"
                  autoFocus
                  disabled={purchasing}
                  title={
                    purchasing
                      ? "Another row is being bought — wait for it, then buy these"
                      : "Buy the missing labels into the same held batch; press Print again once they are in"
                  }
                  onClick={() =>
                    retryReady(
                      printConfirm.key,
                      printConfirm.targets,
                      printConfirm.row,
                    )
                  }
                >
                  <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
                  Buy them first
                </Button>
              )}
            </div>
          </div>
        )}

        {closeIntent && !busy && unprinted.length > 0 && (
          <div
            role="alertdialog"
            className="flex flex-wrap items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
          >
            <span className="flex-1">
              {unprinted.length} row{unprinted.length === 1 ? "" : "s"}{" "}
              pre-staged, not printed — they print automatically{" "}
              {autoPrint ?? "later"}.
            </span>
            <Button variant="outline" size="sm" onClick={() => setCloseIntent(null)}>
              Keep open
            </Button>
            <Button size="sm" onClick={() => finishClose(closeIntent)}>
              Close anyway
            </Button>
          </div>
        )}

        {allConfirmed && !busy && (
          <div
            role="status"
            className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-900 tabular-nums"
          >
            {summaryLine}
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-between">
          <div>
            {onOpenLabels && (
              <Button variant="outline" size="sm" onClick={onOpenLabels}>
                Open label PDFs
              </Button>
            )}
          </div>
          <Button
            size="sm"
            disabled={!allConfirmed || busy}
            title={allConfirmed ? undefined : "Tick every row first"}
            onClick={() => requestClose("confirm-all")}
          >
            All picked &amp; labeled
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
