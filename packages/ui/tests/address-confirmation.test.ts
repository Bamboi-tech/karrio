// The "Address is correct" reason must name a verification source.

import { describe, expect, it } from "vitest";
import {
  CONFIRMATION_SOURCES,
  composeConfirmationReason,
  describeAlsoReleases,
} from "../components/address-confirmation";

describe("composeConfirmationReason", () => {
  it("refuses a confirmation without a source", () => {
    expect(composeConfirmationReason(null, "check")).toEqual({
      ok: false,
      error: "Pick how the address was verified",
    });
    expect(composeConfirmationReason("Gut feeling", "check").ok).toBe(false);
  });

  it("puts the source in front of the free text", () => {
    expect(
      composeConfirmationReason("Street View", "  door 13H   visible "),
    ).toEqual({
      ok: true,
      reason: "Verified via Street View: door 13H visible",
    });
  });

  it("accepts a named source without a note", () => {
    expect(composeConfirmationReason("Kadaster/BAG", "")).toEqual({
      ok: true,
      reason: "Verified via Kadaster/BAG",
    });
  });

  it("needs the free text when the source is Other", () => {
    expect(composeConfirmationReason("Other", " ")).toEqual({
      ok: false,
      error: "Say how the address was verified",
    });
    expect(composeConfirmationReason("Other", "neighbour confirmed")).toEqual({
      ok: true,
      reason: "Verified via Other: neighbour confirmed",
    });
  });

  it("offers the five sources from the brief", () => {
    expect(CONFIRMATION_SOURCES).toEqual([
      "Kadaster/BAG",
      "Street View",
      "Customer called",
      "Customer emailed",
      "Other",
    ]);
  });
});

describe("describeAlsoReleases", () => {
  it("names the other orders by their Shopify number", () => {
    expect(
      describeAlsoReleases([
        { sales_order: "SO-2", order_number: "#2026-00002" },
        { sales_order: "SO-3", order_number: null },
      ]),
    ).toBe("This also releases: #2026-00002, SO-3");
  });

  it("names at most ten orders and counts the rest", () => {
    const orders = Array.from({ length: 13 }, (_, i) => ({
      sales_order: `SO-${i + 1}`,
    }));
    expect(describeAlsoReleases(orders)).toBe(
      "This also releases: SO-1, SO-2, SO-3, SO-4, SO-5, SO-6, SO-7, SO-8, SO-9, SO-10 … and 3 more",
    );
    expect(describeAlsoReleases(orders.slice(0, 10))).not.toContain("more");
  });

  it("says so when no other order shares the address", () => {
    expect(describeAlsoReleases([])).toBe("No other orders");
  });

  it("says nothing while the scope is unknown", () => {
    expect(describeAlsoReleases(undefined)).toBeNull();
    expect(describeAlsoReleases(null)).toBeNull();
  });
});
