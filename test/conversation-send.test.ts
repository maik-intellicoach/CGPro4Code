import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Page } from "patchright";

// waitForEnabledSendButton resolves the send button via firstResolved —
// mock it so we can control exactly which Locator each attempt sees,
// without needing a full Playwright/patchright Page fake (C-092 P-026
// xfam r1 H2: the send-button click retry chain).
const firstResolved = vi.fn();
const requireSelector = vi.fn(async () => fakeLocator());
vi.mock("../src/browser/chatgpt.js", () => ({
  firstResolved: (...args: unknown[]) => firstResolved(...args),
  requireSelector: (...args: unknown[]) => requireSelector(...args),
}));

// Bound retries small so a "all attempts fail" test doesn't need to wait
// out the real default.
process.env.CGPRO_SEND_CLICK_ATTEMPTS = "2";

// Every test in this file is about the TYPED delivery path and its partial
// writes. Paste is now the default and is covered in composer-paste.test.ts;
// disabling it here keeps these cases exercising the path they were written
// for, which is also the fallback that still has to work (P-035 2026-09-18).
process.env.CGPRO_SKIP_COMPOSER_PASTE = "1";

const { sendPrompt, composerHoldsPrompt, dismissProUsageNotice } = await import("../src/browser/conversation.js");
const { PreSubmitInteractionError } = await import("../src/errors.js");

// What the fake composer currently holds. sendPrompt reads the composer back to
// confirm the whole prompt landed, so a stub that answers a constant string no
// longer models anything useful -- it would pass the completeness check for a
// composer that had never been written to.
let composed = "";

// Does the caret sit in the composer's text flow? CDP insertText writes to the
// focused EDITABLE, so while the connector's inline pill holds focus every
// insert is silently dropped. Captured on intelli 2026-09-17:
// active="a.focus-visible:focus-ring.inline-flex", activeEditable=false,
// activeInComposer=true.
let caretInComposer = true;

// Does Meta+A currently hold the whole composer selected?
let selectedAll = false;

function fakeLocator(overrides: { click?: () => Promise<void>; innerText?: string } = {}) {
  return {
    click: overrides.click ?? (async () => {}),
    getAttribute: async () => null, // disabled=null, aria-disabled!=="true" -> enabled
    innerText: async () => overrides.innerText ?? composed,
    // focusComposerEnd: focuses the contenteditable host and collapses the
    // selection past the pill. A plain click does NOT do this -- it targets the
    // element centre, which on a composer holding only a pill is the pill.
    evaluate: async () => { caretInComposer = true; return true; }, // seated
    // The composer's form holds no remove-labelled control (no attachment card).
    locator: () => ({ locator: () => ({ count: async () => 0 }) }),
  };
}

/**
 * Accepts every write. `dropAfter` makes it accept only the first N writes (a
 * prompt that lands partially); `dropFirst` swallows the first M outright (an
 * insert that went somewhere other than the composer, because CDP insertText
 * targets whatever holds focus).
 */
function fakePage(dropAfter = Infinity, dropFirst = 0): Page {
  let writes = 0;
  const write = (text: string): void => {
    const n = ++writes;
    if (!caretInComposer) return; // focus is on the pill: insertText is dropped
    if (n <= dropFirst) return;
    if (n - dropFirst > dropAfter) return;
    composed += text;
  };
  return {
    locator: vi.fn(() => ({ count: async () => 0 })),
    keyboard: {
      press: vi.fn(async (key: string) => {
        if (key === "Shift+Enter") write("\n");
        if (key === "Meta+A") selectedAll = true;
        if (key === "Backspace") {
          // Meta+A then Backspace clears; a bare Backspace deletes one
          // character, which is how the input-rule guard undoes its own
          // trailing space.
          composed = selectedAll ? "" : composed.slice(0, -1);
          selectedAll = false;
        }
      }),
      type: vi.fn(async (text: string) => write(text)),
      insertText: vi.fn(async (text: string) => write(text)),
    },
    waitForTimeout: vi.fn(async () => {}),
    url: () => "https://chatgpt.com/g/g-p-test/project",
    // The refusal path captures page state before throwing. It must never be the
    // reason a turn fails, so the real one is wrapped in .catch() and this stub
    // only has to exist.
    evaluate: vi.fn(async () => '{"stub":true}'),
  } as unknown as Page;
}

beforeEach(() => {
  composed = "";
  caretInComposer = true;
  selectedAll = false;
  firstResolved.mockReset();
  requireSelector.mockReset();
  requireSelector.mockImplementation(async () => fakeLocator());
});

describe("sendPrompt send-button fallback (C-092 H2)", () => {
  it("re-resolves the send button and retries after a click failure, without falling through to Enter", async () => {
    const clickA = vi.fn(async () => {
      throw new Error("element detached (DOM redraw)");
    });
    const clickB = vi.fn(async () => {});
    firstResolved.mockResolvedValueOnce(fakeLocator({ click: clickA }));
    firstResolved.mockResolvedValueOnce(fakeLocator({ click: clickB }));

    const page = fakePage();
    await sendPrompt(page, "hello");

    expect(clickA).toHaveBeenCalledTimes(1);
    expect(clickB).toHaveBeenCalledTimes(1); // the fallback chain WAS reachable
    expect(firstResolved).toHaveBeenCalledTimes(2); // re-resolved, not reused stale locator
    expect(page.keyboard.press).toHaveBeenCalledWith("Meta+A");
    expect(page.keyboard.press).toHaveBeenCalledWith("Backspace");
    expect((page.keyboard.press as ReturnType<typeof vi.fn>)).not.toHaveBeenCalledWith("Enter");
  });

  it("falls back to Enter once every bounded click attempt fails", async () => {
    const click = vi.fn(async () => {
      throw new Error("always fails");
    });
    firstResolved.mockImplementation(async () => fakeLocator({ click }));

    const page = fakePage();
    await sendPrompt(page, "hello");

    expect(click).toHaveBeenCalledTimes(2); // CGPRO_SEND_CLICK_ATTEMPTS=2
    expect(page.keyboard.press).toHaveBeenCalledWith("Enter");
  });

  it("uses the first successful click and never falls back when it succeeds immediately", async () => {
    const click = vi.fn(async () => {});
    firstResolved.mockResolvedValueOnce(fakeLocator({ click }));

    const page = fakePage();
    await sendPrompt(page, "hello");

    expect(click).toHaveBeenCalledTimes(1);
    expect(firstResolved).toHaveBeenCalledTimes(1);
    expect((page.keyboard.press as ReturnType<typeof vi.fn>)).not.toHaveBeenCalledWith("Enter");
  });

  it("preserves an inline connector pill when requested", async () => {
    firstResolved.mockResolvedValueOnce(fakeLocator());
    const page = fakePage();

    await sendPrompt(page, "hello", true);

    expect(page.keyboard.press).not.toHaveBeenCalledWith("Meta+A");
    expect(page.keyboard.press).not.toHaveBeenCalledWith("Backspace");
    // The prompt is inserted, not typed: per-character typing let chatgpt.com's
    // inline @ / menus swallow keystrokes and open a native file picker
    // mid-run (2026-08-27). insertText emits no keydown, so no menu can fire.
    expect(page.keyboard.insertText).toHaveBeenCalledWith("hello");
    expect(page.keyboard.type).not.toHaveBeenCalled();
  });

  it("never clears a preserved composer to retry: that would strip the connector", async () => {
    // preserveExisting is true on EVERY connector turn (orchestrator.ts), and the
    // connector's inline mention lives inside the composer. Clearing it to retry
    // would resubmit a connector-required prompt with no connector, which is the
    // genuine connector_required_not_used this change exists to prevent. The
    // retry a connector turn does get appends instead, and still fails honestly
    // when the append does not land either.
    requireSelector.mockResolvedValue(fakeLocator({ innerText: "   " }));
    firstResolved.mockResolvedValueOnce(fakeLocator());
    const page = fakePage();

    await expect(sendPrompt(page, "hello", true)).rejects.toThrow("composer delivery incomplete");

    expect(page.keyboard.insertText).toHaveBeenCalledWith("hello");
    expect(page.keyboard.press).not.toHaveBeenCalledWith("Backspace"); // no clear
    expect(page.keyboard.type).not.toHaveBeenCalled(); // no slow keystroke retype
  });

  it("recovers a connector turn whose insert was swallowed, by appending", async () => {
    // Measured on intelli at 2026-09-17T23:33Z: 33 of 2982 characters landed,
    // and `p035-low-risk-workstation-intelli` is exactly 33 characters. The
    // composer held the connector mention and nothing else. The mention
    // surviving proves the insert never landed rather than being cleared after
    // the fact -- a clear would have taken the mention with it. Re-focusing and
    // appending repairs that, and leaves the mention in front of the prompt.
    const click = vi.fn(async () => {});
    firstResolved.mockResolvedValue(fakeLocator({ click }));
    const prompt = `${"planning context ".repeat(120)}\ninvocation_id="e4adf507"`;
    composed = "p035-low-risk-workstation-intelli"; // the mention, alone
    const page = fakePage(Infinity, 1); // the first insert goes nowhere

    await sendPrompt(page, prompt, true);

    expect(click).toHaveBeenCalledTimes(1); // the turn went out
    expect(page.keyboard.press).not.toHaveBeenCalledWith("Backspace"); // mention kept
    expect(composed).toContain("p035-low-risk-workstation-intelli");
    expect(composed).toContain('invocation_id="e4adf507"');
  });

  it("recovers when the connector pill holds focus and insertText is dropped", async () => {
    // The 2026-09-17 root cause, captured in production. The connector attaches
    // as an inline selection pill -- an anchor carrying contenteditable="false"
    // inside the ProseMirror document -- and focus lands ON it. insertText
    // writes to the focused editable, so the prompt went nowhere and the
    // composer kept only the mention: 33 of 2982 characters, five times.
    //
    // Two earlier repairs failed against exactly this. composer.click() targets
    // the element CENTRE, and a composer holding only a pill has the pill at its
    // centre, so re-clicking re-focused the anchor. Meta+End on a non-editable
    // anchor moves no ProseMirror selection at all.
    const click = vi.fn(async () => {});
    firstResolved.mockResolvedValue(fakeLocator({ click }));
    composed = "p035-low-risk-workstation-intelli"; // the pill, alone
    caretInComposer = false; // and it holds the focus
    const page = fakePage();

    await sendPrompt(page, `${"planning context ".repeat(120)}\ninvocation_id="e4adf507"`, true);

    expect(click).toHaveBeenCalledTimes(1); // the turn went out
    expect(composed).toContain("p035-low-risk-workstation-intelli"); // pill kept
    expect(composed).toContain('invocation_id="e4adf507"'); // prompt delivered
    // Two lines, two insertText calls: the caret was seated BEFORE the first
    // insert, so the delivery check never had to fall back to its retry.
    expect(vi.mocked(page.keyboard.insertText).mock.calls).toHaveLength(2);
  });

  it("refuses to append onto a partially landed prompt: that would duplicate its head", async () => {
    // An append is only safe when the prompt is wholly absent. Half a prompt
    // plus a whole one is a different corruption, not a repair, so a partial
    // landing still fails closed.
    const click = vi.fn(async () => {});
    firstResolved.mockResolvedValue(fakeLocator({ click }));
    const page = fakePage(1); // the first line lands, the rest is dropped

    await expect(
      sendPrompt(page, `${"planning context ".repeat(40)}\ninvocation_id="e4adf507"`, true),
    ).rejects.toThrow("composer delivery incomplete");

    expect(click).not.toHaveBeenCalled();
    // insertLines emits one insertText per line, so a two-line prompt is two
    // calls for ONE attempt. A retry would have made it four.
    expect(vi.mocked(page.keyboard.insertText).mock.calls).toHaveLength(2);
  });

  it("re-inserts once when nothing has to be preserved", async () => {
    // With no connector mention at risk, clearing and re-inserting is safe and
    // is worth one attempt before failing the turn.
    requireSelector.mockResolvedValue(fakeLocator({ innerText: "   " }));
    firstResolved.mockResolvedValueOnce(fakeLocator());
    const page = fakePage();

    await expect(sendPrompt(page, "hello", false)).rejects.toThrow("composer delivery incomplete");

    expect(page.keyboard.press).toHaveBeenCalledWith("Backspace"); // cleared
    expect(vi.mocked(page.keyboard.insertText).mock.calls.filter(c => c[0] === "hello")).toHaveLength(2);
  });

  it("refuses to submit a prompt whose tail was dropped (P-035 2026-09-17)", async () => {
    // The invocation_id every connector tool requires is the LAST line of a
    // planning prompt. On 2026-09-17 two prompts reached ChatGPT without it:
    // the model answered the preamble it could see, asked for the id it could
    // not, called no tool, and both accounts were latched out of routing. The
    // old check asked only "is the composer empty?", so a composer holding the
    // head and nothing else passed.
    const click = vi.fn(async () => {});
    firstResolved.mockResolvedValue(fakeLocator({ click }));
    const page = fakePage(2); // takes the first line, drops everything after

    await expect(
      sendPrompt(page, 'question\nmore context\ninvocation_id="e4adf507"', false),
    ).rejects.toThrow("composer delivery incomplete");

    expect(click).not.toHaveBeenCalled();
    expect(page.keyboard.press).not.toHaveBeenCalledWith("Enter");
  });

  it("checks the composer AFTER the model verification, not right after insertion", async () => {
    // ensureProSixMaximum opens and closes the thinking-power menu between the
    // insert and the click, with three five-second waits inside it. If that
    // interaction is what loses the draft, a check placed before it passes and
    // the turn still goes out empty. Order: insert, verify, check, send.
    const order: string[] = [];
    firstResolved.mockResolvedValue(fakeLocator({ click: async () => { order.push("send"); } }));
    const page = fakePage();
    vi.mocked(page.keyboard.insertText).mockImplementation(async (text: string) => {
      order.push("insert");
      composed += text;
    });
    requireSelector.mockResolvedValue({
      ...fakeLocator(),
      innerText: async () => { order.push("read-composer"); return composed; },
    });

    await sendPrompt(page, "hello", true, undefined, async () => { order.push("verify"); });

    expect(order).toEqual(["insert", "verify", "read-composer", "send"]);
  });

  it("refuses to submit when the composer cannot be read at all", async () => {
    // Fail CLOSED. Not re-typing into an unreadable composer is right; sending a
    // prompt we could not verify is not. The read is retried first so one flaky
    // innerText under load does not fail a turn that was actually fine.
    const click = vi.fn(async () => {});
    firstResolved.mockResolvedValue(fakeLocator({ click }));
    const unreadable = {
      ...fakeLocator(),
      innerText: async () => { throw new Error("Target page, context or browser has been closed"); },
    };
    requireSelector.mockResolvedValue(unreadable);
    const page = fakePage();

    await expect(sendPrompt(page, "hello", false)).rejects.toThrow("composer delivery unverifiable");

    expect(click).not.toHaveBeenCalled();
    expect(page.keyboard.press).not.toHaveBeenCalledWith("Enter");
  });

  it("accepts a composer that recovers on a later read attempt", async () => {
    let reads = 0;
    const flaky = {
      ...fakeLocator(),
      innerText: async () => {
        if (++reads === 1) throw new Error("transient");
        return composed;
      },
    };
    requireSelector.mockResolvedValue(flaky);
    firstResolved.mockResolvedValue(fakeLocator());
    const page = fakePage();

    await expect(sendPrompt(page, "hello", false)).resolves.toBeDefined();
    expect(page.keyboard.type).not.toHaveBeenCalled(); // no needless retype
  });

  it("accepts a composer that already held text in preserveExisting mode", async () => {
    // preserveExisting appends to an inline connector pill's text, so the
    // composer legitimately holds more than the prompt. What must be intact is
    // the text just inserted, which is why the check is endsWith, not equality.
    composed = "pill text ";
    firstResolved.mockResolvedValue(fakeLocator());
    const page = fakePage();

    await expect(sendPrompt(page, "hello", true)).resolves.toBeDefined();
  });

  it("does not compose or submit after exact cancellation owns the turn", async () => {
    const page = fakePage();

    await expect(sendPrompt(page, "hello", false, () => true)).resolves.toBe(0);

    expect(firstResolved).not.toHaveBeenCalled();
    expect(page.keyboard.type).not.toHaveBeenCalled();
    expect(page.keyboard.insertText).not.toHaveBeenCalled();
    expect(page.keyboard.press).not.toHaveBeenCalledWith("Enter");
  });

  it("verifies the composed request after insertion and before sending", async () => {
    const order: string[] = [];
    firstResolved.mockResolvedValue(fakeLocator({ click: async () => { order.push("send"); } }));
    const page = fakePage();
    vi.mocked(page.keyboard.insertText).mockImplementation(async (text: string) => {
      order.push("insert");
      composed += text;
    });
    await sendPrompt(page, "research this", true, undefined, async () => { order.push("verify"); });
    expect(order).toEqual(["insert", "verify", "send"]);
    expect(page.keyboard.press).not.toHaveBeenCalledWith("Backspace");
  });

  it("never clicks Send or presses Enter when the final mode check fails", async () => {
    const click = vi.fn(async () => {});
    firstResolved.mockResolvedValue(fakeLocator({ click }));
    const page = fakePage();
    await expect(sendPrompt(page, "research this", true, undefined, async () => {
      throw new Error("native mode missing");
    })).rejects.toThrow("native mode missing");
    expect(click).not.toHaveBeenCalled();
    expect(page.keyboard.press).not.toHaveBeenCalledWith("Enter");
  });

  it("restores composer focus for Enter after verification moved focus into a menu", async () => {
    let focus = "none";
    // P-035 2026-10-05. Focus returns through the in-page focus, not a centre click.
    requireSelector.mockResolvedValue({ ...fakeLocator(), evaluate: async () => { focus = "composer"; return true; } });
    firstResolved.mockResolvedValue(fakeLocator({ click: async () => { throw new Error("detached"); } }));
    const page = fakePage();
    vi.mocked(page.keyboard.press).mockImplementation(async (key) => {
      if (key === "Enter") expect(focus).toBe("composer");
    });
    await sendPrompt(page, "hello", true, undefined, async () => { focus = "menu"; });
    expect(page.keyboard.press).toHaveBeenCalledWith("Enter");
  });

  it("fails the Enter fallback as an uncertain send, never a retryable pre-submit refusal", async () => {
    // A swallowed send click may already have submitted, so a focus failure here
    // must not reach the facade as promptSubmitted:false.
    let clicked = false;
    requireSelector.mockResolvedValue({ ...fakeLocator(), evaluate: async () => (clicked ? null : true) });
    firstResolved.mockResolvedValue(fakeLocator({ click: async () => { clicked = true; throw new Error("detached"); } }));
    const page = fakePage();

    const error = await sendPrompt(page, "hello", true).catch((caught) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PreSubmitInteractionError);
    expect(error.message).toContain("composer focus failed after send attempts");
    expect(page.keyboard.press).not.toHaveBeenCalledWith("Enter");
  });
});

describe("composerHoldsPrompt (P-035 2026-09-17)", () => {
  // Learned in production, not in review: chatgpt.com's composer RENDERS
  // markdown, so innerText never contains the backticks, the "# " of a heading
  // or the "1. " of an ordered list. The first version of this check compared
  // normalised text with endsWith and failed a perfectly healthy 4,060-character
  // planning prompt that came back as 4,033 -- 16 backticks + one heading mark +
  // three list markers, exactly 27 characters of markdown syntax.
  const render = (s: string) =>
    s.replace(/`/g, "").replace(/^#+ /gm, "").replace(/^\s*\d+\. /gm, "");
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const prompt =
    "# Heading\n\nSome context with `code` and `more code` and `a third span`.\n\n" +
    "1. first item\n2. second item\n3. third item\n\n" +
    "Body text ".repeat(40) +
    '\n\ninvocation_id="e4adf507-daeb-4a90-be5e-a45bd9f9c40b"';

  it("accepts a composer that merely rendered the markdown away", () => {
    const want = norm(prompt);
    const landed = norm(render(prompt));
    expect(landed.length).toBeLessThan(want.length); // the composer really is shorter
    expect(composerHoldsPrompt(landed, want)).toBe(true);
  });

  it("rejects a composer that lost the invocation contract off the end", () => {
    const want = norm(prompt);
    const landed = norm(render(prompt.slice(0, prompt.indexOf("invocation_id"))));
    expect(composerHoldsPrompt(landed, want)).toBe(false);
  });

  it("rejects a composer holding only the head of the prompt", () => {
    const want = norm(prompt);
    expect(composerHoldsPrompt(norm(prompt.slice(0, 120)), want)).toBe(false);
  });

  it("accepts extra leading content, for preserveExisting", () => {
    const want = norm(prompt);
    expect(composerHoldsPrompt(norm("inline pill text " + prompt), want)).toBe(true);
  });

  it("falls back to the length floor when the prompt has no invariant token", () => {
    expect(composerHoldsPrompt("hi there", "hi there")).toBe(true);
    expect(composerHoldsPrompt("hi", "hi there ok fine yes no")).toBe(false);
  });
});

// P-035 2026-12-15. Live 01:11Z: ChatGPT's one-time "Pro consumes usage
// faster" modal ("Adjust effort" / "Got it" / X) sat over the composer, the
// send click never landed and the turn failed `submitted_turn_not_rendered`.
describe("Pro usage notice before and after the send click (P-035 2026-12-15)", () => {
  const NOTICE_TITLE = "Pro consumes usage faster";
  const NOTICE_BODY =
    "Pro thinks more to help with challenging tasks, so you may reach your usage limit sooner.";

  /**
   * One fake dialog on the page. `filter({ hasText })` behaves like Playwright's
   * (case-insensitive substring for a string, regex test for a RegExp), so the
   * handler's own selectors decide what is matched.
   */
  function withDialog(page: Page, dialog: { text: string; buttons: string[]; open: boolean }) {
    const clicked: string[] = [];
    const matches = (text: string, hasText: string | RegExp) =>
      typeof hasText === "string" ? text.toLowerCase().includes(hasText.toLowerCase()) : hasText.test(text);
    (page as unknown as { locator: unknown }).locator = vi.fn((selector: string) => {
      if (!selector.includes('[role="dialog"]')) return { count: async () => 0 };
      return {
        filter: ({ hasText }: { hasText: string | RegExp }) => ({
          count: async () => (dialog.open && matches(`${dialog.text} ${dialog.buttons.join(" ")}`, hasText) ? 1 : 0),
          nth: () => ({
            isVisible: async () => dialog.open,
            locator: (inner: string) => ({
              filter: ({ hasText: label }: { hasText: string | RegExp }) => {
                const hits = inner === "button" ? dialog.buttons.filter(button => matches(button, label)) : [];
                return {
                  count: async () => hits.length,
                  isVisible: async () => hits.length > 0,
                  click: async () => {
                    clicked.push(...hits);
                    if (hits.includes("Got it")) dialog.open = false;
                  },
                };
              },
            }),
          }),
        }),
      };
    });
    return clicked;
  }

  it("dismisses the notice with exactly its Got it button before the send click, so the send lands", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const page = fakePage();
      const dialog = { text: `${NOTICE_TITLE} ${NOTICE_BODY}`, buttons: ["Adjust effort", "Got it"], open: true };
      const clicked = withDialog(page, dialog);
      // The modal intercepts the send click while it is open.
      const click = vi.fn(async () => { if (dialog.open) throw new Error("intercepts pointer events"); });
      firstResolved.mockImplementation(async () => fakeLocator({ click }));

      await sendPrompt(page, "hello");

      expect(clicked).toEqual(["Got it"]);
      expect(click).toHaveBeenCalledTimes(1);
      expect(page.keyboard.press).not.toHaveBeenCalledWith("Enter");
      expect(log.mock.calls.flat()).toContain("[cgpro:notice] dismissed pro-usage-notice");
    } finally {
      log.mockRestore();
    }
  });

  it("clicks send again when the send click itself raised the notice and nothing was submitted", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const page = fakePage();
      const dialog = { text: `${NOTICE_TITLE} ${NOTICE_BODY}`, buttons: ["Adjust effort", "Got it"], open: false };
      const clicked = withDialog(page, dialog);
      let raised = false;
      const click = vi.fn(async () => {
        // The first click raises the one-time notice and submits nothing.
        if (!raised) { raised = true; dialog.open = true; }
      });
      firstResolved.mockImplementation(async () => fakeLocator({ click }));

      await sendPrompt(page, "hello");

      expect(clicked).toEqual(["Got it"]);
      expect(click).toHaveBeenCalledTimes(2);
      expect(page.keyboard.press).not.toHaveBeenCalledWith("Enter");
    } finally {
      log.mockRestore();
    }
  });

  it("leaves an unknown dialog alone, even one with a Got it button (fail-closed as before)", async () => {
    const page = fakePage();
    const dialog = { text: "Something else entirely", buttons: ["Got it"], open: true };
    const clicked = withDialog(page, dialog);

    await expect(dismissProUsageNotice(page)).resolves.toBe(false);
    expect(clicked).toEqual([]);
  });

  it("never clicks Adjust effort or anything else when the notice has no Got it button", async () => {
    const page = fakePage();
    const dialog = { text: `${NOTICE_TITLE} ${NOTICE_BODY}`, buttons: ["Adjust effort", "Close"], open: true };
    const clicked = withDialog(page, dialog);

    await expect(dismissProUsageNotice(page)).resolves.toBe(false);
    expect(clicked).toEqual([]);
  });

  it("is a no-op on a page without the notice and never throws on an unreadable page", async () => {
    await expect(dismissProUsageNotice(fakePage())).resolves.toBe(false);
    const broken = { locator: () => { throw new Error("page closed"); } } as unknown as Page;
    await expect(dismissProUsageNotice(broken)).resolves.toBe(false);
  });
});
