import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "patchright";
import { PreSubmitInteractionError, SelectorBrokenError } from "../src/errors.js";

const requireSelector = vi.fn();
const firstResolved = vi.fn();
const fetchModels = vi.fn();
vi.mock("../src/browser/chatgpt.js", () => ({
  firstResolved: (...args: unknown[]) => firstResolved(...args),
  requireSelector: (...args: unknown[]) => requireSelector(...args),
}));
// P-035 2026-09-21. The expected composer label is read from the account's own
// catalogue, so only the fetch is stubbed; findProModel and normaliseModelLabel
// stay the real implementations under test.
vi.mock("../src/api/models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/models.js")>();
  return {
    ...actual,
    fetchModels: (...args: unknown[]) => fetchModels(...args),
    // P-035 2026-09-21. The pre-submit check now reads the catalogue through the
    // reason-carrying form, so the same stub has to feed both entry points.
    fetchModelsWithReason: async (...args: unknown[]) => ({
      models: (await fetchModels(...args)) as unknown[],
      status: 200,
      reason: "http 200",
    }),
  };
});
const { ensureProSixMaximum, menuIsThinkingEffort } = await import("../src/browser/conversation.js");
const { findProModel, findProSlug } = await import("../src/api/models.js");

// P-035 2026-09-27. The Pro-limit path reads the page through `page.evaluate`.
// The test environment is `node` (no jsdom), so these tests install a tiny
// read-only stand-in for `document`/`window` and let the fake page call the REAL
// evaluate callback against it. That is what makes "found from the title /
// aria-describedby / the popper wrapper / only after a forced hover" statements
// about the shipped code rather than about a hand-written mock.
class FakeElement {
  readonly children: FakeElement[] = [];
  parent: FakeElement | null = null;
  /** `false` makes the element report as hidden to `getComputedStyle`/rect. */
  visible = true;

  constructor(
    readonly tagName: string,
    private readonly attrs: Record<string, string> = {},
    private readonly ownText = "",
  ) {}

  get textContent(): string {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  get parentElement(): FakeElement | null {
    return this.parent;
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  /** Shape only: the evidence reader keeps attribute NAMES, never values. */
  get attributes(): Array<{ name: string; value: string }> {
    return Object.entries(this.attrs).map(([name, value]) => ({ name, value }));
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }

  append(child: FakeElement): FakeElement {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const descendants = descendantsOf(this);
    return selector === "*"
      ? descendants
      : descendants.filter((node) => matchesAny(node, selector.split(",")));
  }

  getBoundingClientRect(): { x: number; y: number; width: number; height: number } {
    return this.visible
      ? { x: 10, y: 10, width: 140, height: 24 }
      : { x: 0, y: 0, width: 0, height: 0 };
  }
}

function descendantsOf(root: FakeElement): FakeElement[] {
  const out: FakeElement[] = [];
  const visit = (node: FakeElement): void => {
    for (const child of node.children) {
      out.push(child);
      visit(child);
    }
  };
  visit(root);
  return out;
}

/** Supports exactly the attribute selectors the Pro-limit probes use. */
function matchesAny(node: FakeElement, selectors: string[]): boolean {
  return selectors.some((selector) => {
    const attr = /^\[([a-zA-Z-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (!attr) return false;
    const value = node.getAttribute(attr[1]);
    return attr[2] === undefined ? value !== null : value === attr[2];
  });
}

interface FakeDocument {
  body: FakeElement;
  querySelectorAll(selector: string): FakeElement[];
  getElementById(id: string): FakeElement | null;
  hasFocus(): boolean;
  elementFromPoint(x: number, y: number): FakeElement | null;
}

function makeFakeDocument(body: FakeElement): FakeDocument {
  const all = (): FakeElement[] => descendantsOf(body);
  return {
    body,
    querySelectorAll: (selector: string): FakeElement[] =>
      selector === "body *"
        ? all()
        : all().filter((node) => matchesAny(node, selector.split(","))),
    getElementById: (id: string): FakeElement | null =>
      all().find((node) => node.getAttribute("id") === id) ?? null,
    hasFocus: (): boolean => true,
    elementFromPoint: (): FakeElement | null => null,
  };
}

const LIVE_LIMIT_TEXT = "Limit reached. Try again after Sep 30, 2026.";

function setup(options: {
  max?: string | null;
  sticks?: boolean;
  /** The composer row's own text. Since 2026-09-22 this is the EFFORT label. */
  effortLabel?: string;
  clickTimesOut?: boolean;
  menuOpened?: boolean;
  openMenus?: number;
  menuStaysOpen?: boolean;
  /** The model list the picker reports, newest first. */
  pickerEntries?: string[];
  pickerCheckedIndex?: number;
  /** The picker names no selected model at all. */
  pickerEmpty?: boolean;
  /** Index of a DISABLED `Pro` row in the picker; undefined means absent/enabled. */
  proIndex?: number;
  /** The disabled row's tooltip text; the live sentence is the default. */
  tooltipText?: string | null;
  /** The tooltip never appears at all. */
  tooltipVisible?: boolean;
  /** Passive text placed on the disabled row before any hover. */
  passiveTitle?: string;
  passiveAria?: string;
  /** The sentence carried on a DESCENDANT of the disabled row, not the row itself. */
  passiveDescendantText?: string;
  /** That descendant reports as hidden to `getComputedStyle`/rect. */
  passiveDescendantHidden?: boolean;
  /** Text of the element the disabled row's `aria-describedby` points at. */
  describedByText?: string;
  /** A `title` on an ancestor inside the menu boundary, not on the row. */
  ancestorTitle?: string;
  /** Which selector tier carries the tooltip element. */
  tooltipTier?: "tooltip" | "popper" | "side";
  /** The tooltip appears only after the ANCESTOR hover, never the row hover. */
  tooltipAfterAncestorHoverOnly?: boolean;
  /** The tooltip exists in the DOM but reports as hidden. */
  tooltipHidden?: boolean;
  /** No known tier carries it; only a tiny nested span holds the sentence. */
  fallbackTooltip?: boolean;
  /** The disabled row refuses even a forced hover. */
  rowHoverRejects?: boolean;
  /** The nearest non-menu ancestor refuses its forced hover. */
  ancestorHoverRejects?: boolean;
  /** The sentence appears only after the stepped Playwright-mouse move. */
  steppedHoverOnly?: boolean;
  /** Text of the account usage panel the reset-date fallback reads. */
  usagePanelText?: string;
  /** Split that text across sibling lines under one container (the r42 shape). */
  usagePanelSplit?: boolean;
} = {}) {
  let value = "1";
  const model = {
    click: vi.fn(async () => {
      if (options.clickTimesOut) throw new Error("locator.click: Timeout 5000ms exceeded.");
    }),
    getAttribute: vi.fn(async (name: string) => options.menuOpened && name === "data-state" ? "open" : null),
  };
  const selected = {
    textContent: vi.fn(async () =>
      options.effortLabel === "High" && value === (options.max ?? "4") ? "6Pro" : options.effortLabel ?? "6Pro",
    ),
    click: vi.fn(async () => {}),
  };
  const slider = {
    getAttribute: vi.fn(async (name: string) => ({
      "aria-valuemin": "0",
      "aria-valuemax": options.max === undefined ? "4" : options.max,
      "aria-valuenow": value,
    })[name] ?? null),
    // P-035 2026-09-16: the slider is focused and the keyboard drives it,
    // because ChatGPT's role="slider" span is hidden and `press()` needs an
    // actionability check it can never pass.
    focus: vi.fn(async () => {}),
  };
  // P-035 2026-09-27: the read-only DOM the real Pro-limit callbacks run against.
  // Shape mirrors the live picker: body > anchor(data-side) > menu > group > rows,
  // so the row's nearest non-menu ancestor is the group.
  const body = new FakeElement("body");
  const anchor = body.append(new FakeElement("div", { "data-side": "bottom" }));
  const menu = anchor.append(new FakeElement("div", { role: "menu" }));
  const group = menu.append(new FakeElement("div"));
  const rows = (options.pickerEntries ?? ["Latest", "GPT-5.6 Sol", "GPT-5.5"]).map((label) =>
    group.append(new FakeElement("div", { role: "menuitem" }, label)),
  );
  const proRow = options.proIndex === undefined ? undefined : rows[options.proIndex];
  if (proRow) proRow.setAttribute("aria-disabled", "true");
  if (options.ancestorTitle !== undefined) group.setAttribute("title", options.ancestorTitle);
  if (proRow && options.passiveTitle !== undefined) proRow.setAttribute("title", options.passiveTitle);
  if (proRow && options.passiveAria !== undefined) proRow.setAttribute("aria-label", options.passiveAria);
  if (proRow && options.passiveDescendantText !== undefined) {
    const note = proRow.append(
      new FakeElement("span", { "data-testid": "pro-limit-note" }, options.passiveDescendantText),
    );
    note.visible = options.passiveDescendantHidden !== true;
  }
  if (proRow && options.describedByText !== undefined) {
    proRow.setAttribute("aria-describedby", "limit-tip");
    body.append(new FakeElement("div", { id: "limit-tip" }, options.describedByText));
  }
  // P-035 G3 r45 (2026-09-28). The account usage panel the reset-date fallback
  // reads. Its live shape puts the percent line and the reset line in two SIBLING
  // elements, so `usagePanelSplit` builds exactly that: one container holding
  // both lines. Their concatenation stays the whole panel text.
  if (options.usagePanelText !== undefined) {
    const panelText = options.usagePanelText;
    if (options.usagePanelSplit) {
      const boundary = panelText.lastIndexOf(" · ");
      const container = body.append(new FakeElement("div"));
      container.append(new FakeElement("span", {}, panelText.slice(0, boundary)));
      container.append(new FakeElement("span", {}, panelText.slice(boundary)));
    } else {
      body.append(new FakeElement("div", {}, panelText));
    }
  }
  const fakeDocument = makeFakeDocument(body);
  (globalThis as Record<string, unknown>).document = fakeDocument;
  (globalThis as Record<string, unknown>).window = {
    getComputedStyle: (element: FakeElement) => ({
      visibility: element.visible ? "visible" : "hidden",
      display: "block",
      opacity: "1",
    }),
  };
  const liveText = options.tooltipText === undefined ? LIVE_LIMIT_TEXT : options.tooltipText;
  const appendTooltip = (text: string, hidden = false): void => {
    const attrs =
      options.tooltipTier === "popper"
        ? { "data-radix-popper-content-wrapper": "" }
        : options.tooltipTier === "side"
          ? { "data-side": "top" }
          : { role: "tooltip" };
    const element = body.append(new FakeElement("div", attrs, text));
    element.visible = !hidden;
  };
  // The disabled row's forced hover. `{ force: true }` is the whole point on the
  // live lane: a plain hover on a greyed, pointer-events-none row never resolves.
  const rowHover = vi.fn(async (hoverOptions?: { force?: boolean }) => {
    void hoverOptions;
    if (options.rowHoverRejects) throw new Error("locator.hover: element is not enabled");
    if (options.steppedHoverOnly) return;
    if (options.tooltipVisible === false || options.tooltipAfterAncestorHoverOnly) return;
    if (options.fallbackTooltip) {
      const wrapper = body.append(
        new FakeElement("div", {}, "Limit reached. Try again after Sep 30, 2026. "),
      );
      wrapper.append(new FakeElement("span", {}, liveText ?? ""));
      return;
    }
    if (liveText !== null) appendTooltip(liveText, options.tooltipHidden === true);
  });
  const ancestorHover = vi.fn(async (hoverOptions?: { force?: boolean }) => {
    void hoverOptions;
    if (options.ancestorHoverRejects) throw new Error("locator.hover: element does not receive events");
    if (options.steppedHoverOnly) return;
    if (options.tooltipVisible === false) return;
    if (liveText !== null) appendTooltip(liveText, options.tooltipHidden === true);
  });
  // P-035 2026-09-18: `evaluate` is part of the real page shape and the menu
  // close postcondition needs it. Without it the fake made every path throw
  // "page.evaluate is not a function" from inside a finally, which masked the
  // real assertion. openMenus counts what is still open after each Escape.
  let openMenus = options.openMenus ?? 1;
  const page = {
    keyboard: {
      press: vi.fn(async (key: string) => {
        if (key === "End" && options.sticks !== false) value = options.max ?? "4";
        if (key === "Escape" && !options.menuStaysOpen) openMenus = 0;
      }),
      // Present so a test can prove nothing is typed before the refusal.
      type: vi.fn(async () => {}),
    },
    waitForTimeout: vi.fn(async () => {}),
    // P-035 2026-09-27: the stepped pointer move uses Playwright's own mouse, and
    // the row's box is read through Playwright's own locator API. With
    // `steppedHoverOnly` the tooltip appears only when the FINAL stepped move
    // lands, which is the live shape a forced `hover()` could not reach.
    mouse: {
      move: vi.fn(async (_x: number, _y: number, moveOptions?: { steps?: number }) => {
        if (options.steppedHoverOnly && moveOptions?.steps === 8 && liveText !== null) {
          appendTooltip(liveText);
        }
      }),
    },
    // Hover reads go through the page's own locator API, never OS input. The
    // disabled-Pro check uses `nth(index).hover()` for the row and
    // `nth(index).locator("xpath=ancestor::...").hover()` for the wrapper above
    // the menu. `rowHover`/`ancestorHover` are returned to the caller for
    // assertions on `{ force: true }`.
    locator: vi.fn((selector: string) => {
      if (selector.includes("menuitem")) {
        return {
          nth: () => ({
            hover: rowHover,
            locator: () => ({ hover: ancestorHover }),
            boundingBox: async () => ({ x: 10, y: 10, width: 140, height: 24 }),
          }),
        };
      }
      return { nth: () => ({ hover: vi.fn(async () => {}) }) };
    }),
    // Four probes share this entry point on the real page, told apart by
    // argument shape: the pointer-blocker count takes a selector string, the
    // picker read takes `{ max }`, the menu dump takes `{ selectedSelector, max }`
    // and returns prose, and the two Pro-limit probes run the SHIPPED callback
    // against the fake DOM installed above.
    evaluate: vi.fn(async (fn: unknown, arg: unknown) => {
      if (typeof arg === "string") return openMenus;
      const keys = arg && typeof arg === "object" ? Object.keys(arg) : [];
      if (keys.includes("proLimitProbe")) return options.proIndex ?? -1;
      if (keys.includes("selectedSelector")) return "row=\"6 Pro\" menus=1 menuItems=[] sliders=[4/4]";
      if (keys.includes("proLimitPassiveAt") || keys.includes("proLimitScan") || keys.includes("proLimitEvidence")) {
        return (fn as (value: unknown) => unknown)(arg);
      }
      // P-035 G3 r45. The usage-panel read runs the SHIPPED callback against the
      // fake DOM installed above, so the fallback is tested as written.
      if (keys.includes("usagePanelProbe")) {
        return (fn as (value: unknown) => unknown)(arg);
      }
      if (options.pickerEmpty) return { entries: [], checkedIndex: -1 };
      return {
        entries: options.pickerEntries ?? ["Latest", "GPT-5.6 Sol", "GPT-5.5"],
        checkedIndex: options.pickerCheckedIndex ?? 0,
      };
    }),
  } as unknown as Page;
  requireSelector.mockResolvedValueOnce(model).mockResolvedValueOnce(slider).mockResolvedValueOnce(selected);
  firstResolved.mockResolvedValue(options.menuOpened ? slider : null);
  return { page, model, slider, selected, rowHover, ancestorHover, fakeDocument };
}

beforeEach(() => {
  requireSelector.mockReset();
  firstResolved.mockReset();
  fetchModels.mockReset();
  fetchModels.mockResolvedValue([{ slug: "gpt-6-pro", title: "6 Pro" }]);
});

describe("6 Pro maximum thinking admission", () => {
  it("moves a lower slider value to the observed maximum and verifies it", async () => {
    const s = setup();
    await expect(ensureProSixMaximum(s.page)).resolves.toEqual({ model: "Latest", power: 4 });
    expect(s.slider.focus).toHaveBeenCalledWith({ timeout: 5_000 });
    expect(s.page.keyboard.press).toHaveBeenCalledWith("End");
    expect(s.page.keyboard.press).toHaveBeenCalledWith("Escape");
  });

  it("uses the live maximum instead of assuming a fixed number", async () => {
    const s = setup({ max: "5" });
    await expect(ensureProSixMaximum(s.page)).resolves.toEqual({ model: "Latest", power: 5 });
  });

  it("refuses submission when maximum power does not stick", async () => {
    const s = setup({ sticks: false });
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow("did not reach its maximum");
    expect(s.page.keyboard.press).toHaveBeenCalledWith("Escape");
  });

  it("refuses an unverified slider range", async () => {
    const s = setup({ max: null });
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow("range could not be verified");
    expect(s.slider.focus).not.toHaveBeenCalled();
  });

  it("upgrades a lower effort level to maximum power and proceeds", async () => {
    const s = setup({ effortLabel: "High" });
    await expect(ensureProSixMaximum(s.page)).resolves.toEqual({ model: "Latest", power: 4 });
  });

  // P-035 2026-09-22. Maik's three ordered screenshots settled what the row
  // carries: the collapsed pill reads "6 Pro", the first click opens the EFFORT
  // panel, and clicking the "6 Pro >" row switches to the MODEL list, where
  // "Latest" carries the check. So the row's own label is the effort level, and
  // the model is read from the picker's checked entry.
  it("reads the model from the picker and reports the model it actually saw", async () => {
    const s = setup({ effortLabel: "Extra High", pickerEntries: ["Latest", "GPT-5.6 Sol", "GPT-5.5"] });
    await expect(ensureProSixMaximum(s.page)).resolves.toEqual({ model: "Latest", power: 4 });
  });

  it("refuses when the picker is on an older model than its newest entry", async () => {
    const s = setup({ pickerEntries: ["Latest", "GPT-5.6 Sol", "GPT-5.5"], pickerCheckedIndex: 2 });
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow(
      /has "GPT-5\.5" selected, where the newest model is "Latest"/,
    );
    expect(s.slider.focus).toHaveBeenCalledOnce();
  });

  // P-035 2026-09-22, from a live review of the first version of this read. That
  // version required only "the checked entry is first", and the review's
  // counterexample is exactly this fixture: an app that promotes an older model
  // above the newest one, with the checkmark, the DOM and every other part of the
  // gate still perfectly valid. Position alone would certify it as newest.
  // This is the failing test that counterexample asked for, and it now passes.
  it("refuses an older model promoted to the top of the picker", async () => {
    const s = setup({
      pickerEntries: ["GPT-5.5 Leaving on October 14", "Latest", "GPT-5.6 Sol"],
      pickerCheckedIndex: 0,
    });
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow(
      /has "GPT-5\.5 Leaving on October 14" selected/,
    );
    expect(s.slider.focus).toHaveBeenCalledOnce();
  });

  it("refuses when the newest entry is not the one the app calls latest", async () => {
    const s = setup({ pickerEntries: ["GPT-5.7 Pro", "Latest"], pickerCheckedIndex: 0 });
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow(/where the newest model is "GPT-5\.7 Pro"/);
  });

  // P-035 2026-10-08. The live picker on every lane now reads
  // [GPT-6, GPT-5.6 Sol, GPT-5.5 Leaving on October 14] with no `Latest` entry,
  // while the account catalogue lists GPT-6 Pro. Maik's ruling (option a):
  // a first, checked entry naming the catalogue's own Pro model is the newest.
  it.each([
    { slug: "gpt-6-pro", title: "GPT-6 Pro" },
    { slug: "gpt-6-pro", title: "6 Pro" },
  ])("accepts the renamed newest entry when it names the catalogue Pro model: %j", async (pro) => {
    fetchModels.mockResolvedValue([pro]);
    const s = setup({
      effortLabel: "Pro",
      pickerEntries: ["GPT-6", "GPT-5.6 Sol", "GPT-5.5Leaving on October 14"],
      pickerCheckedIndex: 0,
    });
    await expect(ensureProSixMaximum(s.page)).resolves.toEqual({ model: "GPT-6", power: 4 });
  });

  // P-035 2026-10-29, Maik D2 a: "Default / Recommended set of models" replaces `Latest`.
  it("accepts the checked Default (recommended set) entry and refuses a named model below it", async () => {
    const entries = ["DefaultRecommended set of models", "GPT-6 Sol", "GPT-6.1 Sol", "GPT-6 Astra"];
    await expect(ensureProSixMaximum(setup({ effortLabel: "Pro", pickerEntries: entries, pickerCheckedIndex: 0 }).page))
      .resolves.toEqual({ model: "DefaultRecommended set of models", power: 4 });
    await expect(ensureProSixMaximum(setup({ effortLabel: "Pro", pickerEntries: entries, pickerCheckedIndex: 1 }).page))
      .rejects.toThrow(/has "GPT-6 Sol" selected/);
  });

  // P-035 2026-12-15: ChatGPT shortened "Default / Recommended set of models" to "Default".
  it("accepts the checked shortened Default entry and refuses a named model below it", async () => {
    const entries = ["Default", "GPT-6.3 Astra", "GPT-6.2 Sol", "GPT-6.1 Terra", "GPT-6 Luna"];
    await expect(ensureProSixMaximum(setup({ effortLabel: "Pro", pickerEntries: entries, pickerCheckedIndex: 0 }).page))
      .resolves.toEqual({ model: "Default", power: 4 });
    await expect(ensureProSixMaximum(setup({ effortLabel: "Pro", pickerEntries: entries, pickerCheckedIndex: 2 }).page))
      .rejects.toThrow(/has "GPT-6.2 Sol" selected/);
  });

  it("refuses the renamed entry when the catalogue Pro model is a different one", async () => {
    fetchModels.mockResolvedValue([{ slug: "gpt-5-5-pro", title: "GPT-5.5 Pro" }]);
    const s = setup({ pickerEntries: ["GPT-6", "GPT-5.6 Sol"], pickerCheckedIndex: 0 });
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow(
      /has "GPT-6" selected, where the newest model is "GPT-6"/,
    );
  });

  it.each([
    { pickerEntries: ["GPT-5.6 Sol", "GPT-6"], pickerCheckedIndex: 1 },
    { pickerEntries: ["GPT-6", "GPT-5.6 Sol"], pickerCheckedIndex: 1 },
    { pickerEntries: ["GPT-6.1", "GPT-6"], pickerCheckedIndex: 0 },
  ])("refuses a catalogue-named entry that is not first, or a newer unlisted one: %j", async (options) => {
    fetchModels.mockResolvedValue([{ slug: "gpt-6-pro", title: "GPT-6 Pro" }]);
    const s = setup(options);
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow(/where the newest model is/);
  });

  // P-035 2026-09-22. The API catalogue lags the composer -- it still lists
  // GPT-5.5 Pro while the picker offers a newer list -- which is exactly why the
  // catalogue stopped being the anchor. It is read for the account's entitlement
  // and logged for drift, never compared against the composer.
  it("proceeds when the catalogue lags the picker, and says so in the log", async () => {
    fetchModels.mockResolvedValue([{ slug: "gpt-5-5-pro", title: "GPT-5.5 Pro" }]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = setup({ effortLabel: "Extra High", pickerEntries: ["Latest", "GPT-5.6 Sol"] });
      await expect(ensureProSixMaximum(s.page)).resolves.toEqual({ model: "Latest", power: 4 });
      expect(error.mock.calls.flat().join(" ")).toContain('catalogue="GPT-5.5 Pro"');
    } finally {
      error.mockRestore();
    }
  });

  it("refuses when the picker names no selected model", async () => {
    const s = setup({ pickerEmpty: true });
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow(/named no selected model/);
  });

  it("refuses whichever model the picker reports once it is not the newest", async () => {
    const s = setup({ pickerEntries: ["Latest", "GPT-5.6 Sol", "GPT-5"], pickerCheckedIndex: 1 });
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow(/has "GPT-5\.6 Sol" selected/);
  });

  // P-035 2026-10-03: a successful catalogue read can omit Pro; Maik's ruling
  // admits Latest only when the existing picker and maximum-effort proof pass.
  it("accepts Latest at maximum effort with no catalogue Pro entry and logs none", async () => {
    fetchModels.mockResolvedValue([{ slug: "gpt-5-6-sol", title: "GPT-5.6 Sol" }]);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = setup({ effortLabel: "6Pro", pickerCheckedIndex: 0 });
      await expect(ensureProSixMaximum(s.page)).resolves.toEqual({ model: "Latest", power: 4 });
      expect(log.mock.calls.flat().join(" ")).toContain('catalogue="none"');
      expect(s.slider.focus).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    { pickerEntries: ["Latest", "GPT-5.6 Sol"], pickerCheckedIndex: 1 },
    { pickerEntries: ["GPT-5.6 Sol", "Latest"], pickerCheckedIndex: 0 },
    { pickerEntries: ["GPT-5.6 Sol", "Latest"], pickerCheckedIndex: 1 },
  ])("refuses a picker without Latest checked at index zero even with no catalogue Pro: %j", async (options) => {
    fetchModels.mockResolvedValue([{ slug: "gpt-5-6-sol", title: "GPT-5.6 Sol" }]);
    const s = setup(options);
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow(/where the newest model is/);
  });

  it("still refuses unverified maximum effort with no catalogue Pro entry", async () => {
    fetchModels.mockResolvedValue([{ slug: "gpt-5-6-sol", title: "GPT-5.6 Sol" }]);
    const s = setup({ sticks: false });
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow(/did not reach its maximum/);
  });

  // A catalogue that cannot be read is not evidence of anything, so the retry
  // runs and the turn still refuses rather than admitting a paid turn on a
  // model nobody could name.
  it("retries a catalogue read that comes back empty, then refuses", async () => {
    fetchModels.mockResolvedValue([]);
    const s = setup();
    // P-035 2026-09-21. The refusal must say the READ returned nothing, not that
    // the account has no Pro model: those are different facts, and the second was
    // being stated for the first.
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow(/the catalogue read returned nothing/);
    expect(fetchModels).toHaveBeenCalledTimes(2);
  });

  // P-035 2026-09-21. The composer pill opens the thinking-effort menu, so
  // tryEnsureModel's model-name search could never match and it warned on every
  // turn. Detecting the effort menu is what lets it stay quiet, and this is the
  // detection: the power slider, counted attached rather than visible because
  // ChatGPT hides it on its ThumbInput span.
  it("identifies the thinking-effort menu by its attached power slider", async () => {
    const page = {
      locator: () => ({ count: async () => 1 }),
    } as unknown as Page;
    await expect(menuIsThinkingEffort(page)).resolves.toBe(true);
  });

  it("does not mistake a menu without a power slider for the effort menu", async () => {
    const page = { locator: () => ({ count: async () => 0 }) } as unknown as Page;
    await expect(menuIsThinkingEffort(page)).resolves.toBe(false);
  });

  it("refuses a missing 6 Pro control before changing any thinking setting", async () => {
    const s = setup();
    requireSelector.mockReset().mockRejectedValue(new Error("6 Pro model missing"));
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow("6 Pro model missing");
    expect(s.slider.focus).not.toHaveBeenCalled();
  });

  // P-035 2026-09-21. The real failure mode is a SelectorBrokenError from the
  // resolver, and it used to propagate verbatim as "ChatGPT UI changed: selector
  // ... no longer resolves" -- asserting a cause the code cannot know (the pill can
  // be absent, present with an off-list label, or on a surface with no Pro tier)
  // and leaving the daemon unable to mark the slot degraded, because
  // server.ts:1343 needs a typed `ev.code`. It must now surface as a proven
  // pre-submit refusal instead.
  it("reports an unresolved 6 Pro control as a typed pre-submit failure, not a UI-change claim", async () => {
    const s = setup();
    requireSelector.mockReset().mockRejectedValue(new SelectorBrokenError("thinking control"));
    await expect(ensureProSixMaximum(s.page)).rejects.toMatchObject({
      code: "model_control_unresolved",
      phase: "model_verification",
      promptSubmitted: false,
    });
    // The lookup precedes the surrounding try/finally, so this path must still
    // prove the menu closed rather than leaving a focus trap behind.
    expect(s.page.evaluate).toHaveBeenCalled();
    expect(s.slider.focus).not.toHaveBeenCalled();
  });

  // The conversion must not swallow anything it does not own.
  it("propagates a non-selector failure from the model-control lookup unchanged", async () => {
    const s = setup();
    requireSelector.mockReset().mockRejectedValue(new Error("browser exploded"));
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow("browser exploded");
    await expect(ensureProSixMaximum(s.page)).rejects.not.toMatchObject({
      code: "model_control_unresolved",
    });
  });

  it("accepts a timed-out activation when the live menu postcondition is already open", async () => {
    const s = setup({ clickTimesOut: true, menuOpened: true });
    await expect(ensureProSixMaximum(s.page)).resolves.toEqual({ model: "Latest", power: 4 });
    expect(s.model.getAttribute).not.toHaveBeenCalled();
  });

  it("emits a typed pre-submit failure when activation times out with no open menu", async () => {
    const s = setup({ clickTimesOut: true, menuOpened: false });
    await expect(ensureProSixMaximum(s.page)).rejects.toMatchObject({
      code: "model_control_activation_timeout",
      phase: "model_verification",
      promptSubmitted: false,
    });
    expect(s.model.getAttribute).toHaveBeenCalledWith("aria-expanded", { timeout: 1_000 });
    expect(s.model.getAttribute).toHaveBeenCalledWith("data-state", { timeout: 1_000 });
  });

  // P-035 2026-09-18. This function opens a menu, so it owes proof the menu
  // closed; the Escape used to be fire-and-forget. It was originally written as
  // the fix for the 2026-09-17T03:36:43Z truncation, and that causal claim was
  // withdrawn the same day (see closeOpenMenus' honesty note): the diagnostic
  // that "showed" the trap is captured after this function runs, and its
  // `inputEvents: 64` on a 64-line prompt rules a mid-insert focus steal out.
  // The postcondition is still owed on its own merits, so the test stays.
  it("proves the thinking menu actually closed instead of assuming Escape worked", async () => {
    const s = setup();
    await ensureProSixMaximum(s.page);
    expect(s.page.keyboard.press).toHaveBeenCalledWith("Escape");
    // The postcondition, not just the keystroke.
    expect(s.page.evaluate).toHaveBeenCalled();
  });

  it("retries Escape and warns, without throwing, when the menu refuses to close", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = setup({ menuStaysOpen: true });
    await expect(ensureProSixMaximum(s.page)).resolves.toEqual({ model: "Latest", power: 4 });
    const escapes = (s.page.keyboard.press as unknown as { mock: { calls: string[][] } }).mock.calls
      .filter((call) => call[0] === "Escape").length;
    expect(escapes).toBeGreaterThan(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("a menu is still open"));
    warn.mockRestore();
  });

  it("never lets menu cleanup replace the real error", async () => {
    // The close runs from a finally. If it throws, it masks the failure the
    // caller was already reporting -- which is exactly what a page without
    // `evaluate` did before this was guarded.
    const s = setup({ max: null });
    (s.page as unknown as { evaluate: unknown }).evaluate = undefined;
    await expect(ensureProSixMaximum(s.page)).rejects.toThrow("range could not be verified");
  });

  it("reports the exact pending await using fixed labels", async () => {
    const s = setup();
    const onPhase = vi.fn();
    let resume!: () => void;
    s.slider.focus.mockImplementationOnce(() => new Promise<void>((resolve) => { resume = resolve; }));
    const pending = ensureProSixMaximum(s.page, onPhase);
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(onPhase).toHaveBeenLastCalledWith("model-slider-focus", undefined, undefined);
    resume();
    await pending;
    expect(onPhase.mock.calls.map(([phase]) => phase)).toEqual([
      "model-control-lookup", "model-control-wait", "model-control-click",
      "model-slider-wait", "model-slider-lookup", "model-slider-maximum",
      "model-slider-minimum", "model-slider-focus", "model-slider-end",
      "model-value-wait", "model-slider-current", "model-selected-lookup",
      "model-selected-text", "model-catalogue-read", "model-cleanup-escape",
      "model-cleanup-menu-count",
    ]);
  });

  it("retains the original failed subphase while menu cleanup is pending", async () => {
    const s = setup();
    const original = new Error("private account/prompt detail");
    s.slider.focus.mockRejectedValueOnce(original);
    let resume!: (value: number) => void;
    vi.mocked(s.page.evaluate).mockImplementationOnce(() => new Promise<number>((resolve) => { resume = resolve; }));
    const onPhase = vi.fn();
    const pending = ensureProSixMaximum(s.page, onPhase);
    const rejected = expect(pending).rejects.toBe(original);
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(onPhase).toHaveBeenLastCalledWith("model-cleanup-menu-count", "model-slider-focus", { code: "unclassified_error" });
    expect(JSON.stringify(onPhase.mock.calls)).not.toContain("private");
    resume(0);
    await rejected;
  });

});

describe("catalogue Pro preference", () => {
  it.each(["6", "gpt-6", "6-pro", "6pro", "gpt-6.1-pro", "gpt-6-1-pro"])(
    "prefers the 6-series Pro entry %s over GPT-5.5 Pro", (slug) => {
      const six = { slug, title: "Pro" };
      const models = [{ slug: "gpt-5-5-pro", title: "GPT-5.5 Pro" }, six];
      expect(findProModel(models)).toBe(six);
      expect(findProSlug(models)).toBe(slug);
    },
  );

  it("recognizes a 6-series Pro title when the slug has no version", () => {
    const six = { slug: "latest", title: "GPT-6.2 Pro" };
    expect(findProModel([{ slug: "gpt-5-5-pro", title: "GPT-5.5 Pro" }, six])).toBe(six);
  });

  it("does not treat GPT-5.6 Sol alone as Pro", () => {
    expect(findProModel([{ slug: "gpt-5-6-sol", title: "GPT-5.6 Sol" }])).toBeNull();
  });

  it("does not mistake GPT-5.6 Pro for 6-series Pro and keeps the 5.5 preference", () => {
    const five = { slug: "gpt-5-5-pro", title: "GPT-5.5 Pro" };
    expect(findProModel([{ slug: "gpt-5-6-pro", title: "GPT-5.6 Pro" }, five])).toBe(five);
  });

  it("keeps the any-Pro-slug fallback when neither preferred series exists", () => {
    const fallback = { slug: "gpt-5-pro", title: "Pro" };
    expect(findProModel([fallback])).toBe(fallback);
  });
});

// P-035 2026-09-27. Live: the intelli account's picker listed `Latest` (checked),
// `GPT-5.6 Sol`, `GPT-5.5 Leaving on October 14` and a greyed `Pro` whose tooltip
// read `Limit reached. Try again after Sep 30, 2026.` The composer still named
// `Latest`, so nothing the newest-model gate reads changed and the turn died later
// as a false "selector no longer resolves". These are the tests for reading the
// limit off the disabled row itself, before anything is typed or sent.
describe("Pro usage limit in the model picker", () => {
  async function rejection(page: Page): Promise<PreSubmitInteractionError> {
    return ensureProSixMaximum(page).then(
      () => {
        throw new Error("ensureProSixMaximum was expected to refuse");
      },
      (error: unknown) => error as PreSubmitInteractionError,
    );
  }

  it("refuses with a typed pre-submit error and the parsed local availability", async () => {
    const s = setup({
      effortLabel: "Extra High",
      pickerEntries: ["Latest", "GPT-5.6 Sol", "GPT-5.5", "Pro"],
      proIndex: 3,
    });
    const error = await rejection(s.page);
    expect(error).toBeInstanceOf(PreSubmitInteractionError);
    expect(error).toMatchObject({
      code: "pro_usage_limit_reached",
      phase: "model_verification",
      promptSubmitted: false,
    });
    // Date only -> local midnight of Sep 30, carried with the local UTC offset.
    expect(error.availableAfter).toMatch(/^2026-09-30T00:00:00[+-]\d{2}:\d{2}$/);
    expect(Date.parse(error.availableAfter!)).toBe(new Date(2026, 8, 30, 0, 0, 0, 0).getTime());
    expect(error.limitText).toBe("Limit reached. Try again after Sep 30, 2026.");
    // Nothing is typed or submitted before the throw.
    expect(s.page.keyboard.type).not.toHaveBeenCalled();
    expect(s.page.keyboard.press).not.toHaveBeenCalledWith("Enter");
  });

  it("parses a long month name and a date-with-time variant as that local time", async () => {
    const s = setup({
      pickerEntries: ["Latest", "Pro"],
      proIndex: 1,
      tooltipText: "Limit reached. Try again after September 30, 2026, 3:45 PM.",
    });
    const error = await rejection(s.page);
    expect(error.code).toBe("pro_usage_limit_reached");
    expect(error.availableAfter).toMatch(/^2026-09-30T15:45:00[+-]\d{2}:\d{2}$/);
    expect(Date.parse(error.availableAfter!)).toBe(new Date(2026, 8, 30, 15, 45, 0, 0).getTime());
  });

  it("still refuses with null availability when the tooltip never appears", async () => {
    const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1, tooltipVisible: false });
    const error = await rejection(s.page);
    expect(error).toMatchObject({
      code: "pro_usage_limit_reached",
      phase: "model_verification",
      promptSubmitted: false,
    });
    // A disabled Pro row alone is sufficient evidence; availability stays unknown.
    expect(error.availableAfter).toBeNull();
    expect(error.limitText).toBeNull();
  });

  it("leaves the existing path untouched when the Pro row is present but enabled", async () => {
    // proIndex undefined -> the probe reports the row is not disabled.
    const s = setup({ pickerEntries: ["Latest", "GPT-5.6 Sol", "GPT-5.5", "Pro"] });
    await expect(ensureProSixMaximum(s.page)).resolves.toEqual({ model: "Latest", power: 4 });
  });

  it("leaves the existing path untouched when the Pro row is absent", async () => {
    const s = setup();
    await expect(ensureProSixMaximum(s.page)).resolves.toEqual({ model: "Latest", power: 4 });
  });

  it("reports the limit ahead of the newest-model check it runs before", async () => {
    // The picker is on an older model AND Pro is limited. The limit is the real
    // cause, and it is read with the items already enumerated but before the
    // newest-model refusal, so that refusal can never mask it.
    const s = setup({
      pickerEntries: ["Latest", "GPT-5.5", "Pro"],
      pickerCheckedIndex: 1,
      proIndex: 2,
    });
    const error = await rejection(s.page);
    expect(error.code).toBe("pro_usage_limit_reached");
  });

  // --- Passive sources (no pointer at all), P-035 2026-09-27 ----------------
  it("reads the sentence from the disabled row's title without any hover", async () => {
    const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1, passiveTitle: LIVE_LIMIT_TEXT });
    const error = await rejection(s.page);
    expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
    expect(error.availableAfter).toMatch(/^2026-09-30T00:00:00[+-]\d{2}:\d{2}$/);
    // Nothing needed a pointer, so neither hover ran.
    expect(s.rowHover).not.toHaveBeenCalled();
    expect(s.ancestorHover).not.toHaveBeenCalled();
  });

  it("reads the sentence from a relevant aria-label on the row", async () => {
    const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1, passiveAria: LIVE_LIMIT_TEXT });
    const error = await rejection(s.page);
    expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
    expect(s.rowHover).not.toHaveBeenCalled();
  });

  it("ignores a passive title/aria-label that is only the row's own name", async () => {
    // A bare "Pro" title or label is the row's NAME, not limit text. Only wording
    // that says "Limit reached"/"Try again after" counts, so a benign attribute
    // can never mask the real tooltip and the hover path still runs.
    const s = setup({
      pickerEntries: ["Latest", "Pro"],
      proIndex: 1,
      passiveTitle: "Pro",
      passiveAria: "Pro",
    });
    const error = await rejection(s.page);
    expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
    expect(s.rowHover).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
  });

  it("reads the sentence from the element the row's aria-describedby points at", async () => {
    const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1, describedByText: LIVE_LIMIT_TEXT });
    const error = await rejection(s.page);
    expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
    expect(error.availableAfter).toMatch(/^2026-09-30T00:00:00[+-]\d{2}:\d{2}$/);
    expect(s.rowHover).not.toHaveBeenCalled();
  });

  it("reads a title from an ancestor inside the menu boundary", async () => {
    const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1, ancestorTitle: LIVE_LIMIT_TEXT });
    const error = await rejection(s.page);
    expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
    expect(s.rowHover).not.toHaveBeenCalled();
  });

  // P-035 2026-09-27. The sentence can sit on a chip INSIDE the disabled row, on
  // an element the pointer path never reaches. The read walks the row's
  // descendants last and is not gated on visibility: a hidden tooltip still names
  // the date.
  it.each([false, true])("reads the sentence from a row descendant (hidden=%s) with no pointer", async (hidden) => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = setup({
        pickerEntries: ["Latest", "Pro"],
        proIndex: 1,
        passiveDescendantText: LIVE_LIMIT_TEXT,
        passiveDescendantHidden: hidden,
      });
      const error = await rejection(s.page);
      expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
      expect(error.availableAfter).toMatch(/^2026-09-30T00:00:00[+-]\d{2}:\d{2}$/);
      expect(s.rowHover).not.toHaveBeenCalled();
      expect(s.ancestorHover).not.toHaveBeenCalled();
      const probe = spy.mock.calls.map((call) => String(call[0]))
        .filter((line) => line.includes("pro usage limit probe"));
      expect(probe).toHaveLength(1);
      expect(probe[0]).toContain("source=passive-descendant");
      expect(probe[0]).not.toContain("Limit reached");
    } finally {
      spy.mockRestore();
    }
  });

  // --- Forced-hover sources -------------------------------------------------
  it("finds a tooltip that only appears after the forced row hover", async () => {
    const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1 });
    // The tooltip element does not exist yet; the hover itself creates it.
    expect(s.fakeDocument.querySelectorAll('[role="tooltip"]')).toHaveLength(0);
    const error = await rejection(s.page);
    expect(s.rowHover).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
    expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
    expect(error.availableAfter).toMatch(/^2026-09-30T00:00:00[+-]\d{2}:\d{2}$/);
    expect(s.fakeDocument.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
  });

  it("falls back to the nearest non-menu ancestor when the row hover yields nothing", async () => {
    const s = setup({
      pickerEntries: ["Latest", "Pro"],
      proIndex: 1,
      tooltipAfterAncestorHoverOnly: true,
    });
    const error = await rejection(s.page);
    expect(s.rowHover).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
    expect(s.ancestorHover).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
    expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
    expect(error.availableAfter).toMatch(/^2026-09-30T00:00:00[+-]\d{2}:\d{2}$/);
  });

  it("survives a refused row hover and still reads the ancestor's tooltip", async () => {
    const s = setup({
      pickerEntries: ["Latest", "Pro"],
      proIndex: 1,
      rowHoverRejects: true,
      tooltipAfterAncestorHoverOnly: true,
    });
    const error = await rejection(s.page);
    expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
  });

  it("finds a popper wrapper that is not role=tooltip", async () => {
    const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1, tooltipTier: "popper" });
    const error = await rejection(s.page);
    expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
    expect(error.availableAfter).toMatch(/^2026-09-30T00:00:00[+-]\d{2}:\d{2}$/);
  });

  it("finds a [data-side] wrapper that is not role=tooltip", async () => {
    const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1, tooltipTier: "side" });
    const error = await rejection(s.page);
    expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
  });

  it("prefers the smallest matching element when no known wrapper carries the sentence", async () => {
    const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1, fallbackTooltip: true });
    const error = await rejection(s.page);
    // The outer div matches too, but the inner span's shorter text wins, so the
    // recorded sentence is the sentence and not the whole subtree.
    expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
  });

  it("ignores a tooltip that is present but not visible", async () => {
    const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1, tooltipHidden: true });
    const error = await rejection(s.page);
    expect(error.limitText).toBeNull();
    expect(error.availableAfter).toBeNull();
  });

  // P-035 2026-09-27. Both forced hovers resolved on the live intelli lane and
  // the sentence still never appeared. A forced `hover()` lands the pointer in one
  // jump; the stepped Playwright-mouse move is the shape a real pointer makes.
  it("finds the sentence only after the stepped Playwright-mouse move", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1, steppedHoverOnly: true });
      const error = await rejection(s.page);
      expect(error.limitText).toBe(LIVE_LIMIT_TEXT);
      expect(error.availableAfter).toMatch(/^2026-09-30T00:00:00[+-]\d{2}:\d{2}$/);
      expect(s.rowHover).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
      expect(s.ancestorHover).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
      const moves = vi.mocked(s.page.mouse.move).mock.calls;
      expect(moves.some((call) => (call[2] as { steps?: number } | undefined)?.steps === 8)).toBe(true);
      const probe = spy.mock.calls.map((call) => String(call[0]))
        .filter((line) => line.includes("pro usage limit probe"));
      expect(probe).toHaveLength(1);
      expect(probe[0]).toContain("source=hover-stepped");
      expect(probe[0]).toContain("steppedMove=resolved");
    } finally {
      spy.mockRestore();
    }
  });

  it("emits one content-free evidence line when no source answers", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1, tooltipHidden: true });
      const error = await rejection(s.page);
      expect(error.limitText).toBeNull();
      const lines = spy.mock.calls.map((call) => String(call[0]));
      const probe = lines.filter((line) => line.includes("pro usage limit probe"));
      expect(probe).toHaveLength(1);
      expect(probe[0]).toContain("source=none");
      const evidence = lines.filter((line) => line.includes("pro usage limit evidence"));
      expect(evidence).toHaveLength(1);
      // Page SHAPE only: the two hidden tooltips are counted, and their text
      // never reaches the line. Attribute names are kept; only the four state
      // attributes carry values.
      expect(evidence[0]).toContain('"matchingCount":2');
      expect(evidence[0]).toContain('"rowDescendants":0');
      expect(evidence[0]).toContain('"aria-disabled":"true"');
      expect(evidence[0]).toContain('[role=\\"tooltip\\"]');
      expect(evidence[0]).toContain('"hasFocus":true');
      for (const fragment of [LIVE_LIMIT_TEXT, "Limit reached", "Try again after", "Latest"]) {
        expect(evidence[0]).not.toContain(fragment);
      }
    } finally {
      spy.mockRestore();
    }
  });

  // --- Diagnostics ----------------------------------------------------------
  it("logs one content-free line naming the source and each hover outcome", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = setup({
        pickerEntries: ["Latest", "Pro"],
        proIndex: 1,
        tooltipAfterAncestorHoverOnly: true,
      });
      await rejection(s.page);
      const probe = spy.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("pro usage limit probe"));
      expect(probe).toHaveLength(1);
      expect(probe[0]).toContain("source=hover-ancestor");
      expect(probe[0]).toContain("rowHover=resolved");
      expect(probe[0]).toContain("ancestorHover=resolved");
      // The line carries no page text.
      expect(probe[0]).not.toContain("Limit reached");
      expect(probe[0]).not.toContain("Try again after");
    } finally {
      spy.mockRestore();
    }
  });

  it("logs the passive source and skipped hovers when no pointer was needed", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = setup({ pickerEntries: ["Latest", "Pro"], proIndex: 1, passiveTitle: LIVE_LIMIT_TEXT });
      await rejection(s.page);
      const probe = spy.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("pro usage limit probe"));
      expect(probe).toHaveLength(1);
      expect(probe[0]).toContain("source=passive-title");
      expect(probe[0]).toContain("rowHover=skipped");
      expect(probe[0]).toContain("ancestorHover=skipped");
    } finally {
      spy.mockRestore();
    }
  });

  // P-035 G3 r45 (2026-09-28). The account usage panel states the real reset, and
  // the picker tooltip can name none at all. The panel is the fallback source for
  // the refusal's `availableAfter`, and the notice's own date still wins when it
  // has one.
  const PANEL_TEXT =
    "6% usage remaining · Resets every week · Next reset is on Oct 4 at 12:58 AM";
  const PANEL_RESET_MS = new Date(2026, 9, 4, 0, 58, 0, 0).getTime();

  it("fills the pre-submit reset instant from the usage panel when the notice names none", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    // The panel names "Oct 4" without a year; pin the clock before it so the
    // year resolves to 2026 on any run date.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(PANEL_RESET_MS - 24 * 3600 * 1000);
    try {
      const s = setup({
        pickerEntries: ["Latest", "Pro"],
        proIndex: 1,
        tooltipVisible: false,
        usagePanelText: PANEL_TEXT,
        // The live shape: the percent line and the reset line are SIBLINGS under
        // the panel container, which is why r42 read no reset at all.
        usagePanelSplit: true,
      });
      const error = await rejection(s.page);

      expect(error.code).toBe("pro_usage_limit_reached");
      expect(error.limitText).toBeNull();
      expect(error.availableAfter).toMatch(/^2026-10-04T00:58:00[+-]\d{2}:\d{2}$/);
      expect(Date.parse(error.availableAfter!)).toBe(PANEL_RESET_MS);
      // One content-free line records the fallback; no panel text travels.
      const used = spy.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("reset from usage panel"));
      expect(used).toHaveLength(1);
      expect(used[0]).toContain("percent=6");
      expect(used[0]).not.toContain("usage remaining");
      expect(used[0]).not.toContain("Oct 4");
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps the notice's own date and reads no usage panel", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = setup({
        pickerEntries: ["Latest", "Pro"],
        proIndex: 1,
        usagePanelText: PANEL_TEXT,
      });
      const error = await rejection(s.page);

      // The tooltip's own Sep 30 wins over the panel's Oct 4.
      expect(Date.parse(error.availableAfter!)).toBe(new Date(2026, 8, 30, 0, 0, 0, 0).getTime());
      const used = spy.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("reset from usage panel"));
      expect(used).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });
});
