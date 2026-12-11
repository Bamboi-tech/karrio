// The Delivery method cell of the shipments list: the checkout choice on top,
// the broker that books the label in grey under it, and the whole route
// ("Monta → PostNL") as the tooltip. More brokers are coming, so the broker
// must stay visible.

import { describe, expect, it } from "vitest";
import { shipmentDeliveryRoute } from "../../lib/shipment-list";

describe("shipmentDeliveryRoute", () => {
  it("puts the checkout choice first and keeps Monta as the broker", () => {
    expect(
      shipmentDeliveryRoute({
        fulfilment_mode: "monta",
        shipping_method: "PostNL",
      }),
    ).toEqual({ method: "PostNL", broker: "Monta", label: "Monta → PostNL" });
  });

  it("trims the mirrored checkout choice", () => {
    expect(
      shipmentDeliveryRoute({
        fulfilment_mode: "monta",
        shipping_method: "  SHIPPING ",
      }),
    ).toEqual({
      method: "SHIPPING",
      broker: "Monta",
      label: "Monta → SHIPPING",
    });
  });

  it("names the broker alone while the checkout choice is not mirrored yet", () => {
    expect(
      shipmentDeliveryRoute({ fulfilment_mode: "monta", shipping_method: " " }),
    ).toEqual({ method: "Monta", broker: null, label: "Monta" });
  });

  it("shows own delivery and the external warehouse without a broker", () => {
    expect(shipmentDeliveryRoute({ fulfilment_mode: "self_delivery" })).toEqual(
      { method: "Eigen bezorging", broker: null, label: "Eigen bezorging" },
    );
    expect(shipmentDeliveryRoute({ fulfilment_mode: "external" })).toEqual({
      method: "External (DHL)",
      broker: null,
      label: "External (DHL)",
    });
  });

  it("leaves rows the ERP does not route to Karrio's own service", () => {
    expect(shipmentDeliveryRoute({ shipping_method: "PostNL" })).toBeNull();
    expect(shipmentDeliveryRoute(null)).toBeNull();
    expect(shipmentDeliveryRoute(undefined)).toBeNull();
  });
});
