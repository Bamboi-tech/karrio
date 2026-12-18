// The Pick & Print grouping invariants (see components/picklist.ts). These
// pin the two facts the popup's safety rests on: a stack row only ever pools
// boxes whose labels are interchangeable, and the label counts the operator
// reads are parcel counts, not unit counts.

import { describe, expect, it } from "vitest";
import {
  attachedIds,
  autoPrintWhen,
  autoReleaseAt,
  awaitPrintConfirmation,
  batchesToPoll,
  BatchSnapshot,
  buildPicklist,
  beforeCancelCutoff,
  canPrintAgain,
  clockTime,
  CUSTOMER_CANCEL_CUTOFF,
  EARLY_PRESTAGE_QUESTION,
  freshSnapshot,
  heldCounts,
  interruptedRow,
  isBusy,
  isPurchasing,
  labelCount,
  mergeSkipped,
  picklistRows,
  POLL_STALL_TICKS,
  pollStall,
  PRESTAGE_POLL_MS,
  prestagedEarlier,
  PrestagedRow,
  prestagedRow,
  prestageOutcome,
  prestageQueue,
  prestageUnavailable,
  printFailure,
  PRINTER_UNCONFIRMED_REASON,
  printVerdict,
  progressLabels,
  queueRows,
  readyLabels,
  readyBadge,
  buyingCount,
  waitingNote,
  runSummary,
  runSummaryText,
  printerStage,
  trackWaitStart,
  shouldSuggestPrestage,
  hasErpError,
  reprintSnapshot,
  readyIds,
  readyPrint,
  readyRows,
  reconcileRow,
  recoveredFailure,
  recoveredRelease,
  recoveredTargets,
  releaseFailedIds,
  releaseNotAttemptedIds,
  resumePoll,
  retrying,
  rowPrintOrder,
  RowState,
  ShipmentSummary,
  SKIPPED_WITHOUT_REASON,
  skippedLabels,
  skippedReasons,
  skipWatcher,
  unboughtLabels,
  unqueueRows,
  warehouseClock,
} from "../components/picklist";

// The ERP's Monta layout: one parcel per product unit, order lines riding on
// the first parcel only (shipments.py:_parcels_from_settings).
const montaShipment = (
  id: string,
  sku: string,
  qty: number,
  metadata: Record<string, unknown> = {},
) => ({
  id,
  metadata: { shipping_method: "PostNL", ...metadata },
  parcels: [
    { items: [{ sku, title: sku.toLowerCase(), quantity: qty }] },
    ...Array.from({ length: qty - 1 }, () => ({ items: [] })),
  ],
});

// The ERP's direct-carrier layout: every unit in ONE weighed parcel
// (shipments.py:_parcels_from_items) — one label for the whole box.
const directShipment = (id: string, sku: string, qty: number) => ({
  id,
  metadata: { shipping_method: "DHL" },
  parcels: [{ items: [{ sku, title: sku.toLowerCase(), quantity: qty }] }],
});

describe("buildPicklist", () => {
  it("pools per-unit single-SKU orders into one stack with per-parcel labels", () => {
    const picklist = buildPicklist([
      montaShipment("shp_1", "BAM-01", 2),
      montaShipment("shp_2", "BAM-01", 1),
    ]);

    expect(picklist.groups).toHaveLength(1);
    expect(picklist.mixed).toHaveLength(0);
    const [group] = picklist.groups;
    expect(group.pickUnits).toBe(3);
    expect(group.pickPerMethod).toEqual({ PostNL: 3 });
    expect(labelCount(group.buyable)).toBe(3);
  });

  it("keeps a multi-unit single-parcel order out of the stack", () => {
    // Two units in one direct-carrier box: its single label states that
    // box's weight and contents, so it must not be pooled with per-unit
    // boxes of the same SKU where "any label fits any box".
    const picklist = buildPicklist([
      montaShipment("shp_1", "BAM-01", 1),
      directShipment("shp_2", "BAM-01", 2),
    ]);

    expect(picklist.groups.map((g) => g.shipments.map((s) => s.id))).toEqual([
      ["shp_1"],
    ]);
    expect(picklist.mixed.map((m) => m.id)).toEqual(["shp_2"]);
    expect(picklist.mixed[0].labels).toBe(1);
    expect(picklist.mixed[0].units).toBe(2);
    expect(picklist.mixed[0].lines).toEqual([{ sku: "BAM-01", qty: 2 }]);
  });

  it("keeps SKU-mixing orders out of the stack", () => {
    const picklist = buildPicklist([
      {
        id: "shp_3",
        metadata: { shipping_method: "PostNL" },
        parcels: [
          { items: [{ sku: "BAM-01", quantity: 1 }] },
          { items: [{ sku: "BAM-02", quantity: 1 }] },
        ],
      },
    ]);

    // Pick-only SKU rows: nothing of their own to buy.
    expect(
      picklist.groups.map((g) => [g.sku, g.shipments.length, g.buyable.length]),
    ).toEqual([
      ["BAM-01", 0, 0],
      ["BAM-02", 0, 0],
    ]);
    expect(picklist.mixed.map((m) => m.lines)).toEqual([
      [
        { sku: "BAM-01", qty: 1 },
        { sku: "BAM-02", qty: 1 },
      ],
    ]);
  });

  it("never buys own-delivery rows and sorts their column last", () => {
    const picklist = buildPicklist([
      montaShipment("shp_1", "BAM-01", 1),
      montaShipment("shp_4", "BAM-01", 1, { fulfilment_mode: "self_delivery" }),
    ]);

    const [group] = picklist.groups;
    expect(group.shipments).toHaveLength(2);
    expect(group.buyable.map((s) => s.id)).toEqual(["shp_1"]);
    expect(picklist.methods).toEqual(["PostNL", "Own delivery"]);
  });

  it("reports shipments without order lines instead of dropping them silently", () => {
    const picklist = buildPicklist([
      { id: "shp_5", metadata: {}, parcels: [{ items: [] }] },
      montaShipment("shp_1", "BAM-01", 1),
    ]);

    expect(picklist.shipmentsWithoutItems).toBe(1);
    expect(picklist.groups).toHaveLength(1);
  });

  it("labels a method-less row with the broker, not a guessed carrier", () => {
    const picklist = buildPicklist([
      {
        id: "shp_6",
        metadata: {},
        parcels: [{ items: [{ sku: "BAM-01", quantity: 1 }] }],
      },
    ]);

    expect(picklist.groups[0].pickPerMethod).toEqual({ Monta: 1 });
  });
});

// The SKU rows are the complete pick list: a mixed order's units count in
// the pick columns of every SKU it holds, per its own method. Its labels stay
// on its own row — SKU rows buy, print and count their own stack only.
describe("buildPicklist pick columns", () => {
  const mixedOrder = (
    id: string,
    method: string,
    lines: Array<[string, number]>,
  ) => ({
    id,
    metadata: { shipping_method: method },
    parcels: lines.flatMap(([sku, qty]) =>
      Array.from({ length: qty }, (_, unit) => ({
        items:
          unit === 0 ? [{ sku, title: sku.toLowerCase(), quantity: qty }] : [],
      })),
    ),
  });
  const shipments = [
    montaShipment("shp_1", "BAM-01-12", 2),
    montaShipment("shp_2", "BAM-01-12", 1, { shipping_method: "DHL" }),
    mixedOrder("shp_3", "DHL", [
      ["BAM-01-12", 1],
      ["BAM-01-24", 1],
    ]),
    directShipment("shp_4", "BAM-01-24", 3),
    mixedOrder("shp_5", "PostNL", [
      ["BAM-01-12", 2],
      ["BAM-03", 1],
    ]),
  ];
  const picklist = buildPicklist(shipments);
  const group = (sku: string) =>
    picklist.groups.find((g) => g.sku === sku) as (typeof picklist.groups)[0];

  it("counts a mixed order's units in each of its SKU rows, per method", () => {
    // Stack 2× PostNL + 1× DHL; mixed shp_3 adds 1× DHL, shp_5 2× PostNL.
    expect(group("BAM-01-12").pickPerMethod).toEqual({ DHL: 2, PostNL: 4 });
    expect(group("BAM-01-12").pickUnits).toBe(6);
    // No stack of its own: shp_3 1× DHL, direct shp_4 3× DHL.
    expect(group("BAM-01-24").pickPerMethod).toEqual({ DHL: 4 });
    expect(group("BAM-01-24").pickUnits).toBe(4);
    expect(group("BAM-03").pickPerMethod).toEqual({ PostNL: 1 });
  });

  it("gives a SKU that only occurs in mixed orders a pick-only row", () => {
    const rows = picklistRows(picklist);

    expect(rows.map((row) => row.key)).toEqual([
      "sku:BAM-01-12",
      "sku:BAM-01-24",
      "sku:BAM-03",
      "order:shp_3",
      "order:shp_4",
      "order:shp_5",
    ]);
    const bam0124 = rows[1];
    expect(bam0124).toEqual({
      key: "sku:BAM-01-24",
      label: "BAM-01-24",
      targets: [],
      boxes: 0,
    });
    // Nothing to buy: the pre-stage walk is the stack, then the orders.
    expect(prestageQueue(rows, {}).map((row) => row.key)).toEqual([
      "sku:BAM-01-12",
      "order:shp_3",
      "order:shp_4",
      "order:shp_5",
    ]);
  });

  it("keeps a stack row's targets and boxes to its own stack", () => {
    const [bam0112] = picklistRows(picklist);

    expect(bam0112.targets.map((t) => t.id)).toEqual(["shp_1", "shp_2"]);
    expect(bam0112.boxes).toBe(3);
    expect(group("BAM-01-12").shipments.map((s) => s.id)).toEqual([
      "shp_1",
      "shp_2",
    ]);
  });

  it("counts every label once: the header's totals do not change", () => {
    const rows = picklistRows(picklist);
    // shp_1 2 + shp_2 1 + shp_3 2 + shp_4 1 + shp_5 3.
    expect(labelCount(rows.flatMap((row) => row.targets))).toBe(9);
    expect(rows.reduce((total, row) => total + row.boxes, 0)).toBe(9);
    // Every order is on exactly one label row.
    const ids = rows.flatMap((row) => row.targets.map((t) => t.id));
    expect([...ids].sort()).toEqual(shipments.map((s) => s.id).sort());
    expect(
      runSummary(
        {},
        rows.filter((row) => row.targets.length > 0),
        {
          orders: shipments.length,
          labels: 9,
          skippedLabels: 0,
        },
      ),
    ).toMatchObject({ orders: 5, labels: 9, rows: 4, notPrintedRows: 4 });
  });

  it("names the mixed order's own-delivery units in that column", () => {
    const own = buildPicklist([
      {
        ...mixedOrder("shp_6", "DHL", [
          ["BAM-01", 1],
          ["BAM-02", 1],
        ]),
        metadata: { fulfilment_mode: "self_delivery" },
      },
    ]);

    expect(own.groups.map((g) => [g.sku, g.pickPerMethod])).toEqual([
      ["BAM-01", { "Own delivery": 1 }],
      ["BAM-02", { "Own delivery": 1 }],
    ]);
    expect(picklistRows(own).every((row) => row.targets.length === 0)).toBe(
      true,
    );
  });
});

// The waiting row's "12/29" (see picklist-dialog.tsx).
describe("progressLabels", () => {
  // One stack: shp_1 is two boxes, shp_2 one, shp_3 three.
  const [stack] = buildPicklist([
    montaShipment("shp_1", "BAM-01", 2),
    montaShipment("shp_2", "BAM-01", 1),
    montaShipment("shp_3", "BAM-01", 3),
  ]).groups;
  const all = ["shp_1", "shp_2", "shp_3"];

  it("counts labels (boxes), not orders", () => {
    expect(progressLabels(stack.buyable, all, ["shp_1", "shp_3"])).toEqual({
      labels: 6,
      confirmedLabels: 5,
    });
    // A direct-carrier box is one label however many units it holds.
    const [order] = buildPicklist([directShipment("shp_4", "BAM-02", 3)]).mixed;
    expect(progressLabels([order], ["shp_4"], ["shp_4"])).toEqual({
      labels: 1,
      confirmedLabels: 1,
    });
  });

  it("counts over what was bought, not over the whole row", () => {
    // shp_3's purchase failed: it prints nothing, so the count never waits
    // for its three boxes.
    expect(
      progressLabels(stack.buyable, ["shp_1", "shp_2"], ["shp_1"]),
    ).toEqual({ labels: 3, confirmedLabels: 2 });
  });

  it("starts at zero before the printer confirms anything", () => {
    expect(progressLabels(stack.buyable, all, [])).toEqual({
      labels: 6,
      confirmedLabels: 0,
    });
  });
});

// The print poll runs on a fake clock: sleep() advances it, fetchPrinted()
// answers from a per-shipment "printed at" schedule, so the test reads like
// the ERP's confirmation stream instead of waiting on real timers.
const printStream = (printedAt: Record<string, number>) => {
  let clock = 0;
  return {
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
    fetchPrinted: async (wanted: string[]) =>
      wanted.filter(
        (id) => printedAt[id] !== undefined && printedAt[id] <= clock,
      ),
  };
};

describe("awaitPrintConfirmation", () => {
  const timing = { idleTimeoutMs: 90_000, maxWaitMs: 900_000, pollMs: 3_000 };

  it("keeps waiting while the printer keeps confirming, however long the stack", async () => {
    // 23-09: one 28-box stack; the ERP confirmed a label every ~6 s and the
    // last one landed 108 s after the last purchase. A fixed 90 s window
    // turned the row red although every label had printed.
    const ids = Array.from({ length: 28 }, (_, i) => `shp_${i}`);
    const stream = printStream(
      Object.fromEntries(ids.map((id, i) => [id, 5_000 + i * 6_000])),
    );

    const result = await awaitPrintConfirmation({ ids, ...timing, ...stream });

    expect(result.unconfirmed).toEqual([]);
    expect(result.printed).toHaveLength(28);
    expect(stream.now()).toBeGreaterThan(90_000);
  });

  it("gives up when the printer stays silent for the whole idle window", async () => {
    const stream = printStream({ shp_1: 4_000 });

    const result = await awaitPrintConfirmation({
      ids: ["shp_1", "shp_2"],
      ...timing,
      ...stream,
    });

    expect(result.printed).toEqual(["shp_1"]);
    expect(result.unconfirmed).toEqual(["shp_2"]);
    // Silent since the 4 s confirmation: the verdict comes one idle window
    // later, not one window after the start.
    expect(stream.now()).toBeGreaterThanOrEqual(4_000 + 90_000);
    expect(stream.now()).toBeLessThan(4_000 + 90_000 + 2 * 3_000);
  });

  it("names the one jammed label of a big stack one idle window after the rest", async () => {
    // The rest of the stack keeps re-arming the window; the stuck label is
    // reported once the printer has gone quiet, not while it is still busy.
    const ids = Array.from({ length: 28 }, (_, i) => `shp_${i}`);
    const stream = printStream(
      Object.fromEntries(
        ids
          .filter((id) => id !== "shp_13")
          .map((id, i) => [id, 5_000 + i * 6_000]),
      ),
    );
    const lastConfirmation = 5_000 + 26 * 6_000;

    const result = await awaitPrintConfirmation({ ids, ...timing, ...stream });

    expect(result.unconfirmed).toEqual(["shp_13"]);
    expect(result.printed).toHaveLength(27);
    expect(stream.now()).toBeGreaterThanOrEqual(lastConfirmation + 90_000);
    expect(stream.now()).toBeLessThan(lastConfirmation + 90_000 + 2 * 3_000);
  });

  it("stops at the hard ceiling even while confirmations keep trickling in", async () => {
    // The popup cannot be closed while a row waits for the printer, so the
    // idle window alone must not hold it for n × 90 s.
    const ids = Array.from({ length: 20 }, (_, i) => `shp_${i}`);
    const stream = printStream(
      Object.fromEntries(ids.map((id, i) => [id, (i + 1) * 80_000])),
    );

    const result = await awaitPrintConfirmation({ ids, ...timing, ...stream });

    expect(result.unconfirmed.length).toBeGreaterThan(0);
    expect(result.printed.length + result.unconfirmed.length).toBe(20);
    expect(stream.now()).toBeGreaterThanOrEqual(900_000);
    expect(stream.now()).toBeLessThan(900_000 + 3_000);
  });

  it("gives up after one idle window when nothing ever confirms", async () => {
    const stream = printStream({});

    const result = await awaitPrintConfirmation({
      ids: ["shp_1"],
      ...timing,
      ...stream,
    });

    expect(result.unconfirmed).toEqual(["shp_1"]);
    expect(stream.now()).toBeGreaterThanOrEqual(90_000);
    expect(stream.now()).toBeLessThan(90_000 + 3_000);
  });

  it("answers at once when the mirror already landed", async () => {
    const stream = printStream({ shp_1: 0 });

    const result = await awaitPrintConfirmation({
      ids: ["shp_1"],
      ...timing,
      ...stream,
    });

    expect(result).toEqual({ printed: ["shp_1"], unconfirmed: [] });
    expect(stream.now()).toBe(0);
  });

  describe("labels released as failed (a pre-staged row's Print)", () => {
    // The ERP prints a label it holds even when the popup released it as
    // failed (the purchase timed out in the browser, went through at
    // Karrio). The row watches for those too — but they never hold it up.
    const batch = { ...timing, idleTimeoutMs: 180_000, graceMs: 15_000 };

    it("reports one that printed after all, from the same merged job", async () => {
      const stream = printStream({ shp_1: 6_000, shp_2: 6_000 });

      const result = await awaitPrintConfirmation({
        ids: ["shp_1"],
        alsoIds: ["shp_2"],
        ...batch,
        ...stream,
      });

      expect(result).toEqual({ printed: ["shp_1", "shp_2"], unconfirmed: [] });
    });

    it("waits only a short grace for one that does not print once the bought labels are confirmed", async () => {
      const stream = printStream({ shp_1: 6_000 });

      const result = await awaitPrintConfirmation({
        ids: ["shp_1"],
        alsoIds: ["shp_2"],
        ...batch,
        ...stream,
      });

      expect(result).toEqual({ printed: ["shp_1"], unconfirmed: [] });
      // Not the 180 s idle window: the grace after the last bought label.
      expect(stream.now()).toBeGreaterThanOrEqual(6_000 + 15_000);
      expect(stream.now()).toBeLessThan(6_000 + 15_000 + 3_000);
    });

    it("catches one whose mirror trails the bought labels within the grace", async () => {
      const stream = printStream({ shp_1: 6_000, shp_2: 12_000 });

      const result = await awaitPrintConfirmation({
        ids: ["shp_1"],
        alsoIds: ["shp_2"],
        ...batch,
        ...stream,
      });

      expect(result.printed).toEqual(["shp_1", "shp_2"]);
      expect(stream.now()).toBe(12_000);
    });

    it("gives a row whose every purchase failed here the whole idle window: its paper may be on its way", async () => {
      // A one-order row whose purchase timed out in the browser but went
      // through: the merged job takes longer than any grace, and a red row
      // with Retry over printing paper is the way to a second label.
      const stream = printStream({ shp_2: 40_000 });

      const result = await awaitPrintConfirmation({
        ids: [],
        alsoIds: ["shp_2"],
        ...batch,
        ...stream,
      });

      expect(result).toEqual({ printed: ["shp_2"], unconfirmed: [] });
      // Done as soon as it printed, not at the end of the window.
      expect(stream.now()).toBeGreaterThanOrEqual(40_000);
      expect(stream.now()).toBeLessThan(40_000 + 3_000);
    });

    it("never counts one of them as unconfirmed, and ends at the idle window when none prints", async () => {
      const stream = printStream({});

      const result = await awaitPrintConfirmation({
        ids: [],
        alsoIds: ["shp_2"],
        ...batch,
        ...stream,
      });

      expect(result).toEqual({ printed: [], unconfirmed: [] });
      expect(stream.now()).toBeGreaterThanOrEqual(180_000);
      expect(stream.now()).toBeLessThan(180_000 + 3_000);
    });

    it("still waits the idle window for a bought label the printer is silent about", async () => {
      const stream = printStream({ shp_2: 3_000 });

      const result = await awaitPrintConfirmation({
        ids: ["shp_1"],
        alsoIds: ["shp_2"],
        ...batch,
        ...stream,
      });

      expect(result).toEqual({ printed: ["shp_2"], unconfirmed: ["shp_1"] });
      expect(stream.now()).toBeGreaterThanOrEqual(3_000 + 180_000);
    });
  });

  describe("labels the ERP's print batch skipped (fetchSkipped)", () => {
    // 30-11: a refunded order's label was left out of its stack by the ERP.
    // The row waited the whole idle window for it and then blamed the
    // printer; Print again could never bring it.
    const batch = { ...timing, idleTimeoutMs: 180_000 };
    // The batch's answer from `at` on: the job decides what it skips before
    // it prints anything.
    const skipsFrom = (
      at: number,
      ids: string[],
      stream: { now: () => number },
    ) => {
      const asked: number[] = [];
      return {
        asked,
        fetchSkipped: async (wanted: string[]) => {
          asked.push(stream.now());
          return stream.now() >= at
            ? ids.filter((id) => wanted.includes(id))
            : [];
        },
      };
    };

    it("stops waiting for a skipped label as soon as the rest of the stack printed", async () => {
      const stream = printStream({ shp_1: 6_000, shp_2: 6_000 });
      const skips = skipsFrom(1_000, ["shp_3"], stream);

      const result = await awaitPrintConfirmation({
        ids: ["shp_1", "shp_2", "shp_3"],
        ...batch,
        ...stream,
        fetchSkipped: skips.fetchSkipped,
      });

      expect(result).toEqual({
        printed: ["shp_1", "shp_2"],
        unconfirmed: [],
        skipped: ["shp_3"],
      });
      // Asked once, right after the tick that confirmed the stack.
      expect(skips.asked).toEqual([6_000]);
      expect(stream.now()).toBe(6_000);
    });

    it("finds it within skipCheckMs when nothing of the row prints at all", async () => {
      const stream = printStream({});
      const skips = skipsFrom(2_000, ["shp_1"], stream);

      const result = await awaitPrintConfirmation({
        ids: ["shp_1"],
        ...batch,
        ...stream,
        fetchSkipped: skips.fetchSkipped,
        skipCheckMs: 15_000,
      });

      expect(result).toEqual({
        printed: [],
        unconfirmed: [],
        skipped: ["shp_1"],
      });
      expect(stream.now()).toBe(15_000);
    });

    it("asks once more before it calls a label unconfirmed", async () => {
      const stream = printStream({ shp_1: 3_000 });
      const skips = skipsFrom(150_000, ["shp_2"], stream);

      const result = await awaitPrintConfirmation({
        ids: ["shp_1", "shp_2"],
        ...batch,
        ...stream,
        fetchSkipped: skips.fetchSkipped,
        skipCheckMs: 1_000_000,
      });

      expect(result).toEqual({
        printed: ["shp_1"],
        unconfirmed: [],
        skipped: ["shp_2"],
      });
      expect(skips.asked).toEqual([3_000, 183_000]);
    });

    it("still calls a label the batch did not skip unconfirmed", async () => {
      const stream = printStream({ shp_1: 3_000 });
      const skips = skipsFrom(0, [], stream);

      const result = await awaitPrintConfirmation({
        ids: ["shp_1", "shp_2"],
        ...batch,
        ...stream,
        fetchSkipped: skips.fetchSkipped,
      });

      expect(result).toEqual({
        printed: ["shp_1"],
        unconfirmed: ["shp_2"],
        skipped: [],
      });
      expect(stream.now()).toBeGreaterThanOrEqual(3_000 + 180_000);
    });

    it("goes on waiting when the ERP's status fails or times out, and drops the label once it answers", async () => {
      // The popup's real path (skipWatcher → freshSnapshot): a failed or
      // slow status never throws, it answers with the last one known — none
      // yet — so nothing is dropped and the batch is asked again later.
      const stream = printStream({ shp_1: 3_000 });
      const answered: BatchSnapshot = {
        batch: "KPB-1",
        status: "Printed",
        items: [
          {
            karrio_shipment_id: "shp_2",
            label_attached: false,
            state: "Skipped",
            note: "Cancelled while the batch stood ready; not printed.",
            printed_elsewhere: false,
          },
        ],
      };
      const never = new Promise<never>(() => undefined);
      let asks = 0;
      let timeouts = 0;
      const watcher = skipWatcher({
        batch: "KPB-1",
        fetchStatus: async () => {
          asks += 1;
          if (asks === 1) throw new Error("424");
          if (asks === 2) return never;
          return { batches: [answered] };
        },
        timeoutMs: 3_000,
        // Only the second ask runs out of time.
        timeout: () => {
          timeouts += 1;
          return timeouts === 2 ? Promise.resolve() : never;
        },
      });

      const result = await awaitPrintConfirmation({
        ids: ["shp_1", "shp_2"],
        ...batch,
        ...stream,
        fetchSkipped: watcher.fetchSkipped,
        skipCheckMs: 15_000,
      });

      expect(result).toEqual({
        printed: ["shp_1"],
        unconfirmed: [],
        skipped: ["shp_2"],
      });
      // Failed at 3 s, timed out at 18 s, answered at 33 s.
      expect(asks).toBe(3);
      expect(stream.now()).toBe(33_000);
    });

    it("never drops a label released as failed, even one the batch skipped: it may print on its own", async () => {
      // A purchase that timed out in the browser but went through at
      // Karrio: released as failed, the batch skips it and no longer holds
      // it, and its purchase webhook prints it by itself. Dropped from the
      // watch it would never count as printed, and Retry would buy a second
      // label for a box that already has one.
      const stream = printStream({ shp_1: 3_000, shp_2: 10_000 });
      const wanted: string[][] = [];

      const result = await awaitPrintConfirmation({
        ids: ["shp_1", "shp_3"],
        alsoIds: ["shp_2"],
        ...batch,
        graceMs: 15_000,
        ...stream,
        fetchSkipped: async (ids: string[]) => {
          wanted.push(ids);
          return ids.filter((id) => ["shp_2", "shp_3"].includes(id));
        },
      });

      expect(result).toEqual({
        printed: ["shp_1", "shp_2"],
        unconfirmed: [],
        skipped: ["shp_3"],
      });
      // Only the bought labels are ever asked about.
      expect(wanted).toEqual([["shp_3"]]);
    });

    it("does not ask twice in the tick that reaches the verdict, however the clock moves", async () => {
      // A real clock moves while the ERP answers: the verdict's own look
      // must not follow straight after a scheduled one in the same tick.
      const stream = printStream({});
      let asked = 0;

      await awaitPrintConfirmation({
        ids: ["shp_1"],
        ...batch,
        idleTimeoutMs: 15_000,
        now: stream.now,
        sleep: stream.sleep,
        fetchPrinted: stream.fetchPrinted,
        fetchSkipped: async () => {
          asked += 1;
          await stream.sleep(1);
          return [];
        },
        skipCheckMs: 15_000,
      });

      // Due at 15 s, which is also the verdict: one ask, not two.
      expect(asked).toBe(1);
    });

    it("asks at most once per skipCheckMs while labels keep trickling in", async () => {
      // The ERP's status shares its rate limit with the label purchases.
      const ids = Array.from({ length: 20 }, (_, i) => `shp_${i}`);
      const stream = printStream(
        Object.fromEntries(ids.map((id, i) => [id, (i + 1) * 3_000])),
      );
      const skips = skipsFrom(50_000, ["shp_x"], stream);

      const result = await awaitPrintConfirmation({
        ids: [...ids, "shp_x"],
        ...batch,
        ...stream,
        fetchSkipped: skips.fetchSkipped,
        skipCheckMs: 15_000,
      });

      expect(result.printed).toHaveLength(20);
      expect(result.skipped).toEqual(["shp_x"]);
      // At the first confirmation, then never closer than 15 s apart.
      expect(skips.asked).toEqual([3_000, 18_000, 33_000, 48_000, 63_000]);
    });

    it("answers exactly as before without fetchSkipped", async () => {
      const stream = printStream({ shp_1: 0 });

      const result = await awaitPrintConfirmation({
        ids: ["shp_1"],
        ...batch,
        ...stream,
      });

      expect(result).toStrictEqual({ printed: ["shp_1"], unconfirmed: [] });
    });
  });

  it("keeps polling through transient read failures", async () => {
    const stream = printStream({ shp_1: 10_000 });
    let calls = 0;
    const flaky = async (wanted: string[]) => {
      calls += 1;
      if (calls <= 3) throw new Error("timeout");
      return stream.fetchPrinted(wanted);
    };

    const result = await awaitPrintConfirmation({
      ids: ["shp_1"],
      ...timing,
      now: stream.now,
      sleep: stream.sleep,
      fetchPrinted: flaky,
    });

    expect(result).toEqual({ printed: ["shp_1"], unconfirmed: [] });
  });

  it("reports the confirmations so far after every tick that brings new ones", async () => {
    // The row's "Waiting for printer… 12/29": a big stack waits for minutes,
    // and a bare spinner cannot tell a busy printer from a dead one.
    const stream = printStream({
      shp_1: 0,
      shp_2: 5_000,
      shp_3: 5_000,
      shp_4: 12_000,
    });
    const progress: Array<[number, string[]]> = [];

    const result = await awaitPrintConfirmation({
      ids: ["shp_1", "shp_2", "shp_3", "shp_4"],
      ...timing,
      ...stream,
      onProgress: (printed) => progress.push([stream.now(), printed]),
    });

    // Cumulative snapshots, and nothing on the silent ticks (3 s, 9 s).
    expect(progress).toEqual([
      [0, ["shp_1"]],
      [6_000, ["shp_1", "shp_2", "shp_3"]],
      [12_000, ["shp_1", "shp_2", "shp_3", "shp_4"]],
    ]);
    expect(result).toEqual({
      printed: ["shp_1", "shp_2", "shp_3", "shp_4"],
      unconfirmed: [],
    });
  });

  it("reports nothing on a failed read, a silent tick or after the verdict", async () => {
    const stream = printStream({ shp_1: 3_000 });
    let calls = 0;
    const flaky = async (wanted: string[]) => {
      calls += 1;
      if (calls === 2) throw new Error("timeout");
      return stream.fetchPrinted(wanted);
    };
    const progress: Array<[number, string[]]> = [];

    const result = await awaitPrintConfirmation({
      ids: ["shp_1", "shp_2"],
      ...timing,
      now: stream.now,
      sleep: stream.sleep,
      fetchPrinted: flaky,
      onProgress: (printed) => progress.push([stream.now(), printed]),
    });

    expect(result).toEqual({ printed: ["shp_1"], unconfirmed: ["shp_2"] });
    // shp_1 printed at 3 s, but that read failed: reported on the next one.
    expect(progress).toEqual([[6_000, ["shp_1"]]]);
  });

  it("a listener does not change the result or the timing", async () => {
    const run = async (onProgress?: (printed: string[]) => void) => {
      const stream = printStream({ shp_1: 4_000, shp_2: 20_000 });
      const result = await awaitPrintConfirmation({
        ids: ["shp_1", "shp_2", "shp_3"],
        ...timing,
        ...stream,
        onProgress,
      });
      return { result, stoppedAt: stream.now() };
    };

    expect(await run()).toEqual(await run(() => {}));
  });

  it("stops polling once the popup is gone", async () => {
    // Leaving the page mid-wait unmounts the popup; its poll must not keep
    // hitting the API for the rest of the 15 minutes.
    const stream = printStream({ shp_1: 3_000 });
    const controller = new AbortController();
    let calls = 0;

    const result = await awaitPrintConfirmation({
      ids: ["shp_1", "shp_2"],
      ...timing,
      now: stream.now,
      sleep: async (ms: number) => {
        await stream.sleep(ms);
        if (stream.now() >= 6_000) controller.abort();
      },
      fetchPrinted: async (wanted: string[]) => {
        calls += 1;
        return stream.fetchPrinted(wanted);
      },
      signal: controller.signal,
    });

    expect(calls).toBe(2);
    expect(result).toEqual({ printed: ["shp_1"], unconfirmed: ["shp_2"] });
  });
});

// A popup row's summary as buildPicklist hands it over, reduced to what the
// print-batch helpers read.
const summary = (
  id: string,
  method: string,
  orderLabel: string,
  labels = 1,
): ShipmentSummary => ({
  id,
  method,
  orderLabel,
  own: false,
  units: labels,
  labels,
});

// The order a merged ERP print batch comes out of the printer.
describe("rowPrintOrder", () => {
  it("groups the labels by carrier, alphabetically and case-insensitively", () => {
    const ordered = rowPrintOrder([
      summary("shp_1", "PostNL", "#1001"),
      summary("shp_2", "DHL", "#1002"),
      summary("shp_3", "gls", "#1003"),
      summary("shp_4", "DPD", "#1004"),
      summary("shp_5", "DHL", "#1005"),
    ]);

    expect(ordered.map((s) => s.method)).toEqual([
      "DHL",
      "DHL",
      "DPD",
      "gls",
      "PostNL",
    ]);
  });

  it("orders by order number within a carrier, numeric-aware", () => {
    const ordered = rowPrintOrder([
      summary("shp_1", "DHL", "#1000"),
      summary("shp_2", "DHL", "#999"),
      summary("shp_3", "DHL", "#10000"),
      summary("shp_4", "DHL", "#1001"),
    ]);

    expect(ordered.map((s) => s.orderLabel)).toEqual([
      "#999",
      "#1000",
      "#1001",
      "#10000",
    ]);
  });

  it("keeps the row's own order on a tie", () => {
    // Two colli of one order: same carrier, same order number.
    const ordered = rowPrintOrder([
      summary("shp_b", "DHL", "#1000"),
      summary("shp_a", "DHL", "#1000"),
    ]);

    expect(ordered.map((s) => s.id)).toEqual(["shp_b", "shp_a"]);
  });

  it("follows the popup's carrier columns and leaves the row untouched", () => {
    const shipments = [
      montaShipment("shp_1", "BAM-01", 1, { shipping_method: "PostNL" }),
      montaShipment("shp_2", "BAM-01", 1, { shipping_method: "DHL" }),
      montaShipment("shp_3", "BAM-01", 1, { shipping_method: "GLS" }),
      montaShipment("shp_4", "BAM-01", 1, { shipping_method: "DHL" }),
    ];
    const picklist = buildPicklist(shipments);
    const [stack] = picklist.groups;
    const before = stack.buyable.map((s) => s.id);

    const ordered = rowPrintOrder(stack.buyable);

    expect(Array.from(new Set(ordered.map((s) => s.method)))).toEqual(
      picklist.methods,
    );
    expect(ordered.map((s) => s.id)).toEqual([
      "shp_2",
      "shp_4",
      "shp_3",
      "shp_1",
    ]);
    expect(stack.buyable.map((s) => s.id)).toEqual(before);
  });
});

// Why a row ends red (see picklist-dialog.tsx) — and whether Print again can
// re-send it.
describe("printFailure", () => {
  const row = [
    summary("shp_1", "DHL", "#1", 2),
    summary("shp_2", "DHL", "#2", 1),
    summary("shp_3", "GLS", "#3", 3),
  ];

  it("is nothing when every label was bought and confirmed", () => {
    expect(printFailure(row, [], [], "KPB-1")).toBeNull();
  });

  it("offers a purchase retry over the failed shipments only", () => {
    expect(printFailure(row, ["shp_3"], [])).toEqual({
      reason: "1 purchase(s) failed",
      retryIds: ["shp_3"],
      retryLabels: 3,
      printBatch: null,
      unconfirmedIds: [],
    });
  });

  it("names the silent printer first and keeps the batch to print again", () => {
    expect(printFailure(row, ["shp_3"], ["shp_1"], "KPB-1")).toEqual({
      reason: PRINTER_UNCONFIRMED_REASON,
      retryIds: ["shp_3"],
      retryLabels: 3,
      printBatch: "KPB-1",
      unconfirmedIds: ["shp_1"],
    });
  });

  it("offers Print again only for a batch row whose labels never came out", () => {
    const silentBatch = printFailure(row, [], ["shp_1"], "KPB-1");
    const silentOneByOne = printFailure(row, [], ["shp_1"], null);
    const batchPurchaseOnly = printFailure(row, ["shp_3"], [], "KPB-1");

    expect(silentBatch && canPrintAgain(silentBatch)).toBe(true);
    expect(silentOneByOne && canPrintAgain(silentOneByOne)).toBe(false);
    expect(batchPurchaseOnly && canPrintAgain(batchPurchaseOnly)).toBe(false);
  });
});

// Releasing a print batch is retried (it is idempotent in the ERP).
describe("retrying", () => {
  const flaky = (failures: number) => {
    let calls = 0;
    return {
      calls: () => calls,
      fn: async () => {
        calls += 1;
        if (calls <= failures) throw new Error(`attempt ${calls} failed`);
        return "released";
      },
    };
  };

  it("does not wait when the first attempt lands", async () => {
    const call = flaky(0);
    const pauses: number[] = [];

    const result = await retrying(call.fn, {
      retries: 2,
      delayMs: 2_000,
      sleep: async (ms) => pauses.push(ms),
    });

    expect(result).toBe("released");
    expect(call.calls()).toBe(1);
    expect(pauses).toEqual([]);
  });

  it("sends it again, delayMs apart, until it lands", async () => {
    const call = flaky(2);
    const pauses: number[] = [];

    const result = await retrying(call.fn, {
      retries: 2,
      delayMs: 2_000,
      sleep: async (ms) => pauses.push(ms),
    });

    expect(result).toBe("released");
    expect(call.calls()).toBe(3);
    expect(pauses).toEqual([2_000, 2_000]);
  });

  it("gives up after the retries with the last error", async () => {
    const call = flaky(5);

    await expect(
      retrying(call.fn, { retries: 2, delayMs: 0, sleep: async () => {} }),
    ).rejects.toThrow("attempt 3 failed");
    expect(call.calls()).toBe(3);
  });
});

// "Labels klaarzetten" (btn_prestage_labels): a run buys the popup's rows into
// pre-staged ERP batches without printing them; each row's own Print releases
// its batch later. Everything the popup decides about such a run lives in
// these helpers, so the dialog stays a thin shell around them.

// A shipment the ERP rebuilt after its address review was resolved. The ERP
// still stamps address_resolved_at on it; the popup no longer reads it.
const resolved = <T extends { metadata: Record<string, unknown> }>(
  shipment: T,
): T => ({
  ...shipment,
  metadata: { ...shipment.metadata, address_resolved_at: "2026-11-26T10:00:00" },
});

describe("buildPicklist with resolved addresses", () => {
  const shipments = [
    montaShipment("shp_1", "BAM-01", 1),
    resolved(montaShipment("shp_2", "BAM-01", 1)),
    resolved(directShipment("shp_3", "BAM-01", 2)),
    resolved(montaShipment("shp_4", "BAM-02", 2, { shipping_method: "GLS" })),
  ];

  it("stacks a resolved address with the other orders of its SKU", () => {
    const picklist = buildPicklist(shipments);

    expect(picklist.groups.map((g) => [g.sku, g.shipments.map((s) => s.id)])).toEqual([
      ["BAM-01", ["shp_1", "shp_2"]],
      ["BAM-02", ["shp_4"]],
    ]);
    // The same stacking rule as any order: a one-parcel box of two units is
    // packed alone, never pooled into a stack where any label fits any box.
    expect(picklist.mixed.map((m) => m.id)).toEqual(["shp_3"]);
    expect(picklist.methods).toEqual(["DHL", "GLS", "PostNL"]);
  });

  it("has no section of its own: the list is stacks and mixed orders only", () => {
    expect(Object.keys(buildPicklist(shipments)).sort()).toEqual([
      "groups",
      "methods",
      "mixed",
      "shipmentsWithoutItems",
    ]);
  });

  it("is bought with its stack: no row of its own in the pre-stage walk", () => {
    const rows = picklistRows(buildPicklist(shipments));

    expect(rows.map((row) => row.key)).toEqual([
      "sku:BAM-01",
      "sku:BAM-02",
      "order:shp_3",
    ]);
    expect(rows[0]).toEqual({
      key: "sku:BAM-01",
      label: "BAM-01",
      targets: [
        expect.objectContaining({ id: "shp_1" }),
        expect.objectContaining({ id: "shp_2" }),
      ],
      boxes: 2,
    });
  });

  it("still reports resolved shipments without order lines", () => {
    const picklist = buildPicklist([
      resolved({ id: "shp_5", metadata: {}, parcels: [{ items: [] }] }),
    ]);

    expect(picklist.shipmentsWithoutItems).toBe(1);
  });
});

describe("picklistRows", () => {
  const picklist = buildPicklist([
    montaShipment("shp_1", "BAM-02", 2),
    montaShipment("shp_2", "BAM-01", 1),
    montaShipment("shp_3", "BAM-01", 3, { fulfilment_mode: "self_delivery" }),
    directShipment("shp_4", "BAM-03", 3),
  ]);

  it("walks the popup top to bottom: SKU rows, then mixed orders", () => {
    expect(picklistRows(picklist).map((row) => row.key)).toEqual([
      "sku:BAM-01",
      "sku:BAM-02",
      // Pick-only: BAM-03 only occurs in the direct-carrier order shp_4.
      "sku:BAM-03",
      "order:shp_4",
    ]);
  });

  it("names each row the way the warehouse does: the SKU, or the order number", () => {
    // (These fixtures carry no Shopify order number, so the Karrio id stands
    // in, exactly as in the popup.)
    expect(picklistRows(picklist).map((row) => row.label)).toEqual([
      "BAM-01",
      "BAM-02",
      "BAM-03",
      "shp_4",
    ]);
  });

  it("counts boxes as parcels, own delivery included, and buys carrier boxes only", () => {
    const [bam01, bam02, bam03, direct] = picklistRows(picklist);

    // shp_2 is one box; shp_3 (own delivery, three per-unit parcels) adds
    // three boxes to pack but buys no label.
    expect(bam01.boxes).toBe(4);
    expect(bam01.targets.map((t) => t.id)).toEqual(["shp_2"]);
    expect(bam02.boxes).toBe(2);
    // Pick-only: its units are boxed (and labelled) on shp_4's row.
    expect(bam03.boxes).toBe(0);
    expect(bam03.targets).toEqual([]);
    // Three units in ONE direct-carrier parcel: one box.
    expect(direct.boxes).toBe(1);
  });
});

const idle: RowState = { phase: "idle" };
const ready = (
  batch: string,
  bought: string[],
  failedIds: string[] = [],
  notAttempted: string[] = [],
): RowState => ({ phase: "ready", batch, bought, failedIds, notAttempted });

describe("a pre-stage run", () => {
  const picklist = buildPicklist(
    [
      montaShipment("shp_1", "BAM-01", 1),
      montaShipment("shp_2", "BAM-02", 1),
      montaShipment("shp_3", "BAM-03", 1, { fulfilment_mode: "self_delivery" }),
      directShipment("shp_4", "BAM-04", 2),
      montaShipment("shp_5", "BAM-05", 1),
    ],
  );
  const rows = picklistRows(picklist);

  it("queues every untouched row with something to buy, in display order", () => {
    const states: Record<string, RowState> = {
      "sku:BAM-02": ready("KPB-1", ["shp_2"]),
    };

    expect(prestageQueue(rows, states).map((row) => row.key)).toEqual([
      "sku:BAM-01",
      "sku:BAM-05",
      "order:shp_4",
    ]);
  });

  it("leaves rows that were printed, failed or are waiting for the printer alone", () => {
    const states: Record<string, RowState> = {
      "sku:BAM-01": { phase: "printed", labels: 1 },
      "order:shp_4": { phase: "confirming", labels: 1, confirmedLabels: 0 },
      "sku:BAM-05": {
        phase: "failed",
        reason: "Purchase failed",
        retryIds: ["shp_5"],
        retryLabels: 1,
        printBatch: null,
        unconfirmedIds: [],
      },
    };

    expect(prestageQueue(rows, states).map((row) => row.key)).toEqual([
      "sku:BAM-02",
    ]);
  });

  it("marks the queue and hands it back to idle on Stop, touching nothing else", () => {
    const before: Record<string, RowState> = {
      "sku:BAM-02": ready("KPB-1", ["shp_2"]),
    };
    const queued = queueRows(before, ["sku:BAM-01", "order:shp_4"]);

    expect(queued).toEqual({
      "sku:BAM-02": ready("KPB-1", ["shp_2"]),
      "sku:BAM-01": { phase: "queued" },
      "order:shp_4": { phase: "queued" },
    });
    expect(
      unqueueRows({ ...queued, "sku:BAM-01": { phase: "buying" } }),
    ).toEqual({
      "sku:BAM-02": ready("KPB-1", ["shp_2"]),
      "sku:BAM-01": { phase: "buying" },
      "order:shp_4": idle,
    });
    expect(before).toEqual({ "sku:BAM-02": ready("KPB-1", ["shp_2"]) });
  });

  it("counts as a purchase while it runs; a ready row locks nothing", () => {
    const readyOnly = { "sku:BAM-01": ready("KPB-1", ["shp_1"]) };
    const waiting: Record<string, RowState> = {
      "sku:BAM-01": { phase: "confirming", labels: 1, confirmedLabels: 0 },
    };

    expect(isPurchasing({}, true)).toBe(true);
    expect(isBusy({}, true)).toBe(true);
    expect(isPurchasing(readyOnly, false)).toBe(false);
    expect(isBusy(readyOnly, false)).toBe(false);
    expect(isPurchasing({ x: { phase: "picking" } }, false)).toBe(true);
    expect(isPurchasing({ x: { phase: "queued" } }, false)).toBe(true);
    expect(isPurchasing(waiting, false)).toBe(false);
    expect(isBusy(waiting, false)).toBe(true);
  });
});

describe("prestageOutcome", () => {
  it("is a ready row when the ERP answered prestaged", () => {
    expect(
      prestageOutcome({
        purchased: ["shp_1", "shp_3"],
        failures: ["#2: refused"],
        failedIds: ["shp_2"],
        printBatch: "KPB-1",
        prestaged: true,
        notAttempted: ["shp_4"],
      }),
    ).toEqual({
      kind: "ready",
      row: {
        batch: "KPB-1",
        bought: ["shp_1", "shp_3"],
        failedIds: ["shp_2"],
        notAttempted: ["shp_4"],
      },
    });
  });

  it("adds a retry into the same batch to what the row already bought", () => {
    const previous = {
      batch: "KPB-1",
      bought: ["shp_1"],
      failedIds: ["shp_2"],
      notAttempted: ["shp_3"],
    };

    expect(
      prestageOutcome(
        {
          purchased: ["shp_3"],
          failures: ["#2: refused"],
          failedIds: ["shp_2"],
          printBatch: "KPB-1",
          prestaged: true,
          notAttempted: [],
        },
        previous,
      ),
    ).toEqual({
      kind: "ready",
      row: {
        batch: "KPB-1",
        bought: ["shp_1", "shp_3"],
        failedIds: ["shp_2"],
        notAttempted: [],
      },
    });
  });

  it("is a stopped row when the run stopped before anything was opened or bought", () => {
    expect(
      prestageOutcome({
        purchased: [],
        failures: [],
        failedIds: [],
        printBatch: null,
        prestaged: false,
        notAttempted: ["shp_1", "shp_2"],
      }),
    ).toEqual({ kind: "stopped" });
  });

  it("is a printed-the-normal-way row whenever the ERP did not say prestaged", () => {
    // An ERP that predates pre-staging opens a plain batch (or none): the
    // page released it right after the purchases, as Print always did.
    for (const result of [
      { purchased: ["shp_1"], failures: [], failedIds: [], printBatch: "KPB-1" },
      {
        purchased: ["shp_1"],
        failures: [],
        failedIds: [],
        printBatch: "KPB-1",
        prestaged: false,
        notAttempted: [],
      },
      {
        purchased: [],
        failures: ["#1: refused"],
        failedIds: ["shp_1"],
        printBatch: null,
        prestaged: false,
        notAttempted: [],
      },
    ]) {
      expect(prestageOutcome(result)).toEqual({ kind: "degraded" });
    }
  });

  it("goes on past a row the ERP holds none of: its labels printed on their purchase", () => {
    // Every shipment of the row is one the ERP cannot hold (not ERP-linked,
    // printed before): it answers enabled without a batch. Pre-staging is
    // not unavailable — there was nothing to hold — so the run continues.
    expect(
      prestageOutcome({
        purchased: ["shp_1"],
        failures: [],
        failedIds: [],
        printBatch: null,
        prestaged: false,
        printBatchEnabled: true,
        notAttempted: [],
      }),
    ).toEqual({ kind: "unheld" });
  });

  it("is degraded when the ERP's batches are off, or it opened a batch that is not pre-staged", () => {
    for (const result of [
      {
        purchased: ["shp_1"],
        failures: [],
        failedIds: [],
        printBatch: null,
        prestaged: false,
        printBatchEnabled: false,
        notAttempted: [],
      },
      {
        purchased: ["shp_1"],
        failures: [],
        failedIds: [],
        printBatch: "KPB-1",
        prestaged: false,
        printBatchEnabled: true,
        notAttempted: [],
      },
    ]) {
      expect(prestageOutcome(result)).toEqual({ kind: "degraded" });
    }
  });

  it("closes a batch a Stop left empty: nothing bought, nothing to hold for 120 minutes", () => {
    expect(
      prestageOutcome({
        purchased: [],
        failures: ["#1: refused"],
        failedIds: ["shp_1"],
        printBatch: "KPB-1",
        prestaged: true,
        printBatchEnabled: true,
        notAttempted: ["shp_2", "shp_3"],
      }),
    ).toEqual({
      kind: "abandoned",
      batch: "KPB-1",
      failedIds: ["shp_1", "shp_2", "shp_3"],
      // Of those, the ones no purchase was ever tried for.
      notAttempted: ["shp_2", "shp_3"],
      // Failed in the browser: it may still have gone through at Karrio,
      // and then its label prints by itself — the operator hears so.
      uncertain: ["shp_1"],
    });
  });

  it("closes an emptied batch over everything the row ever left unbought", () => {
    // A stopped Retry into a batch that never got a label.
    expect(
      prestageOutcome(
        {
          purchased: [],
          failures: [],
          failedIds: [],
          printBatch: "KPB-1",
          prestaged: true,
          notAttempted: ["shp_1"],
        },
        { batch: "KPB-1", bought: [], failedIds: ["shp_1"], notAttempted: ["shp_2"] },
      ),
    ).toEqual({
      kind: "abandoned",
      batch: "KPB-1",
      failedIds: ["shp_1", "shp_2"],
      // shp_1 failed before the stopped Retry: attempted, so not in here.
      notAttempted: ["shp_2"],
      uncertain: [],
    });
  });

  it("keeps a stopped batch that holds labels bought earlier", () => {
    // shp_2 failed before; the stopped Retry never reached it again. It was
    // attempted (and may have gone through at the carrier), so it stays a
    // failed purchase — never one that was not attempted.
    expect(
      prestageOutcome(
        {
          purchased: [],
          failures: [],
          failedIds: [],
          printBatch: "KPB-1",
          prestaged: true,
          notAttempted: ["shp_2", "shp_3"],
        },
        {
          batch: "KPB-1",
          bought: ["shp_1"],
          failedIds: ["shp_2"],
          notAttempted: ["shp_3"],
        },
      ),
    ).toEqual({
      kind: "ready",
      row: {
        batch: "KPB-1",
        bought: ["shp_1"],
        failedIds: ["shp_2"],
        notAttempted: ["shp_3"],
      },
    });
  });

  it("keeps a row whose every purchase failed without a Stop: Retry buys into its batch", () => {
    expect(
      prestageOutcome({
        purchased: [],
        failures: ["#1: refused"],
        failedIds: ["shp_1"],
        printBatch: "KPB-1",
        prestaged: true,
        notAttempted: [],
      }).kind,
    ).toBe("ready");
  });
});

describe("prestageUnavailable", () => {
  it("is unavailable when the ERP's batches are off or its batch is not pre-staged", () => {
    expect(prestageUnavailable({ enabled: false, batch: null, prestaged: false })).toBe(true);
    expect(prestageUnavailable({ enabled: true, batch: "KPB-1", prestaged: false })).toBe(true);
    // An ERP that predates pre-staging does not answer the key at all.
    expect(prestageUnavailable({ enabled: true, batch: "KPB-1" })).toBe(true);
  });

  it("is available when the batch is pre-staged, or there was nothing to hold", () => {
    expect(prestageUnavailable({ enabled: true, batch: "KPB-1", prestaged: true })).toBe(false);
    expect(prestageUnavailable({ enabled: true, batch: null, prestaged: false })).toBe(false);
  });
});

describe("prestagedRow / interruptedRow", () => {
  const targets = [
    summary("shp_1", "DHL", "#1"),
    summary("shp_2", "DHL", "#2"),
    summary("shp_3", "DHL", "#3"),
  ];

  it("keeps a purchase that failed before as failed when a stopped Retry never reached it", () => {
    // The Retry buys shp_2 (failed earlier) and shp_3 (never attempted); a
    // Stop ends it before either. shp_2 was tried once and may have gone
    // through at the carrier: it is not "not attempted" now.
    expect(
      prestagedRow(
        "KPB-1",
        { purchased: [], failedIds: [], notAttempted: ["shp_2", "shp_3"] },
        { batch: "KPB-1", bought: ["shp_1"], failedIds: ["shp_2"], notAttempted: ["shp_3"] },
      ),
    ).toEqual({
      batch: "KPB-1",
      bought: ["shp_1"],
      failedIds: ["shp_2"],
      notAttempted: ["shp_3"],
    });
  });

  it("never lists a shipment as bought twice", () => {
    expect(
      prestagedRow(
        "KPB-1",
        { purchased: ["shp_1", "shp_2"], failedIds: [] },
        { batch: "KPB-1", bought: ["shp_1"], failedIds: [], notAttempted: [] },
      ).bought,
    ).toEqual(["shp_1", "shp_2"]);
  });

  it("keeps the batch of a row whose run broke off, with what is left to buy", () => {
    // Never Open-and-forgotten: the row stays ready over its batch.
    expect(
      interruptedRow(
        { batch: "KPB-1", bought: ["shp_1"], failedIds: ["shp_2"] },
        targets,
      ),
    ).toEqual({
      batch: "KPB-1",
      bought: ["shp_1"],
      failedIds: ["shp_2"],
      notAttempted: ["shp_3"],
    });
    expect(interruptedRow(undefined, targets)).toBeNull();
  });
});

describe("printVerdict", () => {
  const targets = [
    summary("shp_1", "DHL", "#1"),
    summary("shp_2", "DHL", "#2"),
    summary("shp_3", "DHL", "#3"),
  ];

  it("drops a purchase released as failed that printed after all: no Retry for a label that came out", () => {
    expect(
      printVerdict(
        targets,
        ["shp_2"],
        { printed: ["shp_1", "shp_2"], unconfirmed: [] },
        "KPB-1",
      ),
    ).toBeNull();
  });

  it("keeps a failed purchase that did not print on the Retry", () => {
    expect(
      printVerdict(
        targets,
        ["shp_2", "shp_3"],
        { printed: ["shp_1", "shp_3"], unconfirmed: [] },
        "KPB-1",
      ),
    ).toEqual({
      reason: "1 purchase(s) failed",
      retryIds: ["shp_2"],
      retryLabels: 1,
      printBatch: "KPB-1",
      unconfirmedIds: [],
    });
  });

  it("is the plain verdict when nothing failed", () => {
    expect(
      printVerdict(targets, [], { printed: ["shp_1"], unconfirmed: ["shp_3"] }, null),
    ).toEqual(printFailure(targets, [], ["shp_3"], null));
  });
});

describe("releaseFailedIds", () => {
  it("tells the ERP to stop waiting for failed and never-attempted purchases", () => {
    expect(
      releaseFailedIds({
        failedIds: ["shp_2", "shp_4"],
        notAttempted: ["shp_4", "shp_5"],
      }),
    ).toEqual(["shp_2", "shp_4", "shp_5"]);
    expect(releaseFailedIds({ failedIds: [], notAttempted: [] })).toEqual([]);
  });
});

describe("releaseNotAttemptedIds", () => {
  it("names only the purchases that were never tried", () => {
    expect(
      releaseNotAttemptedIds({
        failedIds: ["shp_2"],
        notAttempted: ["shp_4", "shp_5", "shp_4"],
      }),
    ).toEqual(["shp_4", "shp_5"]);
  });

  it("never names a purchase that was tried: it may have gone through at the carrier", () => {
    expect(
      releaseNotAttemptedIds({ failedIds: ["shp_2"], notAttempted: ["shp_2", "shp_3"] }),
    ).toEqual(["shp_3"]);
    expect(releaseNotAttemptedIds({ failedIds: [], notAttempted: [] })).toEqual([]);
  });
});

describe("unboughtLabels", () => {
  const targets = [
    summary("shp_1", "DHL", "#1001"),
    summary("shp_2", "DHL", "#1003", 2),
    summary("shp_3", "DHL", "#1002"),
    summary("shp_4", "DHL", "#1004"),
  ];

  it("is null when every label of the row was bought", () => {
    expect(
      unboughtLabels({ failedIds: [], notAttempted: [] }, targets),
    ).toBeNull();
  });

  it("splits what a Stop never bought from what failed, named in print order", () => {
    expect(
      unboughtLabels({ failedIds: ["shp_4"], notAttempted: ["shp_2", "shp_3"] }, targets),
    ).toEqual({
      failedIds: ["shp_4"],
      notAttemptedIds: ["shp_2", "shp_3"],
      // Named in print order: numeric-aware by order number.
      orders: ["#1002", "#1003", "#1004"],
      // Labels, not orders: #1003 is two boxes.
      labels: 4,
    });
  });

  it("counts a shipment listed both ways as failed, once", () => {
    expect(
      unboughtLabels({ failedIds: ["shp_1"], notAttempted: ["shp_1"] }, targets),
    ).toEqual({ failedIds: ["shp_1"], notAttemptedIds: [], orders: ["#1001"], labels: 1 });
  });

  it("names a shipment that is not on the row by its id, as one label", () => {
    expect(
      unboughtLabels({ failedIds: ["shp_9"], notAttempted: [] }, targets),
    ).toEqual({ failedIds: ["shp_9"], notAttemptedIds: [], orders: ["shp_9"], labels: 1 });
  });
});

describe("readyPrint", () => {
  // 30-11: a 54-order stack; a Stop after 49 purchases left 5 never bought.
  // Print released them as failed and the row printed without a word.
  const stack = Array.from({ length: 54 }, (_, index) =>
    summary(`shp_${index + 1}`, "PostNL", `#${3000 + index + 1}`),
  );
  const ids = stack.map((target) => target.id);
  const stopped: PrestagedRow = {
    batch: "KPB-2026-03600",
    bought: ids.slice(0, 49),
    failedIds: [],
    notAttempted: ids.slice(49),
  };

  it("asks first when the row has labels that were never bought", () => {
    const decision = readyPrint(stopped, undefined, stack);

    expect(decision.kind).toBe("confirm");
    expect(decision.kind === "confirm" && decision.missing).toEqual({
      failedIds: [],
      notAttemptedIds: ids.slice(49),
      orders: ["#3050", "#3051", "#3052", "#3053", "#3054"],
      labels: 5,
    });
  });

  it("asks first over a failed purchase too", () => {
    expect(
      readyPrint(
        { batch: "KPB-1", bought: ["shp_1"], failedIds: ["shp_2"], notAttempted: [] },
        undefined,
        stack,
      ).kind,
    ).toBe("confirm");
  });

  it("releases at once when every label is bought, also one the batch holds after all", () => {
    // shp_2 timed out in the browser but its label is in the batch: bought.
    const decision = readyPrint(
      { batch: "KPB-1", bought: ["shp_1"], failedIds: ["shp_2"], notAttempted: [] },
      snapshot("KPB-1", "Open", [
        ["shp_1", true],
        ["shp_2", true],
      ]),
      stack.slice(0, 2),
    );

    expect(decision).toEqual({
      kind: "release",
      row: { batch: "KPB-1", bought: ["shp_1", "shp_2"], failedIds: [], notAttempted: [] },
      failedIds: [],
      notAttemptedIds: [],
    });
  });

  it("leaving them out releases them as failed AND names the never-bought ones apart", () => {
    // failed_ids keeps every one of them (an ERP that does not know
    // not_attempted_ids still stops waiting); not_attempted_ids is the split.
    const decision = readyPrint(
      { ...stopped, failedIds: [ids[10]], bought: stopped.bought.filter((id) => id !== ids[10]) },
      undefined,
      stack,
      { leaveOut: true },
    );

    expect(decision.kind).toBe("release");
    expect(decision.kind === "release" && decision.failedIds).toEqual([
      ids[10],
      ...ids.slice(49),
    ]);
    expect(decision.kind === "release" && decision.notAttemptedIds).toEqual(
      ids.slice(49),
    );
  });
});

describe("readyLabels", () => {
  const targets = [
    summary("shp_1", "DHL", "#1", 2),
    summary("shp_2", "DHL", "#2", 1),
    summary("shp_3", "DHL", "#3", 3),
  ];

  it("counts attached labels (boxes) over the labels bought", () => {
    expect(readyLabels(targets, ["shp_1", "shp_2"], ["shp_1"])).toEqual({
      labels: 3,
      attachedLabels: 2,
    });
  });

  it("says unknown when the ERP's status could not be read", () => {
    expect(readyLabels(targets, ["shp_1"], null)).toEqual({
      labels: 2,
      attachedLabels: null,
    });
  });
});

describe("readyBadge", () => {
  it("is Ready only when every bought label is attached", () => {
    expect(readyBadge({ labels: 26, attachedLabels: 26 })).toEqual({
      kind: "ready",
    });
  });

  it("says Preparing with the count while labels are still arriving", () => {
    expect(readyBadge({ labels: 26, attachedLabels: 15 })).toEqual({
      kind: "preparing",
      attached: 15,
      labels: 26,
    });
  });

  it("says unknown, never Ready, while the ERP's status cannot be read", () => {
    expect(readyBadge({ labels: 4, attachedLabels: null })).toEqual({
      kind: "unknown",
    });
  });
});

describe("buyingCount", () => {
  // 3-12: a 26-box row with one two-box order counted "Buying… x/25".
  const targets = [
    summary("shp_1", "DHL", "#1", 2),
    summary("shp_2", "DHL", "#2", 1),
    summary("shp_3", "DHL", "#3", 1),
  ];

  it("counts labels (boxes), like the row's total and its Print", () => {
    expect(
      buyingCount(targets, { bought: ["shp_1"], failedIds: ["shp_2"] }),
    ).toEqual({ done: 3, labels: 4, orders: 3 });
  });

  it("starts at zero before the first purchase", () => {
    expect(buyingCount(targets, { bought: [], failedIds: [] })).toEqual({
      done: 0,
      labels: 4,
      orders: 3,
    });
  });

  it("counts a shipment off the row as one label", () => {
    expect(
      buyingCount(targets.slice(1), { bought: ["shp_9"], failedIds: [] }),
    ).toEqual({ done: 1, labels: 2, orders: 2 });
  });
});

describe("waitingNote", () => {
  it("says nothing in the first seconds", () => {
    expect(waitingNote(0, 26, 4_000)).toBeNull();
  });

  it("explains the wait once nothing has been confirmed for a while", () => {
    expect(waitingNote(0, 26, 20_000)).toBe(
      "20 s · the printer confirms the stack at once",
    );
  });

  it("only shows the elapsed time once labels come in", () => {
    expect(waitingNote(12, 26, 61_500)).toBe("61 s");
  });

  it("says nothing once every label is confirmed", () => {
    expect(waitingNote(26, 26, 90_000)).toBeNull();
  });
});

describe("runSummary", () => {
  const states: Record<string, RowState> = {
    a: { phase: "printed", labels: 26 },
    b: { phase: "printed", labels: 4 },
    c: {
      phase: "failed",
      reason: "PrintNode job 1 failed.",
      retryIds: [],
      retryLabels: 0,
      printBatch: "KPB-1",
      unconfirmedIds: ["shp_1"],
    },
  };

  const rows = ["a", "b", "c", "d"].map((key) => ({
    key,
    targets: [summary(`${key}_1`, "DHL", "#1", 1)],
  }));
  rows[2] = {
    key: "c",
    targets: [summary("shp_1", "DHL", "#1", 1), summary("shp_2", "DHL", "#2", 2)],
  };

  it("counts what a red row printed before it failed", () => {
    // Review 9-12: a partly printed red row counted 0 labels printed.
    expect(
      runSummary(states, rows, { orders: 33, labels: 35, skippedLabels: 0 }),
    ).toMatchObject({ printedLabels: 32, failedRows: 1 });
  });

  it("does not count a red row's labels the ERP skipped", () => {
    const withSkip = { ...rows[2], skippedIds: ["shp_2"] };
    expect(
      runSummary(states, [withSkip], { orders: 2, labels: 3, skippedLabels: 2 }),
    ).toMatchObject({ printedLabels: 0, failedRows: 1, skippedLabels: 2 });
  });

  it("counts nothing printed for a red row whose purchases all failed", () => {
    const failed: Record<string, RowState> = {
      c: { ...(states.c as Extract<RowState, { phase: "failed" }>), retryIds: ["shp_1", "shp_2"], unconfirmedIds: [] },
    };
    expect(
      runSummary(failed, [rows[2]], { orders: 2, labels: 3, skippedLabels: 0 }),
    ).toMatchObject({ printedLabels: 0, failedRows: 1 });
  });

  it("adds up the labels printed, the rows that failed and those never printed", () => {
    const c = { key: "c", targets: [summary("shp_1", "DHL", "#1", 1)] };
    expect(
      runSummary(states, [rows[0], rows[1], c, rows[3]], {
        orders: 33,
        labels: 34,
        skippedLabels: 1,
      }),
    ).toEqual({
      orders: 33,
      labels: 34,
      printedLabels: 30,
      printedRows: 2,
      failedRows: 1,
      notPrintedRows: 1,
      skippedLabels: 1,
      rows: 4,
    });
  });

  it("only counts the rows that have labels", () => {
    expect(
      runSummary(states, [rows[0]], { orders: 2, labels: 26, skippedLabels: 0 }),
    ).toMatchObject({ rows: 1, failedRows: 0, notPrintedRows: 0 });
  });
});

// 18:00 in Amsterdam is 17:00Z in winter (CET) and 16:00Z in summer (CEST).
const WINTER_17_59 = Date.parse("2026-12-10T16:59:00Z");
const WINTER_18_00 = Date.parse("2026-12-10T17:00:00Z");

describe("the customers' cancel cutoff", () => {
  it("is 18:00", () => {
    expect(CUSTOMER_CANCEL_CUTOFF).toBe("18:00");
  });

  it("reads the Amsterdam wall clock, whatever zone the browser is in", () => {
    expect(warehouseClock(WINTER_17_59)).toBe("17:59");
    expect(warehouseClock(WINTER_18_00)).toBe("18:00");
    expect(warehouseClock(Date.parse("2026-07-01T16:00:00Z"))).toBe("18:00");
    expect(warehouseClock(Date.parse("2026-12-10T23:30:00Z"))).toBe("00:30");
  });

  it("holds until 18:00 Amsterdam, in winter and in summer", () => {
    expect(beforeCancelCutoff(WINTER_17_59)).toBe(true);
    expect(beforeCancelCutoff(WINTER_18_00)).toBe(false);
    expect(beforeCancelCutoff(Date.parse("2026-12-10T22:59:00Z"))).toBe(false);
    expect(beforeCancelCutoff(Date.parse("2026-07-01T15:59:00Z"))).toBe(true);
    expect(beforeCancelCutoff(Date.parse("2026-07-01T16:00:00Z"))).toBe(false);
  });

  it("holds again from midnight: a new day's orders can be cancelled", () => {
    expect(beforeCancelCutoff(Date.parse("2026-12-10T23:30:00Z"))).toBe(true);
  });

  it("asks before buying early in the operator's language", () => {
    expect(EARLY_PRESTAGE_QUESTION).toBe(
      "Customers can still cancel until 18:00. Buy labels now anyway?",
    );
  });
});

describe("shouldSuggestPrestage", () => {
  const base = {
    prestageEnabled: true,
    isTodayView: true,
    erpErrors: 0,
    needsAttention: 0,
    today: 33,
    visible: 33,
    selected: 0,
    busy: false,
    now: WINTER_18_00,
  };

  it("suggests pre-staging once no address waits and today's orders are all on the page", () => {
    expect(shouldSuggestPrestage(base)).toBe(true);
  });

  it("stays away while an address still needs attention or before the count is known", () => {
    expect(shouldSuggestPrestage({ ...base, needsAttention: 1 })).toBe(false);
    expect(shouldSuggestPrestage({ ...base, needsAttention: undefined })).toBe(false);
    expect(shouldSuggestPrestage({ ...base, today: undefined })).toBe(false);
  });

  it("stays away with nothing for today, off the Today view, or with pre-staging off", () => {
    expect(shouldSuggestPrestage({ ...base, today: 0, visible: 0 })).toBe(false);
    expect(shouldSuggestPrestage({ ...base, isTodayView: false })).toBe(false);
    expect(shouldSuggestPrestage({ ...base, prestageEnabled: false })).toBe(false);
  });

  it("stays away when the page does not hold every order of today", () => {
    // Its button runs Pick & Print over the page: never over part of today.
    expect(shouldSuggestPrestage({ ...base, visible: 25 })).toBe(false);
  });

  it("stays away while a row of today has an ERP error", () => {
    // Review 9-12: an "Address Error" row is not in Needs Attention, and a
    // run breaks off at it.
    expect(shouldSuggestPrestage({ ...base, erpErrors: 1 })).toBe(false);
  });

  it("stays away while rows are selected or a bulk action runs", () => {
    expect(shouldSuggestPrestage({ ...base, selected: 3 })).toBe(false);
    expect(shouldSuggestPrestage({ ...base, busy: true })).toBe(false);
  });

  it("stays away before 18:00 Amsterdam, while customers can still cancel", () => {
    // Decision 10-12: a label bought before then may pay for a parcel that
    // never leaves.
    expect(shouldSuggestPrestage({ ...base, now: WINTER_17_59 })).toBe(false);
    expect(shouldSuggestPrestage({ ...base, now: WINTER_18_00 })).toBe(true);
  });
});

describe("hasErpError", () => {
  it("is true for the ERP's Error and Address Error, nothing else", () => {
    expect(hasErpError({ metadata: { erp_status: "Address Error" } })).toBe(true);
    expect(hasErpError({ metadata: { erp_status: "Error" } })).toBe(true);
    expect(hasErpError({ metadata: { erp_status: "Synced" } })).toBe(false);
    expect(hasErpError({ metadata: null })).toBe(false);
    expect(hasErpError({})).toBe(false);
  });
});

describe("reprintSnapshot", () => {
  it("puts a failed batch back on its way, so Print again is followed", () => {
    // Review 9-12: a Failed snapshot kept the re-sent batch out of the poll.
    expect(reprintSnapshot(snapshot("KPB-1", "Failed", [["shp_1", true]]))).toEqual(
      snapshot("KPB-1", "Queued", [["shp_1", true]]),
    );
  });

  it("leaves an unknown batch unknown", () => {
    expect(reprintSnapshot(undefined)).toBeUndefined();
  });
});

describe("runSummaryText", () => {
  const base = {
    orders: 33,
    labels: 34,
    printedLabels: 34,
    printedRows: 4,
    failedRows: 0,
    notPrintedRows: 0,
    skippedLabels: 0,
    rows: 4,
  };

  it("names orders and labels printed when everything came out", () => {
    expect(runSummaryText(base)).toBe("33 orders · 34/34 labels printed");
  });

  it("adds what did not come out", () => {
    expect(
      runSummaryText({
        ...base,
        printedLabels: 29,
        printedRows: 2,
        failedRows: 1,
        notPrintedRows: 1,
        skippedLabels: 1,
      }),
    ).toBe(
      "33 orders · 29/34 labels printed · 1 row failed · 1 row not printed · 1 label skipped",
    );
  });

  it("says singular for one order and one label", () => {
    expect(
      runSummaryText({ ...base, orders: 1, labels: 1, printedLabels: 1 }),
    ).toBe("1 order · 1/1 label printed");
  });
});

const snapshot = (
  batch: string,
  status: string,
  items: Array<[string, boolean]> = [],
  extra: Partial<BatchSnapshot> = {},
): BatchSnapshot => ({
  batch,
  status,
  total: items.length,
  attached: items.filter(([, attached]) => attached).length,
  items: items.map(([karrio_shipment_id, label_attached]) => ({
    karrio_shipment_id,
    label_attached,
  })),
  ...extra,
});

// shp_2 moved on to another batch: Skipped here, though it has a label.
const skippedBatch: BatchSnapshot = {
  batch: "KPB-1",
  status: "Open",
  total: 3,
  attached: 2,
  items: [
    { karrio_shipment_id: "shp_1", label_attached: true, state: "Waiting" },
    { karrio_shipment_id: "shp_2", label_attached: true, state: "Skipped" },
    { karrio_shipment_id: "shp_3", label_attached: false, state: "Waiting" },
  ],
};

describe("attachedIds", () => {
  it("lists the shipments whose label the ERP holds", () => {
    expect(
      attachedIds(snapshot("KPB-1", "Open", [["shp_1", true], ["shp_2", false]])),
    ).toEqual(["shp_1"]);
  });

  it("is unknown for a failed poll, an unknown batch or no answer yet", () => {
    expect(attachedIds(null)).toBeNull();
    expect(attachedIds(undefined)).toBeNull();
    expect(attachedIds(snapshot("KPB-1", "Unknown"))).toBeNull();
  });

  it("never counts a skipped item: its label is the shipment's, not this batch's", () => {
    // Skipped = moved to another batch, cancelled or printed before; the
    // label can exist all the same, and this batch will not print it.
    expect(attachedIds(skippedBatch)).toEqual(["shp_1"]);
  });
});

describe("heldCounts", () => {
  it("counts held and attached items without the skipped ones", () => {
    expect(heldCounts(skippedBatch)).toEqual({ attached: 1, total: 2 });
  });

  it("falls back on the ERP's own counts when it sent no items", () => {
    expect(
      heldCounts({ batch: "KPB-1", status: "Open", total: 4, attached: 3 }),
    ).toEqual({ attached: 3, total: 4 });
    expect(heldCounts({ batch: "KPB-1", status: "Open" })).toEqual({
      attached: 0,
      total: 0,
    });
  });
});

describe("freshSnapshot", () => {
  const known = snapshot("KPB-1", "Open", [["shp_1", false]]);
  const never = () => new Promise<{ batches: BatchSnapshot[] }>(() => undefined);
  const instantly = () => Promise.resolve();
  const later = () => new Promise<void>(() => undefined);

  it("asks the ERP once for this one batch and reads its answer", async () => {
    const fresh = snapshot("KPB-1", "Open", [["shp_1", true]]);
    const asked: string[][] = [];

    const result = await freshSnapshot({
      batch: "KPB-1",
      known,
      fetchStatus: async (batches) => {
        asked.push(batches);
        return { batches: [fresh] };
      },
      timeoutMs: 3_000,
      timeout: later,
    });

    expect(result).toBe(fresh);
    expect(asked).toEqual([["KPB-1"]]);
  });

  it("falls back on what was known when the ERP fails, does not know the batch, or is slow", async () => {
    for (const fetchStatus of [
      () => Promise.reject(new Error("424")),
      async () => ({ batches: [snapshot("KPB-1", "Unknown")] }),
      async () => ({ batches: [] }),
    ]) {
      expect(
        await freshSnapshot({
          batch: "KPB-1",
          known,
          fetchStatus,
          timeoutMs: 3_000,
          timeout: later,
        }),
      ).toBe(known);
    }
    // Print must work without the status API: a hanging call times out.
    expect(
      await freshSnapshot({
        batch: "KPB-1",
        known,
        fetchStatus: never,
        timeoutMs: 3_000,
        timeout: instantly,
      }),
    ).toBe(known);
  });
});

// After a refund the ERP leaves a bought label out of its stack, and says why
// on the item (print_batch_status's note, in the ERP's own words).
const REFUNDED =
  "Order refunded in Shopify after the label was bought; not printed. Cancel the label in the Monta portal.";
const CANCELLED = "Cancelled while the batch stood ready; not printed.";
const printedWithSkips: BatchSnapshot = {
  batch: "KPB-1",
  status: "Printed",
  items: [
    {
      karrio_shipment_id: "shp_1",
      label_attached: true,
      state: "Printed",
      note: "",
      printed_elsewhere: false,
    },
    {
      karrio_shipment_id: "shp_2",
      label_attached: false,
      state: "Skipped",
      note: REFUNDED,
      printed_elsewhere: false,
    },
    {
      karrio_shipment_id: "shp_3",
      label_attached: false,
      state: "Skipped",
      note: ` ${CANCELLED} `,
      printed_elsewhere: false,
    },
    {
      karrio_shipment_id: "shp_4",
      label_attached: false,
      state: "Skipped",
      note: "",
      printed_elsewhere: false,
    },
    {
      karrio_shipment_id: "shp_5",
      label_attached: true,
      state: "Printed",
      note: "Printed on its own after the batch.",
      printed_elsewhere: false,
    },
    // Skipped, but the label came out before or another batch prints it.
    {
      karrio_shipment_id: "shp_6",
      label_attached: false,
      state: "Skipped",
      note: "Already printed.",
      printed_elsewhere: true,
    },
    {
      karrio_shipment_id: "shp_7",
      label_attached: false,
      state: "Skipped",
      note: "Moved to print batch KPB-2.",
      printed_elsewhere: true,
    },
    // An ERP that sends the note but not where the label went.
    {
      karrio_shipment_id: "shp_8",
      label_attached: false,
      state: "Skipped",
      note: REFUNDED,
    },
  ],
};

describe("skippedReasons", () => {
  const ids = (snapshot: BatchSnapshot | null | undefined) =>
    Array.from(skippedReasons(snapshot).keys());

  it("names the skipped items whose label the ERP says comes out nowhere, with the note as it wrote it", () => {
    expect(Array.from(skippedReasons(printedWithSkips))).toEqual([
      ["shp_2", REFUNDED],
      ["shp_3", CANCELLED],
      ["shp_4", SKIPPED_WITHOUT_REASON],
    ]);
  });

  it("never names one printed before or held by another batch: that label comes out", () => {
    // Told apart by printed_elsewhere, never by the note's wording.
    expect(ids(printedWithSkips)).not.toContain("shp_6");
    expect(ids(printedWithSkips)).not.toContain("shp_7");
  });

  it("names nothing for an ERP that does not say where the label went: the popup waits as it did", () => {
    expect(ids(printedWithSkips)).not.toContain("shp_8");
    expect(ids(skippedBatch)).toEqual([]);
    expect(ids(null)).toEqual([]);
    expect(ids(undefined)).toEqual([]);
  });
});

describe("skippedLabels", () => {
  const targets = [
    summary("shp_4", "PostNL", "#1004"),
    summary("shp_2", "DHL", "#1002"),
    summary("shp_3", "DHL", "#1003", 2),
  ];

  it("names them as the warehouse does, in print order, with the ERP's reason as it wrote it", () => {
    expect(
      skippedLabels(
        skippedReasons(printedWithSkips),
        ["shp_4", "shp_3", "shp_2"],
        targets,
      ),
    ).toEqual([
      { id: "shp_2", orderLabel: "#1002", labels: 1, reason: REFUNDED },
      { id: "shp_3", orderLabel: "#1003", labels: 2, reason: CANCELLED },
      {
        id: "shp_4",
        orderLabel: "#1004",
        labels: 1,
        reason: SKIPPED_WITHOUT_REASON,
      },
    ]);
  });

  it("names a shipment that is not on the row by its id, and leaves out a label that came out", () => {
    expect(
      skippedLabels(
        skippedReasons(printedWithSkips),
        ["shp_1", "shp_2", "shp_6", "shp_7", "shp_9"],
        [],
      ),
    ).toEqual([
      { id: "shp_2", orderLabel: "shp_2", labels: 1, reason: REFUNDED },
    ]);
  });
});

describe("skipWatcher", () => {
  const never = () => new Promise<never>(() => undefined);
  const item = (
    id: string,
    state: string,
    note: string,
    printedElsewhere: boolean,
  ) => ({
    karrio_shipment_id: id,
    label_attached: false,
    state,
    note,
    printed_elsewhere: printedElsewhere,
  });
  const targets = [
    summary("shp_2", "DHL", "#1002"),
    summary("shp_3", "DHL", "#1003"),
  ];

  it("keeps a dropped label as it was dropped, whatever a later answer says about it", async () => {
    // The row's count leaves a dropped label out for good, so the notice
    // must keep naming it: a later answer saying it prints elsewhere
    // (moved on, or late after all) must not make it vanish from both.
    const answers: BatchSnapshot[] = [
      {
        batch: "KPB-1",
        status: "Printing",
        items: [
          item("shp_2", "Skipped", REFUNDED, false),
          item("shp_3", "Waiting", "", false),
        ],
      },
      {
        batch: "KPB-1",
        status: "Printed",
        items: [
          item("shp_2", "Skipped", "Moved to print batch KPB-2.", true),
          item("shp_3", "Skipped", CANCELLED, false),
        ],
      },
    ];
    const watcher = skipWatcher({
      batch: "KPB-1",
      fetchStatus: async () => ({ batches: answers.splice(0, 1) }),
      timeoutMs: 3_000,
      timeout: never,
    });

    expect(await watcher.fetchSkipped(["shp_2", "shp_3"])).toEqual(["shp_2"]);
    expect(await watcher.fetchSkipped(["shp_3"])).toEqual(["shp_3"]);
    expect(skippedLabels(watcher.reasons(), ["shp_2", "shp_3"], targets)).toEqual([
      { id: "shp_2", orderLabel: "#1002", labels: 1, reason: REFUNDED },
      { id: "shp_3", orderLabel: "#1003", labels: 1, reason: CANCELLED },
    ]);
  });

  it("answers only about what it was asked, and nothing while the ERP fails", async () => {
    const watcher = skipWatcher({
      batch: "KPB-1",
      fetchStatus: () => Promise.reject(new Error("424")),
      timeoutMs: 3_000,
      timeout: never,
    });
    expect(await watcher.fetchSkipped(["shp_2"])).toEqual([]);
    expect(watcher.reasons().size).toBe(0);

    const answering = skipWatcher({
      batch: "KPB-1",
      fetchStatus: async () => ({
        batches: [
          {
            batch: "KPB-1",
            status: "Printed",
            items: [
              item("shp_2", "Skipped", REFUNDED, false),
              item("shp_3", "Skipped", CANCELLED, false),
            ],
          },
        ],
      }),
      timeoutMs: 3_000,
      timeout: never,
    });
    expect(await answering.fetchSkipped(["shp_3"])).toEqual(["shp_3"]);
    expect(Array.from(answering.reasons().keys())).toEqual(["shp_3"]);
  });
});

describe("mergeSkipped", () => {
  const label = (id: string, reason: string) => ({
    id,
    orderLabel: `#${id}`,
    labels: 1,
    reason,
  });

  it("keeps what a row skipped before, in its place, and adds what is new", () => {
    expect(
      mergeSkipped(
        [label("a", "one"), label("b", "two")],
        [label("b", "two, again"), label("c", "three")],
      ),
    ).toEqual([
      label("a", "one"),
      label("b", "two, again"),
      label("c", "three"),
    ]);
  });
});

describe("readyIds", () => {
  it("counts a bought label the batch does not hold as ready: it printed on its own", () => {
    // The ERP leaves shipments it cannot hold (not ERP-linked, printed
    // before) out of the batch; their labels print on their purchase.
    expect(
      readyIds(snapshot("KPB-1", "Open", [["shp_1", true], ["shp_2", false]]), [
        "shp_1",
        "shp_2",
        "shp_3",
      ]),
    ).toEqual(["shp_1", "shp_3"]);
  });

  it("is unknown while the batch's status is", () => {
    expect(readyIds(undefined, ["shp_1"])).toBeNull();
    expect(readyIds(snapshot("KPB-1", "Unknown"), ["shp_1"])).toBeNull();
  });

  it("treats a skipped item as not held here: another batch prints it", () => {
    expect(readyIds(skippedBatch, ["shp_1", "shp_2", "shp_3"])).toEqual([
      "shp_1",
      "shp_2",
    ]);
  });
});

describe("printerStage", () => {
  const targets = [
    summary("shp_1", "DHL", "#1", 2),
    summary("shp_2", "DHL", "#2", 1),
    summary("shp_3", "DHL", "#3", 1),
  ];
  const bought = ["shp_1", "shp_2", "shp_3"];
  const printing = (sent: string[]): BatchSnapshot => ({
    ...snapshot("KPB-1", "Printing", [
      ["shp_1", true],
      ["shp_2", true],
      ["shp_3", true],
    ]),
    items: bought.map((id) => ({
      karrio_shipment_id: id,
      label_attached: true,
      sent_to_printer: sent.includes(id),
    })),
  });

  it("says the ERP is still collecting labels while the batch is queued", () => {
    expect(
      printerStage(snapshot("KPB-1", "Queued", [["shp_1", false]]), targets, bought),
    ).toEqual({ kind: "collecting" });
  });

  it("counts the labels (boxes) already sent to the printer", () => {
    expect(printerStage(printing(["shp_1"]), targets, bought)).toEqual({
      kind: "sent",
      sentLabels: 2,
      labels: 4,
    });
  });

  it("only counts what the row waits for", () => {
    expect(printerStage(printing(["shp_1", "shp_3"]), targets, ["shp_3"])).toEqual({
      kind: "sent",
      sentLabels: 1,
      labels: 1,
    });
  });

  it("says nothing without a batch status, or from an ERP that does not send it", () => {
    expect(printerStage(null, targets, bought)).toBeNull();
    expect(printerStage(undefined, targets, bought)).toBeNull();
    expect(
      printerStage(
        snapshot("KPB-1", "Printing", [["shp_1", true]]),
        targets,
        bought,
      ),
    ).toBeNull();
    expect(printerStage(printing(bought), targets, bought)).toEqual({
      kind: "sent",
      sentLabels: 4,
      labels: 4,
    });
  });

  it("says nothing once the batch is done", () => {
    expect(
      printerStage({ ...printing(bought), status: "Printed" }, targets, bought),
    ).toBeNull();
  });
});

describe("batchesToPoll", () => {
  it("polls rows being bought and ready rows still missing labels — nothing else", () => {
    const states: Record<string, RowState> = {
      a: {
        phase: "buying",
        progress: { batch: "KPB-1", bought: [], failedIds: [], total: 3 },
      },
      b: { phase: "buying" },
      c: ready("KPB-2", ["shp_1", "shp_2"]),
      d: ready("KPB-3", ["shp_3"]),
      e: ready("KPB-4", ["shp_4"]),
      f: { phase: "printed", labels: 1 },
    };
    const snapshots = {
      "KPB-2": snapshot("KPB-2", "Open", [["shp_1", true], ["shp_2", false]]),
      "KPB-3": snapshot("KPB-3", "Open", [["shp_3", true]]),
      "KPB-4": null,
    };

    expect(batchesToPoll(states, snapshots)).toEqual(["KPB-1", "KPB-2", "KPB-4"]);
  });

  it("polls a row waiting for the printer while its batch is on its way", () => {
    const states: Record<string, RowState> = {
      a: { phase: "confirming", labels: 26, confirmedLabels: 0, batch: "KPB-1" },
      b: { phase: "confirming", labels: 3, confirmedLabels: 0, batch: "KPB-2" },
      c: { phase: "confirming", labels: 1, confirmedLabels: 0 },
    };
    const snapshots = {
      "KPB-2": snapshot("KPB-2", "Printed", [["shp_1", true]]),
    };
    expect(batchesToPoll(states, snapshots)).toEqual(["KPB-1"]);
  });

  it("polls a previously pre-staged batch while it is open and incomplete, or on its way to the printer", () => {
    // Queued and Printing move on by themselves to Printed or Failed; the
    // row follows them there. Open and complete waits for its Print.
    const snapshots = {
      "KPB-7": snapshot("KPB-7", "Open", [["shp_7", false]]),
      "KPB-8": snapshot("KPB-8", "Open", [["shp_8", true]]),
      "KPB-9": snapshot("KPB-9", "Queued", [["shp_9", false]]),
      "KPB-10": snapshot("KPB-10", "Printing", [["shp_10", true]]),
      "KPB-11": snapshot("KPB-11", "Printed", [["shp_11", true]]),
      "KPB-12": snapshot("KPB-12", "Failed", [["shp_12", true]]),
      "KPB-13": snapshot("KPB-13", "Partially Printed", [["shp_13", true]]),
    };

    expect(
      batchesToPoll({}, snapshots, Object.keys(snapshots)),
    ).toEqual(["KPB-7", "KPB-9", "KPB-10"]);
  });

  it("pauses a batch that has not changed for two minutes, until the operator acts on its row", () => {
    const states = { a: ready("KPB-1", ["shp_1"]) };
    const snapshots = { "KPB-1": snapshot("KPB-1", "Open", [["shp_1", false]]) };

    expect(POLL_STALL_TICKS * PRESTAGE_POLL_MS).toBe(120_000);
    expect(
      batchesToPoll(states, snapshots, [], { "KPB-1": POLL_STALL_TICKS - 1 }),
    ).toEqual(["KPB-1"]);
    expect(
      batchesToPoll(states, snapshots, [], { "KPB-1": POLL_STALL_TICKS }),
    ).toEqual([]);
    expect(
      batchesToPoll(
        states,
        snapshots,
        [],
        resumePoll({ "KPB-1": POLL_STALL_TICKS }, "KPB-1"),
      ),
    ).toEqual(["KPB-1"]);
  });

  it("is empty when there is nothing to watch, so the poll stops", () => {
    expect(batchesToPoll({ a: idle }, {})).toEqual([]);
  });

  it("stops polling a ready row once every label it holds is attached", () => {
    // shp_9 was bought but never held (printed on its own): nothing to wait for.
    const states = { a: ready("KPB-1", ["shp_1", "shp_9"]) };
    const snapshots = { "KPB-1": snapshot("KPB-1", "Open", [["shp_1", true]]) };

    expect(batchesToPoll(states, snapshots)).toEqual([]);
  });

  it("keeps polling a ready row while a purchase it saw fail may still bring a label", () => {
    // A timed-out purchase whose label lands late: seen only if polled, or
    // Print releases it as failed and the row turns red over printed paper.
    const states = {
      a: ready("KPB-1", ["shp_1"], ["shp_2"]),
      b: ready("KPB-2", ["shp_3"], [], ["shp_4"]),
    };
    const snapshots = {
      "KPB-1": snapshot("KPB-1", "Open", [["shp_1", true], ["shp_2", false]]),
      "KPB-2": snapshot("KPB-2", "Open", [["shp_3", true], ["shp_4", false]]),
    };

    expect(batchesToPoll(states, snapshots)).toEqual(["KPB-1", "KPB-2"]);
  });

  it("stops once that label arrived, or when the batch could never get it", () => {
    const states = {
      // Its label arrived: bought after all (reconcileRow).
      a: ready("KPB-1", ["shp_1"], ["shp_2"]),
      // Not held by the batch at all: no label of it ever lands here.
      b: ready("KPB-2", ["shp_3"], ["shp_9"]),
      // Skipped here: moved on to another batch.
      c: ready("KPB-3", ["shp_1"], ["shp_2"]),
    };
    const snapshots = {
      "KPB-1": snapshot("KPB-1", "Open", [["shp_1", true], ["shp_2", true]]),
      "KPB-2": snapshot("KPB-2", "Open", [["shp_3", true]]),
      "KPB-3": { ...skippedBatch, batch: "KPB-3", items: skippedBatch.items?.slice(0, 2) },
    };

    expect(batchesToPoll(states, snapshots)).toEqual([]);
  });

  it("does not keep a previously pre-staged batch polling over a skipped item", () => {
    const snapshots = {
      "KPB-7": {
        batch: "KPB-7",
        status: "Open",
        total: 2,
        attached: 1,
        items: [
          { karrio_shipment_id: "shp_7", label_attached: true, state: "Waiting" },
          { karrio_shipment_id: "shp_8", label_attached: false, state: "Skipped" },
        ],
      },
    };

    expect(batchesToPoll({}, snapshots, ["KPB-7"])).toEqual([]);
  });
});

describe("trackWaitStart", () => {
  it("starts the clock when a row starts waiting and keeps it while it waits", () => {
    const started = trackWaitStart({}, "a", "confirming", 1_000);
    expect(started).toEqual({ a: 1_000 });
    expect(trackWaitStart(started, "a", "confirming", 9_000)).toEqual({ a: 1_000 });
  });

  it("forgets the start when the row stops waiting or is cleared", () => {
    // Review 9-12: a cleared row kept its old start, so its next Print read
    // "40 s" right away.
    expect(trackWaitStart({ a: 1_000, b: 2_000 }, "a", "ready", 5_000)).toEqual({
      b: 2_000,
    });
    expect(trackWaitStart({ a: 1_000 }, "a", undefined, 5_000)).toEqual({});
  });

  it("never changes the map it was given", () => {
    const starts = { a: 1_000 };
    trackWaitStart(starts, "a", undefined, 5_000);
    trackWaitStart(starts, "b", "confirming", 5_000);
    expect(starts).toEqual({ a: 1_000 });
  });
});

describe("pollStall", () => {
  it("sees more labels sent to the printer as news", () => {
    // Review 9-12: otherwise "sent x/N" froze once the batch paused.
    const printing = (sent: boolean): BatchSnapshot => ({
      ...snapshot("KPB-1", "Printing", [["shp_1", true]]),
      items: [{ karrio_shipment_id: "shp_1", label_attached: true, sent_to_printer: sent }],
    });
    expect(
      pollStall({ "KPB-1": 5 }, ["KPB-1"], { "KPB-1": printing(false) }, { "KPB-1": printing(true) }),
    ).toEqual({ "KPB-1": 0 });
  });

  it("counts the polls in which a batch did not change and starts over when it does", () => {
    const before = {
      "KPB-1": snapshot("KPB-1", "Open", [["shp_1", false]]),
      "KPB-2": snapshot("KPB-2", "Open", [["shp_2", false]]),
    };
    const after = {
      ...before,
      "KPB-1": snapshot("KPB-1", "Open", [["shp_1", false]]),
      "KPB-2": snapshot("KPB-2", "Open", [["shp_2", true]]),
    };

    // KPB-3 was not polled this time: its count stays.
    expect(
      pollStall({ "KPB-1": 3, "KPB-2": 5, "KPB-3": 7 }, ["KPB-1", "KPB-2"], before, after),
    ).toEqual({ "KPB-1": 4, "KPB-2": 0, "KPB-3": 7 });
  });

  it("counts a failed poll as one that brought nothing new", () => {
    const before = { "KPB-1": snapshot("KPB-1", "Open", [["shp_1", false]]) };

    expect(pollStall({}, ["KPB-1"], before, before)).toEqual({ "KPB-1": 1 });
    expect(pollStall({ "KPB-2": 2 }, ["KPB-2"], {}, {})).toEqual({ "KPB-2": 3 });
  });

  it("sees a change in an item's print state as a change", () => {
    const before = {
      "KPB-1": {
        batch: "KPB-1",
        status: "Printing",
        items: [{ karrio_shipment_id: "shp_1", label_attached: true, state: "Waiting" }],
      },
    };
    const after = {
      "KPB-1": {
        batch: "KPB-1",
        status: "Printing",
        items: [{ karrio_shipment_id: "shp_1", label_attached: true, state: "Printed" }],
      },
    };

    expect(pollStall({ "KPB-1": 9 }, ["KPB-1"], before, after)).toEqual({ "KPB-1": 0 });
  });
});

describe("reconcileRow", () => {
  it("counts a purchase the popup saw fail as bought once the batch holds its label", () => {
    // Timed out in the browser, went through at Karrio: released as failed,
    // the ERP would skip it and nothing would ever print it.
    const row = {
      batch: "KPB-1",
      bought: ["shp_1"],
      failedIds: ["shp_2", "shp_3"],
      notAttempted: ["shp_4"],
    };
    const latest = snapshot("KPB-1", "Open", [
      ["shp_1", true],
      ["shp_2", true],
      ["shp_3", false],
      ["shp_4", true],
    ]);

    const reconciled = reconcileRow(row, latest);

    expect(reconciled).toEqual({
      batch: "KPB-1",
      bought: ["shp_1", "shp_2", "shp_4"],
      failedIds: ["shp_3"],
      notAttempted: [],
    });
    expect(releaseFailedIds(reconciled)).toEqual(["shp_3"]);
    // The row it was given is left as it was.
    expect(row.failedIds).toEqual(["shp_2", "shp_3"]);
  });

  it("leaves the row as the popup saw it while the batch's status is unknown", () => {
    const row = {
      batch: "KPB-1",
      bought: ["shp_1"],
      failedIds: ["shp_2"],
      notAttempted: [],
    };

    expect(reconcileRow(row, undefined)).toEqual(row);
    expect(reconcileRow(row, null)).toEqual(row);
    expect(reconcileRow(row, snapshot("KPB-1", "Unknown"))).toEqual(row);
  });

  it("does not take a skipped item's label for one this batch holds", () => {
    const row = {
      batch: "KPB-1",
      bought: ["shp_1"],
      failedIds: ["shp_2", "shp_3"],
      notAttempted: [],
    };

    expect(reconcileRow(row, skippedBatch)).toEqual(row);
  });
});

// An order that joins a row after the row was pre-staged is not in the row's
// batch. The popup's rows are rebuilt per opening (the selection is frozen),
// so a ready row never meets an order its run did not see — but if one ever
// does (the late-resolved address that used to get a section of its own),
// Print must ask about it like any label that was never bought, and Retry
// must buy it, instead of the row turning green over a box without a label.
describe("a ready row with an order its run never saw", () => {
  const targets = [
    summary("shp_1", "PostNL", "#1001"),
    summary("shp_2", "PostNL", "#1002"),
    summary("shp_3", "PostNL", "#1003"),
  ];
  // Pre-staged over shp_1 and shp_2; shp_3 (resolved since) joined the stack.
  const row: PrestagedRow = {
    batch: "KPB-1",
    bought: ["shp_1", "shp_2"],
    failedIds: [],
    notAttempted: [],
  };
  const latest = (): BatchSnapshot =>
    snapshot("KPB-1", "Open", [
      ["shp_1", true],
      ["shp_2", true],
    ]);

  it("counts the joined order as never bought", () => {
    expect(reconcileRow(row, latest(), targets)).toEqual({
      batch: "KPB-1",
      bought: ["shp_1", "shp_2"],
      failedIds: [],
      notAttempted: ["shp_3"],
    });
    // Also while the batch's status is unknown.
    expect(reconcileRow(row, undefined, targets).notAttempted).toEqual(["shp_3"]);
    expect(row.notAttempted).toEqual([]);
  });

  it("asks before Print instead of releasing the stack without it", () => {
    const decision = readyPrint(row, latest(), targets);

    expect(decision.kind).toBe("confirm");
    expect(decision.kind === "confirm" && decision.missing).toEqual({
      failedIds: [],
      notAttemptedIds: ["shp_3"],
      orders: ["#1003"],
      labels: 1,
    });
  });

  it("is what Retry buys into the same batch", () => {
    expect(releaseFailedIds(reconcileRow(row, latest(), targets))).toEqual([
      "shp_3",
    ]);
  });

  it("printed without it on purpose, tells the ERP it was never bought", () => {
    expect(readyPrint(row, latest(), targets, { leaveOut: true })).toEqual({
      kind: "release",
      row: { ...row, notAttempted: ["shp_3"] },
      failedIds: ["shp_3"],
      notAttemptedIds: ["shp_3"],
    });
  });

  it("changes nothing for a row whose run saw every order", () => {
    const seen: PrestagedRow = {
      batch: "KPB-1",
      bought: ["shp_1"],
      failedIds: ["shp_2"],
      notAttempted: ["shp_3"],
    };

    expect(reconcileRow(seen, undefined, targets)).toEqual(seen);
    expect(readyPrint(row, latest(), targets.slice(0, 2)).kind).toBe("release");
  });
});

describe("recoveredRelease", () => {
  it("prints what has a label and tells the ERP to stop waiting for the rest", () => {
    expect(
      recoveredRelease(
        snapshot("KPB-1", "Open", [
          ["shp_1", true],
          ["shp_2", false],
          ["shp_3", true],
        ]),
      ),
    ).toEqual({ bought: ["shp_1", "shp_3"], failedIds: ["shp_2"] });
  });

  it("leaves skipped items alone: neither printed here nor released as failed", () => {
    expect(recoveredRelease(skippedBatch)).toEqual({
      bought: ["shp_1"],
      failedIds: ["shp_3"],
    });
  });
});

describe("recoveredTargets / recoveredFailure", () => {
  it("counts a batch found again after a reload per shipment", () => {
    // The ERP names shipments, not parcels: one label each is all the popup
    // can say about rows that are no longer on its list.
    expect(
      recoveredTargets(snapshot("KPB-1", "Open", [["shp_1", true], ["shp_2", false]])),
    ).toEqual([
      { id: "shp_1", orderLabel: "shp_1", method: "", own: false, units: 1, labels: 1 },
      { id: "shp_2", orderLabel: "shp_2", method: "", own: false, units: 1, labels: 1 },
    ]);
  });

  it("offers Print again over the labels a finished batch did not print", () => {
    const batch: BatchSnapshot = {
      batch: "KPB-1",
      status: "Partially Printed",
      items: [
        { karrio_shipment_id: "shp_1", label_attached: true, state: "Printed" },
        { karrio_shipment_id: "shp_2", label_attached: true, state: "Failed" },
        { karrio_shipment_id: "shp_3", label_attached: false, state: "Skipped" },
      ],
    };

    expect(recoveredFailure(batch)).toEqual({
      reason: PRINTER_UNCONFIRMED_REASON,
      retryIds: [],
      retryLabels: 0,
      printBatch: "KPB-1",
      unconfirmedIds: ["shp_2"],
    });
    expect(recoveredFailure({ ...batch, status: "Failed" })?.unconfirmedIds).toEqual([
      "shp_2",
    ]);
  });

  it("counts only the items the batch holds, never a skipped one", () => {
    expect(recoveredTargets(skippedBatch).map((target) => target.id)).toEqual([
      "shp_1",
      "shp_3",
    ]);
    // A skipped item with a label is not a label this batch failed to print.
    expect(
      recoveredFailure({
        batch: "KPB-1",
        status: "Partially Printed",
        items: [
          { karrio_shipment_id: "shp_1", label_attached: true, state: "Printed" },
          { karrio_shipment_id: "shp_2", label_attached: true, state: "Skipped" },
        ],
      }),
    ).toBeNull();
  });

  it("has no failure for a batch that is open, on its way or printed", () => {
    for (const status of ["Open", "Queued", "Printing", "Printed", "Unknown"]) {
      expect(
        recoveredFailure(snapshot("KPB-1", status, [["shp_1", true]])),
      ).toBeNull();
    }
  });
});

describe("closing over pre-staged rows", () => {
  const states: Record<string, RowState> = {
    a: ready("KPB-1", ["shp_1"]),
    b: ready("KPB-2", ["shp_2"]),
    c: { phase: "printed", labels: 1 },
  };

  it("names the ready rows", () => {
    expect(readyRows(states).map((row) => row.batch)).toEqual(["KPB-1", "KPB-2"]);
  });

  it("gives the earliest automatic release among them", () => {
    const snapshots = {
      "KPB-1": snapshot("KPB-1", "Open", [], {
        auto_release_at: "2026-11-26T16:40:00",
      }),
      "KPB-2": snapshot("KPB-2", "Open", [], {
        auto_release_at: "2026-11-26T16:05:00",
      }),
      "KPB-3": snapshot("KPB-3", "Open", [], {
        auto_release_at: "2026-11-26T15:00:00",
      }),
    };

    expect(autoReleaseAt(["KPB-1", "KPB-2"], snapshots)).toBe(
      "2026-11-26T16:05:00",
    );
    expect(autoReleaseAt(["KPB-1"], {})).toBeNull();
  });
});

describe("clockTime", () => {
  it("reads the ERP's local time as the warehouse clock", () => {
    expect(clockTime("2026-11-26T16:05:00")).toBe("16:05");
    expect(clockTime("2026-11-26 09:30:12")).toBe("09:30");
  });

  it("converts an instant with an offset to the given zone", () => {
    expect(clockTime("2026-11-26T15:05:00Z", "Europe/Amsterdam")).toBe("16:05");
  });

  it("has nothing to say about a missing or broken time", () => {
    expect(clockTime(null)).toBeNull();
    expect(clockTime("soon")).toBeNull();
  });
});

describe("autoPrintWhen", () => {
  const at = "2026-11-26 16:05:00";
  const time = new Date("2026-11-26T16:05:00").getTime();

  it("names the time the ERP prints a held batch by itself", () => {
    expect(autoPrintWhen(at, time - 60_000)).toBe("at 16:05");
  });

  it("never names a time that has passed", () => {
    expect(autoPrintWhen(at, time)).toBe("any moment now");
    expect(autoPrintWhen(at, time + 60 * 60_000)).toBe("any moment now");
  });

  it("has nothing to say when the ERP did not", () => {
    expect(autoPrintWhen(null, time)).toBeNull();
    expect(autoPrintWhen("soon", time)).toBeNull();
  });
});

describe("prestagedEarlier", () => {
  it("counts only open batches as waiting to be printed", () => {
    const batches: BatchSnapshot[] = [
      snapshot("KPB-1", "Open", [["shp_1", true]]),
      snapshot("KPB-2", "Queued", [["shp_2", true]]),
      snapshot("KPB-3", "Printing", [["shp_3", true]]),
      {
        batch: "KPB-4",
        status: "Failed",
        items: [{ karrio_shipment_id: "shp_4", label_attached: true, state: "Failed" }],
      },
      {
        batch: "KPB-5",
        status: "Partially Printed",
        items: [{ karrio_shipment_id: "shp_5", label_attached: true, state: "Printed" }],
      },
    ];

    // KPB-4 did not print a label it holds: Print again needs the operator.
    // KPB-5 printed everything it held; KPB-2/3 are on their way.
    expect(prestagedEarlier(batches)).toEqual({ waiting: 1, unprinted: 1 });
  });

  it("finds nothing in an empty list", () => {
    expect(prestagedEarlier([])).toEqual({ waiting: 0, unprinted: 0 });
  });

  it("does not call a finished batch unprinted over a skipped item", () => {
    expect(
      prestagedEarlier([
        {
          batch: "KPB-4",
          status: "Failed",
          items: [
            { karrio_shipment_id: "shp_4", label_attached: true, state: "Skipped" },
          ],
        },
      ]),
    ).toEqual({ waiting: 0, unprinted: 0 });
  });
});
