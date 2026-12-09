import { describe, expect, it } from "vitest";
import {
  addressFieldChanges,
  addressMapLinks,
  addressReviewReason,
  bagSearchUrl,
  cosmeticStreetKey,
  droppedAddressParts,
  droppedAddressWarning,
  houseNumber,
  parseBagAddresses,
} from "../components/address-compare";

const french = {
  address_line1: "3D route de Beaune - Laschamps",
  postal_code: "21200",
  city: "Beaune",
  country_code: "FR",
};

describe("House numbers", () => {
  it("reads attached and separated additions", () => {
    expect(houseNumber("3D route de Beaune")).toMatchObject({ number: "3", addition: "d", display: "3D" });
    expect(houseNumber("Elbchaussee 150 a")).toMatchObject({ number: "150", addition: "a" });
    expect(houseNumber("Kerkstraat 38-A")).toMatchObject({ number: "38", addition: "a" });
    expect(houseNumber("12 bis rue Haute")).toMatchObject({ number: "12", addition: "bis" });
  });
  it("reads numeric and combined additions", () => {
    expect(houseNumber("Kerkstraat 12-3")).toMatchObject({ number: "12", addition: "3", display: "12-3" });
    expect(houseNumber("Kerkstraat 12A-2")).toMatchObject({ number: "12", addition: "a2", display: "12A-2" });
    expect(houseNumber("Kerkstraat 12 / hs")).toMatchObject({ number: "12", addition: "hs" });
  });
  it("takes the house number, not a number in the street name", () => {
    expect(houseNumber("2e Kosterstraat 5 A")).toMatchObject({ number: "5", addition: "a" });
    expect(houseNumber("1e Jan Steenstraat 10")).toMatchObject({ number: "10", addition: "" });
    expect(houseNumber("1ste Jan Steenstraat 10")).toMatchObject({ number: "10", addition: "" });
    expect(houseNumber("Laan 1940-1945 12")).toMatchObject({ number: "12", addition: "" });
    expect(houseNumber("Straße des 17. Juni 5")).toMatchObject({ number: "5", addition: "" });
    expect(houseNumber("2e Kosterstraat")).toBeNull();
  });
  it("does not read the next street word as an addition", () => {
    expect(houseNumber("3 Rte de Beaune")).toMatchObject({ number: "3", addition: "" });
    expect(houseNumber("Dorpsstraat")).toBeNull();
  });
});

describe("Dropped address parts", () => {
  it("flags a removed addition and a removed hamlet", () => {
    const next = { ...french, address_line1: "3 Rte de Beaune" };
    expect(droppedAddressParts(french, next)).toEqual({
      addition: { before: "3D", after: "3", from: "D", to: "", removed: true },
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
    expect(droppedAddressParts(original, { address_line1: "Elbchaussee 150" }).addition).toMatchObject({
      before: "150 A",
      after: "150",
      removed: true,
    });
  });
  it("warns when a numeric addition is removed", () => {
    expect(droppedAddressWarning({ address_line1: "Kerkstraat 12-3" }, { address_line1: "Kerkstraat 12" })).toBe(
      "This removes the house number addition (12-3 becomes 12). Check that nothing the carrier needs is lost.",
    );
    expect(droppedAddressWarning({ address_line1: "Kerkstraat 12A-2" }, { address_line1: "Kerkstraat 12A" })).toBe(
      "This changes the house number addition from A-2 to A (12A-2 becomes 12A). Check that nothing the carrier needs is lost.",
    );
  });
  it("names a changed addition plainly", () => {
    expect(droppedAddressWarning({ address_line1: "Dorpsweg 13AH" }, { address_line1: "Dorpsweg 13H" })).toBe(
      "This changes the house number addition from AH to H (13AH becomes 13H). Check that nothing the carrier needs is lost.",
    );
  });
  it("warns for an ordinal street that loses its addition", () => {
    expect(
      droppedAddressWarning({ address_line1: "2e Kosterstraat 5 A" }, { address_line1: "2e Kosterstraat 5" }),
    ).toBe("This removes the house number addition (5 A becomes 5). Check that nothing the carrier needs is lost.");
  });
  it("accepts an addition moved to line 2", () => {
    expect(
      droppedAddressWarning({ address_line1: "Kerkstraat 12A" }, { address_line1: "Kerkstraat 12", address_line2: "A" }),
    ).toBeNull();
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

describe("BAG check", () => {
  it("looks up the house number, not the ordinal in the street name", () => {
    expect(bagSearchUrl({ address_line1: "2e Kosterstraat 5 A", postal_code: "1011AB", country_code: "NL" } as never)).toContain(
      "huisnummer%3A5&",
    );
  });
  it("only looks up Dutch addresses with a postcode and house number", () => {
    expect(bagSearchUrl({ address_line1: "Kerkstraat 38", postal_code: "5582 ab", country_code: "NL" })).toBe(
      "https://api.pdok.nl/bzk/locatieserver/search/v3_1/free?q=5582AB%2038&fq=type%3Aadres&fq=postcode%3A5582AB&fq=huisnummer%3A38&rows=100",
    );
    expect(bagSearchUrl({ address_line1: "Kerkstraat 38", postal_code: "5582 AB", country_code: "BE" } as never)).toBeNull();
    expect(bagSearchUrl({ address_line1: "Kerkstraat", postal_code: "5582 AB", country_code: "NL" } as never)).toBeNull();
  });
  it("lists the official house numbers with coordinates", () => {
    const response = {
      response: {
        docs: [
          { huisnummer: 38, huisletter: "B", straatnaam: "Kerkstraat", woonplaatsnaam: "Waalre", centroide_ll: "POINT(5.44 51.39)" },
          { huisnummer: 38, straatnaam: "Kerkstraat", woonplaatsnaam: "Waalre" },
          { huisnummer: 38, huisnummertoevoeging: "2", straatnaam: "Kerkstraat", woonplaatsnaam: "Waalre" },
          { huisnummer: 380, straatnaam: "Kerkstraat", woonplaatsnaam: "Waalre" },
        ],
      },
    };
    const found = parseBagAddresses(response, "38");
    expect(found.map((a) => a.houseNumber)).toEqual(["38", "38-2", "38B"]);
    expect(found[2].coordinates).toEqual({ longitude: 5.44, latitude: 51.39 });
  });
  it("ignores anything that is not a search response", () => {
    expect(parseBagAddresses(null, "1")).toEqual([]);
    expect(parseBagAddresses({ response: {} }, "1")).toEqual([]);
  });
});
