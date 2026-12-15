import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "patchright";
import { runInNewContext } from "node:vm";
import { PREFLIGHT_CHROME, SELECTORS, joinSelectors } from "../src/browser/selectors.js";

// P-035 2026-12-15 round 3: menu evidence goes to the daemon's failures/ dir.
const captureFailureShot = vi.fn(async () => "/logs/failures/1-pid1.png");
vi.mock("../src/browser/failure-shot.js", () => ({
  captureFailureShot: (...args: unknown[]) => captureFailureShot(...(args as [])),
}));

const firstResolved = vi.fn();
const requireSelector = vi.fn();
const fetchModels = vi.fn();

vi.mock("../src/browser/chatgpt.js", () => ({
  firstResolved: (...args: unknown[]) => firstResolved(...args),
  requireSelector: (...args: unknown[]) => requireSelector(...args),
}));

// P-035 2026-09-21. Deep Research selection reaches the 6 Pro power gate, whose
// expected composer label now comes from the account's catalogue. Only the
// fetch is stubbed; the matching helpers stay real.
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

const { setDeepResearch, OPEN_PICKER_SELECTOR } = await import("../src/browser/conversation.js");
const { deepResearchQuota, resetDeepResearchQuota } = await import("../src/browser/deep-research-quota.js");

function scenario(options: {
  exposed?: boolean;
  clickSticks?: boolean;
  effortExposed?: boolean;
  initiallySelected?: boolean;
  chipExposed?: boolean;
  effortLabel?: "High" | "6Pro";
  normalClickThrows?: boolean;
  flatListOnly?: boolean;
  pickerLabels?: string[];
  /**
   * G3-B (sixth run): the composer holds the Deep Research app mention, and
   * this many caret-placed Backspaces remove it (`Infinity`: never).
   */
  mentionRemovedAfter?: number;
  /** G4-C: the hover tooltip's text; absent or null: no tooltip appears. */
  tooltip?: string | null;
  /**
   * P-035 2026-12-15: the row appears only once "deep research" is searched in
   * the '+' menu (live 01:12Z: the menu opens on a short suggestion list).
   */
  searchOnly?: boolean;
  /** The menu renders a fillable search box; otherwise keys go to the focused element. */
  searchBox?: boolean;
  /** Where focus sits when the menu-root route would type. */
  focus?: "menu" | "composer" | "none" | "other";
  /** Round 3 (B): the row comes into view after this many scroll steps. */
  scrollToRow?: number;
  /** Round 3 (C): the composer trigger that makes the Deep research option appear. */
  mention?: "$deep" | "@deep";
  /** Round 3 (C): the option is found only by its app data-id, not its label. */
  mentionById?: boolean;
  /** Round 4: the exact "Deep research" mention row is really a file row. */
  mentionIsFile?: boolean;
  /** Round 4: a Chat/Work segmented control is visible. */
  chatWork?: boolean;
  /** Round 4: Chat is already the selected surface. */
  chatInitiallySelected?: boolean;
  /** Round 4: the Deep research row appears once Chat is selected. */
  chatRevealsRow?: boolean;
  /** Round 4: clicking Chat navigates away from the project page. */
  chatLeavesProject?: boolean;
  /** Round 4: entries of the menus the mapping opens. */
  menuEntries?: string[];
  /** User text already in the composer (outside chips). */
  composerText?: string;
  /** The typed query survives every Backspace (cleanup must fail closed). */
  stuckQuery?: boolean;
} = {}) {
  let mentionPresent = options.mentionRemovedAfter !== undefined;
  let caretPlaced = false;
  let backspaces = 0;
  let popoverOpen = false;
  let selected = options.initiallySelected ?? false;
  const exposed = options.exposed ?? true;
  const clickSticks = options.clickSticks ?? true;
  const effortExposed = options.effortExposed ?? true;
  let searched = "";
  let composerTyped = "";
  let rangeSelected = false;
  let scrolled = 0;
  let chatSelected = options.chatInitiallySelected ?? false;
  let url = "https://chatgpt.com/g/g-p-test/project";
  const rowVisible = () => exposed && (!options.searchOnly || /deep research/i.test(searched)
    || (options.scrollToRow !== undefined && scrolled >= options.scrollToRow)
    || (options.chatRevealsRow === true && chatSelected));
  const chatButton = {
    isVisible: vi.fn(async () => true),
    evaluate: vi.fn(async () => ({ selected: chatSelected })),
    click: vi.fn(async () => {
      chatSelected = true;
      if (options.chatLeavesProject) url = "https://chatgpt.com/";
    }),
  };
  const modelTrigger = { click: vi.fn(async () => {}) };
  const headerTrigger = { click: vi.fn(async () => {}) };
  const mentionShown = () => options.mention !== undefined && composerTyped === options.mention;
  const composerFake = { evaluate: vi.fn(async () => true) };
  // Round 3 (C): the mention option; choosing it turns the mode on and
  // replaces the trigger text with the mention, as ChatGPT does.
  const mentionOption = {
    getAttribute: vi.fn(async () => null),
    hover: vi.fn(async () => {}),
    isVisible: vi.fn(async () => mentionShown()),
    evaluate: vi.fn(async () => "Deep research 10 left" as unknown as boolean),
    click: vi.fn(async () => { selected = true; composerTyped = ""; }),
  };
  const searchBox = {
    getAttribute: vi.fn(async (name: string) => (name === "placeholder" ? "Search" : null)),
    fill: vi.fn(async (value: string) => { searched = value; }),
  };

  const plus = {
    getAttribute: vi.fn(async (name: string) =>
      name === "aria-expanded" && popoverOpen ? "true" : null),
    click: vi.fn(async () => { popoverOpen = true; }),
  };
  const toggle = {
    getAttribute: vi.fn(async (name: string) =>
      name === "aria-checked" && selected ? "true" : null),
    hover: vi.fn(async () => {}),
    click: vi.fn(async () => {
      if (options.normalClickThrows) throw new Error("intercepted");
      // G3-B: the row toggles, so clicking it again turns the mode off.
      if (clickSticks) selected = !selected;
      popoverOpen = false;
    }),
    evaluate: vi.fn(async (callback: (element: HTMLElement) => boolean, arg?: unknown) => {
      // G4-C: the tooltip poll is told by its argument.
      if (arg && typeof arg === "object" && "tooltipSelectors" in arg) {
        return (options.tooltip ?? null) as unknown as boolean;
      }
      const element = {
        closest: () => null,
        click: () => { if (clickSticks) selected = !selected; popoverOpen = false; },
      } as unknown as HTMLElement;
      return callback(element);
    }),
  };
  const effort = {
    textContent: vi.fn(async () => options.effortLabel ?? "6Pro"),
    getAttribute: vi.fn(async () => null),
    // P-035 2026-09-22. The row labelled "Select model" is clicked once to open
    // the model list when the effort panel is showing.
    click: vi.fn(async () => {}),
  };
  const page = {
    keyboard: {
      // "End" now drives the thinking-power slider (it is focused first);
      // Escape is what closes the popover.
      press: vi.fn(async (key: string) => {
        if (key === "End") power = "4";
        else if (key === "Backspace") {
          // Round 2: Backspace over the selected typed-query text node.
          if (rangeSelected && !options.stuckQuery) composerTyped = "";
          rangeSelected = false;
          if (caretPlaced) backspaces += 1;
          caretPlaced = false;
          if (backspaces >= (options.mentionRemovedAfter ?? Infinity)) mentionPresent = false;
        } else popoverOpen = false;
      }),
      // P-035 2026-12-15: keys reach the menu only when focus is in it.
      type: vi.fn(async (text: string) => {
        if ((options.focus ?? "menu") === "menu") searched += text;
        else composerTyped += text;
      }),
    },
    url: () => url,
    // With fake Date (round 3 mention misses), a wait moves the clock.
    waitForTimeout: vi.fn(async (ms: number) => { if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + ms); }),
    locator: vi.fn((selector: string) => {
      // Round 3 (B): the scroll step over open pickers.
      if (selector === OPEN_PICKER_SELECTOR) {
        return {
          evaluateAll: vi.fn(async () => {
            if (options.scrollToRow === undefined || !popoverOpen || scrolled >= 10) return null;
            scrolled += 1;
            return `div top=${scrolled * 288} height=432/360`;
          }),
        };
      }
      // Round 3 (C): `waitForComposerTool` looks rows up by label, then marks them.
      if (selector.startsWith('[role="menuitemradio"], [role="menuitem"]') || selector === "span") {
        return {
          filter: vi.fn(() => ({
            evaluateAll: vi.fn(async () => (mentionShown() && !options.mentionById ? [0, 1] : [-1, 0])),
          })),
        };
      }
      if (selector.startsWith("[data-cgpro-pick=")) return mentionOption;
      // Round 4: the Chat/Work control lookup.
      if (selector === 'button, [role="tab"], [role="radio"]') {
        return { filter: vi.fn(() => ({ count: vi.fn(async () => (options.chatWork ? 1 : 0)), nth: vi.fn(() => chatButton) })) };
      }
      // Round 4: the open menu entries the mapping reads.
      if (selector.startsWith(':is([role="menu"]')) {
        return { allInnerTexts: vi.fn(async () => options.menuEntries ?? []) };
      }
      // Round 4: strict mention rows (exact "Deep research", non-file).
      if (selector.includes(':is([role="option"]')) {
        const row = {
          ...mentionOption,
          evaluate: vi.fn(async (_fn: unknown, arg: unknown) =>
            (typeof arg === "string" && arg.includes("attachment")
              ? !options.mentionIsFile
              : "Deep research 10 left") as unknown as boolean),
        };
        return {
          filter: vi.fn(() => ({
            count: vi.fn(async () => (mentionShown() && !options.mentionById ? 1 : 0)),
            nth: vi.fn(() => row),
          })),
        };
      }
      if (selector.includes("connector_openai_deep_research")) {
        return { first: () => ({ ...mentionOption, isVisible: vi.fn(async () => mentionShown() && options.mentionById === true) }) };
      }
      // P-035 2026-12-15: the '+' menu search box lookup (`pluginSearchBox`).
      if (selector.startsWith('input:not([type="file"])')) {
        const count = options.searchBox && popoverOpen ? 1 : 0;
        return { count: vi.fn(async () => count), nth: vi.fn(() => searchBox) };
      }
      if (selector !== joinSelectors(SELECTORS.connectorDiagnosticLabels)) {
        throw new Error(`Unexpected diagnostic selector: ${selector}`);
      }
      return { allInnerTexts: vi.fn(async () => options.pickerLabels ?? []) };
    }),
    screenshot: vi.fn(async () => {}),
    // The picker's own checked entry is where the model is read from since
    // 2026-09-22; a selector-string argument is the pointer-blocker count.
    evaluate: vi.fn(async (_fn: unknown, arg: unknown) => {
      if (typeof arg === "string") return 0;
      const keys = arg && typeof arg === "object" ? Object.keys(arg) : [];
      // G3-B (sixth run): the mention check, which may also place the caret.
      if (keys.includes("mentionSelector")) {
        if (mentionPresent && (arg as { placeCaret: boolean }).placeCaret) caretPlaced = true;
        return mentionPresent;
      }
      // P-035 2026-12-15: where focus sits before the menu-root search types.
      // Round 2: the structural menu-shape line (content-light).
      if (keys.includes("fieldSelector")) return { active: { tag: "div" }, pickers: [], searchText: [] };

      if (keys.includes("pickerSelector")) return options.focus ?? "menu";
      // Round 2: the composer's typed text outside chips; `select` marks the node.
      if (keys.includes("atomSelector")) {
        const text = `${options.composerText ?? ""} ${composerTyped}`.replace(/\s+/g, " ").trim();
        if ((arg as { select: boolean }).select && text !== "") rangeSelected = true;
        return text;
      }
      if (keys.includes("selectedSelector")) return "row=\"6Pro\" menus=1 menuItems=[] sliders=[4/4]";
      return { entries: options.pickerEntries ?? ["Latest", "GPT-5.6 Sol"], checkedIndex: 0 };
    }),
  } as unknown as Page;
  let power = "2";
  requireSelector.mockImplementation(async (_page: Page, selectors: string[], name: string) => {
    if (name === "native Deep Research") {
      const rowFound = !options.flatListOnly || selectors.some((selector) =>
        selector === 'button[data-list-navigation-item]:has-text("Deep research")');
      if (popoverOpen && rowVisible() && rowFound) return toggle;
      throw new Error("native mode unavailable");
    }
    if (name === "selected native Deep Research") {
      if (selected && options.chipExposed !== false) return toggle;
      throw new Error("native mode not selected");
    }
    if (!effortExposed) throw new Error("thinking control unavailable");
    if (name === "thinking control") return { click: vi.fn(async () => {}) };
    if (name === "selected thinking model") return effort;
    if (name === "thinking power") return {
      getAttribute: async (attr: string) => attr === "aria-valuemin" ? "0" : attr === "aria-valuemax" ? "4" : power,
      // Focused, then driven by the keyboard: ChatGPT's role="slider" span is
      // hidden, so `press()` would wait on an actionability check it can never
      // pass (P-035 2026-09-16).
      focus: async () => {},
    };
    throw new Error(`Unexpected selector: ${name}`);
  });

  firstResolved.mockImplementation(async (_page: Page, selectors?: string[]) => {
    if (selectors === SELECTORS.composer) return composerFake;
    if (selectors === SELECTORS.thinkingPowerButton) return modelTrigger;
    if (selectors?.some((selector) => selector.startsWith("header button"))) return headerTrigger;
    if (selectors?.some((selector) => selector.includes("composer-plus-btn"))) return plus;
    if (selectors?.some((selector) => selector.includes("form") && selector.includes("Deep research"))) {
      return selected && options.chipExposed !== false && !popoverOpen ? toggle : null;
    }
    if (!selectors || selectors.some((selector) => selector.includes("Deep research"))) {
      return popoverOpen && rowVisible() ? toggle : null;
    }
    return null;
  });

  return {
    page, plus, toggle, effort, searchBox,
    mentionPresent: () => mentionPresent,
    searched: () => searched,
    composerTyped: () => composerTyped,
    rangeSelected: () => rangeSelected,
    scrolled: () => scrolled,
    mentionOption,
    chatButton,
    modelTrigger,
    headerTrigger,
    url: () => url,
  };
}

beforeEach(() => {
  firstResolved.mockReset();
  requireSelector.mockReset();
  fetchModels.mockReset();
  fetchModels.mockResolvedValue([{ slug: "gpt-6-pro", title: "6 Pro" }]);
});

describe("native Deep Research selection", () => {
  it("finds and selects a flat-list button row and verifies its composer chip", async () => {
    const test = scenario({ flatListOnly: true });

    await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

    expect(test.toggle.click).toHaveBeenCalledTimes(1);
    expect(requireSelector).toHaveBeenCalledWith(
      test.page, SELECTORS.deepResearchSelected, "selected native Deep Research", 8_000,
    );
  });

  it("includes bounded visible labels in the not-exposed error with debug unset", async () => {
    vi.stubEnv("CGPRO_DEBUG", undefined);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const test = scenario({
        exposed: false,
        pickerLabels: ["  Web\n search  ", " ", "x".repeat(140), ...Array(35).fill("Apps")],
      });
      const labels = ["Web search", "x".repeat(120), ...Array(28).fill("Apps")];

      await expect(setDeepResearch(test.page, true)).rejects.toThrow(
        `not exposed in the composer tool picker; visible entries=${JSON.stringify(labels)}`,
      );
      // One diagnostic read; the other lookup is the '+' menu search box.
      expect((test.page.locator as ReturnType<typeof vi.fn>).mock.calls
        .filter(([selector]) => selector === joinSelectors(SELECTORS.connectorDiagnosticLabels))).toHaveLength(1);
      expect(test.page.screenshot).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join(" ")).not.toContain("deep-research-nodes");
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("verifies selection from the composer chip after clicking the picker row", async () => {
    const test = scenario();

    await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

    expect(test.toggle.click).toHaveBeenCalledTimes(1);
    expect(test.plus.click).toHaveBeenCalledTimes(1);
    expect(test.page.keyboard.press).toHaveBeenCalledWith("Escape");
  });

  it("G4-A: reads the row's remaining counter before the row is clicked", async () => {
    resetDeepResearchQuota();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const test = scenario();
      let clickedBeforeRead = false;
      test.toggle.evaluate.mockImplementationOnce(async () => {
        clickedBeforeRead = test.toggle.click.mock.calls.length > 0;
        return "Deep research\n 5 left" as unknown as boolean;
      });

      await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

      expect(clickedBeforeRead).toBe(false);
      expect(deepResearchQuota()).toMatchObject({ remaining: 5, label: "Deep research 5 left" });
      expect(log.mock.calls.flat()).toContain(
        '[cgpro:deep-research] tools row: remaining=5 label="Deep research 5 left"',
      );
    } finally {
      log.mockRestore();
      resetDeepResearchQuota();
    }
  });

  // P-035 2026-10-03 G4-C. Live: the row's text carries no count; the count
  // is a hover tooltip beside the row (`25 left`).
  describe("G4-C: the row's hover tooltip", () => {
    const tooltipPolls = (toggle: { evaluate: { mock: { calls: unknown[][] } } }) =>
      toggle.evaluate.mock.calls.filter(([, arg]) =>
        !!arg && typeof arg === "object" && "tooltipSelectors" in (arg as object));

    function capture() {
      const lines: string[] = [];
      const log = vi.spyOn(console, "error").mockImplementation((line: unknown) => { lines.push(String(line)); });
      return { lines, log };
    }

    it("records the tooltip's count when the row names none, and logs the tooltip line", async () => {
      resetDeepResearchQuota();
      const { lines, log } = capture();
      try {
        const test = scenario({ tooltip: "25 left" });
        test.toggle.evaluate.mockImplementationOnce(async () =>
          "Deep research\nGet a detailed report" as unknown as boolean);

        await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

        expect(test.toggle.hover).toHaveBeenCalledTimes(1);
        expect(deepResearchQuota()).toMatchObject({ remaining: 25, label: "25 left" });
        expect(lines).toContain('[cgpro:deep-research] tools row: remaining=none label="Deep research Get a detailed report"');
        expect(lines).toContain('[cgpro:deep-research] tooltip: remaining=25 label="25 left"');
        expect(tooltipPolls(test.toggle)[0][1]).toMatchObject({
          tooltipSelectors: [...PREFLIGHT_CHROME.deepResearchTooltip],
        });
      } finally {
        log.mockRestore();
        resetDeepResearchQuota();
      }
    });

    it("does not hover when the row already names a count", async () => {
      resetDeepResearchQuota();
      const { lines, log } = capture();
      try {
        const test = scenario({ tooltip: "25 left" });
        test.toggle.evaluate.mockImplementationOnce(async () => "Deep research 5 left" as unknown as boolean);

        await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

        expect(test.toggle.hover).not.toHaveBeenCalled();
        expect(tooltipPolls(test.toggle)).toHaveLength(0);
        expect(deepResearchQuota().remaining).toBe(5);
        expect(lines.some(line => line.includes("tooltip:"))).toBe(false);
      } finally {
        log.mockRestore();
        resetDeepResearchQuota();
      }
    });

    it("keeps remaining null, does not throw and logs tooltip: none when no tooltip appears", async () => {
      resetDeepResearchQuota();
      const { lines, log } = capture();
      try {
        const test = scenario({ tooltip: null });
        test.toggle.evaluate.mockImplementationOnce(async () => "Deep research" as unknown as boolean);

        await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

        expect(test.toggle.hover).toHaveBeenCalledTimes(1);
        // Bounded: 1500 ms in 150 ms polls.
        expect(tooltipPolls(test.toggle).length).toBeGreaterThan(0);
        expect(tooltipPolls(test.toggle).length).toBeLessThanOrEqual(10);
        expect(deepResearchQuota()).toMatchObject({ remaining: null, label: "Deep research" });
        expect(lines).toContain("[cgpro:deep-research] tooltip: none");
      } finally {
        log.mockRestore();
        resetDeepResearchQuota();
      }
    });

    it("logs tooltip: none and still selects when the hover itself fails", async () => {
      resetDeepResearchQuota();
      const { lines, log } = capture();
      try {
        const test = scenario({ tooltip: "25 left" });
        test.toggle.hover.mockRejectedValueOnce(new Error("hover timeout"));
        test.toggle.evaluate.mockImplementationOnce(async () => "Deep research" as unknown as boolean);

        await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

        expect(tooltipPolls(test.toggle)).toHaveLength(0);
        expect(deepResearchQuota().remaining).toBeNull();
        expect(lines).toContain("[cgpro:deep-research] tooltip: none");
        expect(test.toggle.click).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
        resetDeepResearchQuota();
      }
    });

    it("records exhaustion from a tooltip carrying the lighter-version sentence", async () => {
      resetDeepResearchQuota();
      const { lines, log } = capture();
      try {
        const test = scenario({
          tooltip: "Your remaining queries are powered by a lighter version of deep research.",
        });
        test.toggle.evaluate.mockImplementationOnce(async () => "Deep research" as unknown as boolean);

        await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

        expect(deepResearchQuota().exhaustedUntil).not.toBeNull();
        expect(deepResearchQuota().remaining).toBeNull();
        expect(lines).toContain("[cgpro:deep-research] light-version notice: resets_at=none");
      } finally {
        log.mockRestore();
        resetDeepResearchQuota();
      }
    });

    it("still clicks the toggle exactly once, after the hover", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const test = scenario({ tooltip: "25 left" });
        test.toggle.evaluate.mockImplementationOnce(async () => "Deep research" as unknown as boolean);

        await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

        expect(test.toggle.click).toHaveBeenCalledTimes(1);
        expect(test.toggle.hover.mock.invocationCallOrder[0])
          .toBeLessThan(test.toggle.click.mock.invocationCallOrder[0]);
      } finally {
        log.mockRestore();
        resetDeepResearchQuota();
      }
    });

    it("reads the first visible tooltip that is neither the row's popover nor inside the row", async () => {
      const test = scenario({ tooltip: "25 left" });
      test.toggle.evaluate.mockImplementationOnce(async () => "Deep research" as unknown as boolean);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await setDeepResearch(test.page, true);
      } finally {
        log.mockRestore();
        resetDeepResearchQuota();
      }
      const [fn, arg] = tooltipPolls(test.toggle)[0] as [Function, Record<string, unknown>];
      const node = (text: string, extra: Record<string, unknown> = {}) => ({
        innerText: text, getClientRects: () => [{}], contains: () => false, ...extra,
      });
      const row = { getAttribute: (name: string) => name === "aria-describedby" ? "tip-1" : null, contains: () => false };
      const element = { closest: () => row, getAttribute: () => null };
      const popover = node("Deep research Get a detailed report", { contains: (other: unknown) => other === row });
      const hidden = node("hidden", { getClientRects: () => [] });
      const described = node("25 left");
      const byId: Record<string, unknown> = { "tip-1": described };
      const run = (ids: Record<string, unknown>, all: unknown[]) => runInNewContext(`(${fn.toString()})(element, arg)`, {
        element, arg,
        document: { getElementById: (id: string) => ids[id] ?? null, querySelectorAll: () => all },
        window: { getComputedStyle: () => ({ visibility: "visible", display: "block" }) },
      });

      expect(run(byId, [popover])).toBe("25 left");
      expect(run({}, [popover, hidden, node("12 left")])).toBe("12 left");
      expect(run({}, [popover, hidden])).toBeNull();
    });
  });

  it("G4-A: an already-selected chip takes no reading and keeps the previous one", async () => {
    resetDeepResearchQuota();
    const test = scenario({ initiallySelected: true, effortLabel: "6Pro" });

    await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

    expect(test.toggle.evaluate).not.toHaveBeenCalled();
    expect(deepResearchQuota().observedAt).toBeNull();
  });

  it("recognizes an already-selected native mode without reopening the picker", async () => {
    const test = scenario({ initiallySelected: true, effortLabel: "6Pro" });

    await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

    expect(test.plus.click).not.toHaveBeenCalled();
    expect(test.toggle.click).not.toHaveBeenCalled();
  });

  it("uses the interactive-row DOM fallback when the normal click is intercepted", async () => {
    const test = scenario({ normalClickThrows: true });

    await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

    expect(test.toggle.click).toHaveBeenCalledTimes(1);
    // G4-A: the first evaluate is the read-only row read, the second the
    // fallback; G4-C's tooltip polls are left out of the count.
    const nonTooltip = test.toggle.evaluate.mock.calls.filter(([, arg]) =>
      !(arg && typeof arg === "object" && "tooltipSelectors" in arg));
    expect(nonTooltip).toHaveLength(2);
  });

  it("fails closed when the native Deep Research row is missing", async () => {
    const test = scenario({ exposed: false });

    await expect(setDeepResearch(test.page, true)).rejects.toThrow(
      "native Deep Research is not exposed",
    );
    expect(test.toggle.click).not.toHaveBeenCalled();
  });

  it("fails closed when a click does not activate the native mode", async () => {
    const test = scenario({ clickSticks: false });

    await expect(setDeepResearch(test.page, true)).rejects.toThrow(
      "selection did not become active",
    );
  });

  // P-035 2026-10-03: r3 found and clicked the row, then missed the chip. The
  // miss must name what the composer showed, as the not-exposed path does.
  it("names the visible composer entries when the chip check misses", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const test = scenario({ clickSticks: false, pickerLabels: ["Deep research", "Pro"] });

      await expect(setDeepResearch(test.page, true)).rejects.toThrow(
        'selection did not become active; visible entries=["Deep research","Pro"]',
      );
    } finally {
      log.mockRestore();
    }
  });

  it("fails closed when maximum native Deep Research capability cannot be verified", async () => {
    const test = scenario({ effortExposed: false });

    await expect(setDeepResearch(test.page, true)).rejects.toThrow(
      "thinking control unavailable",
    );
  });

  it("rejects High even when the native chip is selected and the slider reports maximum", async () => {
    const test = scenario({ initiallySelected: true, effortLabel: "High" });
    await expect(setDeepResearch(test.page, true)).rejects.toThrow(/composer shows "High"/);
  });

  it("also verifies 6 Pro when only the picker reports native mode already selected", async () => {
    const test = scenario({ initiallySelected: true, chipExposed: false, effortLabel: "High" });
    await expect(setDeepResearch(test.page, true)).rejects.toThrow(/composer shows "High"/);
    expect(test.toggle.click).not.toHaveBeenCalled();
  });

  // P-035 2026-10-03 G3-B. Live intelli: a failed Deep Research turn left the
  // native chip in the home composer and every preflight refused on it.
  describe("turning native Deep Research off", () => {
    it("makes no click and opens no picker when no chip is present", async () => {
      const test = scenario();

      await expect(setDeepResearch(test.page, false)).resolves.toBe(false);

      expect(test.plus.click).not.toHaveBeenCalled();
      expect(test.toggle.click).not.toHaveBeenCalled();
      expect(test.toggle.evaluate).not.toHaveBeenCalled();
      expect(test.page.keyboard.press).not.toHaveBeenCalled();
    });

    it("clicks the same row to deselect an inherited chip and verifies it is gone", async () => {
      const test = scenario({ initiallySelected: true });

      await expect(setDeepResearch(test.page, false)).resolves.toBe(true);

      expect(test.plus.click).toHaveBeenCalledTimes(1);
      expect(test.toggle.click).toHaveBeenCalledTimes(1);
      expect(test.page.keyboard.press).toHaveBeenCalledWith("Escape");
      // The chip check ran again after the click and found nothing.
      expect(firstResolved).toHaveBeenLastCalledWith(test.page, SELECTORS.deepResearchSelected);
    });

    it("ignores the row's ARIA state and still clicks while the chip shows", async () => {
      // The picker row reports checked; the chip is the only authority.
      const test = scenario({ initiallySelected: true });
      await expect(setDeepResearch(test.page, false)).resolves.toBe(true);
      expect(test.toggle.click).toHaveBeenCalledTimes(1);
    });

    it("deselects through the interactive-row fallback when the click is intercepted", async () => {
      const test = scenario({ initiallySelected: true, normalClickThrows: true });

      await expect(setDeepResearch(test.page, false)).resolves.toBe(true);

      expect(test.toggle.evaluate).toHaveBeenCalledTimes(1);
    });

    it("throws when the chip is still there after the click", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const test = scenario({ initiallySelected: true, clickSticks: false, pickerLabels: ["Deep research"] });

        await expect(setDeepResearch(test.page, false)).rejects.toThrow(
          'ChatGPT native Deep Research could not be turned off; visible entries=["Deep research"]',
        );
      } finally {
        log.mockRestore();
      }
    });

    // P-035 2026-10-03 G3-B (sixth run). Live intelli: the persisted mode can
    // render as an app mention (`@deep-research`) that the chip selectors miss.
    it("removes the app mention with one caret-placed Backspace and returns true", async () => {
      const test = scenario({ mentionRemovedAfter: 1 });

      await expect(setDeepResearch(test.page, false)).resolves.toBe(true);

      expect(test.mentionPresent()).toBe(false);
      expect(test.page.keyboard.press).toHaveBeenCalledTimes(1);
      expect(test.page.keyboard.press).toHaveBeenCalledWith("Backspace");
      // The caret is placed in-page before the key, with the guard's own parts.
      const placements = vi.mocked(test.page.evaluate).mock.calls
        .map(call => call[1] as { placeCaret?: boolean; mentionSelector?: string; pattern?: string })
        .filter(arg => arg?.mentionSelector !== undefined);
      expect(placements.map(arg => arg.placeCaret)).toEqual([false, true, false]);
      expect(placements[0]).toMatchObject({
        mentionSelector: PREFLIGHT_CHROME.deepResearchMention,
        text: PREFLIGHT_CHROME.deepResearchMentionText,
        attributes: [...PREFLIGHT_CHROME.deepResearchMentionAttributes],
        pattern: PREFLIGHT_CHROME.deepResearchMentionPattern,
        composerSelector: joinSelectors(SELECTORS.composer),
      });
      // No chip: the picker was never opened.
      expect(test.plus.click).not.toHaveBeenCalled();
      expect(test.toggle.click).not.toHaveBeenCalled();
    });

    it("tries a second Backspace when the first leaves the mention", async () => {
      const test = scenario({ mentionRemovedAfter: 2 });
      await expect(setDeepResearch(test.page, false)).resolves.toBe(true);
      expect(test.page.keyboard.press).toHaveBeenCalledTimes(2);
    });

    it("throws when the mention is still there after two attempts", async () => {
      const test = scenario({ mentionRemovedAfter: Infinity });

      await expect(setDeepResearch(test.page, false)).rejects.toThrow(
        "ChatGPT native Deep Research mention could not be removed",
      );

      expect(test.page.keyboard.press).toHaveBeenCalledTimes(2);
      expect(test.plus.click).not.toHaveBeenCalled();
    });

    it("removes the mention first and then the chip, still returning true", async () => {
      const test = scenario({ mentionRemovedAfter: 1, initiallySelected: true });
      await expect(setDeepResearch(test.page, false)).resolves.toBe(true);
      expect(test.mentionPresent()).toBe(false);
      expect(test.toggle.click).toHaveBeenCalledTimes(1);
    });

    it("never checks for the mention on the Deep Research on path", async () => {
      const test = scenario({ mentionRemovedAfter: 1 });
      await expect(setDeepResearch(test.page, true)).resolves.toBe(true);
      expect(test.page.keyboard.press).not.toHaveBeenCalledWith("Backspace");
      expect(vi.mocked(test.page.evaluate).mock.calls
        .some(call => (call[1] as { mentionSelector?: string } | undefined)?.mentionSelector !== undefined)).toBe(false);
    });

    it("places the caret directly after the mention inside the focused composer", async () => {
      const test = scenario({ mentionRemovedAfter: 1 });
      await setDeepResearch(test.page, false);
      const call = vi.mocked(test.page.evaluate).mock.calls
        .find(entry => (entry[1] as { placeCaret?: boolean } | undefined)?.placeCaret === true);
      expect(call).toBeDefined();
      const [fn, arg] = call as unknown as [Function, Record<string, unknown>];
      const attributes: Record<string, string> = { "app-mention-path": "deep-research" };
      const mention = { textContent: " Deep-Research ", getAttribute: (name: string) => attributes[name] ?? null };
      const other = { textContent: "canva", getAttribute: () => "canva" };
      const focus = vi.fn();
      const composer = { focus, querySelectorAll: (selector: string) =>
        selector === PREFLIGHT_CHROME.deepResearchMention ? [other, mention] : [] };
      const range = { setStartAfter: vi.fn(), collapse: vi.fn() };
      const selection = { removeAllRanges: vi.fn(), addRange: vi.fn() };
      const run = (place: boolean) => runInNewContext(`(${fn.toString()})(arg)`, {
        arg: { ...arg, placeCaret: place },
        document: { querySelectorAll: () => [composer], createRange: () => range },
        window: { getSelection: () => selection },
      });

      expect(run(true)).toBe(true);
      expect(focus).toHaveBeenCalledTimes(1);
      expect(range.setStartAfter).toHaveBeenCalledWith(mention);
      expect(range.collapse).toHaveBeenCalledWith(true);
      expect(selection.addRange).toHaveBeenCalledWith(range);
      // Checking only never moves the caret.
      focus.mockClear();
      expect(run(false)).toBe(true);
      expect(focus).not.toHaveBeenCalled();
      // A deep-research text without a matching attribute is not the mention.
      attributes["app-mention-path"] = "canva";
      expect(run(false)).toBe(false);
    });
  });
});

// P-035 2026-12-15. Live 01:12Z: the '+' menu opens on a short suggestion list
// and native Deep Research is reached only through the menu's search.
describe("native Deep Research via the '+' menu search (P-035 2026-12-15)", () => {
  it("fills the menu search box with the query, then selects the row and verifies the chip", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const test = scenario({ searchOnly: true, searchBox: true });

      await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

      expect(test.searchBox.fill).toHaveBeenCalledWith("deep research");
      expect(test.page.keyboard.type).not.toHaveBeenCalled();
      expect(test.toggle.click).toHaveBeenCalledTimes(1);
      expect(requireSelector).toHaveBeenCalledWith(
        test.page, SELECTORS.deepResearchSelected, "selected native Deep Research", 8_000,
      );
      expect(log.mock.calls.flat()).toContain("[cgpro:deep-research] plus-menu search route=search-box");
    } finally {
      log.mockRestore();
    }
  });

  it("types at the menu root when there is no search box and focus is inside the open menu", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const test = scenario({ searchOnly: true, focus: "menu" });

      await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

      expect(test.page.keyboard.type).toHaveBeenCalledWith("deep research");
      expect(test.composerTyped()).toBe("");
      expect(test.toggle.click).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });

  it.each(["none", "other"] as const)(
    "types nothing and fails closed when focus is %s, never writing into the composer",
    async (focus) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const test = scenario({ searchOnly: true, focus });

        await expect(setDeepResearch(test.page, true)).rejects.toThrow(
          "ChatGPT native Deep Research is not exposed in the composer tool picker",
        );

        expect(test.page.keyboard.type).not.toHaveBeenCalled();
        expect(test.composerTyped()).toBe("");
        expect(test.toggle.click).not.toHaveBeenCalled();
        expect(log.mock.calls.flat()).toContain(`[cgpro:deep-research] plus-menu search skipped focus=${focus}`);
      } finally {
        log.mockRestore();
      }
    },
  );

  it("still fails closed when the search finds no Deep research row", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const test = scenario({ exposed: false, searchBox: true });

      await expect(setDeepResearch(test.page, true)).rejects.toThrow(
        "ChatGPT native Deep Research is not exposed in the composer tool picker",
      );
      expect(test.searchBox.fill).toHaveBeenCalledWith("deep research");
      expect(test.toggle.click).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("does not search when the row is already in the suggestion list", async () => {
    const test = scenario({ searchBox: true });

    await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

    expect(test.searchBox.fill).not.toHaveBeenCalled();
    expect(test.page.keyboard.type).not.toHaveBeenCalled();
  });
});

// P-035 2026-12-15 round 3. Live 10:24: typing in the composer closed the
// '+' menu (`pickers:[]`), so that route is gone. Evidence while the menu is
// open, then a scroll route, then `$deep` / `@deep` mentions on an empty composer.
describe("native Deep Research lookup, round 3 (P-035 2026-12-15)", () => {
  function lines() {
    const out: string[] = [];
    const log = vi.spyOn(console, "error").mockImplementation((line: unknown) => { out.push(String(line)); });
    return { out, log };
  }

  it("(A) records menu-shot and menu-shape while the menu is open, before any typing or Escape", async () => {
    const { out, log } = lines();
    try {
      const test = scenario({ searchOnly: true, searchBox: true });
      let keysBeforeShot = -1;
      captureFailureShot.mockImplementationOnce(async () => {
        const press = test.page.keyboard.press as unknown as { mock: { calls: unknown[] } };
        const type = test.page.keyboard.type as unknown as { mock: { calls: unknown[] } };
        keysBeforeShot = press.mock.calls.length + type.mock.calls.length + test.searchBox.fill.mock.calls.length;
        return "/logs/failures/1-pid1.png";
      });

      await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

      expect(keysBeforeShot).toBe(0);
      const shot = out.indexOf("[cgpro:deep-research] menu-shot=/logs/failures/1-pid1.png");
      const shape = out.findIndex(line => line.startsWith("[cgpro:deep-research] menu-shape={"));
      const search = out.indexOf("[cgpro:deep-research] plus-menu search route=search-box");
      expect(shot).toBeGreaterThanOrEqual(0);
      expect(shape).toBeGreaterThan(shot);
      expect(search).toBeGreaterThan(shape);
    } finally {
      log.mockRestore();
    }
  });

  it("(B) scrolls a long menu in steps and selects the row it brings into view", async () => {
    const { out, log } = lines();
    try {
      const test = scenario({ searchOnly: true, scrollToRow: 3 });

      await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

      expect(test.scrolled()).toBe(3);
      expect(out).toContain("[cgpro:deep-research] plus-menu search route=scroll steps=3");
      expect(test.page.keyboard.type).not.toHaveBeenCalled();
      expect(test.toggle.click).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });

  it("(B) stops after 6 scroll steps without a hit", async () => {
    const { log } = lines();
    try {
      const test = scenario({ searchOnly: true, scrollToRow: 9, focus: "other" });

      await expect(setDeepResearch(test.page, true)).rejects.toThrow("not exposed in the composer tool picker");
      expect(test.scrolled()).toBe(6);
    } finally {
      log.mockRestore();
    }
  });

  it("(C) selects Deep research from the $deep mention on an empty composer and removes the trigger", async () => {
    const { out, log } = lines();
    try {
      const test = scenario({ searchOnly: true, focus: "composer", mention: "$deep" });

      await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

      expect(test.page.keyboard.type).toHaveBeenCalledWith("$deep");
      expect(test.page.keyboard.type).not.toHaveBeenCalledWith("@deep");
      expect(test.mentionOption.click).toHaveBeenCalledTimes(1);
      expect(out).toContain("[cgpro:deep-research] plus-menu search route=dollar-mention");
      expect(out).toContain("[cgpro:deep-research] composer query removed rounds=0");
      expect(requireSelector).toHaveBeenCalledWith(
        test.page, SELECTORS.deepResearchSelected, "selected native Deep Research", 8_000,
      );
    } finally {
      log.mockRestore();
    }
  });

  it("(C) finds the option by its app data-id when the label differs", async () => {
    const { log } = lines();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const test = scenario({ searchOnly: true, focus: "composer", mention: "$deep", mentionById: true });

      await expect(setDeepResearch(test.page, true)).resolves.toBe(true);
      expect(test.composerTyped()).toBe("");
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });

  it("(C) falls back to @deep after a $deep miss, with mention-shape and mention-shot before the cleanup", async () => {
    const { out, log } = lines();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const test = scenario({ searchOnly: true, focus: "composer", mention: "@deep" });

      await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

      expect(test.page.keyboard.type).toHaveBeenNthCalledWith(1, "$deep");
      expect(test.page.keyboard.type).toHaveBeenNthCalledWith(2, "@deep");
      const shape = out.findIndex(line => line.startsWith("[cgpro:deep-research] mention-shape="));
      const shot = out.findIndex(line => line.startsWith("[cgpro:deep-research] mention-shot="));
      const removed = out.indexOf("[cgpro:deep-research] composer query removed rounds=1");
      expect(shape).toBeGreaterThanOrEqual(0);
      expect(shot).toBeGreaterThan(shape);
      expect(removed).toBeGreaterThan(shot);
      expect(out).toContain("[cgpro:deep-research] plus-menu search route=at-mention");
      expect(test.mentionOption.click).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });

  it("(C) fails closed when neither mention shows the option, leaving no typed text", async () => {
    const { log } = lines();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const test = scenario({ searchOnly: true, focus: "composer" });

      await expect(setDeepResearch(test.page, true)).rejects.toThrow(
        "ChatGPT native Deep Research is not exposed in the composer tool picker",
      );
      expect(test.composerTyped()).toBe("");
      expect(test.mentionOption.click).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });

  it("(C) throws a clear pre-submit error when the trigger text cannot be removed", async () => {
    const { log } = lines();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const test = scenario({ searchOnly: true, focus: "composer", stuckQuery: true });

      await expect(setDeepResearch(test.page, true)).rejects.toThrow(
        "ChatGPT Deep research query typed into the composer could not be removed; refusing to submit",
      );
      expect(test.composerTyped()).toBe("$deep");
      expect(test.page.keyboard.type).not.toHaveBeenCalledWith("@deep");
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });

  it("(C) types nothing when the composer holds user text", async () => {
    const { out, log } = lines();
    try {
      const test = scenario({ searchOnly: true, focus: "composer", mention: "$deep", composerText: "my draft" });

      await expect(setDeepResearch(test.page, true)).rejects.toThrow("not exposed in the composer tool picker");

      expect(test.page.keyboard.type).not.toHaveBeenCalled();
      expect(test.rangeSelected()).toBe(false);
      expect(out).toContain("[cgpro:deep-research] dollar-mention skipped draft=user_text");
    } finally {
      log.mockRestore();
    }
  });
});

// P-035 2026-12-15 round 4. Live 10:33-10:37: no Deep research row anywhere;
// `@deep` showed a FILE picker. Reddit: Deep Research only appears in Chat mode.
describe("native Deep Research, round 4: Chat mode and strict mentions (P-035 2026-12-15)", () => {
  function lines() {
    const out: string[] = [];
    const log = vi.spyOn(console, "error").mockImplementation((line: unknown) => { out.push(String(line)); });
    return { out, log };
  }

  it("never clicks a file row named exactly like the mode from the @deep picker", async () => {
    const { log } = lines();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const test = scenario({ searchOnly: true, focus: "composer", mention: "@deep", mentionIsFile: true });

      await expect(setDeepResearch(test.page, true)).rejects.toThrow("not exposed in the composer tool picker");
      expect(test.mentionOption.click).not.toHaveBeenCalled();
      expect(test.composerTyped()).toBe("");
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });

  it("logs each scroll step on the inner scroller and the end of the list", async () => {
    const { out, log } = lines();
    try {
      const test = scenario({ searchOnly: true, scrollToRow: 2 });

      await expect(setDeepResearch(test.page, true)).resolves.toBe(true);
      expect(out).toContain("[cgpro:deep-research] scroll step=1 div top=288 height=432/360");
      expect(out).toContain("[cgpro:deep-research] plus-menu search route=scroll steps=2");
    } finally {
      log.mockRestore();
    }
  });

  it("switches a visible Chat/Work control to Chat, then finds and verifies the row", async () => {
    const { out, log } = lines();
    try {
      const test = scenario({ searchOnly: true, focus: "other", chatWork: true, chatRevealsRow: true });

      await expect(setDeepResearch(test.page, true)).resolves.toBe(true);

      expect(test.chatButton.click).toHaveBeenCalledTimes(1);
      const before = out.indexOf("[cgpro:deep-research] mode-before-shot=/logs/failures/1-pid1.png");
      const after = out.indexOf("[cgpro:deep-research] mode-after-shot=/logs/failures/1-pid1.png");
      const toggled = out.indexOf("[cgpro:deep-research] mode=chat route=toggle");
      expect(before).toBeGreaterThanOrEqual(0);
      expect(after).toBeGreaterThan(before);
      expect(toggled).toBeGreaterThan(after);
      expect(out).toContain("[cgpro:deep-research] mode=chat row=found");
      expect(test.toggle.click).toHaveBeenCalledTimes(1);
      expect(requireSelector).toHaveBeenCalledWith(
        test.page, SELECTORS.deepResearchSelected, "selected native Deep Research", 8_000,
      );
    } finally {
      log.mockRestore();
    }
  });

  it("stops before submit, naming the project-binding gate, when Chat leaves the project page", async () => {
    const { out, log } = lines();
    try {
      const test = scenario({ searchOnly: true, focus: "other", chatWork: true, chatRevealsRow: true, chatLeavesProject: true });

      await expect(setDeepResearch(test.page, true)).rejects.toThrow(
        "Deep Research in Chat mode failed the project-binding gate",
      );
      expect(test.toggle.click).not.toHaveBeenCalled();
      expect(out).toContain("[cgpro:deep-research] mode=chat gate=project-binding failed");
    } finally {
      log.mockRestore();
    }
  });

  it("names the Pro maximum gate when Deep Research in Chat mode cannot meet it", async () => {
    const { out, log } = lines();
    try {
      const test = scenario({
        searchOnly: true, focus: "other", chatWork: true, chatRevealsRow: true, effortExposed: false,
      });

      await expect(setDeepResearch(test.page, true)).rejects.toThrow(
        "Deep Research in Chat mode failed the Pro maximum gate (ensureProSixMaximum)",
      );
      expect(out).toContain("[cgpro:deep-research] mode=chat gate=pro-maximum failed");
    } finally {
      log.mockRestore();
    }
  });

  it("does not switch when Chat is already selected; fails closed", async () => {
    const { out, log } = lines();
    try {
      const test = scenario({ searchOnly: true, focus: "other", chatWork: true, chatInitiallySelected: true });

      await expect(setDeepResearch(test.page, true)).rejects.toThrow("Chat mode is already selected");
      expect(test.chatButton.click).not.toHaveBeenCalled();
      expect(out).toContain("[cgpro:deep-research] mode=chat route=already");
    } finally {
      log.mockRestore();
    }
  });

  it("without a Chat/Work control, maps the model picker and header menu without selecting, then fails closed", async () => {
    const { out, log } = lines();
    try {
      const test = scenario({ searchOnly: true, focus: "other", menuEntries: ["Default", "6.3 Astra Pro"] });

      await expect(setDeepResearch(test.page, true)).rejects.toThrow(
        'no Chat/Work control visible; model picker=["Default","6.3 Astra Pro"]; header menu=["Default","6.3 Astra Pro"]',
      );

      expect(test.modelTrigger.click).toHaveBeenCalledTimes(1);
      expect(test.headerTrigger.click).toHaveBeenCalledTimes(1);
      expect(test.toggle.click).not.toHaveBeenCalled();
      expect(out).toContain("[cgpro:deep-research] header-shot=/logs/failures/1-pid1.png");
      expect(out).toContain("[cgpro:deep-research] model-picker-shot=/logs/failures/1-pid1.png");
      expect(out).toContain("[cgpro:deep-research] header-menu-shot=/logs/failures/1-pid1.png");
      expect(out).toContain('[cgpro:deep-research] model-picker entries=["Default","6.3 Astra Pro"]');
      expect(out).toContain("[cgpro:deep-research] mode=unknown control=none");
      // Each opened menu is closed with Escape, never by choosing an entry.
      const escapes = (test.page.keyboard.press as unknown as { mock: { calls: unknown[][] } }).mock.calls
        .filter(([key]) => key === "Escape").length;
      expect(escapes).toBeGreaterThanOrEqual(2);
    } finally {
      log.mockRestore();
    }
  });
});
