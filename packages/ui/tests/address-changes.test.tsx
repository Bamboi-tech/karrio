import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AddressChanges, AddressMapLinks } from "../components/address-changes";

const original = { address_line1: "3D route de Beaune - Laschamps", postal_code: "21200", city: "Beaune", country_code: "FR" };

describe("Changes to save", () => {
  it("warns about removed parts and lists old and new values", () => {
    const html = renderToStaticMarkup(
      <AddressChanges original={original} next={{ ...original, address_line1: "3 Rte de Beaune" }} />,
    );
    expect(html).toContain("3D becomes 3");
    expect(html).toContain("Changes to save");
    expect(html).toContain("3D route de Beaune - Laschamps");
    expect(html).toContain("3 Rte de Beaune");
  });
  it("renders nothing without changes", () => {
    expect(renderToStaticMarkup(<AddressChanges original={original} next={{ ...original }} />)).toBe("");
  });
});

describe("Map links", () => {
  it("opens Google Maps in a new tab and leaves out Street View without coordinates", () => {
    const html = renderToStaticMarkup(<AddressMapLinks address={original} />);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Open in Google Maps");
    expect(html).not.toContain("Street View");
  });
});
