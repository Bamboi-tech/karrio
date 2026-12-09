import React from "react";
import type { AddressType } from "@karrio/types";
import {
  addressFieldChanges,
  addressMapLinks,
  droppedAddressWarning,
  type MapCoordinates,
} from "./address-compare";

type Address = Partial<AddressType>;

/** What saving would change: a warning for removed parts, then old vs new per field. */
export function AddressChanges({ original, next }: { original: Address; next: Address }) {
  const changes = addressFieldChanges(original, next);
  if (!changes.length) return null;
  const warning = droppedAddressWarning(original, next);
  return (
    <section className="space-y-2 text-sm" aria-label="Changes to save">
      {warning && (
        <p className="rounded-md bg-amber-50 text-amber-900 p-3" role="alert">
          {warning}
        </p>
      )}
      <h4 className="font-semibold">Changes to save</h4>
      <table className="w-full text-left">
        <thead className="text-xs text-muted-foreground">
          <tr>
            <th className="font-normal pr-2">Field</th>
            <th className="font-normal pr-2">Now</th>
            <th className="font-normal">After saving</th>
          </tr>
        </thead>
        <tbody>
          {changes.map((change) => (
            <tr key={change.field} className="align-top">
              <td className="pr-2 text-muted-foreground">{change.label}</td>
              <td className="pr-2 line-through decoration-red-400">{change.before || "—"}</td>
              <td className="bg-blue-50 text-blue-950">{change.after || "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** Look the address up on Google Maps (and Street View when coordinates are known). */
export function AddressMapLinks({
  address,
  coordinates,
}: {
  address: Address;
  coordinates?: MapCoordinates | null;
}) {
  const links = addressMapLinks(address, coordinates);
  if (!links) return null;
  return (
    <p className="flex flex-wrap gap-3 text-sm">
      <a className="text-primary underline" href={links.search} target="_blank" rel="noopener noreferrer">
        Open in Google Maps
      </a>
      {links.streetView && (
        <a className="text-primary underline" href={links.streetView} target="_blank" rel="noopener noreferrer">
          Street View
        </a>
      )}
    </p>
  );
}
