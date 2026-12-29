import { failsafe, formatCarrierSlug, getInitials } from "@karrio/lib";
import { NextRequest } from "next/server";

// The notations a carrier's `brand_color` and `text_color` come in (#rrggbb
// from the colour inputs) and the one of the default text colour (#rgb).
// Any other notation a connection was given through the API is drawn in the
// default colour.
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

// Control characters that XML 1.0 has no notation for.
const NON_XML_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g;

const XML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

function toXmlText(text: string): string {
  return text
    .replace(NON_XML_CHARS, "")
    .replace(/[&<>"']/g, (char) => XML_ENTITIES[char]);
}

// CarrierBadge encodes the colour before it builds the query string, so the
// parameter can hold one more level of percent-encoding.
function parseColor(param: string | null, defaultColor: string): string {
  const color = failsafe(() => decodeURIComponent(param || ""), "");
  return HEX_COLOR.test(color) ? color : defaultColor;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ name: string }> },
) {
  const { name } = await params;
  const searchParams = request.nextUrl.searchParams;
  const isIcon = name.includes("_icon");
  const [_name] = name.replace(isIcon ? "_icon" : "_logo", "").split(".");
  const carrier_name = toXmlText(
    isIcon ? getInitials(_name).substring(0, 2) : formatCarrierSlug(_name),
  );
  const text_color = parseColor(searchParams.get("text_color"), "#ddd");
  const background = parseColor(searchParams.get("background"), "#7e51e1");
  const props = isIcon ? 'viewBox="0 0 512 512"' : 'viewBox="0 0 125 25"';
  const path = isIcon
    ? `<path xmlns="http://www.w3.org/2000/svg" style="fill-rule:evenodd;clip-rule:evenodd;fill:${background};" d="M512,472c0,22.1-17.9,40-40,40H40c-22.1,0-40-17.9-40-40V40C0,17.9,17.9,0,40,0h432c22.1,0,40,17.9,40,40V472z"/>`
    : `<path xmlns="http://www.w3.org/2000/svg" style="fill-rule:evenodd;clip-rule:evenodd;fill:${background};" d="M125,0v25H0V0H125z"/>`;

  const content = `<svg ${props} x="0px" y="0px" xmlns="http://www.w3.org/2000/svg">
    <g>
      ${path}

      <text x="50%" y="55%" alignment-baseline="middle" text-anchor="middle" fill="${text_color}" font-weight="bold" font-family="arial"
        font-size="${isIcon ? "16em" : ".95em"}" style="text-transform: uppercase; ${isIcon ? "border-radius: 40px;" : "4px"}">
        ${carrier_name}
      </text>
    </g>
  </svg>
  `;

  return new Response(content, {
    headers: {
      "Content-Type": "image/svg+xml",
    },
  });
}
