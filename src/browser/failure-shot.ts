import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Page } from "patchright";
import { DAEMON_LOG } from "../daemon/protocol.js";

/**
 * P-035 2026-09-21. A picture beside the identity. The identity says which page
 * this is in words; the picture says what it looked like, which is what a human
 * can read at a glance and what no amount of counting replaces.
 *
 * Written to `<log dir>/failures/`, NOT to the temp dir the older failure
 * screenshots use: those evaporate on the next reboot, and this one is the
 * artifact someone is asked to look at later. Best-effort in both directions --
 * a screenshot never masks the failure it illustrates, and it is bounded so a
 * throttled renderer cannot hold the slot for it.
 *
 * P-035 2026-12-15: moved here from `daemon/server.ts` unchanged, so the
 * Deep Research lookup (`browser/conversation.ts`) writes its menu evidence to
 * the same `failures/` dir.
 */
export async function captureFailureShot(page: Page): Promise<string> {
  const dir = join(dirname(DAEMON_LOG), "failures");
  const path = join(dir, `${Date.now()}-pid${process.pid}.png`);
  try {
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path, fullPage: false });
    return path;
  } catch (error) {
    return `unavailable (${(error as Error).message.slice(0, 60)})`;
  }
}
