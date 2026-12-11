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

// Letters and digits without the ES2018 /u flag (the dashboard targets ES5):
// ASCII, Latin-1, Latin Extended-A/B and Latin Extended Additional. The
// input is NFKC-normalized, so composed accented letters fall in these ranges.
const LETTERS = "A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF";
const ALNUM = `${LETTERS}0-9`;
const NOT_ALNUM = new RegExp(`[^${ALNUM}]+`, "g");
const WORD_PIECE = new RegExp(`[0-9]+|[${LETTERS}]+`, "g");

// Words of a street line, split at punctuation and at digit/letter seams
// ("3D" -> "3", "D"), with their original spelling.
function words(value: string) {
  return value
    .split(NOT_ALNUM)
    .flatMap((part) => part.match(WORD_PIECE) || [])
    .filter(Boolean);
}

// A house number with its addition: "3D", "150 a", "38-A", "12-3", "12A-2",
// "12 bis". A word after a space only counts as addition when it is one
// letter or bis/ter/quater, so "3 Rte de Beaune" has no addition.
// Groups: 1 the boundary before the number, 2 the number, 3 the addition.
const houseNumberPattern = () =>
  new RegExp(
    `(^|[^${ALNUM}])([0-9]+)(\\s+(?:bis|ter|quater|[${LETTERS}])(?![${ALNUM}])|(?:[${LETTERS}]{1,3}(?![${LETTERS}]))?(?:\\s*[-/]\\s*[${ALNUM}]{1,4}(?![${ALNUM}]))?)`,
    "gi",
  );
const FOLLOWED_BY_WORD = new RegExp(`^\\s+[${LETTERS}]{2,}`);

// "2e Kosterstraat", "1ste Jan Steenstraat": a number in the street name.
const ORDINAL = /^(?:e|ste|de|st|nd|rd|th|er|re|eme|ème)$/i;

export type HouseNumber = {
  number: string;
  /** Addition without separators, lower case: "a", "3", "a2". */
  addition: string;
  /** As written, e.g. "12A-2" or "150 A". */
  display: string;
  /** The addition as written, e.g. "A-2". */
  additionDisplay: string;
};

/**
 * The house number of a street line: the last number group that is not an
 * ordinal in the street name ("2e Kosterstraat 5 A" -> 5 A,
 * "Laan 1940-1945 12" -> 12).
 */
export function houseNumber(line: unknown): HouseNumber | null {
  const value = text(line);
  const pattern = houseNumberPattern();
  let match: RegExpExecArray | null = null;
  let last: RegExpExecArray | null = null;
  while ((match = pattern.exec(value))) {
    const raw = match[3] || "";
    const rest = value.slice(match.index + match[0].length);
    if (!(ORDINAL.test(raw) && FOLLOWED_BY_WORD.test(rest))) last = match;
  }
  if (!last) return null;
  const additionDisplay = (last[3] || "").trim().replace(/^[-/]\s*/, "").toUpperCase();
  return {
    number: last[2],
    addition: additionDisplay.toLowerCase().replace(NOT_ALNUM, ""),
    display: `${last[2]}${(last[3] || "").toUpperCase()}`,
    additionDisplay,
  };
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
  /** The addition was removed ("12-3" -> "12") or changed ("13AH" -> "13H"). */
  addition?: { before: string; after: string; from: string; to: string; removed: boolean };
  words: string[];
};

const lowerWords = (value: string) => words(value).map((w) => w.toLowerCase());

/**
 * What the new address drops from the original street lines: a house number
 * addition ("3D" -> "3", "12-3" -> "12") and words no longer anywhere in the
 * address ("- Laschamps"). Abbreviations, case and punctuation do not count,
 * and a word moved to another field (line 2, city) is not dropped.
 */
export function droppedAddressParts(original: Address, next: Address): DroppedAddressParts {
  const before = houseNumber(original.address_line1) || houseNumber(original.address_line2);
  const nextLines = STREET_FIELDS.map((field) => text(next[field])).join(" ");
  const after = houseNumber(next.address_line1) || houseNumber(next.address_line2);
  // "Kerkstraat 12A" -> "Kerkstraat 12" + line 2 "A" keeps the addition.
  const movedToLine2 =
    !!before?.addition &&
    !after?.addition &&
    lowerWords(text(next.address_line2)).join("").includes(before.addition);
  const addition =
    before?.addition &&
    after?.number === before.number &&
    after.addition !== before.addition &&
    !movedToLine2
      ? {
          before: before.display,
          after: after.display,
          from: before.additionDisplay,
          to: after.additionDisplay,
          removed: !after.addition,
        }
      : undefined;

  const kept = lowerWords([nextLines, text(next.city), text(next.state_code)].join(" "));
  // Parts of the house number are reported as the addition, not as words.
  const houseParts = addition ? lowerWords(before?.display || "") : [];
  const dropped = STREET_FIELDS.flatMap((field) => words(text(original[field])))
    .filter((word) => word.length > 1)
    .filter((word) => {
      const lower = word.toLowerCase();
      if (houseParts.includes(lower)) return false;
      return !kept.some((k) => k === lower || abbreviates(k, lower) || abbreviates(lower, k));
    });
  return { addition, words: Array.from(new Set(dropped)) };
}

export function droppedAddressWarning(original: Address, next: Address) {
  const { addition, words: lost } = droppedAddressParts(original, next);
  const removed = [
    addition?.removed && `the house number addition (${addition.before} becomes ${addition.after})`,
    lost.length && `${lost.map((w) => `"${w}"`).join(", ")} from the street line`,
  ].filter(Boolean);
  const sentences = [
    removed.length && `This removes ${removed.join(" and ")}.`,
    addition &&
      !addition.removed &&
      `This changes the house number addition from ${addition.from} to ${addition.to} (${addition.before} becomes ${addition.after}).`,
  ].filter(Boolean);
  return sentences.length
    ? `${sentences.join(" ")} Check that nothing the carrier needs is lost.`
    : null;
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
    .replace(new RegExp(`([0-9])[^${ALNUM}]+(?=[0-9])`, "g"), "$1|")
    .replace(new RegExp(`[^${ALNUM}|]+`, "g"), "");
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

const PDOK_URL = "https://api.pdok.nl/bzk/locatieserver/search/v3_1/free";
const NL_POSTCODE = /^(\d{4})\s*([A-Za-z]{2})$/;

/** PDOK Locatieserver lookup for a Dutch postcode and house number, else null. */
export function bagSearchUrl(address: Address) {
  if (text(address.country_code).toUpperCase() !== "NL") return null;
  const postcode = text(address.postal_code).match(NL_POSTCODE);
  const house = houseNumber(address.address_line1) || houseNumber(address.address_line2);
  if (!postcode || !house) return null;
  const code = `${postcode[1]}${postcode[2].toUpperCase()}`;
  // The free search is fuzzy; the exact filters keep only this postcode and number.
  const filters = ["type:adres", `postcode:${code}`, `huisnummer:${house.number}`]
    .map((fq) => `&fq=${encodeURIComponent(fq)}`)
    .join("");
  return `${PDOK_URL}?q=${encodeURIComponent(`${code} ${house.number}`)}${filters}&rows=100`;
}

export type BagAddress = {
  houseNumber: string;
  street: string;
  city: string;
  coordinates?: MapCoordinates;
};

type PdokDoc = {
  straatnaam?: string;
  woonplaatsnaam?: string;
  huisnummer?: number | string;
  huisletter?: string;
  huisnummertoevoeging?: string;
  postcode?: string;
  centroide_ll?: string;
};

/**
 * The official (BAG) addresses at that postcode and house number, e.g.
 * "38", "38A", "38-2". Ignores anything that is not a PDOK search response.
 */
export function parseBagAddresses(response: unknown, number: string): BagAddress[] {
  const docs = (response as { response?: { docs?: unknown } })?.response?.docs;
  if (!Array.isArray(docs)) return [];
  return (docs as PdokDoc[])
    .filter((doc) => String(doc.huisnummer ?? "") === number)
    .map((doc) => {
      const point = String(doc.centroide_ll ?? "").match(/POINT\(([-\d.]+) ([-\d.]+)\)/);
      return {
        houseNumber: `${doc.huisnummer}${doc.huisletter || ""}${doc.huisnummertoevoeging ? `-${doc.huisnummertoevoeging}` : ""}`,
        street: text(doc.straatnaam),
        city: text(doc.woonplaatsnaam),
        coordinates: point ? { longitude: Number(point[1]), latitude: Number(point[2]) } : undefined,
      };
    })
    .sort((a, b) => a.houseNumber.localeCompare(b.houseNumber, "nl", { numeric: true }));
}
