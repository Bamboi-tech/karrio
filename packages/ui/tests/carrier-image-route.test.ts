// The carrier image route draws a logo or an icon for a carrier without a
// bundled image: the label comes from the path, the two colours from the query.
// Both dashboard paths (with and without a domain segment) give the same answer.

import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";

import { GET } from "../../../apps/dashboard/src/app/api/images/[name]/route";
import { GET as GET_DOMAIN } from "../../../apps/dashboard/src/app/(base)/[domain]/api/images/[name]/route";

const ROUTES = [
  { path: "/api/images/[name]", get: GET },
  { path: "/[domain]/api/images/[name]", get: GET_DOMAIN },
];

const LOGO = `<svg viewBox="0 0 125 25" x="0px" y="0px" xmlns="http://www.w3.org/2000/svg">
    <g>
      <path xmlns="http://www.w3.org/2000/svg" style="fill-rule:evenodd;clip-rule:evenodd;fill:#7e51e1;" d="M125,0v25H0V0H125z"/>

      <text x="50%" y="55%" alignment-baseline="middle" text-anchor="middle" fill="#ddd" font-weight="bold" font-family="arial"
        font-size=".95em" style="text-transform: uppercase; 4px">
        ACME
      </text>
    </g>
  </svg>
  `;

const ICON = `<svg viewBox="0 0 512 512" x="0px" y="0px" xmlns="http://www.w3.org/2000/svg">
    <g>
      <path xmlns="http://www.w3.org/2000/svg" style="fill-rule:evenodd;clip-rule:evenodd;fill:#7e51e1;" d="M512,472c0,22.1-17.9,40-40,40H40c-22.1,0-40-17.9-40-40V40C0,17.9,17.9,0,40,0h432c22.1,0,40,17.9,40,40V472z"/>

      <text x="50%" y="55%" alignment-baseline="middle" text-anchor="middle" fill="#ddd" font-weight="bold" font-family="arial"
        font-size="16em" style="text-transform: uppercase; border-radius: 40px;">
        ae
      </text>
    </g>
  </svg>
  `;

const withColors = (svg: string, background: string, text_color: string) =>
  svg
    .replace("fill:#7e51e1;", `fill:${background};`)
    .replace('fill="#ddd"', `fill="${text_color}"`);

const encode = (value: string, times: number): string =>
  times === 0 ? value : encode(encodeURIComponent(value), times - 1);

describe.each(ROUTES)("carrier image route $path", ({ get }) => {
  const fetchImage = (name: string, query = "") =>
    get(new NextRequest(`http://localhost/api/images/carrier${query}`), {
      params: Promise.resolve({ name }),
    });
  const render = async (name: string, query = "") =>
    (await fetchImage(name, query)).text();

  it("draws the logo and the icon with the default colours", async () => {
    expect(await render("acme_logo.svg")).toBe(LOGO);
    expect(await render("acme_express_icon.svg")).toBe(ICON);
  });

  it("answers as an SVG image", async () => {
    const { status, headers } = await fetchImage("acme_logo.svg");

    expect(status).toBe(200);
    expect(headers.get("Content-Type")).toBe("image/svg+xml");
  });

  // CarrierBadge encodes the colour before it builds the query string.
  it.each([
    ["encoded once", 1],
    ["encoded twice", 2],
  ])("uses hex colours that are %s", async (_, times) => {
    const query = `?background=${encode("#d71414", times)}&text_color=${encode("#FFF", times)}`;

    expect(await render("acme_logo.svg", query)).toBe(
      withColors(LOGO, "#d71414", "#FFF"),
    );
    expect(await render("acme_express_icon.svg", query)).toBe(
      withColors(ICON, "#d71414", "#FFF"),
    );
  });

  it.each([
    ["a double quote", '#fff"'],
    ["a single quote", "#fff'"],
    ["a semicolon", "#fff;"],
    ["an opening bracket", "#fff<b"],
    ["a closing bracket", "#fff>"],
    ["an element", "<b>#fff</b>"],
    ["an ampersand", "#fff&amp;"],
    ["a reference", "url(#a)"],
    ["a line break", "#fff\n"],
    ["a space", " #fff"],
    ["no hash", "ffffff"],
    ["a wrong digit", "#ggg"],
    ["a wrong length", "#fffff"],
    ["many digits", `#${"f".repeat(5000)}`],
    ["one encoding too many", encode("#fff", 2)],
  ])("draws the default colours for a value with %s", async (_, value) => {
    const query = (times: number) =>
      `?background=${encode(value, times)}&text_color=${encode(value, times)}`;

    expect(await render("acme_logo.svg", query(1))).toBe(LOGO);
    expect(await render("acme_logo.svg", query(2))).toBe(LOGO);
    expect(await render("acme_express_icon.svg", query(1))).toBe(ICON);
    expect(await render("acme_express_icon.svg", query(2))).toBe(ICON);
  });

  it.each(["%", "%25", "%25E0%25A4", "%E0%A4", ""])(
    "draws the default colours for the raw parameter '%s'",
    async (value) => {
      expect(
        await render(
          "acme_logo.svg",
          `?background=${value}&text_color=${value}`,
        ),
      ).toBe(LOGO);
    },
  );

  it("uses the first of a repeated parameter", async () => {
    expect(
      await render(
        "acme_logo.svg",
        "?background=%23d71414&background=%23fff%22&text_color=%23fff%22&text_color=%23fff",
      ),
    ).toBe(withColors(LOGO, "#d71414", "#ddd"));
  });

  it("escapes markup characters in the label", async () => {
    expect(await render(`a"b<c>&'d_logo.svg`)).toBe(
      LOGO.replace("ACME", "A&quot;B&lt;C&gt;&amp;&apos;D"),
    );
    expect(await render("a&lt;b_logo.svg")).toBe(
      LOGO.replace("ACME", "A&amp;LT;B"),
    );
    expect(await render("<a_&b_icon.svg")).toBe(
      ICON.replace(" ae\n", " &lt;&amp;\n"),
    );
  });

  it("leaves control characters out of the label", async () => {
    expect(await render("\u0000a\u0001c\u000bm\u001fe\uffff_logo.svg")).toBe(
      LOGO,
    );
  });

  it("keeps the label short for a long name", async () => {
    expect(await render(`${"acme".repeat(500)}_logo.svg`)).toBe(
      LOGO.replace("ACME", "ACMEACMEA."),
    );
  });
});
