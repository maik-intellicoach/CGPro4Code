/**
 * Long-lived `cgpro` daemon — keeps a Chromium open + warm so that
 * subsequent `cgpro ask` calls don't pay the ~3-5s cold-start tax.
 *
 * Process lifecycle
 * -----------------
 *   1. `cgpro daemon start` spawns this module detached, with
 *      stdio redirected to ~/.cgpro/logs/daemon.log
 *   2. We open a browser session, verify the cookie jar is authenticated,
 *      then bind an HTTP server on 127.0.0.1:<random-port>.
 *   3. On `listen`, we write daemon.json (pid, port, token) so clients
 *      can find us. We accept Bearer-token auth on every protected route.
 *   4. POST /ask → text/event-stream of {delta,thinking,tool,done,error}.
 *      One ask in flight per slot (CGPRO_DAEMON_SLOTS, default 1: one tab,
 *      one turn at a time); concurrent calls queue FIFO behind them
 *      (bounded depth + wait, C-092 / C-073 ADR003 p5). Extra slots are
 *      further tabs in the same Chrome profile (P-035 D23.0).
 *   5. POST /shutdown closes the browser, deletes daemon.json, exits.
 *
 * Failure model
 * -------------
 *   - browser context dies → we exit with code 1 (the wrapper writes a
 *     log line; user re-runs `cgpro daemon start`). We don't try to
 *     resurrect the browser silently because cookie/auth state may
 *     have changed and a clean restart is the honest fix.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, openSync, writeSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Browser, Page } from "patchright";
import { describeWindow, isP045LaneProfile, openSession, parkWindow, showWindow, type Session } from "../browser/session.js";
import { profileDir } from "../store/paths.js";
import { fetchAuthSessionInPage, goHome, isLoggedIn } from "../browser/chatgpt.js";
import {
  assertPreflightDraftSafe,
  clearComposer,
  currentConversationId,
  openConversation,
  readDeepResearchQuota,
  readLatestAssistantText,
  turnIsWorking,
  waitForComposerHydrated,
} from "../browser/conversation.js";
import { deepResearchQuota } from "../browser/deep-research-quota.js";
import { detectPlan, fetchMe, type MeResponse } from "../api/me.js";
import { archiveSavedConversation } from "../api/conversation-filing.js";
import { fetchModels, findProSlug, type ChatgptModel } from "../api/models.js";
import {
  runAskOnSession,
  runInteractionPreflight,
  type InteractionPreflightPhase,
  type AskOptions,
  type AskRunner,
} from "../core/orchestrator.js";
import {
  classifyInteractionFailure,
  type InteractionFailure,
  NotLoggedInError,
  PreflightDraftProtectedError,
  PreSubmitInteractionError,
  ProUsageLimitAfterSubmitError,
  ReplyStalledError,
  SubmittedTurnNotRenderedError,
} from "../errors.js";
import { SELECTORS, TURN_CRITICAL_SELECTORS, type SelectorSet } from "../browser/selectors.js";
import { summariseDomShape, type DomShapeInput, type DomShapeSummary } from "../browser/dom-shape.js";
import {
  clearDaemonInfo,
  DAEMON_FILE,
  DAEMON_LOG,
  writeDaemonInfo,
  type DaemonInfo,
  type AskRequest,
  type InteractionStatus,
  type PreflightRequest,
  type StatusResponse,
} from "./protocol.js";

const log = makeLogger();

/** The largest prompt /preflight will deliver-and-discard; real prompts run well under this. */
const PROBE_PROMPT_MAX_CHARS = 200_000;
// Reserve ten seconds inside the callers' existing 150s / 300s ceilings.
const PREFLIGHT_TIMEOUT_MS = 140_000;
const PROBE_PREFLIGHT_TIMEOUT_MS = 290_000;
const PREFLIGHT_CLOSE_TIMEOUT_MS = 10_000;
// P-035 2026-11-16. The lease a recycled tab's still-pending close holds.
const RECYCLE_CLOSING = "archive-recycle-closing";
// The lease a cancelled preflight holds until its cleanup is proven (P-035 2026-09-21).
const PREFLIGHT_QUARANTINED = "preflight-quarantined";
// P-035 2026-11-16. Closed, content-free vocabulary of the preflight
// quarantine and late-proof log lines. Nothing else is ever logged there.
type PreflightCancelCause = "timeout" | "disconnected";
type PreflightClosure = "awaiting_page" | "closing" | "verified" | "unverified" | "failed" | "no_page";
type PreflightSettlement = "pending" | "fulfilled" | "rejected";
type PreflightCustody = "held" | "lease_changed" | "page_changed" | "browser_lost" | "already_released";
type PreflightLateOutcome = "released" | "fenced";
function preflightCancelCause(
  code: "interaction_preflight_timeout" | "interaction_preflight_disconnected",
): PreflightCancelCause {
  return code === "interaction_preflight_timeout" ? "timeout" : "disconnected";
}
// The preflight diagnostic budget stays where it was (3s): the daemon-slots
// quarantine test's timing depends on it, and its whole point is a prompt 409.
const PREFLIGHT_DIAGNOSTIC_TIMEOUT_MS = 3_000;
const QUEUE_MAX = Math.max(1, Number(process.env.CGPRO_DAEMON_QUEUE_MAX) || 4);
const QUEUE_MAX_WAIT_MS = Math.max(1, Number(process.env.CGPRO_DAEMON_QUEUE_MAX_WAIT_MS) || 7_200_000);

export class QueueFullError extends Error {
  constructor(public readonly depth: number) {
    super(`queue full at depth ${depth}`);
  }
}

export class QueueWaitTimeoutError extends Error {
  constructor() {
    super("queue wait timed out");
  }
}

export class QueueCancelledError extends Error {
  constructor() {
    super("queue wait cancelled by client disconnect");
  }
}

export class BodyTimeoutError extends Error {
  constructor() {
    super("body read timed out");
  }
}

export class BodyTooLargeError extends Error {
  constructor() {
    super("body exceeds max size");
  }
}

class BodyDisconnectedError extends Error {
  constructor() {
    super("client disconnected before body was fully read");
  }
}

// C-092 P-026 xfam r1 H1: bounds on receiving the /ask body — these run
// BEFORE queue admission, so a client that never finishes its body can
// never occupy a queue slot (see handleAsk). Exported for tests.
export const BODY_READ_TIMEOUT_MS = Math.max(1, Number(process.env.CGPRO_DAEMON_BODY_TIMEOUT_MS) || 30_000);
export const BODY_MAX_BYTES = Math.max(1, Number(process.env.CGPRO_DAEMON_BODY_MAX_BYTES) || 20 * 1024 * 1024);

// P-035 2026-09-28 (vendor r39). Bounds on the read-only DOM shape probe.
// The settle budget is the 20s the brief allows for the page to render its
// conversation: wait for `main` (15s, best-effort) then let it sit for 5s so a
// streamed reply's markup is present before the single evaluate reads it.
const DOM_SHAPE_SETTLE_TIMEOUT_MS = 15_000;
const DOM_SHAPE_SETTLE_MS = 5_000;
/**
 * The SELECTORS keys the probe counts candidate-by-candidate. These are the
 * keys whose failure to resolve lost every answer on 2026-09-28 (`msgs=0/0`),
 * plus the markdown body and the action bar that travel with them.
 */
const DOM_SHAPE_CANDIDATE_KEYS: Array<keyof SelectorSet> = [
  "anyMessages",
  "assistantMessages",
  "assistantMarkdown",
  "assistantActionBar",
  "stopButton",
];
/** Fixed tag probes, all resolved inside `main` (or `document.body`). */
const DOM_SHAPE_TAG_PROBES = [
  "article",
  "section",
  '[class*="markdown"]',
  '[class*="prose"]',
  "h1, h2, h3, h4, h5, h6",
  "pre",
  "button",
];

/** `url_path_kind` for a page URL: a conversation lives under `/c/`. */
function urlPathIsConversation(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).pathname.includes("/c/");
  } catch {
    return false;
  }
}

// C-092 P-026 xfam r2 B1: bound only the PRE-response phase (receiving
// headers, then the request body) — Node clears both timers once the full
// request has arrived, so they never touch a long SSE response. The
// whole-connection idle timeout (`server.timeout`, applied in
// applyServerTimeouts) stays 0 so a quiet "thinking" gap mid-turn can't
// get killed.
export const HEADERS_TIMEOUT_MS = Math.max(1, Number(process.env.CGPRO_DAEMON_HEADERS_TIMEOUT_MS) || 60_000);
export const REQUEST_TIMEOUT_MS = Math.max(
  1,
  Number(process.env.CGPRO_DAEMON_REQUEST_TIMEOUT_MS) || HEADERS_TIMEOUT_MS + BODY_READ_TIMEOUT_MS + 30_000,
);

// C-092 P-026 xfam r2 B2: caps how many /ask bodies may be read
// concurrently BEFORE queue admission. Each reader can retain up to
// BODY_MAX_BYTES for up to BODY_READ_TIMEOUT_MS, so aggregate
// pre-admission memory is bounded to maxReaders * BODY_MAX_BYTES
// regardless of QUEUE_MAX (the queue guard only applies once a body has
// already been fully read — see handleAsk).
export class ReaderBudgetExceededError extends Error {
  constructor(public readonly active: number) {
    super(`pre-admission reader budget exceeded at ${active}`);
  }
}

export class PreAdmissionReaderBudget {
  private active = 0;
  constructor(private readonly maxReaders: number) {}

  get activeCount(): number {
    return this.active;
  }

  acquire(): void {
    if (this.active >= this.maxReaders) {
      throw new ReaderBudgetExceededError(this.active);
    }
    this.active++;
  }

  release(): void {
    if (this.active > 0) this.active--;
  }
}

export const PREADMIT_MAX_READERS = Math.max(1, Number(process.env.CGPRO_DAEMON_PREADMIT_MAX_READERS) || 4);

interface WaitingEntry {
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * Bounded FIFO admission for the browser lanes: up to `capacity` asks run
 * at once (one per slot, default 1), later arrivals queue in order behind
 * them. A new arrival is rejected
 * outright once the *waiting* line (not counting the one in flight) hits
 * maxDepth; a waiter that sits past maxWaitMs is rejected with a timeout
 * instead of running forever. An optional AbortSignal (wired to the
 * client's socket by the caller) lets a still-queued waiter cancel out
 * immediately on disconnect instead of holding its slot — and therefore
 * `depth` — until the timeout or its eventual (wasted) turn (C-092 F1).
 */
export class AskQueue {
  private waiting: WaitingEntry[] = [];
  private active = 0;

  constructor(
    private readonly maxDepth: number,
    private readonly maxWaitMs: number,
    private readonly capacity = 1,
  ) {}

  /** Requests currently waiting (excludes the one in flight, if any). */
  get depth(): number {
    return this.waiting.length;
  }

  /** True while every slot is running an ask (no free capacity). */
  get busy(): boolean {
    return this.active >= this.capacity;
  }

  tryAcquire(): boolean {
    if (this.busy || this.waiting.length > 0) return false;
    this.active++;
    return true;
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (this.waiting.length >= this.maxDepth) {
      return Promise.reject(new QueueFullError(this.waiting.length));
    }
    if (signal?.aborted) {
      return Promise.reject(new QueueCancelledError());
    }
    return new Promise<void>((resolve, reject) => {
      const entry: WaitingEntry = {
        resolve,
        timer: setTimeout(() => {
          if (this.removeWaiting(entry)) reject(new QueueWaitTimeoutError());
        }, this.maxWaitMs),
        signal,
      };
      if (signal) {
        entry.onAbort = () => {
          if (this.removeWaiting(entry)) reject(new QueueCancelledError());
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.waiting.push(entry);
      this.pump();
    });
  }

  release(): void {
    if (this.active > 0) this.active--;
    this.pump();
  }

  /** Removes a still-waiting entry and clears its timer/listener. Returns
   * false if it was already dequeued (active or resolved by pump). */
  private removeWaiting(entry: WaitingEntry): boolean {
    const idx = this.waiting.indexOf(entry);
    if (idx < 0) return false;
    this.waiting.splice(idx, 1);
    clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort);
    return true;
  }

  private pump(): void {
    while (!this.busy && this.waiting.length > 0) {
      const next = this.waiting.shift()!;
      clearTimeout(next.timer);
      if (next.signal && next.onAbort) next.signal.removeEventListener("abort", next.onAbort);
      this.active++;
      next.resolve();
    }
  }
}

/** One tab the daemon can run a turn on (P-035 D23.0). */
export interface SlotState {
  id: number;
  /** Slot 0 drives `session.page`; higher slots are created lazily and dropped once closed or crashed. */
  page: Page | null;
  /** Leased by an /ask, /preflight, /archive-saved, /discard-owned-draft or idle /reload. */
  busy: boolean;
  /**
   * Which handler holds the lease. A slot that is busy with no invocation and
   * no queue entry used to be indistinguishable from a live turn, and the
   * idle-only restart guard refused the lane for a reason that was not true
   * (P-035 2026-09-16).
   */
  leasedBy: string | null;
  askInFlight: boolean;
  currentInvocation: string | null;
  currentRunner: AskRunner | null;
  currentConversation: string | null;
  lastConversation: string | null;
  reloadConversation: string | null;
  interaction: InteractionStatus;
}

// Exported for the HTTP-level integration test (C-092 P-026 r2).
export interface ServerState {
  session: Session;
  browserLink?: LaneBrowserConnection;
  token: string;
  startedAt: Date;
  background: boolean;
  profile?: string;
  queue: AskQueue;
  readerBudget: PreAdmissionReaderBudget;
  // Slot 0's turn state lives on the server state itself (the shape the
  // facade tests build); slotsOf() exposes it as slots[0].
  askInFlight: boolean;
  currentInvocation: string | null;
  currentRunner: AskRunner | null;
  currentConversation: string | null;
  lastConversation: string | null;
  reloadConversation: string | null;
  interaction: InteractionStatus;
  account?: {
    email?: string;
    plan: string;
    proModelAvailable: boolean;
  };
  /**
   * When `account` was last read from the page (ms epoch). P-035 2026-09-21:
   * the probe used to run only once, at startup, so a lane whose entitlement
   * changed mid-life kept serving the old answer until its next restart. This
   * is what `/status` consults to decide whether to re-read.
   */
  accountProbedAt?: number;
  /** CGPRO_DAEMON_SLOTS clamped to 1..4; absent means 1. */
  maxSlots?: number;
  slots?: SlotState[];
  /** Slot whose turn finished most recently (status lastConversation, bare /reload). */
  lastFinishedSlot?: number;
}

export function daemonSlotCount(raw = process.env.CGPRO_DAEMON_SLOTS): number {
  return Math.min(4, Math.max(1, Math.trunc(Number(raw)) || 1));
}

export function createServerState(
  session: Session,
  opts: DaemonServerOptions,
  account?: ServerState["account"],
): ServerState {
  const maxSlots = daemonSlotCount();
  return {
    session,
    token: randomBytes(32).toString("hex"),
    startedAt: new Date(),
    background: opts.background ?? true,
    profile: opts.profile,
    queue: new AskQueue(QUEUE_MAX, QUEUE_MAX_WAIT_MS, maxSlots),
    readerBudget: new PreAdmissionReaderBudget(PREADMIT_MAX_READERS),
    askInFlight: false,
    currentInvocation: null,
    currentRunner: null,
    currentConversation: null,
    lastConversation: null,
    reloadConversation: null,
    interaction: { state: "unknown" },
    account,
    accountProbedAt: account ? Date.now() : undefined,
    maxSlots,
  };
}

/**
 * How long a cached capability probe may answer `/status` before it is re-read.
 *
 * P-035 2026-09-21. `proModelAvailable` gates routing to a paid lane, and it was
 * read exactly once, at daemon start: a lane could run for days on an
 * entitlement that had since been revoked. The refresh rides `/status` -- the
 * one place the value is served -- rather than adding a per-turn API call, and
 * the ceiling is 45 minutes so an hourly observer, or any consumer polling less
 * often than that, always sees a value at most one poll old.
 */
const ACCOUNT_PROBE_TTL_MS = Math.max(
  60_000,
  Number(process.env.CGPRO_ACCOUNT_PROBE_TTL_MS ?? 45 * 60_000) || 45 * 60_000,
);

type DaemonAccount = NonNullable<ServerState["account"]>;

/** Read the account's capability facts from the page this daemon already holds. */
async function probeAccountCapabilities(page: Page): Promise<DaemonAccount> {
  return (await readAccountCapabilities(page)).account;
}

/**
 * The capability read, plus whether it is EVIDENCE at all.
 *
 * P-035 2026-09-21, caught by a test rather than in production. A failed read and
 * a genuine revocation have the same shape: `proModelAvailable: false`. The
 * first refresh I wrote accepted either, so one transient blip would have
 * rewritten an entitled lane as unentitled and taken it out of routing --
 * a failed read turned into a fact, which is the same defect this project has
 * been unwinding all week, pointing the other way. `proved` is what lets the
 * refresh keep the previous answer instead.
 */
async function readAccountCapabilities(
  page: Page,
): Promise<{ account: DaemonAccount; proved: boolean }> {
  const auth = await fetchAuthSessionInPage(page);
  const { me, models } = await fetchDaemonAccountCapabilities(page);
  const proModelAvailable = findProSlug(models) !== null;
  const detectedPlan = detectPlan(me);
  const email = me?.email ?? auth?.user?.email;
  return {
    account: {
      email,
      // ChatGPT currently omits a plan label for this account while returning
      // the authenticated Pro model catalogue. The entitlement is the stronger
      // capability fact; never promote a known non-Pro label.
      plan: detectedPlan === "unknown" && proModelAvailable ? "pro" : detectedPlan,
      proModelAvailable,
    },
    // An authenticated identity AND a model catalogue that actually came back.
    // Either missing means this read says nothing about the account.
    proved: Boolean(email) && models.length > 0,
  };
}

/** Slot 0 as a view over the server state's own turn fields. */
function slotZero(state: ServerState): SlotState {
  return {
    id: 0,
    busy: false,
    leasedBy: null,
    get page() { return state.session.page; },
    set page(page: Page | null) { if (page) state.session.page = page; },
    get askInFlight() { return state.askInFlight; },
    set askInFlight(v) { state.askInFlight = v; },
    get currentInvocation() { return state.currentInvocation; },
    set currentInvocation(v) { state.currentInvocation = v; },
    get currentRunner() { return state.currentRunner; },
    set currentRunner(v) { state.currentRunner = v; },
    get currentConversation() { return state.currentConversation; },
    set currentConversation(v) { state.currentConversation = v; },
    get lastConversation() { return state.lastConversation; },
    set lastConversation(v) { state.lastConversation = v; },
    get reloadConversation() { return state.reloadConversation; },
    set reloadConversation(v) { state.reloadConversation = v; },
    get interaction() { return state.interaction; },
    set interaction(v) { state.interaction = v; },
  };
}

export function slotsOf(state: ServerState): SlotState[] {
  state.slots ??= [
    slotZero(state),
    ...Array.from({ length: (state.maxSlots ?? 1) - 1 }, (_, i): SlotState => ({
      id: i + 1,
      page: null,
      busy: false,
      leasedBy: null,
      askInFlight: false,
      currentInvocation: null,
      currentRunner: null,
      currentConversation: null,
      lastConversation: null,
      reloadConversation: null,
      interaction: { state: "unknown" },
    })),
  ];
  return state.slots;
}

/** First still-open slot page. Slot 0's page stays closed until its next lease. */
export function openSlotPage(slots: SlotState[]): Page | null {
  return slots.map((s) => s.page).find((p): p is Page => p != null && !p.isClosed()) ?? null;
}

/**
 * P-035 2026-09-21. The window posture follows the work.
 *
 * A lane's window must be minimised while the lane is idle -- four of them at once
 * must never appear in front of Maik -- but a minimised window is not drawn, and
 * the page inside it then crawls and sometimes never renders: measured on one lane
 * at 415x on `project-chat-surface` and 1600x on `project-navigation-lookup`
 * against the same page un-minimised. Hiding and rendering are disjoint on this
 * stack (minimising starves the page; headless is Cloudflare-challenged), so the
 * window is shown while its slot is leased and parked once the whole daemon is
 * idle (P-035 2026-09-23: parking on each release minimised a window a sibling
 * slot was still working in, and its screenshot then hung).
 *
 * Best-effort by construction. A posture that failed is strictly better than a
 * daemon that refused a turn, so this never throws and never blocks: it is fired
 * without await, on the same rule the diagnostics follow -- telemetry and posture
 * never gate capacity. Lanes started in front (`--no-background`, CGPRO_VISIBLE=1)
 * are already visible and are left alone; one of those being parked on release
 * would hide the very window Maik asked to see.
 */
function applyWorkPosture(state: ServerState, slot: SlotState, show: boolean): void {
  // P-045 G7: a lane's windows belong to bcp; lane mode never moves one.
  if (!state.background || state.session.lane) return;
  const page = slot.page;
  if (!page || page.isClosed()) return;
  let work: Promise<number | null>;
  try {
    const context = page.context();
    work = show ? showWindow(context, page) : parkWindow(context, page);
  } catch {
    // A lease must never fail because its window could not be touched.
    return;
  }
  // P-035 2026-09-23. Which window each slot lives in, timestamped beside the
  // lease lines, so whether slots share a window is read off ordinary traffic.
  void work
    .then((windowId) => {
      if (windowId !== null) log.info(`slot window slot=${slot.id} window=${windowId} state=${show ? "normal" : "minimized"}`);
      else log.error(`slot window posture failed slot=${slot.id} want=${show ? "normal" : "minimized"} (reason on stderr)`);
    })
    .catch(() => undefined);
}

/**
 * Leases the lowest free slot, or the lowest free one `prefer` admits. Callers
 * hold queue capacity first, so one is always free. A preference only chooses
 * among FREE slots; it never waits for, or takes, a busy one.
 */
function leaseSlot(state: ServerState, reason: string, prefer?: (slot: SlotState) => boolean): SlotState {
  const free = slotsOf(state).filter((s) => !s.busy);
  const slot = (prefer && free.find(prefer)) || free[0];
  if (!slot) throw new Error("no free slot despite free capacity");
  slot.busy = true;
  slot.leasedBy = reason;
  applyWorkPosture(state, slot, true);
  log.info(`slot leased slot=${slot.id} by=${reason}`);
  return slot;
}

/**
 * Releases a lease and says why, so a lease and its release pair up in the log
 * instead of leaving an absence to interpret (P-035 2026-09-16). Additive: the
 * flag is cleared exactly as before.
 */
function releaseSlot(state: ServerState, slot: SlotState, reason: string): void {
  slot.busy = false;
  slot.leasedBy = null;
  // Park only when nothing is working: a sibling slot may share this window,
  // and parking it under a busy slot starved that slot's page (P-035 2026-09-23).
  // A quarantined preflight slot stays busy for the process's life and must not
  // hold every other window up forever (P-035 2026-09-23 review). Nor may a
  // recycled tab whose close outlived its bound (P-035 2026-11-16).
  if (!slotsOf(state).some((s) => s.busy && s.leasedBy !== PREFLIGHT_QUARANTINED && s.leasedBy !== RECYCLE_CLOSING)) {
    for (const idle of slotsOf(state)) applyWorkPosture(state, idle, false);
  }
  log.info(`slot released slot=${slot.id} by=${reason}`);
}

/** The slot's page; slots 1..N-1 are opened on first use with the daemon start checks. */
async function slotPage(
  state: ServerState,
  slot: SlotState,
  capture?: (page: Page) => void,
): Promise<Page> {
  if (state.browserLink?.failure) throw state.browserLink.failure;
  if (slot.page && !slot.page.isClosed()) {
    capture?.(slot.page);
    return slot.page;
  }
  const page = await state.session.context.newPage();
  // P-045 G7: a lane browser outlives the daemon, so its slot tabs close with the session.
  state.session.adopt?.(page);
  // Publish ownership before navigation/authentication, which may themselves hang.
  slot.page = page;
  capture?.(page);
  // A page opened inside a lease must be shown for that lease; leaseSlot's show
  // ran before the page existed. ponytail: shown twice because the session's
  // park-on-create listener races the first show; a per-window posture queue if
  // the order ever flaps after the second one.
  if (slot.busy) applyWorkPosture(state, slot, true);
  try {
    await goHome(page);
    if (!(await isLoggedIn(page, 8_000))) throw new NotLoggedInError();
    if (slot.busy) applyWorkPosture(state, slot, true);
  } catch (err) {
    await page.close().catch(() => undefined);
    throw err;
  }
  page.once("crash", () => {
    if (slot.page === page) slot.page = null;
  });
  slot.page = page;
  return page;
}

/** True only when `page` is open and its URL names exactly `conversationId`; any read failure is false. */
function pageShowsConversation(page: Page | null, conversationId: string): boolean {
  try {
    return page != null && !page.isClosed() && currentConversationId(page) === conversationId;
  } catch {
    return false;
  }
}

/**
 * P-035 2026-11-16. Recycle the tab of a conversation whose output is durably
 * saved and whose archival /archive-saved just verified, so a long-lived lane
 * stops retaining heavy finished conversation pages. Only the browser TAB is
 * closed: the browser and its context stay warm (P-045 decision090), the
 * conversation is never deleted or unarchived, and the next lease of this slot
 * transparently reopens a page through `slotPage` (slot 0 rebinding
 * `session.page` through its setter).
 *
 * Deliberately narrow. Runs while the archive lease is still held and closes
 * only when every check holds, re-checked after each awaited inspection:
 *   - the slot still holds this archive lease and this exact page, which the
 *     daemon itself opened (slot 0's session page or a `slotPage` tab);
 *   - the page URL still names exactly the archived conversation, so a page
 *     merely borrowed as an API transport for another conversation stays;
 *   - no ask on this slot, no other busy slot (quarantine included) and no
 *     queued work;
 *   - no generation is observed and the content-free composer guard PROVES the
 *     composer empty; a draft, an unknown shape or any read failure keeps it.
 * Slot 0 of a private (non-lane) profile is never closed: it is that persistent
 * context's primary page, and `browserConnected` reads it when the context has
 * no Browser handle. Unsaved, failed or ambiguous outputs never reach here and
 * keep their pages.
 *
 * Never throws and is bounded by PREFLIGHT_CLOSE_TIMEOUT_MS: the archive answer
 * was already sent, so a cleanup failure is logged content-free and changes
 * nothing about it.
 *
 * Custody. Returns true when the caller must release the archive lease and its
 * queue capacity as usual. An inspection that outlives the bound is abandoned
 * and can no longer start a close. A close that already STARTED cannot be
 * abandoned: a late close would interrupt whatever ask reused the page. That
 * slot is then held as RECYCLE_CLOSING -- busy, its queue capacity still held,
 * so no ask can lease it or overcount capacity -- and this function returns
 * false; the lease and capacity are released exactly once, only when the close
 * itself settles (resolved, rejected, or the browser gone). A close that never
 * settles keeps the slot quarantined, like an unproven preflight close.
 */
async function recycleArchivedPage(
  state: ServerState,
  slot: SlotState,
  page: Page,
  conversationId: string,
): Promise<boolean> {
  let abandoned = false;
  // Asserted, not inferred: `work` assigns it, which control flow cannot see.
  let closing = null as Promise<void> | null;
  const blocker = (): string | null => {
    if (abandoned) return "timeout";
    if (state.browserLink?.failure) return "browser_link";
    if (!slot.busy || slot.leasedBy !== "archive") return "lease";
    if (slot.page !== page || page.isClosed()) return "page_changed";
    if (slot.id === 0 && !state.session.lane) return "primary_page";
    if (slot.askInFlight || slot.currentInvocation !== null) return "ask";
    if (slotsOf(state).some((s) => s !== slot && s.busy)) return "sibling_busy";
    if (state.queue.depth > 0) return "queued";
    if (!pageShowsConversation(page, conversationId)) return "not_target";
    return null;
  };
  const work = async (): Promise<string> => {
    let reason = blocker();
    if (reason) return reason;
    let working: boolean;
    try {
      working = await turnIsWorking(page);
    } catch {
      return "working_unknown";
    }
    if (working) return "generating";
    if ((reason = blocker())) return reason;
    try {
      // No owned proof: admits only a composer proven empty. Its refusal line
      // is already content-free; an evaluation failure is a refusal too.
      await assertPreflightDraftSafe(page);
    } catch {
      return "composer_unproven";
    }
    if ((reason = blocker())) return reason;
    try {
      // Published synchronously with the call, so the timeout path below sees
      // a started close in the same tick it would otherwise abandon.
      closing = page.close({ runBeforeUnload: false });
      await closing;
    } catch {
      return "close_failed";
    }
    if (!page.isClosed()) return "close_unverified";
    forgetClosedPage(slot, page);
    return "recycled";
  };
  const outcome = await withTimeout(work().catch(() => "inspect_failed"), PREFLIGHT_CLOSE_TIMEOUT_MS, "timeout");
  if (outcome === "timeout") {
    // Same tick as the check: from here no inspection can start a close.
    abandoned = true;
    if (closing) {
      holdUntilCloseSettles(state, slot, page, closing);
      return false;
    }
  }
  if (outcome === "recycled") log.info(`archived page recycled slot=${slot.id}`);
  else if (["close_failed", "close_unverified", "inspect_failed", "timeout"].includes(outcome)) {
    log.error(`archived page recycle failed slot=${slot.id} reason=${outcome}`);
  } else log.info(`archived page kept slot=${slot.id} reason=${outcome}`);
  return true;
}

/** Slots 1..N-1 drop a closed page; slot 0's setter ignores null and `slotPage` recognises its closed page instead. */
function forgetClosedPage(slot: SlotState, page: Page): void {
  if (page.isClosed() && slot.id !== 0 && slot.page === page) slot.page = null;
}

/**
 * Keeps the archive lease and its queue capacity on a slot whose recycle close
 * started but outlived its bound, and hands both back exactly once when that
 * close settles. Until then the slot is busy, so no ask leases it and the dying
 * page can never be handed out or interrupted by the late close. Content-free.
 */
function holdUntilCloseSettles(state: ServerState, slot: SlotState, page: Page, closing: Promise<void>): void {
  slot.leasedBy = RECYCLE_CLOSING;
  log.error(`archived page recycle failed slot=${slot.id} reason=close_pending`);
  void closing
    .then(() => "settled", () => "rejected")
    .then((how) => {
      // Defensive: only the custody this function took is ever released.
      if (!slot.busy || slot.leasedBy !== RECYCLE_CLOSING) return;
      forgetClosedPage(slot, page);
      log.info(`archived page late close ${how} slot=${slot.id} closed=${page.isClosed()}`);
      releaseSlot(state, slot, "archive-recycle-settled");
      state.queue.release();
    })
    .catch(() => undefined);
}

/** What a runner sees as its session: the daemon session for slot 0, a page-bound view otherwise. */
function slotSession(state: ServerState, slot: SlotState, page: Page): Session {
  if (slot.id === 0) return state.session;
  return {
    context: state.session.context,
    page,
    close: async () => {
      throw new Error("slot sessions are not closable");
    },
  };
}

/** Conversation of the slot's in-flight turn: the first stream event, else the page URL. */
function activeConversation(slot: SlotState): string | null {
  return slot.currentConversation ?? (slot.askInFlight && slot.page ? currentConversationId(slot.page) : null);
}

const INTERACTION_RANK: Record<InteractionStatus["state"], number> = { unknown: 0, ready: 1, degraded: 2 };

/** Worst-of across slots: degraded > ready > unknown; the latest checkedAt wins a tie. */
function worstInteraction(slots: SlotState[]): InteractionStatus {
  return slots.map((s) => s.interaction).reduce((worst, next) => {
    const rank = INTERACTION_RANK[next.state] - INTERACTION_RANK[worst.state];
    return rank > 0 || (rank === 0 && (next.checkedAt ?? "") > (worst.checkedAt ?? "")) ? next : worst;
  });
}

// C-092 P-026 xfam r2 B1: extracted so a lightweight integration test can
// exercise the real timeout behavior against a bare http.Server, without
// needing the browser/session stack runDaemonServer depends on.
//
// `server.headersTimeout`/`server.requestTimeout` are set below for
// defense-in-depth, but the ACTUAL enforcement is the manual
// `socket.setTimeout()` on each raw connection: a standalone repro
// against this runtime (Node v26.5.0) showed the built-in properties
// (set either post-construction or via the createServer() options
// object) never fire — not even after 6s against a 150ms/2000ms
// config — while `net.Socket#setTimeout()` fires reliably both stand
// alone and inside an http.Server's "connection" handler. Ground-truth
// over recall: don't rely on a built-in that verifiably does nothing
// here. The bound is re-armed after each response finishes so a
// reused keep-alive connection's NEXT request headers are covered too.
export function applyServerTimeouts(server: import("node:http").Server): void {
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  // Whole-connection idle timeout and keep-alive linger stay disabled —
  // long Pro turns may stream text sporadically across the SSE channel,
  // and we'd rather rely on waitTurnComplete's deadline than the
  // http.Server killing the response.
  server.timeout = 0;
  server.keepAliveTimeout = 0;

  server.on("connection", (socket) => {
    socket.setTimeout(HEADERS_TIMEOUT_MS, () => socket.destroy());
  });
  server.on("request", (req, res) => {
    // Headers are fully parsed once "request" fires — release the
    // header-phase bound so it can't kill a (separately app-bounded)
    // slow body read or a long-running SSE response.
    req.socket.setTimeout(0);
    res.on("finish", () => {
      if (!req.socket.destroyed) {
        req.socket.setTimeout(HEADERS_TIMEOUT_MS, () => req.socket.destroy());
      }
    });
  });
}

export interface DaemonServerOptions {
  /** Stay in the foreground (don't redirect stdio). Used in dev. */
  foreground?: boolean;
  background?: boolean;
  profile?: string;
  /** Force a port instead of letting the OS pick. */
  port?: number;
}

export async function fetchDaemonAccountCapabilities(
  page: Page,
  attempts = 3,
  fetchers: {
    me: (page: Page) => Promise<MeResponse | null>;
    models: (page: Page) => Promise<ChatgptModel[]>;
  } = { me: fetchMe, models: fetchModels },
): Promise<{ me: MeResponse | null; models: ChatgptModel[] }> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const [me, models] = await Promise.all([
        fetchers.me(page),
        fetchers.models(page),
      ]);
      return { me, models };
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await page.waitForTimeout(1_000);
    }
  }
  throw lastError;
}

export async function closeDaemonSessionBeforeExit(
  session: Session,
  exit: (code: number) => never = process.exit,
  profile?: string,
  exitCode = 0,
): Promise<never> {
  try {
    await closeDaemonSession(session, profile);
  } catch (error) {
    if (!session.lane || exitCode === 0) throw error;
    // A lost CDP link can also reject close(). It must not leave this dead
    // daemon registered, and it never authorizes killing bcp's browser.
    log.warn(`lane session cleanup failed: ${(error as Error).message}`);
    clearDaemonInfo(process.pid);
  }
  return exit(exitCode);
}

const CLOSED_BROWSER_ERROR = "Target page, context or browser has been closed";

/** One terminal link loss, shared by the event and request-error paths. */
export class LaneBrowserConnection {
  private readonly controller = new AbortController();
  private readonly requests = new Set<Promise<void>>();
  private disposed = false;
  failure?: Error;
  closing?: Promise<void>;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  constructor(
    private readonly state: ServerState,
    private readonly browser: Browser,
    private readonly stop: () => Promise<void>,
  ) {
    browser.on("disconnected", this.onDisconnected);
    // The connection may have dropped during the startup authentication probe.
    if (!browser.isConnected()) this.lose();
  }

  private readonly onDisconnected = (): void => { this.lose(); };

  dispose(): void {
    this.disposed = true;
    this.browser.off("disconnected", this.onDisconnected);
  }

  private lose(): void {
    if (this.disposed || this.failure) return;
    this.failure = new Error(`lane browser link lost (${this.state.session.lane}); daemon is exiting`);
    log.error(`lane browser link lost lane=${this.state.session.lane}; exiting code=1`);
    this.controller.abort();
    this.closing = (async () => {
      // Handlers race their browser work against the loss signal, send their
      // error, and release leases before session cleanup or process exit.
      await Promise.all([...this.requests]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      this.dispose();
      await this.stop();
    })();
  }

  loseIfClosed(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes(CLOSED_BROWSER_ERROR) &&
        (!this.browser.isConnected() || message.startsWith("browserContext."))) this.lose();
    return Boolean(this.failure);
  }

  async request(work: () => Promise<void>): Promise<void> {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    this.requests.add(finished);
    try {
      await work();
    } finally {
      this.requests.delete(finished);
      finish();
    }
  }

  async race<T>(work: Promise<T>): Promise<T> {
    let onLoss!: () => void;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          onLoss = () => reject(this.failure);
          if (this.failure) onLoss();
          else this.controller.signal.addEventListener("abort", onLoss, { once: true });
        }),
      ]);
    } finally {
      this.controller.signal.removeEventListener("abort", onLoss);
    }
  }
}

function withBrowserConnection<T>(state: ServerState, work: Promise<T>): Promise<T> {
  return state.browserLink ? state.browserLink.race(work) : work;
}

function browserConnected(state: ServerState): boolean {
  if (state.browserLink?.failure) return false;
  // Persistent contexts may have no Browser handle. Lane contexts always do.
  return state.session.context?.browser?.()?.isConnected() ?? !state.session.page.isClosed();
}

/**
 * Bound on a graceful browser close. P-035 2026-10-14, 8ebb7404: a wedged
 * browser blocked the stop and the retry; load average ~130 on 20 cores. The
 * stop endpoint awaited `session.close()` on a browser that never closed, so
 * the caller's retry never ran and the old daemon lingered until the watchdog.
 */
export const SESSION_CLOSE_TIMEOUT_MS = 20_000;

export async function closeDaemonSession(
  session: Session,
  profile?: string,
  killBrowsers: (profilePath: string) => number[] = killProfileBrowsers,
): Promise<void> {
  const closing = session.close();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), SESSION_CLOSE_TIMEOUT_MS);
  });
  try {
    const outcome = await Promise.race([closing.then(() => "closed" as const), bound]);
    if (outcome === "timeout") {
      // The abandoned close may still settle later; it must not surface as an
      // unhandled rejection once the process has moved on.
      closing.catch(() => {});
      if (session.lane) {
        // P-045 G7: the lane browser belongs to bcp. Dropping our websocket is
        // all a lane close does, so a slow one is abandoned, never killed.
        log.warn(`lane session close exceeded ${SESSION_CLOSE_TIMEOUT_MS}ms; abandoned, lane browser left running (${session.lane})`);
      } else {
        const dir = profileDir(profile);
        log.warn(
          `browser close exceeded ${SESSION_CLOSE_TIMEOUT_MS}ms; SIGKILL browser processes of profile=${dir}`,
        );
        const killed = killBrowsers(dir);
        log.warn(`killed browser pids=[${killed.join(",")}] profile=${dir}`);
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
  clearDaemonInfo(process.pid);
}

/**
 * SIGKILL every browser process launched on this exact profile. A persistent
 * patchright context exposes no browser process handle (`context.browser()`
 * is null for launchPersistentContext), so the profile is matched on the
 * exact `--user-data-dir=<path>` argument Playwright passes at launch. Only
 * the browser process carries it; its helpers exit with it. Returns the pids
 * signalled. Shared by the bounded session close and `cgpro daemon stop`.
 */
export function killProfileBrowsers(
  profilePath: string,
  deps: {
    listProcesses?: () => string;
    kill?: (pid: number, signal: NodeJS.Signals) => void;
  } = {},
): number[] {
  const listProcesses =
    deps.listProcesses ??
    (() => execFileSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf-8", timeout: 10_000 }));
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  // P-045 G7: never signal a bcp-owned lane browser, whatever profile was configured.
  if (isP045LaneProfile(profilePath)) {
    log.warn(`refusing to kill browsers of P-045 lane profile ${profilePath}; bcp owns that browser`);
    return [];
  }
  const flag = `--user-data-dir=${profilePath}`;
  let listing: string;
  try {
    listing = listProcesses();
  } catch (error) {
    log.warn(`browser process listing failed: ${(error as Error).message}`);
    return [];
  }
  const killed: number[] = [];
  for (const line of listing.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const args = match[2];
    if (pid === process.pid) continue;
    const at = args.indexOf(flag);
    if (at < 0) continue;
    if (isP045LaneProfile(args)) continue;
    // Exact argument: the next character ends the argv token, so a sibling
    // profile whose path merely starts with this one is never matched.
    const next = args.charAt(at + flag.length);
    if (next !== "" && next !== " ") continue;
    try {
      kill(pid, "SIGKILL");
      killed.push(pid);
    } catch {
      /* already gone */
    }
  }
  return killed;
}

export async function runDaemonServer(opts: DaemonServerOptions = {}): Promise<void> {
  log.info(`daemon-server starting (pid=${process.pid})`);

  // CGPRO_HEADLESS=1 launches headless. The daemon itself stays headed when the
  // variable is absent; P-035's ensure_cgpro_running.sh sets it to 1 by default
  // since 2026-10-05 (G6), after the UA and screen fingerprint fixes in session.ts
  // passed screening with real Pro turns.
  const headless = process.env.CGPRO_HEADLESS === "1";
  const session = await openSession({
    headed: !headless,
    profilePath: opts.profile,
    background: opts.background ?? true,
  });
  if (session.lane) {
    // P-045 G7 (D3): lanes run headed and bcp starts them; CGPRO_HEADLESS has no say.
    log.info(`attached to P-045 lane browser ${session.lane}; window posture off${headless ? ", CGPRO_HEADLESS ignored" : ""}`);
  } else if (headless) log.info("launched HEADLESS (CGPRO_HEADLESS=1)");

  // Install before authentication: a link drop can also strand a startup probe.
  // Lane/headless sessions never move windows; bcp owns lane window posture.
  const state = createServerState(session, headless || session.lane ? { ...opts, background: false } : opts);
  let closeListener = (): void => {};
  if (session.lane) {
    state.browserLink = new LaneBrowserConnection(state, session.context.browser()!, async () => {
      closeListener();
      await closeDaemonSessionBeforeExit(session, process.exit, opts.profile, 1);
    });
    if (state.browserLink.failure) return;
  }

  let account: { email?: string; plan: string; proModelAvailable: boolean };
  try {
    account = await withBrowserConnection(state, (async () => {
      log.info("session open, going home…");
      await goHome(session.page);
      // Chromium still prefixes the product with "Headless" when the headless
      // switch is set, so the UA is the single cheapest fingerprint fact worth
      // having in the log. Recorded on every start, not only headless ones: a
      // baseline you did not capture before the change is not a baseline.
      const userAgent = await session.page
        .evaluate(() => navigator.userAgent)
        .catch(() => "unreadable");
      log.info(`userAgent=${userAgent}`);
      if (!(await isLoggedIn(session.page, 8_000))) {
        // "not logged in" is where this daemon refuses to start, and on its own
        // it cannot tell apart an expired profile, an anonymous /api/auth/session
        // and an edge challenge holding the page. isLoggedIn already polled for
        // 8s, so slowness is not the explanation by the time we get here; say
        // what was actually on the page instead of leaving the next reader to
        // guess. Every probe is best-effort: diagnostics must not mask the
        // original refusal.
        const url = session.page.url();
        const title = await session.page.title().catch(() => "unreadable");
        const probe = await fetchAuthSessionInPage(session.page).catch(() => null);
        const identity = probe?.user?.id ? `user_id=${probe.user.id}` : "no user in session payload";
        log.error(
          `not logged in — refusing to start daemon (url=${url} title="${title}" ${identity})`,
        );
        throw new NotLoggedInError();
      }
      return await probeAccountCapabilities(session.page);
    })());
  } catch (error) {
    if (state.browserLink?.loseIfClosed(error)) return;
    state.browserLink?.dispose();
    // A failed pre-listener probe used to terminate Node while Chrome still
    // owned the persistent profile. Chrome then marked the profile as crashed
    // and showed "Restore pages?" on the next start.
    await session.close().catch(() => {});
    throw error;
  }
  log.info("auth verified, starting http listener");
  state.account = account;
  state.accountProbedAt = Date.now();

  const server = createServer((req, res) => {
    handleRequest(req, res, state).catch((err: unknown) => {
      log.error(`unhandled: ${(err as Error).message}`);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal" }));
      }
    });
  });
  applyServerTimeouts(server);
  closeListener = () => { if (server.listening) server.close(); };

  // Bind on loopback only; the token covers same-host adversaries.
  server.listen(opts.port ?? 0, "127.0.0.1", () => {
    if (state.browserLink?.failure) return;
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const info: DaemonInfo = {
      version: 1,
      pid: process.pid,
      port,
      token: state.token,
      startedAt: state.startedAt.toISOString(),
      profile: opts.profile,
      background: session.lane ? false : opts.background ?? true,
    };
    writeDaemonInfo(info);
    log.info(`listening on 127.0.0.1:${port} slots=${state.maxSlots}`);
  });

  // Graceful shutdown on common signals.
  const shutdown = async (signal: string): Promise<never> => {
    // Attribution (P-035 2026-09-16): the signal name alone cannot say
    // whether a live turn was killed or who asked. The parent pid is the
    // sender in the common cases (launchd, a shell, a supervisor), and the
    // in-flight count says what was lost.
    const inFlight = slotsOf(state).filter((slot) => slot.busy).length;
    log.info(
      `received ${signal} file=${DAEMON_FILE} ppid=${process.ppid} in_flight=${inFlight} — shutting down`,
    );
    state.browserLink?.dispose();
    server.close();
    return closeDaemonSessionBeforeExit(session, process.exit, opts.profile, state.browserLink?.failure ? 1 : 0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

export async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  state: ServerState,
): Promise<void> {
  const pathname = new URL(req.url ?? "/", "http://127.0.0.1/").pathname;
  const work = () => handleDaemonRequest(req, res, state);
  if (state.browserLink && ["/ask", "/preflight", "/archive-saved"].includes(pathname)) {
    await state.browserLink.request(work);
  } else await work();
}

async function handleDaemonRequest(
  req: IncomingMessage,
  res: ServerResponse,
  state: ServerState,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1/");
  const method = req.method ?? "GET";

  // Healthz is the only un-authed route — clients use it to confirm
  // "this port belongs to a cgpro daemon" before sending the token.
  if (method === "GET" && url.pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ daemon: "cgpro", version: 1, queueDepth: state.queue.depth, browserConnected: browserConnected(state) }));
    return;
  }

  if (!hasValidToken(req, state.token)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  if (state.browserLink?.failure && !(method === "GET" && url.pathname === "/status")) {
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "lane_browser_disconnected", message: state.browserLink.failure.message }));
    return;
  }

  // P-035 2026-09-16: a selector audit that runs on the page this process
  // already holds. `cgpro doctor` opens its own browser against the profile and
  // could not authenticate on a profile this daemon authenticates on, so it
  // audited the login page and reported every selector broken. Counting is
  // read-only -- no click, no type -- so it is safe beside a live turn, and the
  // in-flight count is returned so a caller knows what it audited.
  if (method === "GET" && url.pathname === "/selectors") {
    const slots = slotsOf(state);
    const page = openSlotPage(slots);
    if (!page) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "no_page", detail: "no slot holds an open page" }));
      return;
    }
    const results: Array<{ key: string; candidates: string[]; firstWorking: number }> = [];
    for (const key of Object.keys(SELECTORS) as Array<keyof SelectorSet>) {
      const candidates = SELECTORS[key];
      let firstWorking = -1;
      for (let i = 0; i < candidates.length; i++) {
        try {
          const count = await page.locator(candidates[i]).first().count();
          if (count > 0) {
            firstWorking = i;
            break;
          }
        } catch {
          /* try next */
        }
      }
      results.push({ key: key.toString(), candidates, firstWorking });
    }
    const inFlight = slots.filter((slot) => slot.busy).length;
    // A bare lane page legitimately resolves fewer than half of these keys: no
    // conversation is open, no tools popover, no Projects directory. Only a
    // TURN_CRITICAL_SELECTORS miss is drift, so the caller can act on it
    // (P-035 2026-09-16).
    const missingCritical = results
      .filter((result) => result.firstWorking === -1)
      .map((result) => result.key)
      .filter((key) => TURN_CRITICAL_SELECTORS.some((critical) => critical.toString() === key));
    const fallback = results.filter((result) => result.firstWorking > 0).length;
    const resolved = results.filter((result) => result.firstWorking === 0).length;
    // P-035 2026-09-21. Every unresolved key on a live page has two readings --
    // "the page is not the app" and "the audit ran before the app rendered" --
    // and they are indistinguishable from the counts alone. The identity read
    // says which, so a reading taken mid-load cannot be mistaken for a finding.
    const pageIdentity = await withTimeout(describePageIdentity(page), IDENTITY_TIMEOUT_MS, "page identity timed out");
    log.info(
      `selector audit served file=${DAEMON_FILE} in_flight=${inFlight} ` +
        `resolved=${resolved}/${results.length} absent=${results.length - resolved - fallback} ` +
        `fallback=${fallback} critical_missing=${missingCritical.length} ${pageIdentity}`,
    );
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true, inFlight, results, critical: TURN_CRITICAL_SELECTORS, missingCritical, pageIdentity,
    }));
    return;
  }

  // P-035 2026-09-28 (vendor r39). Read-only, content-free DOM shape probe of one
  // existing conversation.
  //
  // On 2026-09-28 every answer was lost: a turn was answered by ChatGPT while
  // the heartbeat read `msgs=0/0`, because none of SELECTORS.anyMessages /
  // SELECTORS.assistantMessages matched the current conversation markup. The
  // audit above can only say a selector stopped resolving; it cannot say what
  // the markup became. This route opens one conversation id on an idle slot and
  // returns the new markup's SHAPE -- names, counts, lengths and a small
  // whitelist of enumerated attribute values, never text -- so the selector fix
  // can be written from evidence instead of a guess.
  //
  // It navigates, so it must hold the lane exactly like the /reload idle path:
  // same queue admission, same lease, same release in `finally`. It changes no
  // selector and no turn logic; it only reads.
  if (method === "POST" && url.pathname === "/dom-shape") {
    let body: { conversationId?: string } | null;
    try {
      state.readerBudget.acquire();
    } catch (err) {
      if (err instanceof ReaderBudgetExceededError) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "reader_budget_exceeded", active: err.active }));
        return;
      }
      throw err;
    }
    try {
      body = await readJsonBody<{ conversationId?: string }>(req);
    } catch (err) {
      const status = err instanceof BodyTimeoutError ? 408 : err instanceof BodyTooLargeError ? 413 : 400;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: status === 408 ? "body_timeout" : status === 413 ? "body_too_large" : "invalid_request" }));
      return;
    } finally {
      state.readerBudget.release();
    }
    // Unlike /reload, the conversation id is the whole request: the probe has
    // nothing to open without it. Same shape check, no fallback to the slot's
    // last conversation.
    const requested = body?.conversationId?.trim();
    if (!requested || !/^[0-9a-f-]{36}$/i.test(requested)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_conversation_id" }));
      return;
    }
    const slots = slotsOf(state);
    const slot = slots.find((candidate) => !candidate.busy);
    if (!slot || !state.queue.tryAcquire()) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "busy" }));
      return;
    }
    slot.busy = true;
    slot.leasedBy = "dom-shape";
    applyWorkPosture(state, slot, true);
    log.info(`slot leased slot=${slot.id} by=dom-shape`);
    try {
      const page = await slotPage(state, slot);
      await page.goto(`https://chatgpt.com/c/${requested}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("main", { timeout: DOM_SHAPE_SETTLE_TIMEOUT_MS }).catch(() => undefined);
      await page.waitForTimeout(DOM_SHAPE_SETTLE_MS);
      const input: DomShapeInput = {
        conversationPath: urlPathIsConversation(page.url()),
        candidates: DOM_SHAPE_CANDIDATE_KEYS.map((key) => ({
          key: key.toString(),
          selectors: SELECTORS[key],
        })),
        tagProbes: DOM_SHAPE_TAG_PROBES,
      };
      // ONE evaluate, and it returns only counts, names, lengths and sanitised
      // enumerated values (see browser/dom-shape.ts).
      const summary: DomShapeSummary = await page.evaluate(summariseDomShape, input);
      log.info(
        `dom-shape probe conversation=${requested.slice(0, 8)} url_path_kind=${summary.url_path_kind} ` +
          `data_attrs=${summary.data_attr_names.length} testids=${summary.testids.length} ` +
          `roles=${summary.roles.length} author_roles=${summary.author_roles.length} ` +
          `conversation_roles=${summary.conversation_roles.length} units=${summary.units.length} ` +
          `turn_containers=${summary.turn_containers.length} ` +
          `candidate_matches=${summary.candidates.reduce(
            (n, entry) => n + entry.matches.filter((match) => match.count > 0).length,
            0,
          )}`,
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(summary));
    } catch (error) {
      // The probe is a diagnostic, so it may fail; it may never leak a page's
      // text on the way out. Only a single-line, bounded error message travels.
      const message = String((error as Error)?.message ?? "unknown error")
        .replace(/\s+/g, " ")
        .slice(0, 200);
      log.error(`dom-shape probe failed conversation=${requested.slice(0, 8)}: ${message}`);
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "dom_shape_failed", detail: message }));
      }
    } finally {
      releaseSlot(state, slot, "dom-shape");
      state.queue.release();
    }
    return;
  }

  // P-035 2026-10-03 G4-A. Read ChatGPT's own Deep Research counter on an idle
  // slot: home composer, tools popover, the Deep research row's text, Escape.
  // It never clicks the row, never types and never submits. Lane admission is
  // exactly /dom-shape's: reader budget, a free slot, the queue, a lease
  // released in `finally`, and 409 `busy` otherwise.
  if (method === "POST" && url.pathname === "/deep-research-quota") {
    try {
      state.readerBudget.acquire();
    } catch (err) {
      if (err instanceof ReaderBudgetExceededError) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "reader_budget_exceeded", active: err.active }));
        return;
      }
      throw err;
    }
    try {
      // No field is read; the body is drained under the same bounds.
      await readJsonBody<Record<string, unknown>>(req);
    } catch (err) {
      const status = err instanceof BodyTimeoutError ? 408 : err instanceof BodyTooLargeError ? 413 : 400;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: status === 408 ? "body_timeout" : status === 413 ? "body_too_large" : "invalid_request" }));
      return;
    } finally {
      state.readerBudget.release();
    }
    const slots = slotsOf(state);
    const slot = slots.find((candidate) => !candidate.busy);
    if (!slot || !state.queue.tryAcquire()) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "busy" }));
      return;
    }
    slot.busy = true;
    slot.leasedBy = "deep-research-quota";
    applyWorkPosture(state, slot, true);
    log.info(`slot leased slot=${slot.id} by=deep-research-quota`);
    try {
      const page = await slotPage(state, slot);
      const quota = await readDeepResearchQuota(page);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(quota));
    } catch (error) {
      const message = String((error as Error)?.message ?? "unknown error")
        .replace(/\s+/g, " ")
        .slice(0, 200);
      log.error(`deep-research quota read failed: ${message}`);
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "deep_research_quota_failed", detail: message }));
      }
    } finally {
      releaseSlot(state, slot, "deep-research-quota");
      state.queue.release();
    }
    return;
  }

  if (method === "GET" && url.pathname === "/status") {
    const slots = slotsOf(state);
    const busySlots = slots.filter((s) => s.busy).length;
    // P-035 2026-09-21. Re-read the capability facts when they are stale, and
    // only while the lane is provably idle: the probe drives the page this
    // daemon holds, and `/status` is polled every five minutes by the watchdog,
    // so it must never contend with a live turn. A failed re-read keeps the
    // previous answer and says so -- `/status` staying available matters more
    // than it being fresh, and the staleness is then bounded by the next poll
    // that finds an open page.
    // The read goes through any still-open slot page, not slot 0's: slot 0's
    // page stays closed until its next lease (a preflight timeout or a tab
    // close), and reading through it failed every poll, forever. With no open
    // page at all the refresh is skipped until a lease reopens one.
    const refreshPage = openSlotPage(slots);
    if (
      state.account &&
      !state.browserLink?.failure &&
      typeof state.accountProbedAt === "number" &&
      busySlots === 0 &&
      !state.queue.busy &&
      !state.askInFlight &&
      Date.now() - state.accountProbedAt > ACCOUNT_PROBE_TTL_MS &&
      refreshPage !== null
    ) {
      try {
        const refreshed = await readAccountCapabilities(refreshPage);
        if (refreshed.proved) {
          state.account = refreshed.account;
          state.accountProbedAt = Date.now();
          log.info(
            `account capability refreshed profile=${state.profile ?? "default"} ` +
              `pro_model_available=${state.account.proModelAvailable}`,
          );
        } else {
          // A read that cannot be told apart from a failed one is not evidence.
          // Keep the previous answer and leave the clock running, so the next
          // poll tries again rather than waiting out another full TTL.
          log.error("account capability refresh returned no readable session or catalogue; keeping the previous answer");
        }
      } catch (error) {
        log.error(`account capability refresh failed: ${(error as Error).message}`);
      }
    }
    const status: StatusResponse = {
      pid: process.pid,
      startedAt: state.startedAt.toISOString(),
      uptimeSec: Math.round((Date.now() - state.startedAt.getTime()) / 1000),
      background: state.background,
      browserConnected: browserConnected(state),
      profile: state.profile,
      busy: state.queue.busy,
      account: state.account,
      currentConversation: slots.find((s) => s.currentConversation !== null)?.currentConversation ?? null,
      lastConversation: slots[state.lastFinishedSlot ?? 0].lastConversation,
      interaction: worstInteraction(slots),
      deepResearch: deepResearchQuota(),
      slots: {
        total: slots.length,
        busy: busySlots,
        free: slots.length - busySlots,
        items: slots.map((s) => ({
          slot: s.id,
          busy: s.busy,
          leasedBy: s.leasedBy,
          invocationId: s.currentInvocation,
          conversationId: s.currentConversation,
          interaction: s.interaction,
        })),
      },
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(status));
    return;
  }

  if (method === "POST" && url.pathname === "/shutdown") {
    // Attribution (P-035 2026-09-16): a stop at 07:22 could not be traced
    // to any caller, and the registration file is the only thing that says
    // which lane a runtime belongs to. File, caller header, peer address and
    // the in-flight count are recorded before the session closes. Those fields
    // are best-effort — a missing header or socket only makes the log less
    // informative. The one thing that can refuse is an unforced stop while a
    // page is leased, below.
    const callerHeader = req.headers["x-cgpro-caller"];
    const caller = typeof callerHeader === "string" && callerHeader ? callerHeader : "-";
    const remote = req.socket?.remoteAddress ?? "-";
    const inFlight = slotsOf(state).filter((slot) => slot.busy).length;
    const forceHeader = req.headers["x-cgpro-force"];
    const forced = typeof forceHeader === "string" && forceHeader === "1";
    const busy = slotsOf(state).filter((slot) => slot.busy);
    // P-035 2026-09-16 (Maik approved): a raw stop that carried a live turn is
    // the incident this room keeps having. The governed helper waits for idle
    // and then stops, but a caller that skips the wait used to end the turn.
    // The route now refuses while any page is leased unless the caller says
    // force, and names the holder so a stuck lease is distinguishable from a
    // live turn. Forcing stays available for a wedged lane.
    if (busy.length > 0 && !forced) {
      log.info(
        `STOP refused via /shutdown file=${DAEMON_FILE} caller=${caller} remote=${remote} in_flight=${busy.length} queued=${state.queue.depth} holders=${busy.map((slot) => `${slot.id}:${slot.leasedBy ?? "unknown"}`).join(",")}`,
      );
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: "lane_busy",
        in_flight: busy.length,
        // Waiting requests hold no page, so they cannot appear as holders. They
        // are recorded because a waiter only exists while every page is busy:
        // the lease test above already covers them, and this says so.
        queued: state.queue.depth,
        holders: busy.map((slot) => ({ slot: slot.id, leasedBy: slot.leasedBy, invocationId: slot.currentInvocation })),
        force_hint: "resend with header x-cgpro-force: 1 to stop anyway",
      }));
      return;
    }
    log.info(
      `shutdown accepted via /shutdown file=${DAEMON_FILE} caller=${caller} remote=${remote} in_flight=${inFlight} queued=${state.queue.depth} forced=${forced}`,
    );
    // Do not acknowledge until the persistent browser has closed. The old
    // fire-and-exit path let the caller start a replacement against the same
    // profile while Chrome was still winding down, leaving crash markers and
    // the recurring "Restore pages?" bubble.
    state.browserLink?.dispose();
    await closeDaemonSession(state.session, state.profile);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    setTimeout(() => {
      process.exit(0);
    }, 50);
    return;
  }

  if (method === "POST" && url.pathname === "/cancel") {
    let body: { invocationId?: string } | null;
    try {
      body = await readJsonBody<{ invocationId?: string }>(req);
    } catch (err) {
      const status = err instanceof BodyTimeoutError ? 408 : err instanceof BodyTooLargeError ? 413 : 400;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: status === 408 ? "body_timeout" : status === 413 ? "body_too_large" : "invalid_request" }));
      return;
    }
    const invocationId = body?.invocationId?.trim() ?? "";
    if (!invocationId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_invocation_id" }));
      return;
    }
    const slot = slotsOf(state).find((s) => s.askInFlight && s.currentInvocation === invocationId);
    const runner = slot?.currentRunner;
    if (!slot || !runner) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invocation_not_active" }));
      return;
    }
    await runner.cancel();
    // Do not acknowledge cancellation while the original /ask handler can
    // still report this slot as busy. Its terminal result closes the event
    // stream and lets that handler clear askInFlight in its existing finally.
    await runner.result.catch(() => undefined);
    const partialText = await readLatestAssistantText(slot.page!).catch(() => "");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      invocationId,
      conversationId: slot.currentConversation,
      partialText,
    }));
    return;
  }

  if (method === "POST" && url.pathname === "/ask") {
    await handleAsk(req, res, state);
    return;
  }

  if (method === "POST" && url.pathname === "/preflight") {
    let body: PreflightRequest | null;
    try {
      state.readerBudget.acquire();
    } catch {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "reader_budget_exceeded" }));
      return;
    }
    try {
      try {
        body = await readJsonBody<PreflightRequest>(req);
      } catch (error) {
        const status = error instanceof BodyTooLargeError ? 413
          : error instanceof BodyTimeoutError ? 408
            : 400;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_preflight_request" }));
        return;
      }
    } finally {
      state.readerBudget.release();
    }
    if (!body || body.model !== "gpt-6-pro" || typeof body.connector !== "string" || !body.connector.trim() ||
        typeof body.gizmoId !== "string" || !/^g-p-[A-Za-z0-9_-]+$/.test(body.gizmoId) ||
        (body.gizmoShortUrl !== undefined && !/^[A-Za-z0-9_-]+$/.test(body.gizmoShortUrl)) ||
        typeof body.expectedAccountEmail !== "string" || body.expectedAccountEmail.length > 320 ||
        !body.expectedAccountEmail.includes("@") ||
        (body.probePrompt !== undefined
          && (typeof body.probePrompt !== "string" || body.probePrompt.length > PROBE_PROMPT_MAX_CHARS))
        || (body.probeDeliveryPath !== undefined
          && body.probeDeliveryPath !== "paste" && body.probeDeliveryPath !== "typed")) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_preflight_identity" }));
      return;
    }
    if (!state.queue.tryAcquire()) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "lane_busy" }));
      return;
    }
    const slot = leaseSlot(state, "preflight");
    // The page this lease found, for the late proof's identity check when no
    // page was ever captured (page creation failed).
    const pageAtLease = slot.page;
    let phase: InteractionPreflightPhase | "slot-page" = "slot-page";
    let failedPhase: InteractionPreflightPhase | undefined;
    let failure: InteractionFailure | undefined;
    const startedAt = performance.now();
    let phaseStartedAt = startedAt;
    let stoppedAt: number | undefined;
    const timeline: Array<{ phase: InteractionPreflightPhase | "slot-page"; startedMs: number; durationMs: number }> = [
      { phase, startedMs: 0, durationMs: 0 },
    ];
    let activeTiming: typeof timeline[number] | undefined = timeline[0];
    let timelineTruncated = false;
    const freezeTiming = (): void => {
      stoppedAt ??= performance.now();
      if (activeTiming) activeTiming.durationMs = Math.round(stoppedAt - phaseStartedAt);
    };
    let cancelled: "interaction_preflight_timeout" | "interaction_preflight_disconnected" | undefined;
    let signalCancel!: () => void;
    const cancellation = new Promise<void>((resolve) => { signalCancel = resolve; });
    const cancel = (reason: typeof cancelled): void => {
      freezeTiming();
      cancelled ??= reason;
      signalCancel();
    };
    const onDisconnect = (): void => cancel("interaction_preflight_disconnected");
    res.once("close", onDisconnect);
    if (res.destroyed) onDisconnect();
    const timer = setTimeout(() => cancel("interaction_preflight_timeout"),
      body.probePrompt === undefined ? PREFLIGHT_TIMEOUT_MS : PROBE_PREFLIGHT_TIMEOUT_MS);
    // A late newPage must also be closed; its lease cannot escape the deadline.
    let capture!: (page: Page | null) => void;
    const ownedPage = new Promise<Page | null>((resolve) => { capture = resolve; });
    // Set when a real page exists, so the diagnostics below never wait on a
    // promise that cannot settle: a stuck newPage is quarantined, not awaited.
    let pageCaptured = false;
    const work = (async () => {
      try {
        const page = await slotPage(state, slot, (page) => {
          capture(page);
          if (page) pageCaptured = true;
          if (cancelled) throw new Error(cancelled);
        });
        if (cancelled) throw new Error(cancelled);
        return await runInteractionPreflight(body, slotSession(state, slot, page), (next, failed, originalFailure) => {
          // Freeze evidence at cancellation; closing the page can trigger later cleanup.
          if (!cancelled) {
            if (next !== phase) {
              const now = performance.now();
              if (activeTiming) activeTiming.durationMs = Math.round(now - phaseStartedAt);
              phaseStartedAt = now;
              activeTiming = undefined;
              if (timeline.length < 64) {
                activeTiming = { phase: next, startedMs: Math.round(now - startedAt), durationMs: 0 };
                timeline.push(activeTiming);
              } else {
                timelineTruncated = true;
              }
              phase = next;
            }
            failedPhase = failed;
            failure ??= originalFailure;
          }
        });
      } finally {
        capture(null); // Only used if page creation failed before capturing a page.
      }
    })();
    // Cleanup progress, read only by the content-free quarantine diagnostics.
    let closure: PreflightClosure = "awaiting_page";
    let settlement: PreflightSettlement = "pending";
    // The exact page cancellation closed; undefined until ownedPage resolves.
    let closedPage: Page | null | undefined;
    const settled = work.then(() => { settlement = "fulfilled"; }, () => { settlement = "rejected"; });
    let release = true;
    // Set only when release is suppressed; the finally below arms it after the
    // 409 has been written (or skipped on disconnect).
    let armLateRelease: (() => void) | undefined;
    try {
      const result = await withBrowserConnection(state, Promise.race([
        work,
        cancellation.then(() => { throw new Error(cancelled); }),
      ]));
      if (cancelled) throw new Error(cancelled);
      slot.interaction = { state: "ready", checkedAt: new Date().toISOString() };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (error) {
      freezeTiming();
      const linkLost = state.browserLink?.loseIfClosed(error);
      // P-035 2026-09-21. This diagnostic used to be emitted on the ask path only,
      // so the one sanctioned NO-SUBMIT probe -- this preflight -- could fail at a
      // selector gate and still leave the decisive evidence to be bought with a real
      // paid turn. Emit the same bounded, content-free picture here, before the page
      // is closed below. Diagnostics never mask the failure.
      try {
        // P-035 2026-09-21. Only when a page actually existed; a stuck newPage is
        // quarantined rather than awaited, and waiting on it here hung the 409 --
        // caught by the daemon-slots quarantine test, whose budget this must not
        // eat into.
        const diagPage = pageCaptured ? await ownedPage : null;
        if (!linkLost && diagPage && !diagPage.isClosed()) {
          log.error(`selector diagnostic: ${await describeFailure(diagPage, PREFLIGHT_DIAGNOSTIC_TIMEOUT_MS)}`);
        }
      } catch {
        /* never let diagnostics mask the real failure */
      }
      if (!cancelled) failure ??= classifyInteractionFailure(error);
      let quarantined: { proof: Promise<boolean>; cause: NonNullable<typeof cancelled> } | undefined;
      if (cancelled && !linkLost) {
        slot.interaction = { state: "degraded", checkedAt: new Date().toISOString(), failureCode: cancelled };
        // A timed-out promise is still running. Never release its page to a new
        // turn until exact-page closure AND original work settlement are proven.
        release = false;
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        const quiesced = (async () => {
          const page = await ownedPage;
          closedPage = page;
          if (page) {
            closure = "closing";
            try {
              await page.close({ runBeforeUnload: false });
            } catch (closeError) {
              closure = "failed";
              throw closeError;
            }
            if (!page.isClosed()) {
              closure = "unverified";
              throw new Error("preflight page closure unverified");
            }
            closure = "verified";
          } else {
            closure = "no_page";
          }
          await settled;
          return true;
        })();
        try {
          release = await Promise.race([
            quiesced.catch(() => false),
            new Promise<false>((resolve) => {
              closeTimer = setTimeout(() => resolve(false), PREFLIGHT_CLOSE_TIMEOUT_MS);
            }),
          ]);
        } finally {
          clearTimeout(closeTimer);
        }
        // ponytail: an unproven close stays quarantined; governed recovery owns
        // escalation instead of risking other paid turns in this browser.
        // P-035 2026-11-16. The same proof may still arrive after the bound;
        // the finally below hands it to the late-proof observer.
        if (!release) {
          slot.leasedBy = PREFLIGHT_QUARANTINED;
          quarantined = { proof: quiesced, cause: cancelled };
          log.error(`preflight quarantined slot=${slot.id} cause=${preflightCancelCause(cancelled)} phase=${phase}`
            + ` closure=${closure} settlement=${settlement} elapsed_ms=${Math.round(stoppedAt! - startedAt)}`
            + ` phase_elapsed_ms=${Math.round(stoppedAt! - phaseStartedAt)}`);
        }
      }
      // P-035 2026-09-28 r35. A primary failure already reported through
      // `onPhase` before the deadline/disconnect cancel outranks the cancel
      // code -- but ONLY for the Pro usage limit, whose whole point is that no
      // paid turn can run until it resets. The live case: the preflight detected
      // the limit (failedPhase=model-catalogue-read), its own `finally` cleanup
      // then ran for 61s, the 140s deadline fired during that cleanup, and the
      // 409 said `interaction_preflight_timeout`, so the watchdog never recorded
      // the limit. The recorded failure is inherently pre-cancel: the `onPhase`
      // callback above only latches one while `!cancelled`. Every other code
      // keeps today's precedence, and an unproven release still wins over both.
      const primaryProLimit = failure?.code === "pro_usage_limit_reached" ? failure : undefined;
      const failureCode = !release ? "interaction_preflight_recovery_required"
        : primaryProLimit ? "pro_usage_limit_reached"
          : cancelled ?? failure?.code;
      const failureStatus: InteractionStatus = {
        state: "degraded",
        checkedAt: new Date().toISOString(),
        ...(failureCode ? { failureCode } : {}),
      };
      slot.interaction = failureStatus;
      if (quarantined) {
        const { proof, cause } = quarantined;
        // Exactly what a release proven within the bound reports; never ready.
        const lateCode = primaryProLimit ? "pro_usage_limit_reached" : cause;
        const cancelledAt = stoppedAt!;
        // Connectivity must be affirmed, never assumed: no Browser handle, a
        // throwing read or anything but isConnected() === true is browser_lost.
        const browserAffirmed = (): boolean => {
          if (state.browserLink?.failure) return false;
          try {
            return state.session.context?.browser?.()?.isConnected() === true;
          } catch {
            return false;
          }
        };
        armLateRelease = () => {
          let handedOff = false;
          const observe = (proven: boolean): void => {
            // Every custody fact must still be this request's own. A page that
            // merely became null is not proof of identity; neither is a slot
            // that changed hands. browserConnected() is not used: it reads
            // slot 0's page, which this very cleanup closed.
            const custody: PreflightCustody = handedOff ? "already_released"
              : !browserAffirmed() ? "browser_lost"
                : !slot.busy || slot.leasedBy !== PREFLIGHT_QUARANTINED ? "lease_changed"
                  // The exact captured page, or the lease-time page when none was captured.
                  : slot.page !== (closedPage ?? pageAtLease) || (proven && closedPage && !closedPage.isClosed())
                    ? "page_changed"
                    : "held";
            const outcome: PreflightLateOutcome = proven && custody === "held" ? "released" : "fenced";
            let reported: string = "unchanged";
            if (outcome === "released") {
              handedOff = true;
              if (slot.interaction === failureStatus) {
                slot.interaction = { state: "degraded", checkedAt: new Date().toISOString(), failureCode: lateCode };
                reported = lateCode;
              }
              // Same order and single owner as the in-bound release below.
              releaseSlot(state, slot, "preflight-late-proof");
              state.queue.release();
            }
            const line = `preflight late proof slot=${slot.id} outcome=${outcome} custody=${custody}`
              + ` closure=${closure} settlement=${settlement} cause=${preflightCancelCause(cause)}`
              + ` status=${reported} since_cancel_ms=${Math.round(performance.now() - cancelledAt)}`;
            if (outcome === "released") log.info(line);
            else log.error(line);
          };
          void proof.then(() => observe(true), () => observe(false)).catch(() => undefined);
        };
      }
      if (!res.destroyed && cancelled !== "interaction_preflight_disconnected") {
        res.writeHead(409, { "Content-Type": "application/json" });
        // P-035 2026-09-21. The message travels with the code. Without it the
        // caller learns only WHICH gate refused, never what it saw: a catalogue
        // read that failed and a catalogue with no Pro model are the same code,
        // and the sentence that tells them apart was being dropped here. The ask
        // path has always passed `message` through; this one did not.
        res.end(JSON.stringify({
          error: "interaction_preflight_failed",
          ...(failureCode ? { code: failureCode } : {}),
          // P-035 2026-09-28 r35. When the reported primary failure is the Pro
          // usage limit, the 409 carries the same two facts the ask path
          // forwards -- when Pro returns and the capped tooltip it read. The
          // watchdog reads them from here to record the limit; they are never
          // logged anywhere new.
          ...(primaryProLimit
            ? { availableAfter: primaryProLimit.availableAfter ?? null, limitText: primaryProLimit.limitText ?? null }
            : {}),
          message: error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400),
          phase: cancelled ? phase : error instanceof PreSubmitInteractionError ? error.phase : phase,
          ...(failedPhase ? { failedPhase } : {}),
          ...(failure ? { failure } : {}),
          elapsedMs: Math.round(stoppedAt! - startedAt),
          phaseElapsedMs: Math.round(stoppedAt! - phaseStartedAt),
          timeline,
          timelineTruncated,
        }));
      }
    } finally {
      clearTimeout(timer);
      res.off("close", onDisconnect);
      if (release) {
        releaseSlot(state, slot, "preflight");
        state.queue.release();
      } else {
        armLateRelease?.();
      }
    }
    return;
  }

  if (method === "POST" && url.pathname === "/archive-saved") {
    let body: { conversationId: string; projectId: string; expectedEmail: string; fingerprint: string } | null;
    try {
      state.readerBudget.acquire();
    } catch {
      res.writeHead(429); res.end(JSON.stringify({ error: "reader_budget_exceeded" })); return;
    }
    try {
      body = await readJsonBody(req);
    } catch {
      res.writeHead(400); res.end(JSON.stringify({ error: "invalid_request" })); return;
    } finally { state.readerBudget.release(); }
    if (!body || typeof body.conversationId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.conversationId) ||
        typeof body.projectId !== "string" ||
        !/^g-p-[A-Za-z0-9_-]+$/.test(body.projectId ?? "") ||
        typeof body.expectedEmail !== "string" || body.expectedEmail.length > 320 || !body.expectedEmail.includes("@") ||
        typeof body.fingerprint !== "string" ||
        !/^[a-f0-9]{64}$/.test(body.fingerprint ?? "")) {
      res.writeHead(400); res.end(JSON.stringify({ error: "invalid_archive_identity" })); return;
    }
    if (!state.queue.tryAcquire()) {
      res.writeHead(409); res.end(JSON.stringify({ error: "lane_busy" })); return;
    }
    const target = body.conversationId;
    // P-035 2026-11-16. Prefer the free slot whose page already shows this
    // conversation, so a verified archive can recycle exactly that tab.
    const slot = leaseSlot(state, "archive", (s) => pageShowsConversation(s.page, target));
    // False only when a started recycle close outlived its bound: the lease and
    // capacity then stay held until that close settles (holdUntilCloseSettles).
    let release = true;
    try {
      let recyclable: Page | null = null;
      try {
        const { page, filing } = await withBrowserConnection(state, (async () => {
          const page = await slotPage(state, slot);
          return { page, filing: await archiveSavedConversation(page, body) };
        })());
        res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(filing));
        if (filing.status === "verified" && filing.archived === true && filing.conversationId === target) recyclable = page;
      } catch (error) {
        state.browserLink?.loseIfClosed(error);
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: (error as Error).message }));
      }
      // After the answer is sent and before the lease is released; never throws.
      if (recyclable) release = await recycleArchivedPage(state, slot, recyclable, target);
    } finally {
      if (release) { releaseSlot(state, slot, "archive"); state.queue.release(); }
    }
    return;
  }

  if (method === "POST" && url.pathname === "/discard-owned-draft") {
    // P-035 2026-09-28 r23. The one idle-only lane operation that discards a
    // draft this daemon's own earlier automation typed, and only after the SAME
    // combined ownership proof the preflight uses admits it: the composer holds
    // exactly the named connector chip followed by exactly the named text. A
    // refusal touches nothing. It never waits and never interrupts a turn, and
    // every response and log line is content-free -- connector, text and page
    // are never echoed.
    //
    // P-035 2026-09-28 r26. A second, mutually exclusive body proves the draft
    // by provenance instead of by text: `{ connector, prefix, marker }`. The
    // prefix is the facade's planning header (1..4000 chars), the marker its
    // hidden invocation marker (1..200 chars). The flow below is identical in
    // both modes -- the guard must admit before any keystroke, `clearComposer`
    // re-proves with the same owned proof, and the empty re-proof after a fresh
    // `goHome` must admit -- so the two modes differ only in the owned proof
    // they pass. Every log line names the mode.
    let body: { connector?: unknown; text?: unknown; prefix?: unknown; marker?: unknown } | null;
    try {
      state.readerBudget.acquire();
    } catch {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "reader_budget_exceeded" }));
      return;
    }
    try {
      body = await readJsonBody(req);
    } catch {
      console.error("[cgpro:discard] mode=text outcome=invalid reason=-");
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_request" }));
      return;
    } finally { state.readerBudget.release(); }
    const connector = typeof body?.connector === "string" ? body.connector : "";
    const text = typeof body?.text === "string" ? body.text : "";
    const prefix = typeof body?.prefix === "string" ? body.prefix : "";
    const marker = typeof body?.marker === "string" ? body.marker : "";
    // The mode follows the body's own shape: naming a prefix or a marker is the
    // provenance proof. A body that names neither is judged as an exact-text
    // request and refused below, exactly as before.
    const provenanceRequested = body !== null
      && (body.prefix !== undefined || body.marker !== undefined) && body.text === undefined;
    const mode = provenanceRequested ? "provenance" : "text";
    // Exact-text mode is unchanged: a text string of 1..20000 chars, and no
    // prefix or marker beside it. Both text and prefix (or marker) -> 400.
    const textBodyValid = body !== null && body.text !== undefined
      && body.prefix === undefined && body.marker === undefined
      && typeof body.text === "string" && text.length >= 1 && text.length <= 20_000;
    // Provenance mode: a prefix string of 1..4000 chars AND a marker string of
    // 1..200 chars, with no text beside them.
    const provenanceBodyValid = body !== null && provenanceRequested
      && typeof body.prefix === "string" && prefix.length >= 1 && prefix.length <= 4_000
      && typeof body.marker === "string" && marker.length >= 1 && marker.length <= 200;
    if (!body || typeof body.connector !== "string" || connector.length < 1 || connector.length > 120 ||
        !(textBodyValid || provenanceBodyValid)) {
      console.error(`[cgpro:discard] mode=${mode} outcome=invalid reason=-`);
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_request" }));
      return;
    }
    if (!state.queue.tryAcquire()) {
      console.error(`[cgpro:discard] mode=${mode} outcome=busy reason=-`);
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "lane_busy" }));
      return;
    }
    const slot = leaseSlot(state, "discard");
    // The guard's reason is already a closed, content-free code. Never fall
    // back to an error message, which could carry page content.
    const guardReason = (error: unknown): string =>
      error instanceof PreflightDraftProtectedError ? (error.reason ?? "unknown").slice(0, 200) : "unknown";
    // False until the ownership proof has admitted; after the clear has been
    // ISSUED an unexpected failure is a possible persistence, never a clean
    // unowned refusal.
    let clearIssued = false;
    // The owned proof this call enforces, in whichever mode the body named:
    // the exact text, or the provenance triple. Both are the SAME guard input
    // shape `assertPreflightDraftSafe` already takes, so every step below runs
    // one code path.
    const owned = mode === "provenance" ? { connector, provenance: { prefix, marker } } : { connector, text };
    try {
      const page = await slotPage(state, slot);
      await goHome(page);
      await waitForComposerHydrated(page);
      try {
        // P-035 2026-10-08. Once per discard: the inert empty node the
        // provenance proof ignored, as a generated tag outline, never its own
        // markup (review F3: a comment inside it would carry text).
        const admission = await assertPreflightDraftSafe(page, owned);
        if (admission) {
          console.error(
            `[cgpro:discard] mode=${mode} ignored_inert=1 `
            + `child_count=${admission.childCount} outline=${admission.outline}`,
          );
        }
      } catch (error) {
        const reason = guardReason(error);
        console.error(`[cgpro:discard] mode=${mode} outcome=not_owned reason=${reason}`);
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "draft_not_owned", reason }));
        return;
      }
      clearIssued = true;
      await clearComposer(page, () => assertPreflightDraftSafe(page, owned));
      await goHome(page);
      await waitForComposerHydrated(page);
      try {
        await assertPreflightDraftSafe(page);
      } catch (error) {
        const reason = guardReason(error);
        console.error(`[cgpro:discard] mode=${mode} outcome=persisted reason=${reason}`);
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "draft_persisted", reason }));
        return;
      }
      console.error(`[cgpro:discard] mode=${mode} outcome=cleared reason=-`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ cleared: true }));
    } catch (error) {
      const reason = guardReason(error);
      console.error(`[cgpro:discard] mode=${mode} outcome=${clearIssued ? "persisted" : "not_owned"} reason=${reason}`);
      if (!res.headersSent) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: clearIssued ? "draft_persisted" : "draft_not_owned",
          reason,
        }));
      }
    } finally { releaseSlot(state, slot, "discard"); state.queue.release(); }
    return;
  }

  if (method === "POST" && url.pathname === "/reload") {
    let body: { conversationId?: string } | null;
    try {
      state.readerBudget.acquire();
    } catch (err) {
      if (err instanceof ReaderBudgetExceededError) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "reader_budget_exceeded", active: err.active }));
        return;
      }
      throw err;
    }
    try {
      body = await readJsonBody<{ conversationId?: string }>(req);
    } catch (err) {
      const status = err instanceof BodyTimeoutError ? 408 : err instanceof BodyTooLargeError ? 413 : 400;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: status === 408 ? "body_timeout" : status === 413 ? "body_too_large" : "invalid_request" }));
      return;
    } finally {
      state.readerBudget.release();
    }
    const requested = body?.conversationId?.trim();
    if (requested && !/^[0-9a-f-]{36}$/i.test(requested)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_conversation_id" }));
      return;
    }
    const slots = slotsOf(state);
    // The slot whose in-flight turn is on the requested conversation (with
    // no id: the first slot with a turn in flight) picks the reload up at
    // its next poll.
    const owner = requested
      ? slots.find((s) => activeConversation(s) === requested)
      : slots.find((s) => activeConversation(s) !== null);
    if (owner) {
      const current = activeConversation(owner)!;
      owner.currentConversation = current;
      owner.reloadConversation = current;
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, conversationId: current, queued: true }));
      return;
    }
    // Idle path: the slot that last ran the conversation, else the slot that
    // finished most recently (slot 0 until any turn has run).
    const slot = (requested && slots.find((s) => s.lastConversation === requested)) ||
      slots[state.lastFinishedSlot ?? 0];
    const current = activeConversation(slot);
    if (current) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "conversation_mismatch", currentConversation: current }));
      return;
    }

    const target = requested || slot.lastConversation;
    if (!target) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "no_conversation" }));
      return;
    }
    if (slot.busy || !state.queue.tryAcquire()) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "current_conversation_pending" }));
      return;
    }
    slot.busy = true;
    slot.leasedBy = "reload-inner";
    applyWorkPosture(state, slot, true);
    log.info(`slot leased slot=${slot.id} by=reload-inner`);
    try {
      const page = await slotPage(state, slot);
      await openConversation(page, { conversationId: target });
      const working = await turnIsWorking(page);
      const finalText = working ? "" : await readLatestAssistantText(page);
      slot.lastConversation = target;
      state.lastFinishedSlot = slot.id;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, conversationId: target, queued: false, working, finalText }));
    } finally {
      releaseSlot(state, slot, "reload-inner");
      state.queue.release();
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
}

// Exported for the HTTP-level integration test (C-092 P-026 r2 test-gap
// concession) — not part of the public daemon API otherwise.
export async function handleAsk(
  req: IncomingMessage,
  res: ServerResponse,
  state: ServerState,
): Promise<void> {
  // C-092 P-026 xfam r1 H1: the body must be fully received and validated
  // BEFORE we ever touch the queue. Server-level request timeouts are
  // disabled (long Pro turns need that), so an authenticated client that
  // sends headers then stalls the body used to hold its admitted slot
  // indefinitely once it reached queue.acquire(). Bounding this read here
  // means a stalled/oversized/malformed body is rejected without ever
  // consuming a slot.
  // C-092 P-026 xfam r2 B2: bound how many bodies may be read concurrently
  // BEFORE queue admission — the queue guard below only applies once a
  // body has already been fully read, so without this a burst of
  // concurrent authenticated requests could each retain BODY_MAX_BYTES
  // for up to BODY_READ_TIMEOUT_MS with no aggregate ceiling.
  try {
    state.readerBudget.acquire();
  } catch (err) {
    if (err instanceof ReaderBudgetExceededError) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "reader_budget_exceeded", active: err.active }));
      return;
    }
    throw err;
  }

  let body: AskRequest | null;
  try {
    body = await readJsonBody<AskRequest>(req);
  } catch (err) {
    if (err instanceof BodyTimeoutError) {
      res.writeHead(408, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "body_timeout" }));
      return;
    }
    if (err instanceof BodyTooLargeError) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "body_too_large" }));
      return;
    }
    // BodyDisconnectedError — client is already gone, nothing to respond to.
    return;
  } finally {
    state.readerBudget.release();
  }

  if (!body || typeof body.prompt !== "string" || body.prompt.length === 0) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "invalid_request" }));
    return;
  }
  if (
    (body.gizmoId !== undefined && (
      typeof body.gizmoId !== "string" || !/^g-p-[A-Za-z0-9_-]+$/.test(body.gizmoId)
    )) ||
    (body.gizmoShortUrl !== undefined && (
      typeof body.gizmoShortUrl !== "string" || !/^[A-Za-z0-9_-]+$/.test(body.gizmoShortUrl)
    )) || (body.expectedAccountEmail !== undefined &&
      (typeof body.expectedAccountEmail !== "string" || body.expectedAccountEmail.length > 320 || !body.expectedAccountEmail.includes("@")))
  ) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "invalid_project_identity" }));
    return;
  }

  // Watch for the client disconnecting WHILE queued (before acquire()
  // resolves) — nothing else observes req/res during that window, so a
  // gone client used to hold its slot until dequeue or the maxWaitMs
  // timer, corrupting queueDepth (C-092 F1). Only needed pre-acquire:
  // once active, the existing res.on("close") below covers disconnects.
  const disconnectController = new AbortController();
  const onEarlyDisconnect = (): void => disconnectController.abort();
  req.on("close", onEarlyDisconnect);
  req.on("aborted", onEarlyDisconnect);
  try {
    const signal = state.browserLink
      ? AbortSignal.any([disconnectController.signal, state.browserLink.signal])
      : disconnectController.signal;
    await state.queue.acquire(signal);
  } catch (err) {
    if (state.browserLink?.failure) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: state.browserLink.failure.message }));
      return;
    }
    if (err instanceof QueueFullError) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "queue_full", depth: err.depth }));
      return;
    }
    if (err instanceof QueueWaitTimeoutError) {
      res.writeHead(504, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "queue_wait_timeout" }));
      return;
    }
    if (err instanceof QueueCancelledError) {
      // Client is already gone — nothing left to write a response to.
      return;
    }
    throw err;
  } finally {
    req.off("close", onEarlyDisconnect);
    req.off("aborted", onEarlyDisconnect);
  }

  const slot = leaseSlot(state, "ask");
  slot.askInFlight = true;
  try {
    // 4 hours upper bound — covers the longest GPT-5.5 Pro turns we've
    // seen in practice. Browser-side stays alive because the daemon owns
    // the persistent context and Node's http.Server has no inactivity
    // timeout once response headers are sent.
    const timeoutSec = Math.max(10, Math.min(14_400, body.timeoutSec ?? 7_200));

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    const askOpts: AskOptions = {
      prompt: body.prompt,
      model: body.model,
      web: body.web,
      deepResearch: body.deepResearch === true,
      connector: typeof body.connector === "string" ? body.connector : undefined,
      deepResearchSource: typeof body.deepResearchSource === "string" ? body.deepResearchSource : undefined,
      images: body.images ?? [],
      conversationId: body.conversationId,
      gizmoId: body.gizmoId,
      expectedAccountEmail: body.expectedAccountEmail,
      gizmoShortUrl: body.gizmoShortUrl,
      timeoutSec,
      invocationId: typeof body.invocationId === "string" ? body.invocationId : undefined,
      headless: false,
      background: state.background,
      profile: state.profile,
      consumeReload: () => {
        if (!slot.reloadConversation || slot.reloadConversation !== slot.currentConversation) return null;
        const conversationId = slot.reloadConversation;
        slot.reloadConversation = null;
        return conversationId;
      },
    };

    const writeEvent = (event: string, data: unknown): void => {
      try {
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      } catch {
        // Client disconnected — keep going so the conversation lands cleanly.
      }
    };

    let clientGone = false;
    let connectorVerified = body.connector === undefined;
    res.on("close", () => {
      clientGone = true;
    });

    try {
      await withBrowserConnection(state, (async () => {
        // New-page failures take the same terminal SSE error path as the turn.
        const page = await slotPage(state, slot);
        if (state.browserLink?.failure) throw state.browserLink.failure;
        const runner = runAskOnSession(askOpts, slotSession(state, slot, page));
        // A disconnect can abandon the event iterator before result rejects.
        if (state.browserLink) {
          void runner.result.catch((error) => { state.browserLink?.loseIfClosed(error); });
        }
        slot.currentInvocation = askOpts.invocationId ?? null;
        slot.currentRunner = runner;
        for await (const ev of runner.events) {
          if (state.browserLink?.failure) throw state.browserLink.failure;
          if (state.browserLink && ev.type === "error" && ev.message.includes(CLOSED_BROWSER_ERROR)) {
            throw new Error(ev.message);
          }
          if (ev.type === "started" && ev.conversationId) {
            slot.currentConversation = ev.conversationId;
          }
          if (!clientGone) writeEvent(ev.type, ev);
          if (ev.type === "tool" && ev.name === "connector-selected") connectorVerified = true;
          if (ev.type === "tool" && ev.name === "model-thinking-verified" && connectorVerified) {
            slot.interaction = { state: "ready", checkedAt: new Date().toISOString() };
          }
          if (ev.type === "error" && ev.promptSubmitted === false && ev.code) {
            slot.interaction = {
              state: "degraded",
              checkedAt: new Date().toISOString(),
              failureCode: ev.code,
            };
          }
        }
        const summary = await runner.result;
        if (state.browserLink?.failure) throw state.browserLink.failure;
        slot.lastConversation = summary.conversationId ?? slot.currentConversation;
        state.lastFinishedSlot = slot.id;
        if (!clientGone) {
          writeEvent("summary", {
            conversationId: summary.conversationId,
            finalText: summary.finalText,
            filing: summary.filing,
          });
          res.end();
        }
      })());
    } catch (err) {
      const linkLost = state.browserLink?.loseIfClosed(err);
      slot.lastConversation = slot.currentConversation ?? slot.lastConversation;
      state.lastFinishedSlot = slot.id;
      // Every failed turn now names its lane, slot, invocation and page, and
      // a selector failure carries what the DOM actually looked like. Without
      // this the 2026-09-16 planning-lane incident was undiagnosable after the
      // fact: the log said "selector broke" and nothing else.
      if (!linkLost) log.error(
        `ask turn failed: ${(err as Error).message} slot=${slot.id} ` +
        `invocation=${slot.currentInvocation ?? "-"} url=${slot.page?.url() ?? "-"}`,
      );
      if (!linkLost && slot.page && !slot.page.isClosed()) {
        // P-035 2026-09-21. This used to await the unbounded capture. On a page
        // whose selectors stopped resolving, one capture took 20m41s (daemon.log
        // 01:13:34 -> 01:34:15, invocation 46c030c5) and held slot 0, askInFlight
        // and the client's SSE stream for all of it -- after the turn had already
        // failed. The client then needed an external SIGTERM at 15 min and reported
        // "cancellation unconfirmed", and `STOP refused ... in_flight=1` was
        // CORRECT throughout, because a handler really was still running. One leak,
        // three symptoms. Telemetry never gates capacity.
        //
        // P-035 2026-09-22. This was gated on `SelectorBrokenError`, and the
        // Projects-navigation failure is a plain Error -- so the one failure the
        // user asked to be able to look at produced NO page identity and NO
        // screenshot. `failures/` held nothing dated 09-22 while daemon.log held
        // the whole stack trace. The composite below is time-boxed slice by slice
        // (1.2s identity, 3s shot, then whatever is left), so widening the gate
        // does not re-open the leak above.
        const diagnostic = await describeFailure(slot.page);
        log.error(`failure diagnostic: ${diagnostic}`);
        log.error(
          "to watch this lane live, restart it with CGPRO_VISIBLE=1 ensure_cgpro_running.sh " +
          "(the window is parked again once the daemon is idle)",
        );
      }
      if (!clientGone) {
        writeEvent("error", err instanceof PreSubmitInteractionError
          ? {
              message: err.message,
              code: err.code,
              phase: err.phase,
              promptSubmitted: err.promptSubmitted,
              // P-035 2026-09-27. `pro_usage_limit_reached` carries when Pro
              // returns and the capped tooltip it read, alongside the closed code.
              ...(err.availableAfter !== undefined ? { availableAfter: err.availableAfter } : {}),
              ...(err.limitText !== undefined ? { limitText: err.limitText } : {}),
            }
          // P-035 G3 r37. The limit ChatGPT reveals only AFTER submission gets
          // the same two facts on the wire, from the daemon's own error event.
          // It is deliberately not a `PreSubmitInteractionError`: the prompt was
          // submitted, so `promptSubmitted` is true and the closed pre-submit
          // code list is untouched. Unlike the pre-submit branch both fields are
          // always present, null when the alert named no parsable reset.
          : err instanceof ProUsageLimitAfterSubmitError
            ? {
                message: err.message,
                code: err.code,
                promptSubmitted: err.promptSubmitted,
                availableAfter: err.availableAfter,
                limitText: err.limitText,
              }
          // P-035 G3 r38. The submitted turn that never rendered reaches the wire
          // with its closed code and `promptSubmitted: true` only: the elapsed
          // seconds, msgs counts and alert shapes are already inside its
          // content-free message, and there is no reset date or alert text to
          // carry. Its `describeFailure` capture above is the point of the error.
          : err instanceof SubmittedTurnNotRenderedError
            ? {
                message: err.message,
                code: err.code,
                promptSubmitted: err.promptSubmitted,
              }
          // P-035 G3 r43. The frozen reply reaches the wire the same way the
          // never-rendered turn does: closed code and `promptSubmitted: true`
          // only. The elapsed seconds, bubble length, stream-break count and
          // alert shapes are already inside its content-free message, and its
          // `describeFailure` capture above is the point of the error.
          : err instanceof ReplyStalledError
            ? {
                message: err.message,
                code: err.code,
                promptSubmitted: err.promptSubmitted,
              }
            : { message: (err as Error).message });
        res.end();
      }
      clientGone = true;
    } finally {
      slot.reloadConversation = null;
      slot.currentConversation = null;
      slot.currentInvocation = null;
      slot.currentRunner = null;
    }
  } finally {
    slot.askInFlight = false;
    releaseSlot(state, slot, "ask");
    state.queue.release();
  }
}

function hasValidToken(req: IncomingMessage, token: string): boolean {
  const auth = req.headers["authorization"];
  if (typeof auth !== "string") return false;
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  // constant-time-ish equality; the token is hex so length is fixed
  if (m[1].length !== token.length) return false;
  let diff = 0;
  for (let i = 0; i < token.length; i++) {
    diff |= m[1].charCodeAt(i) ^ token.charCodeAt(i);
  }
  return diff === 0;
}

function readJsonBody<T>(
  req: IncomingMessage,
  timeoutMs: number = BODY_READ_TIMEOUT_MS,
  maxBytes: number = BODY_MAX_BYTES,
): Promise<T | null> {
  return new Promise((resolve, reject) => {
    let buf = "";
    let bytes = 0;
    let settled = false;

    const timer = setTimeout(() => settle(() => reject(new BodyTimeoutError())), timeoutMs);

    const cleanup = (): void => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
      req.off("aborted", onClose);
    };
    function settle(run: () => void): void {
      if (settled) return;
      settled = true;
      cleanup();
      run();
    }

    const onData = (chunk: string): void => {
      bytes += Buffer.byteLength(chunk, "utf-8");
      if (bytes > maxBytes) {
        settle(() => reject(new BodyTooLargeError()));
        return;
      }
      buf += chunk;
    };
    const onEnd = (): void => {
      if (buf.length === 0) {
        settle(() => resolve(null));
        return;
      }
      try {
        const parsed = JSON.parse(buf) as T;
        settle(() => resolve(parsed));
      } catch {
        settle(() => resolve(null));
      }
    };
    const onError = (): void => settle(() => resolve(null));
    // Fires on a normal completed upload too, but only AFTER "end" has
    // already settled us (verified: Node emits close after data/end on a
    // healthy request) — settle() is a no-op past the first call, so this
    // never cancels a request that finished sending its body.
    const onClose = (): void => settle(() => reject(new BodyDisconnectedError()));

    req.setEncoding("utf-8");
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
    req.on("aborted", onClose);
  });
}

/**
 * A bounded picture of the page at the moment a selector gate failed: what
 * resolves, what is visible, which surface is mounted, and -- since
 * 2026-09-21 -- the two chrome labels a model-control gate reads. Counts and
 * booleans elsewhere; never user content.
 *
 * Why the labels are captured at all: the gate below asserts `^6\s*Pro$` against
 * the text of a menu row, deliberately text-exact, because a looser match could
 * let a paid turn run below maximum power. When it fails, nothing recorded what
 * the label actually held, so every repair attempt was a guess.
 */
// P-035 2026-09-21. Both selector-diagnostic call sites need the same rule: a
// capture is telemetry, so it may never hold a slot, an in-flight turn or an open
// SSE stream. The default is generous because a healthy capture is ~70 CDP
// round-trips and finishing it is worth a few seconds; the floor exists so the
// bound itself is testable. Read per call, not at module load, so a test can
// lower it without re-importing the module.
function selectorDiagnosticTimeoutMs(): number {
  const raw = Number(process.env.CGPRO_SELECTOR_DIAGNOSTIC_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 50 ? raw : 8_000;
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number, onTimeout: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      // The losing promise keeps running read-only; callers wrap it in a catch,
      // so abandoning it cannot surface as an unhandled rejection.
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function describeSelectorStateBounded(
  page: Page,
  timeoutMs = selectorDiagnosticTimeoutMs(),
): Promise<string> {
  return withTimeout(
    describeSelectorState(page).catch(() => "unavailable"),
    timeoutMs,
    `timed out after ${timeoutMs}ms`,
  );
}

// P-035 2026-09-21. The identity read is one CDP round-trip against a shell that
// may already be broken, so it gets its own small slice and goes FIRST. The
// selector dump below is ~70 round-trips and is what starves: asking for the
// page's name after it meant the name never arrived, and both diagnostics on the
// running daemons read `timed out after 3000ms` and nothing else. The slices
// share one budget, so the composite cannot outlast the caller's own bound.
const IDENTITY_TIMEOUT_MS = 1_200;

async function describeFailure(page: Page, timeoutMs = selectorDiagnosticTimeoutMs()): Promise<string> {
  const startedAt = Date.now();
  const identity = await withTimeout(
    describePageIdentity(page),
    Math.min(IDENTITY_TIMEOUT_MS, timeoutMs),
    "page identity timed out",
  );
  // `remaining()` after every slice, so the composite still cannot outlast the
  // caller's own bound however many slices are added.
  const remaining = (): number => Math.max(200, timeoutMs - (Date.now() - startedAt));
  const window = await withTimeout(describeWindow(page), Math.min(500, remaining()), "window=timed-out");
  const shot = await withTimeout(
    captureFailureShot(page),
    Math.min(SCREENSHOT_TIMEOUT_MS, remaining()),
    "screenshot timed out",
  );
  return `${identity} ${window} shot=${shot} ${await describeSelectorStateBounded(page, remaining())}`;
}

const SCREENSHOT_TIMEOUT_MS = 3_000;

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
 */
async function captureFailureShot(page: Page): Promise<string> {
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

const IDENTITY_CAPTURE_MAX = 120;

/**
 * P-035 2026-09-21. Names the page a failure happened on: its address, title,
 * heading and a few structural markers.
 *
 * Why this exists: when every turn-critical selector came back unresolved on a
 * page the preflight was holding, three explanations fit equally -- a page that
 * is not the app (logged out, or an interstitial), a shell whose app never
 * mounted, and a renamed control -- and nothing recorded which. One cheap read
 * separates them. `appRoot` is the decisive one: a root element with no children
 * means the script ran and rendered nothing, which no rename can explain, while
 * `challenge` and `login` identify the other two pages by name.
 *
 * Content-free by construction: address, title and heading text only, all
 * length-capped. A heading is chrome ("ChatGPT", "Log in or sign up", "Just a
 * moment..."), never conversation or composer text, so this stays safe to log on
 * an authenticated profile. `hidden` is recorded because a backgrounded or
 * minimised window can suppress rendering, which is a live candidate here.
 */
async function describePageIdentity(page: Page): Promise<string> {
  try {
    return await page.evaluate(
      ({ max, overlay }: { max: number; overlay: string }) => {
        const clean = (value: string | null | undefined): string =>
          (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
        const has = (selector: string): boolean => document.querySelector(selector) !== null;
        const root = document.querySelector("#__next, #root, #app");
        const appRoot = !root ? "absent" : root.children.length === 0 ? "empty" : "rendered";
        return (
          `url="${clean(location.href)}" title="${clean(document.title)}" ` +
          `ready=${document.readyState} hidden=${document.visibilityState} ` +
          // P-035 2026-09-22. The window is parked off-screen and minimised while
          // a lane is idle, and the app lays itself out from whatever size that
          // window reports. Two failures now point at that posture -- a minimised
          // renderer starving the readiness ladder (fixed 09-21), and a
          // pointer-intercepting overlay over the sidebar (09-22) -- so the size
          // is recorded rather than argued about.
          `viewport=${window.innerWidth}x${window.innerHeight} ` +
          `overlay=${document.querySelectorAll(overlay).length} ` +
          `heading="${clean(document.querySelector("h1, h2")?.textContent)}" appRoot=${appRoot} ` +
          `composer=${has("#prompt-textarea") || has('[data-testid="prompt-textarea"]') || has("[data-composer-markdown]")} ` +
          `login=${has('[data-testid="login-button"]') || has('a[href*="/auth/login"]')} ` +
          `challenge=${has("#challenge-form") || has("#cf-wrapper") || has("#challenge-stage")} ` +
          `scripts=${document.scripts.length}`
        );
      },
      { max: IDENTITY_CAPTURE_MAX, overlay: SELECTORS.blockingOverlay[0] },
    );
  } catch {
    return "page identity unavailable";
  }
}

async function describeSelectorState(page: Page): Promise<string> {
  const groups: Array<[string, string[]]> = [
    ["composer", SELECTORS.composer],
    ["thinkingPowerButton", SELECTORS.thinkingPowerButton],
    ["modelSwitcher", SELECTORS.modelSwitcher],
    ["thinkingPowerSlider", SELECTORS.thinkingPowerSlider],
    ["projectsNavigation", SELECTORS.projectsNavigation],
    ["projectRows", SELECTORS.projectRows],
    ["chatTabRadio", SELECTORS.chatTabRadio],
  ];
  const parts: string[] = [];
  for (const [name, candidates] of groups) {
    const counts: string[] = [];
    for (const candidate of candidates.slice(0, 5)) {
      // P-035 2026-09-21. The model-control gate matches a VISIBLE first element
      // (`firstResolved` -> chatgpt.ts:257), but this diagnostic reported attached
      // count alone, so "attached but invisible" and "absent" read identically --
      // the one distinction that matters when that gate fails. Report both:
      // `<attached>/<v|->`. Counts and booleans only; never page text.
      const loc = page.locator(candidate);
      const count = await loc.count().catch(() => -1);
      const visible = count > 0 ? await loc.first().isVisible().catch(() => false) : false;
      counts.push(`${candidate}=${count}/${visible ? "v" : "-"}`);
    }
    parts.push(`${name}[${counts.join(" ")}]`);
  }
  // The Chat/Work surface decides whether the composer has a Pro tier at all, so
  // record how many radios are actually checked, not just that one is mounted.
  const checkedRadios = await page
    .locator('[role="radio"][aria-checked="true"]')
    .count()
    .catch(() => -1);
  const editables = await page.locator('[contenteditable="true"]').count().catch(() => -1);
  const rows = await page.locator('[role="row"]').count().catch(() => -1);
  const chrome = await describeChromeLabels(page);
  return `${parts.join(" ")} checkedRadios=${checkedRadios} contenteditable=${editables} roleRow=${rows} ${chrome}`
    .slice(0, 2000);
}

const LABEL_CAPTURE_MAX = 60;

/**
 * P-035 2026-09-21. Two chrome labels, captured so a model-control failure names
 * its own cause instead of costing another guess:
 *
 * - `pill` -- the composer's model pill, the element that DISPLAYS the selected
 *   model to the user. Always mounted, so it is capturable whatever the failure.
 * - `row` -- the menu row the `model-selected-text` assertion compares against.
 *   Only exists while that menu is open, and the failing path closes the menu
 *   before this diagnostic runs, so `absent` here is expected and means nothing.
 *
 * Both are whitespace-collapsed and length-capped, and both are UI chrome: a
 * model name and an aria-label. Neither can carry prompt or answer text.
 */
async function describeChromeLabels(page: Page): Promise<string> {
  return page
    .evaluate(
      ({ pill, row, max }) => {
        const clean = (value: string | null): string =>
          (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
        const describe = (selector: string): string => {
          const el = document.querySelector(selector);
          if (!el) return "absent";
          return `text="${clean(el.textContent)}" inner="${clean((el as HTMLElement).innerText)}" aria="${clean(
            el.getAttribute("aria-label"),
          )}"`;
        };
        return `pill(${describe(pill)}) modelRow(${describe(row)})`;
      },
      { pill: SELECTORS.thinkingPowerButton[0], row: SELECTORS.selectedPowerModel[0], max: LABEL_CAPTURE_MAX },
    )
    .catch(() => "unavailable");
}

function makeLogger(): { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void } {
  try {
    mkdirSync(dirname(DAEMON_LOG), { recursive: true });
  } catch {
    /* swallow */
  }
  const fd = (() => {
    try {
      return openSync(DAEMON_LOG, "a");
    } catch {
      return -1;
    }
  })();
  const write = (level: string, m: string): void => {
    // Lanes 1 and 2 share DAEMON_LOG (C-092 F6, advisory) — prefix each
    // line with the daemon's own pid so interleaved lane output stays
    // attributable without needing a per-lane log file.
    const line = `${new Date().toISOString()} [pid=${process.pid}] [${level}] ${m}\n`;
    if (fd >= 0) {
      try {
        writeSync(fd, line);
        return;
      } catch {
        /* fall through */
      }
    }
    try {
      appendFileSync(DAEMON_LOG, line);
    } catch {
      /* swallow */
    }
  };
  return {
    info: (m) => write("info", m),
    warn: (m) => write("warn", m),
    error: (m) => write("error", m),
  };
}
