"use client";

import React from "react";

// Lets anything rendered inside the shipment preview sheet swap the sheet to
// another shipment. Kept apart from the sheet component on purpose: the sheet
// renders the shipment page, and the shipment page uses this context to open
// the draft that replaced the one it shows — a cycle if both lived in one file.
export type ShipmentPreviewSheetContextType = {
  prefetchShipment?: (shipmentId: string) => void;
  // rebuilt: the sheet opens the draft the ERP rebuilt after an address
  // correction; the shipment page then offers the way back to the worklist.
  previewShipment: (
    shipmentId: string,
    options?: { rebuilt?: boolean },
  ) => void;
};

export const ShipmentPreviewSheetContext =
  React.createContext<ShipmentPreviewSheetContextType>(
    {} as ShipmentPreviewSheetContextType,
  );
