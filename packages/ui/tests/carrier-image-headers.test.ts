// next.config.mjs sets the response headers. A carrier logo that is opened by
// itself gets a policy of its own; an <img> on a page is not affected by it.
// Everything else keeps the headers every page has.

import { describe, expect, it } from "vitest";
import "next/dist/server/node-environment-baseline"; // sets a global the next import below needs
import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server";

// @ts-expect-error: the config is plain JavaScript without a declaration file
import nextConfig from "../../../apps/dashboard/next.config.mjs";

const PAGE_HEADERS = {
  "content-security-policy": "frame-ancestors 'none';",
  "x-frame-options": "DENY",
};

const IMAGE_HEADERS = {
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

const configHeaders = async (url: string) => {
  const { headers } = await unstable_getResponseFromNextConfig({
    url,
    nextConfig,
  });
  headers.delete("content-type"); // of the helper's own empty body

  const entries: Record<string, string> = {};
  headers.forEach((value, key) => (entries[key] = value));
  return entries;
};

describe("carrier image headers", () => {
  it.each([
    "/carriers/ups_icon.svg",
    "/carriers/acme_logo.svg?background=%2523fff",
    "/carriers/a/carriers/b_logo.svg",
    "/api/images/acme_logo.svg",
    "/api/images/acme_logo.svg?background=%23fff",
    "/example.com/api/images/acme_icon.svg",
  ])("gives %s the image policy", async (url) => {
    expect(await configHeaders(url)).toEqual(IMAGE_HEADERS);
  });

  it.each([
    "/",
    "/signin",
    "/tracking/acme",
    "/carriers",
    "/admin/carriers",
    "/test/admin/carriers",
    "/api/images",
    "/api/auth/session",
    "/favicon.svg",
  ])("keeps the page headers of %s", async (url) => {
    expect(await configHeaders(url)).toEqual(PAGE_HEADERS);
  });
});
