"use client";

import React from "react";
import { CircleAlert, TriangleAlert } from "lucide-react";
import { ShipmentStatusEnum } from "@karrio/types";
import { formatRef } from "@karrio/lib";
import { cn } from "@karrio/ui/lib/utils";

interface ShipmentsStatusBadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  status?: string | ShipmentStatusEnum;
}

// Text in the 700 shade on the 50 tint keeps every pill at WCAG AA (4.5:1);
// the 200 ring gives it an edge on white and on hovered/selected rows.
const TONES = {
  violet: "bg-violet-50 text-violet-700 ring-violet-200",
  indigo: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  blue: "bg-blue-50 text-blue-700 ring-blue-200",
  cyan: "bg-cyan-50 text-cyan-700 ring-cyan-200",
  green: "bg-green-50 text-green-700 ring-green-200",
  amber: "bg-amber-50 text-amber-700 ring-amber-200",
  red: "bg-red-50 text-red-700 ring-red-200",
  gray: "bg-gray-50 text-gray-700 ring-gray-200",
  // Out for delivery / ready for pickup stay solid, as before.
  cyanSolid: "bg-cyan-700 text-white ring-cyan-700",
};

const STATUS_TONES: Record<string, keyof typeof TONES> = {
  draft: "violet",
  unfulfilled: "violet",
  pending: "violet",
  cancelled: "gray",
  unknown: "gray",
  partial: "cyan",
  created: "blue",
  in_transit: "cyan",
  transit: "cyan",
  running: "cyan",
  fulfilled: "green",
  delivered: "green",
  shipped: "green",
  success: "green",
  out_for_delivery: "cyanSolid",
  ready_for_pickup: "cyanSolid",
  on_hold: "amber",
  delivery_delayed: "amber",
  needs_attention: "amber",
  delivery_failed: "red",
  failed: "red",
  // Bamboi card language (see cardStatus in the Shipments module): the
  // All card labels rows by the card they live on, not the Karrio
  // status. Colors follow the lifecycle the cards already imply —
  // printing work in violet, labeled-and-waiting in blue (like
  // "created", which Picked renames), problems in red.
  today: "violet",
  planned: "indigo",
  picked: "blue",
  exception: "red",
};

// Warnings and errors also carry a shape, so they never rest on colour alone.
const TONE_ICONS: Partial<Record<keyof typeof TONES, typeof TriangleAlert>> = {
  amber: TriangleAlert,
  red: CircleAlert,
};

export const ShipmentsStatusBadge = ({
  status,
  className,
  ...props
}: ShipmentsStatusBadgeProps): JSX.Element => {
  const tone = STATUS_TONES[status || ""] || "gray";
  const Icon = TONE_ICONS[tone];

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 px-2 py-1 rounded-full ring-1 ring-inset text-xs font-semibold",
        TONES[tone],
        className,
      )}
      {...props}
    >
      {Icon && <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />}
      {formatRef(status || "").toLocaleLowerCase()}
    </span>
  );
};
