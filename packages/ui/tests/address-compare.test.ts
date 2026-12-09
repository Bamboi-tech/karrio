import { describe, expect, it } from "vitest";
import {
  addressFieldChanges,
  addressMapLinks,
  addressReviewReason,
  cosmeticStreetKey,
  droppedAddressParts,
  droppedAddressWarning,
  houseNumber,
} from "../components/address-compare";

const french = {
  address_line1: "3D route de Beaune - Laschamps",
  postal_code: "21200",
  city: "Beaune",
  country_code: "FR",
};

describe("House numbers", () => {
  it("reads attached and separated additions", () => {
    expect(houseNumber("3D route de Beaune")).toEqual({ number: "3", addition: "d" });
    expect(houseNumber("Elbchaussee 150 a")).toEqual({ number: "150", addition: "a" });
    expect(houseNumber("Kerkstraat 38-A")).toEqual({ number: "38", addition: "a" });
    expect(houseNumber("12 bis rue Haute")).toEqual({ number: "12", addition: "bis" });
  });
  it("does not read the next street word as an addition", () => {
    expect(houseNumber("3 Rte de Beaune")).toEqual({ number: "3", addition: "" });
    expect(houseNumber("Dorpsstraat")).toBeNull();
  });
});

describe("Dropped address parts", () => {
  it("flags a removed addition and a removed hamlet", () => {
    const next = { ...french, address_line1: "3 Rte de Beaune" };
    expect(droppedAddressParts(french, next)).toEqual({
      addition: { before: "3D", after: "3" },
      words: ["Laschamps"],
    });
    expect(droppedAddressWarning(french, next)).toBe(
      'This removes the house number addition (3D becomes 3) and "Laschamps" from the street line. Check that nothing the carrier needs is lost.',
    );
  });
  it("accepts abbreviations, case, punctuation and moved words", () => {
    const next = {
      ...french,
      address_line1: "3d Rte de BEAUNE",
      address_line2: "Laschamps",
    };
    expect(droppedAddressWarning(french, next)).toBeNull();
  });
  it("keeps a word that moved to the city field", () => {
    const next = { ...french, address_line1: "3D route de Beaune", city: "Laschamps" };
    expect(droppedAddressParts(french, next).words).toEqual([]);
  });
  it("accepts a separated addition written together", () => {
    const original = { address_line1: "Elbchaussee 150 a" };
    expect(droppedAddressWarning(original, { address_line1: "Elbchaussee 150A" })).toBeNull();
    expect(droppedAddressParts(original, { address_line1: "Elbchaussee 150" }).addition).toEqual({
      before: "150A",
      after: "150",
    });
  });
  it("says nothing for an unchanged address", () => {
    expect(droppedAddressWarning(french, { ...french })).toBeNull();
  });
});

describe("Field changes", () => {
  it("lists only the fields that differ, as typed", () => {
    expect(
      addressFieldChanges(french, { ...french, address_line1: "3 Rte de Beaune", postal_code: " 21200 " }),
    ).toEqual([
      {
        field: "address_line1",
        label: "Street and number",
        before: "3D route de Beaune - Laschamps",
        after: "3 Rte de Beaune",
      },
    ]);
  });
});

describe("Cosmetic street differences", () => {
  it("ignores case, spaces and punctuation", () => {
    expect(cosmeticStreetKey("Hauptstr. 5")).toBe(cosmeticStreetKey("hauptstr 5"));
    expect(cosmeticStreetKey("Elbchaussee 150 a")).toBe(cosmeticStreetKey("Elbchaussee 150A"));
  });
  it("keeps two numbers apart", () => {
    expect(cosmeticStreetKey("Kerkstraat 3-5")).not.toBe(cosmeticStreetKey("Kerkstraat 35"));
  });
});

describe("Review reason", () => {
  it("names an unconfirmed house number in plain words", () => {
    expect(addressReviewReason({ summary: "unconfirmed: street_number" })).toBe(
      "Google cannot confirm the house number.",
    );
    expect(addressReviewReason({ summary: "unconfirmed: route, street_number; Google advises FIX" })).toBe(
      "Google cannot confirm the street and house number.",
    );
  });
  it("prefers missing parts", () => {
    expect(addressReviewReason({ summary: "missing: street_number; unconfirmed: route" })).toBe(
      "The house number is missing.",
    );
  });
  it("returns null without a known component", () => {
    expect(addressReviewReason({ summary: "suspect" })).toBeNull();
    expect(addressReviewReason(null)).toBeNull();
  });
});

describe("Map links", () => {
  it("builds a search link and Street View only with coordinates", () => {
    expect(addressMapLinks(french)).toEqual({
      search:
        "https://www.google.com/maps/search/?api=1&query=3D%20route%20de%20Beaune%20-%20Laschamps%2C%2021200%20Beaune%2C%20FR",
      streetView: undefined,
    });
    expect(addressMapLinks(french, { latitude: 47.02, longitude: 4.84 })?.streetView).toBe(
      "https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=47.02,4.84",
    );
  });
  it("returns null for an empty address", () => {
    expect(addressMapLinks({})).toBeNull();
  });
});
