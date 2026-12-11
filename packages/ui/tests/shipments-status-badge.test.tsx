// The status pill is read dozens of times a day in the shipments list: the
// text must stay readable on its tint (WCAG AA, 4.5:1), the pill needs an
// edge on white and grey rows alike, and a warning or error must not hang
// on colour alone.

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import colors from "tailwindcss/colors";
import { ShipmentsStatusBadge } from "../components/shipments-status-badge";

const STATUSES = [
  "draft",
  "unfulfilled",
  "pending",
  "cancelled",
  "unknown",
  "partial",
  "created",
  "in_transit",
  "transit",
  "running",
  "fulfilled",
  "delivered",
  "shipped",
  "success",
  "out_for_delivery",
  "ready_for_pickup",
  "on_hold",
  "delivery_delayed",
  "needs_attention",
  "delivery_failed",
  "failed",
  "today",
  "planned",
  "picked",
  "exception",
  "something_new",
];
const WARNINGS = ["on_hold", "delivery_delayed", "needs_attention"];
const ERRORS = ["delivery_failed", "failed", "exception"];

const render = (status: string) =>
  renderToStaticMarkup(<ShipmentsStatusBadge status={status} />);
const classesOf = (html: string) =>
  (html.match(/^<span class="([^"]*)"/)?.[1] || "").split(" ");

const hex = (token: string): string => {
  if (token === "white") return "#ffffff";
  const [, hue, shade] = token.match(/^([a-z]+)-(\d+)$/) || [];
  const value = (colors as unknown as Record<string, Record<string, string>>)[
    hue
  ]?.[shade];
  if (!value) throw new Error(`Unknown colour token ${token}`);
  return value;
};
const luminance = (value: string) => {
  const [r, g, b] = [1, 3, 5]
    .map((start) => parseInt(value.slice(start, start + 2), 16) / 255)
    .map((c) =>
      c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4),
    );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
};
const colourToken = (classes: string[], prefix: "text" | "bg") =>
  classes
    .find(
      (name) =>
        name.startsWith(`${prefix}-`) && !/^text-(xs|sm|base)$/.test(name),
    )
    ?.slice(prefix.length + 1) || "";

describe("ShipmentsStatusBadge", () => {
  it.each(STATUSES)("%s keeps its text at 4.5:1 on its tint", (status) => {
    const classes = classesOf(render(status));
    const ratio = contrast(
      hex(colourToken(classes, "text")),
      hex(colourToken(classes, "bg")),
    );
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });

  it.each(STATUSES)("%s is a pill with a thin edge", (status) => {
    const classes = classesOf(render(status));
    expect(classes).toContain("rounded-full");
    expect(classes).toContain("ring-1");
    expect(classes.some((name) => /^ring-[a-z]+-\d+$/.test(name))).toBe(true);
  });

  it.each([...WARNINGS, ...ERRORS])(
    "%s carries an icon, not only a colour",
    (status) => {
      const html = render(status);
      expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
      expect(html).toContain(status.replace(/_/g, " "));
    },
  );

  it("leaves ordinary statuses as plain text", () => {
    ["draft", "today", "picked", "delivered"].forEach((status) =>
      expect(render(status)).not.toContain("<svg"),
    );
  });

  it("tells a warning from an error by the icon as well", () => {
    const icon = (status: string) =>
      render(status).match(/lucide-([a-z-]+)/)?.[1];
    expect(icon("needs_attention")).not.toBe(icon("failed"));
  });
});
