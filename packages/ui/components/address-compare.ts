import type { AddressType, AddressReviewContext } from "@karrio/types";

// Pure helpers for the "Correct address" dialog: what an edit removes, which
// fields it changes, why an address is held, and where to look it up.

type Address = Partial<AddressType>;

const STREET_FIELDS = ["address_line1", "address_line2"] as const;

const FIELD_LABELS: Record<string, string> = {
  person_name: "Name",
  company_name: "Company",
  address_line1: "Street and number",
  address_line2: "Address line 2",
  postal_code: "Postal code",
  city: "City",
  state_code: "State",
  country_code: "Country",
};

export const COMPARED_FIELDS = Object.keys(FIELD_LABELS) as (keyof Address)[];

const text = (value: unknown) => String(value ?? "").normalize("NFKC").trim();

// Words of a street line, split at punctuation and at digit/letter seams
// ("3D" -> "3", "D"), with their original spelling.
function words(value: string) {
  return value
    .split(/[^\p{L}\p{N}]+/u)
    .flatMap((part) => part.split(/(?<=\p{N})(?=\p{L})|(?<=\p{L})(?=\p{N})/u))
    .filter(Boolean);
}

// The house number with its addition: "3D", "150 a", "38-A", "12 bis".
// A letter word after a space only counts as addition when it is one letter
// or bis/ter/quater, so "3 Rte de Beaune" has no addition.
const HOUSE_NUMBER =
  /(?:^|[^\p{L}\p{N}])(\d+)(?:([\p{L}]{1,3})(?![\p{L}])|\s*[-/]?\s*([\p{L}]|bis|ter|quater)(?![\p{L}\p{N}]))?/iu;

export function houseNumber(line: unknown) {
  const match = text(line).match(HOUSE_NUMBER);
  if (!match) return null;
  return { number: match[1], addition: (match[2] || match[3] || "").toLowerCase() };
}

// "rte" abbreviates "route", "str" abbreviates "strasse": same first letter
// and the short word's letters appear in order in the long one.
function abbreviates(short: string, long: string) {
  if (short.length >= long.length || short[0] !== long[0]) return false;
  let at = 0;
  for (const char of long) if (char === short[at]) at += 1;
  return at === short.length;
}

export type DroppedAddressParts = {
  addition?: { before: string; after: string };
  words: string[];
};

/**
 * What the new address drops from the original street lines: a house number
 * addition ("3D" -> "3") and words no longer anywhere in the address
 * ("- Laschamps"). Abbreviations, case and punctuation do not count, and a
 * word moved to another field (line 2, city) is not dropped.
 */
export function droppedAddressParts(original: Address, next: Address): DroppedAddressParts {
  const before = houseNumber(original.address_line1) || houseNumber(original.address_line2);
  const nextLines = STREET_FIELDS.map((field) => text(next[field])).join(" ");
  const after = houseNumber(next.address_line1) || houseNumber(next.address_line2);
  const addition =
    before?.addition && after?.number === before.number && !after.addition
      ? {
          before: `${before.number}${before.addition.toUpperCase()}`,
          after: after.number,
        }
      : undefined;

  const kept = words([nextLines, text(next.city), text(next.state_code)].join(" ")).map((w) =>
    w.toLowerCase(),
  );
  const dropped = STREET_FIELDS.flatMap((field) => words(text(original[field])))
    .filter((word) => word.length > 1)
    .filter((word) => {
      const lower = word.toLowerCase();
      return !kept.some((k) => k === lower || abbreviates(k, lower) || abbreviates(lower, k));
    });
  return { addition, words: Array.from(new Set(dropped)) };
}

export function droppedAddressWarning(original: Address, next: Address) {
  const { addition, words: lost } = droppedAddressParts(original, next);
  const parts = [
    addition && `the house number addition (${addition.before} becomes ${addition.after})`,
    lost.length && `${lost.map((w) => `"${w}"`).join(", ")} from the street line`,
  ].filter(Boolean);
  return parts.length ? `This removes ${parts.join(" and ")}. Check that nothing the carrier needs is lost.` : null;
}

export type AddressFieldChange = { field: string; label: string; before: string; after: string };

/** Every field the new address changes, as the person typed it. */
export function addressFieldChanges(original: Address, next: Address): AddressFieldChange[] {
  return COMPARED_FIELDS.filter((field) => text(original[field]) !== text(next[field])).map(
    (field) => ({
      field,
      label: FIELD_LABELS[field],
      before: text(original[field]),
      after: text(next[field]),
    }),
  );
}

// Street lines compared without case, spaces and punctuation, except that
// two numbers stay apart ("3-5" is not "35").
export function cosmeticStreetKey(value: unknown) {
  return text(value)
    .toLowerCase()
    .replace(/(\p{N})[^\p{L}\p{N}]+(?=\p{N})/gu, "$1|")
    .replace(/[^\p{L}\p{N}|]+/gu, "");
}

const COMPONENT_NAMES: Record<string, string> = {
  street_number: "house number",
  route: "street",
  postal_code: "postal code",
  locality: "city",
  postal_town: "city",
  subpremise: "apartment or unit",
  premise: "building",
  administrative_area_level_1: "state or province",
  country: "country",
};

function componentList(summary: string, key: string) {
  const match = summary.match(new RegExp(`${key}:\\s*([^;]+)`));
  if (!match) return [];
  const names = match[1]
    .split(",")
    .map((part) => COMPONENT_NAMES[part.trim()])
    .filter(Boolean);
  return Array.from(new Set(names));
}

const listed = (names: string[]) =>
  names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];

/**
 * Why the address is held, in plain words, from the ERP's validation summary
 * ("missing: street_number; unconfirmed: route"). Null when nothing specific
 * can be said.
 */
export function addressReviewReason(review?: Pick<AddressReviewContext, "summary"> | null) {
  const summary = review?.summary || "";
  const missing = componentList(summary, "missing");
  if (missing.length) return `The ${listed(missing)} ${missing.length > 1 ? "are" : "is"} missing.`;
  const unconfirmed = componentList(summary, "unconfirmed");
  if (unconfirmed.length) return `Google cannot confirm the ${listed(unconfirmed)}.`;
  if (/PO box/i.test(summary)) return "This looks like a PO box. Check that a parcel can be delivered there.";
  return null;
}

export type MapCoordinates = { latitude?: number | null; longitude?: number | null };

/** Google Maps search link, plus Street View when coordinates are known. */
export function addressMapLinks(address: Address, coordinates?: MapCoordinates | null) {
  const query = [
    text(address.address_line1),
    text(address.address_line2),
    [text(address.postal_code), text(address.city)].filter(Boolean).join(" "),
    text(address.country_code),
  ]
    .filter(Boolean)
    .join(", ");
  if (!query) return null;
  const lat = coordinates?.latitude;
  const lng = coordinates?.longitude;
  const hasCoordinates = Number.isFinite(lat) && Number.isFinite(lng);
  return {
    search: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`,
    streetView: hasCoordinates
      ? `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat},${lng}`
      : undefined,
  };
}
