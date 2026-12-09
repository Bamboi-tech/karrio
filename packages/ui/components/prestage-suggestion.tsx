"use client";

// The Shipments page's nudge to pre-stage early (3-12: the evening's 34
// labels were bought in ~97 s while the operator waited in the popup). Shown
// when shouldSuggestPrestage says so; its button opens Pick & Print over
// today's orders and starts "Pre-stage labels" there. Nothing is bought
// without that click.
import React from "react";
import { Layers } from "lucide-react";
import { Button } from "./ui/button";
import { shouldSuggestPrestage } from "./picklist";

export function PrestageSuggestion({
  view,
  onStart,
}: {
  view: Parameters<typeof shouldSuggestPrestage>[0];
  onStart: () => void;
}) {
  if (!shouldSuggestPrestage(view)) return null;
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
