// The pre-stage nudges around the customers' cancel cutoff (decision 10-12):
// labels are never bought before 18:00 Amsterdam without a second click.

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EarlyPrestageConfirm,
  PrestageSuggestion,
} from "../components/prestage-suggestion";

const view = {
  prestageEnabled: true,
  isTodayView: true,
  erpErrors: 0,
  needsAttention: 0,
  today: 33,
  visible: 33,
  selected: 0,
  busy: false,
};
const renderBanner = () =>
  renderToStaticMarkup(<PrestageSuggestion view={view} onStart={() => {}} />);

describe("PrestageSuggestion", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays away before 18:00 Amsterdam", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T16:59:00Z"));
    expect(renderBanner()).toBe("");
  });

  it("suggests pre-staging from 18:00 Amsterdam", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T17:00:00Z"));
    const html = renderBanner();
    expect(html).toContain("Pre-stage today&#x27;s labels now?");
    expect(html).toContain("33 orders");
  });
});

describe("EarlyPrestageConfirm", () => {
  const render = (disabled = false) =>
    renderToStaticMarkup(
      <EarlyPrestageConfirm
        disabled={disabled}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );

  it("asks before buying while customers can still cancel", () => {
    const html = render();
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain(
      "Customers can still cancel until 18:00. Buy labels now anyway?",
    );
    expect(html).toContain("Cancel");
    expect(html).toContain("Buy labels now");
  });

  it("offers no purchase while another row is being bought", () => {
    expect(render(true)).toMatch(/<button[^>]*disabled[^>]*>.*Buy labels now/);
  });
});
