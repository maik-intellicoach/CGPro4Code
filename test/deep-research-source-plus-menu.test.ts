import { describe, expect, it, vi } from "vitest";
import type { Page } from "patchright";
import { attachAppFromPlusMenu } from "../src/browser/conversation.js";

// P-035 2026-12-13. The Deep Research source route must never clear, select
// or type into the composer: no keyboard call at all when the app is already
// attached, and an empty name refuses before any page work.
function stubPage(attached: boolean) {
  const keyboard = { press: vi.fn(), type: vi.fn() };
  const page = {
    evaluate: vi.fn(async () => attached),
    keyboard,
    locator: vi.fn(() => { throw new Error("menu must not be opened"); }),
  };
  return { page: page as unknown as Page, keyboard, raw: page };
}

describe("attachAppFromPlusMenu (P-035 G21)", () => {
  it("refuses an empty app name before touching the page", async () => {
    const { page, raw } = stubPage(false);
    await expect(attachAppFromPlusMenu(page, "  ")).rejects.toThrow(/must not be empty/);
    expect(raw.evaluate).not.toHaveBeenCalled();
  });

  it("returns without menu or keyboard work when the app is already attached", async () => {
    const { page, keyboard, raw } = stubPage(true);
    await attachAppFromPlusMenu(page, "p035-low-risk-workstation");
    expect(raw.evaluate).toHaveBeenCalledTimes(1);
    expect(raw.locator).not.toHaveBeenCalled();
    expect(keyboard.press).not.toHaveBeenCalled();
    expect(keyboard.type).not.toHaveBeenCalled();
  });
});
