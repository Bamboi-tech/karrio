"use client";

// The Shipments page's nudge to pre-stage early (3-12: the evening's 34
// labels were bought in ~97 s while the operator waited in the popup). Shown
// when shouldSuggestPrestage says so — never before the customers' cancel
// cutoff (18:00 Amsterdam, decision 10-12); its button opens Pick & Print
// over today's orders and starts "Pre-stage labels" there. Nothing is bought
// without that click.
import React from "react";
import { Layers } from "lucide-react";
import { Button } from "./ui/button";
import { EARLY_PRESTAGE_QUESTION, shouldSuggestPrestage } from "./picklist";

// The clock is read again this often, so the banner turns up at the cutoff
// without a reload.
const CUTOFF_CLOCK_TICK_MS = 30_000;

const useNow = (everyMs: number): number => {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
};

export function PrestageSuggestion({
  view,
  onStart,
}: {
  view: Omit<Parameters<typeof shouldSuggestPrestage>[0], "now">;
  onStart: () => void;
}) {
  const now = useNow(CUTOFF_CLOCK_TICK_MS);
  if (!shouldSuggestPrestage({ ...view, now })) return null;
  const orders = view.today ?? 0;
  return (
    <div
      role="status"
      className="my-3 flex flex-wrap items-center gap-3 rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900"
    >
      <Layers className="h-4 w-4 shrink-0" />
      <span className="flex-1">
        <span className="font-medium">
          Needs Attention is empty and no order of today has an ERP error.
          Pre-stage today&apos;s labels now?
        </span>{" "}
        <span className="text-sky-800">
          {orders} order{orders === 1 ? "" : "s"}: the labels are bought row by
          row while you pick; nothing prints until you press a row&apos;s Print.
        </span>
      </span>
      <Button size="sm" onClick={onStart}>
        Pre-stage today&apos;s labels
      </Button>
    </div>
  );
}

// The popup's "Pre-stage labels" before the cutoff: customers can still
// cancel, so the purchase waits for this second click.
export function EarlyPrestageConfirm({
  disabled,
  onConfirm,
  onCancel,
}: {
  // Another row is being bought: no second run.
  disabled: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      role="alertdialog"
      aria-labelledby="picklist-early-prestage-title"
      className="space-y-1.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900"
    >
      <p id="picklist-early-prestage-title" className="text-sm font-medium">
        {EARLY_PRESTAGE_QUESTION}
      </p>
      <div className="flex flex-wrap justify-end gap-2 pt-1">
        <Button variant="outline" size="sm" autoFocus onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" disabled={disabled} onClick={onConfirm}>
          <Layers className="h-3.5 w-3.5 mr-1.5" />
          Buy labels now
        </Button>
      </div>
    </div>
  );
}
