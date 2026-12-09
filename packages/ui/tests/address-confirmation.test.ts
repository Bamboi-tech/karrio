// The "Address is correct" reason must name a verification source.

import { describe, expect, it } from "vitest";
import {
  CONFIRMATION_SOURCES,
  composeConfirmationReason,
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
