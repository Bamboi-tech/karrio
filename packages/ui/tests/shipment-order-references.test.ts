// The Order cell of the shipments list: the shop's order number on top, the
// ERP and Karrio numbers on one grey line under it.

import { describe, expect, it } from "vitest";
import { shipmentOrderReferences } from "../../lib/shipment-list";

describe("shipmentOrderReferences", () => {
  it("puts the shop order first, then the sales order and the Karrio shipment", () => {
    expect(
      shipmentOrderReferences(
        {
          shopify_order_number: "#TEST-9001",
          sales_order: "SAL-ORD-2026-00001",
          karrio_shipment: "KAR-SHIP-2026-00031",
        },
        "ignored-when-a-sales-order-is-known",
        "shp_1",
      ),
    ).toEqual(["#TEST-9001", "SAL-ORD-2026-00001", "KAR-SHIP-2026-00031"]);
  });

  it("falls back to the shipment reference when no sales order is stamped", () => {
    expect(
      shipmentOrderReferences(
        { karrio_shipment: "KAR-SHIP-1" },
        "REF-1",
        "shp_1",
      ),
    ).toEqual(["REF-1", "KAR-SHIP-1"]);
  });

  it("names a number once when the reference repeats the shop order", () => {
    expect(
      shipmentOrderReferences(
        { shopify_order_number: "#2026-30049" },
        "#2026-30049",
        "shp_1",
      ),
    ).toEqual(["#2026-30049"]);
  });

  it("shows the shipment id when nothing else is known", () => {
    expect(shipmentOrderReferences(null, null, "shp_1")).toEqual(["shp_1"]);
    expect(
      shipmentOrderReferences({ shopify_order_number: "" }, "", "shp_2"),
    ).toEqual(["shp_2"]);
  });
});
