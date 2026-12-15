/**
 * Pull the user's chatgpt.com conversation history.
 *
 * Two paths, tried in order. Both run inside the page so the React
 * app's Authorization Bearer is attached:
 *
 *   1. /backend-api/conversations — the canonical paginated endpoint.
 *      Schema can drift; we accept several URL variants and a few
 *      response shapes.
 *   2. DOM sidebar scrape — last-resort fallback that reads `<a href="/c/...">`
 *      links out of the conversation history nav. Works even when the
 *      API endpoint changes name, but only returns what's currently
 *      mounted in the DOM (typically the most recent ~50).
 */

import type { Page } from "patchright";
import { SELECTORS } from "../browser/selectors.js";
import { backendApiFetch } from "../browser/chatgpt.js";

export interface RemoteConversation {
  id: string;
  title: string;
  /** ISO timestamp if the API gave us one. */
  updatedAt?: string;
  isArchived?: boolean;
  /** Tells the caller which path produced this row (for debugging). */
  source: "api" | "dom";
}

export interface FetchOptions {
  /** Cap the number of rows returned. Default 100. */
  limit?: number;
  /** Verbose logging to stderr. */
  debug?: boolean;
}

export interface ConnectorToolCall {
  id: string;
  name: string;
}

export interface LatestTurnConnectorState {
  calls: ConnectorToolCall[];
  currentUserNodeId: string | null;
  currentRole: string | null;
  currentStatus: string | null;
  currentEndTurn: boolean | null;
  currentContentType: string | null;
  currentIsThinkingPreamble: boolean;
  /**
   * The model that produced the current assistant message, from the
   * conversation record. The r39 probe found chatgpt.com's 2026-09 markup no
   * longer exposes `data-message-model-slug` on the bubble, so the record is
   * the only place this identity survives. Resolved slug wins over the
   * requested slug; absent metadata is null.
   */
  currentModelSlug: string | null;
  /**
   * The current assistant message's stored reply text when its content is
   * text, with the string parts joined by newlines. The DOM bubble can hold
   * only a fragment of the reply (a file path) with the rest outside markdown
   * containers, so this is the authoritative full reply. Null for non-text
   * content (a thinking preamble, a widget, etc.).
   */
  currentText: string | null;
  /**
   * P-035 2026-12-15. The current message's raw `metadata` object, for the
   * content-light identity line (`formatRecordMetadataShape`); absent or null
   * when the record has none.
   */
  currentMetadata?: Record<string, unknown> | null;
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function invokedResourceToolName(message: JsonObject, expectedAppName?: string): string | null {
  const metadata = asObject(message.metadata);
  const invokedResource = asObject(metadata?.invoked_resource);
  if (expectedAppName !== undefined && invokedResource?.app_name !== expectedAppName) return null;
  const resourceUri = invokedResource?.resource_uri;
  if (typeof resourceUri !== "string") return null;
  return resourceUri.split("/").filter(Boolean).at(-1) ?? null;
}

/**
 * Extract connector tools from only the latest user turn on the current
 * conversation branch. Older turns and abandoned branches are excluded.
 */
export function extractLatestTurnToolCalls(body: unknown, expectedAppName?: string): ConnectorToolCall[] {
  const root = asObject(body);
  const mapping = asObject(root?.mapping);
  let nodeId = typeof root?.current_node === "string" ? root.current_node : null;
  if (!mapping || !nodeId) return [];

  const reverseChronological: ConnectorToolCall[] = [];
  const seenNodes = new Set<string>();
  while (nodeId && !seenNodes.has(nodeId)) {
    seenNodes.add(nodeId);
    const node = asObject(mapping[nodeId]);
    if (!node) break;
    const message = asObject(node.message);
    const author = asObject(message?.author);
    if (author?.role === "user") break;
    if (message && author?.role === "tool") {
      const name = invokedResourceToolName(message, expectedAppName);
      if (name) {
        const messageId = typeof message.id === "string" ? message.id : nodeId;
        reverseChronological.push({ id: messageId, name });
      }
    }
    nodeId = typeof node.parent === "string" ? node.parent : null;
  }
  return reverseChronological.reverse();
}

export function extractLatestTurnConnectorState(
  body: unknown,
  expectedAppName?: string,
): LatestTurnConnectorState {
  const root = asObject(body);
  const mapping = asObject(root?.mapping);
  const currentNodeId = typeof root?.current_node === "string" ? root.current_node : null;
  const currentNode = currentNodeId && mapping ? asObject(mapping[currentNodeId]) : null;
  const currentMessage = asObject(currentNode?.message);
  const currentAuthor = asObject(currentMessage?.author);
  const currentContent = asObject(currentMessage?.content);
  const currentMetadata = asObject(currentMessage?.metadata);
  const currentContentType = typeof currentContent?.content_type === "string" ? currentContent.content_type : null;
  const currentParts = currentContent?.parts;
  let userNodeId = currentNodeId;
  const seen = new Set<string>();
  while (mapping && userNodeId && !seen.has(userNodeId)) {
    seen.add(userNodeId);
    const node = asObject(mapping[userNodeId]);
    if (asObject(asObject(node?.message)?.author)?.role === "user") break;
    userNodeId = typeof node?.parent === "string" ? node.parent : null;
  }
  if (!mapping || (userNodeId && asObject(asObject(asObject(mapping[userNodeId])?.message)?.author)?.role !== "user")) userNodeId = null;
  return {
    currentUserNodeId: userNodeId,
    calls: extractLatestTurnToolCalls(body, expectedAppName),
    currentRole: typeof currentAuthor?.role === "string" ? currentAuthor.role : null,
    currentStatus: typeof currentMessage?.status === "string" ? currentMessage.status : null,
    currentEndTurn: typeof currentMessage?.end_turn === "boolean" ? currentMessage.end_turn : null,
    currentContentType,
    currentIsThinkingPreamble: currentMetadata?.is_thinking_preamble_message === true,
    currentModelSlug: typeof currentMetadata?.resolved_model_slug === "string"
      ? currentMetadata.resolved_model_slug
      : typeof currentMetadata?.model_slug === "string"
        ? currentMetadata.model_slug
        : null,
    currentText: currentContentType === "text"
      ? (Array.isArray(currentParts)
          ? currentParts.filter((part): part is string => typeof part === "string").join("\n")
          : "")
      : null,
    currentMetadata,
  };
}

export function extractLatestTurnToolNames(body: unknown, expectedAppName?: string): string[] {
  return extractLatestTurnToolCalls(body, expectedAppName).map((call) => call.name);
}

export interface NativeResearchReport {
  text: string;
  model: string | null;
  userNodeId: string;
}

/**
 * GPT-6 Deep Research (P-035 2026-10-08, invocation 144151b2): the report keeps
 * `【31†L381-L390】` markers in its text, leaves `content_references` empty and
 * puts the sources in `metadata.citations` as
 * `{ start_ix, end_ix, citation_format_type: "tether_v4", metadata: { type: "webpage", title, url } }`.
 * The offsets are code points (Python-side), not UTF-16 units. A citation is
 * replaced only when its span is exactly one marker; anything else stays
 * visible so the caller still counts it as unresolved.
 */
function resolveOffsetCitations(text: string, citations: unknown): string {
  if (!Array.isArray(citations) || citations.length === 0) return text;
  const chars = Array.from(text);
  const spans: Array<{ start: number; end: number; link: string }> = [];
  for (const value of citations) {
    const citation = asObject(value);
    const source = asObject(citation?.metadata);
    const start = citation?.start_ix;
    const end = citation?.end_ix;
    const url = typeof source?.url === "string" ? source.url : "";
    if (typeof start !== "number" || typeof end !== "number" || !/^https?:\/\//.test(url)) continue;
    if (!/^【[^】]*】$/.test(chars.slice(start, end).join(""))) continue;
    const label = (typeof source?.title === "string" && source.title.trim()) || url.split("/")[2];
    const href = url.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\s/g, "%20");
    spans.push({ start, end, link: `([${label.replace(/[[\]]/g, "\\$&")}](${href}))` });
  }
  spans.sort((a, b) => b.start - a.start);
  let floor = chars.length;
  for (const span of spans) {
    if (span.end > floor) continue; // overlapping spans: keep the later one only
    chars.splice(span.start, span.end - span.start, span.link);
    floor = span.start;
  }
  return chars.join("");
}

function modelSlugOf(metadata: JsonObject | null): string | null {
  for (const key of ["resolved_model_slug", "model_slug"]) {
    const slug = metadata?.[key];
    if (typeof slug === "string" && slug.trim()) return slug.trim();
  }
  return null;
}

/** Native research reports live in the app widget, not an assistant bubble. */
export function extractLatestNativeResearchReport(body: unknown): NativeResearchReport | null {
  const root = asObject(body);
  const mapping = asObject(root?.mapping);
  let nodeId = typeof root?.current_node === "string" ? root.current_node : null;
  const seen = new Set<string>();
  let recovered: Omit<NativeResearchReport, "userNodeId"> | null = null;
  while (mapping && nodeId && !seen.has(nodeId)) {
    seen.add(nodeId);
    const node = asObject(mapping[nodeId]);
    if (!node) break;
    const message = asObject(node.message);
    const role = asObject(message?.author)?.role;
    if (role === "user") return recovered ? { ...recovered, userNodeId: nodeId } : null;
    const metadata = asObject(message?.metadata);
    const resource = asObject(metadata?.invoked_resource);
    if (!recovered && role === "tool" && resource?.resource_uri === "/connector_openai_deep_research/start") {
      const raw = asObject(metadata?.chatgpt_sdk)?.widget_state;
      let state: JsonObject | null;
      try { state = asObject(typeof raw === "string" ? JSON.parse(raw) : raw); }
      catch { return null; }
      const report = asObject(state?.report_message);
      const content = asObject(report?.content);
      // An earlier report must not satisfy a newer/incomplete app invocation.
      if (state?.status !== "completed" || asObject(report?.author)?.role !== "assistant" ||
          report?.status !== "finished_successfully" || report?.end_turn !== true ||
          content?.content_type !== "text" || !Array.isArray(content.parts)) return null;
      const reportMetadata = asObject(report.metadata);
      // Offsets index the untrimmed text, so citations resolve before trim.
      let text = resolveOffsetCitations(
        content.parts.filter((part): part is string => typeof part === "string").join("\n"),
        reportMetadata?.citations,
      ).trim();
      if (!text) return null;
      const references = reportMetadata?.content_references;
      if (Array.isArray(references)) {
        for (const value of references) {
          const ref = asObject(value);
          // sources_footnote can use a single space as its placeholder.
          // Replacing that globally would concatenate every word in a report.
          if (typeof ref?.matched_text === "string" && ref.matched_text.startsWith("\uE200") && typeof ref.alt === "string") {
            text = text.split(ref.matched_text).join(ref.alt);
          }
        }
      }
      // The engine is the report's own slug (P-035 D13 2026-10-08, run 144151b2:
      // "deep-research-mini" under a GPT-6 Pro composer). The app tool node's
      // slug only names the model that dispatched it, so a report without its
      // own slug has an unknown engine: the dispatcher would read as a full
      // engine and clear a reduced-engine hold (P-035 review F1 2026-10-08).
      // Never the composer's model either.
      recovered = { text, model: modelSlugOf(reportMetadata) };
    }
    nodeId = typeof node.parent === "string" ? node.parent : null;
  }
  return null;
}

/** Snapshot all existing turns before Send, including abandoned branches. */
export async function fetchNativeResearchUserNodes(page: Page, conversationId: string): Promise<Set<string>> {
  const result = await fetchConversationForCorroboration(page, conversationId, 12_000, true);
  const mapping = asObject(asObject(result.body)?.mapping);
  if (!result.ok || !mapping || Object.keys(mapping).length === 0) {
    throw new Error(`Cannot establish native research turn boundary (HTTP ${result.status})`);
  }
  return new Set(Object.entries(mapping)
    .filter(([, node]) => asObject(asObject(asObject(node)?.message)?.author)?.role === "user")
    .map(([id]) => id));
}

export async function fetchLatestNativeResearchReport(page: Page, conversationId: string): Promise<NativeResearchReport | null> {
  const result = await fetchConversationForCorroboration(page, conversationId, 12_000, true);
  if (!result.ok) throw new Error(`Native research report read failed with HTTP ${result.status}`);
  return extractLatestNativeResearchReport(result.body);
}

/**
 * Corroboration read retry (P-035 audit 2026-09-02, P1-1).
 *
 * chatgpt.com answers these conversation GETs with HTTP 429 under load.
 * Throwing on the first non-200 discards an already-finished 14-60 minute
 * turn, so the read is retried with bounded jittered backoff. This is safe
 * ONLY because the endpoint is an idempotent GET — never route a
 * prompt-submitting POST through it.
 */
const CORROBORATION_MAX_ATTEMPTS = 4;
const CORROBORATION_BASE_DELAY_MS = 1_000;
const CORROBORATION_MAX_DELAY_MS = 8_000;
const CORROBORATION_JITTER_MS = 250;

function parseRetryAfterMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

function corroborationRetryDelayMs(attempt: number, retryAfter: string | null | undefined): number {
  const advertised = parseRetryAfterMs(retryAfter);
  if (advertised !== null) return advertised;
  const backoff = Math.min(CORROBORATION_BASE_DELAY_MS * 2 ** (attempt - 1), CORROBORATION_MAX_DELAY_MS);
  return backoff + Math.random() * CORROBORATION_JITTER_MS;
}

/**
 * Single place both corroboration fetches route through. Retries HTTP 429,
 * 404 and 5xx up to `CORROBORATION_MAX_ATTEMPTS`; every other status (including
 * the 401 that means "no access token") is returned on the first response.
 *
 * P-035 2026-09-21. 404 joined the retryable set after a connector-required
 * planning turn on `intelli` retrieved connector evidence -- 35 tool calls,
 * counted live from the turn stream -- and was then discarded because THIS read
 * of its own conversation answered 404 (daemon.log 02:15:10.857Z, invocation
 * e92a718d). The old policy treated 404 as terminal on the reasoning that "a
 * genuinely absent conversation 404s forever", which is true of an absent
 * conversation but not of this read: it is an idempotent GET of a conversation
 * the turn is demonstrably inside, and the failure is transient far more often
 * than it is permanent -- an edge/CDN miss, or a conversation not yet readable
 * server-side when the read races the end of the turn. Retrying costs a few
 * seconds when the 404 IS permanent, and the refusal is then identical.
 *
 * This deliberately does NOT weaken the gate. The read must still eventually
 * succeed and must still show the required connector was used; what changes is
 * only how many times a transient answer is believed. Accepting the turn on its
 * own self-report instead -- "the stream showed connector calls, so skip the
 * read" -- is the change that would hollow the gate out, because independence
 * from the turn's self-report is the entire reason this read exists.
 */
async function fetchConversationForCorroboration(
  page: Page,
  conversationId: string,
  timeoutMs: number,
  retryTransient: boolean,
): Promise<{ ok: boolean; status: number; body: unknown; retryAfter?: string | null }> {
  const url = `/backend-api/conversation/${conversationId}`;
  let result = await backendApiFetch(page, url, { timeoutMs });
  const attempts = retryTransient ? CORROBORATION_MAX_ATTEMPTS : 1;
  for (let attempt = 1; attempt < attempts; attempt++) {
    if (result.ok || (result.status !== 429 && result.status !== 404 && result.status < 500)) break;
    const delayMs = corroborationRetryDelayMs(attempt, result.retryAfter);
    // A bounded read may give up, but must never retry before Retry-After.
    if (delayMs > CORROBORATION_MAX_DELAY_MS + CORROBORATION_JITTER_MS) break;
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    result = await backendApiFetch(page, url, { timeoutMs });
  }
  return result;
}

export async function fetchLatestTurnToolCalls(
  page: Page,
  conversationId: string,
  expectedAppName?: string,
  timeoutMs = 10_000,
  retryTransient = true,
): Promise<ConnectorToolCall[]> {
  const result = await fetchConversationForCorroboration(page, conversationId, timeoutMs, retryTransient);
  if (!result.ok) {
    throw new Error(`conversation tool evidence fetch failed with HTTP ${result.status}`);
  }
  return extractLatestTurnToolCalls(result.body, expectedAppName);
}

export async function fetchLatestTurnConnectorState(
  page: Page,
  conversationId: string,
  expectedAppName?: string,
  timeoutMs = 10_000,
  retryTransient = true,
): Promise<LatestTurnConnectorState> {
  const result = await fetchConversationForCorroboration(page, conversationId, timeoutMs, retryTransient);
  if (!result.ok) {
    throw Object.assign(new Error(`conversation connector state fetch failed with HTTP ${result.status}`), { retryAfterMs: parseRetryAfterMs(result.retryAfter) });
  }
  return extractLatestTurnConnectorState(result.body, expectedAppName);
}

export async function fetchLatestTurnToolNames(
  page: Page,
  conversationId: string,
  expectedAppName?: string,
  timeoutMs = 10_000,
): Promise<string[]> {
  return (await fetchLatestTurnToolCalls(page, conversationId, expectedAppName, timeoutMs)).map((call) => call.name);
}

export async function fetchRemoteConversations(
  page: Page,
  opts: FetchOptions = {},
): Promise<RemoteConversation[]> {
  const limit = opts.limit ?? 100;
  const debug = opts.debug ?? process.env.CGPRO_DEBUG === "1";
  const log = (m: string): void => {
    if (debug) console.error("[cgpro:conversations]", m);
  };

  const fromApi = await fetchViaApi(page, limit, log);
  if (fromApi && fromApi.length > 0) return fromApi;

  log("API path returned no rows — falling back to DOM sidebar scrape.");
  return await fetchViaDom(page, limit, log);
}

async function fetchViaApi(
  page: Page,
  limit: number,
  log: (m: string) => void,
): Promise<RemoteConversation[] | null> {
  const urls = [
    `/backend-api/conversations?offset=0&limit=${limit}&order=updated`,
    `/backend-api/conversations?offset=0&limit=${limit}&order=updated&is_archived=false`,
    `/backend-api/me/conversations?offset=0&limit=${limit}`,
  ];

  for (const url of urls) {
    const result = await backendApiFetch(page, url);
    log(
      `${url} → ok=${result.ok} status=${result.status} bodyKeys=${
        result.body && typeof result.body === "object"
          ? Object.keys(result.body as object).join(",")
          : "(none)"
      }`,
    );
    if (!result.ok) continue;
    const rows = extractItems(result.body);
    if (rows.length > 0) {
      log(`${url} → matched ${rows.length} rows`);
      return rows.slice(0, limit);
    }
  }
  return null;
}

function extractItems(body: unknown): RemoteConversation[] {
  if (!body || typeof body !== "object") return [];
  const obj = body as Record<string, unknown>;
  const rawList = (Array.isArray(obj.items) ? obj.items : Array.isArray(obj.conversations) ? obj.conversations : []) as Array<Record<string, unknown>>;
  const out: RemoteConversation[] = [];
  for (const it of rawList) {
    const id = typeof it.id === "string" ? it.id : null;
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) continue;
    const title = typeof it.title === "string" && it.title.trim().length > 0 ? it.title.trim() : "(untitled)";
    const updateTime = it.update_time ?? it.updated_at;
    const updatedAt = typeof updateTime === "string" ? updateTime : typeof updateTime === "number" ? new Date(updateTime * 1000).toISOString() : undefined;
    const isArchived = typeof it.is_archived === "boolean" ? it.is_archived : undefined;
    out.push({ id, title, updatedAt, isArchived, source: "api" });
  }
  return out;
}

async function fetchViaDom(
  page: Page,
  limit: number,
  log: (m: string) => void,
): Promise<RemoteConversation[]> {
  const links = await page
    .evaluate((sels) => {
      const tried: { sel: string; count: number }[] = [];
      for (const sel of sels) {
        const items = document.querySelectorAll(sel);
        tried.push({ sel, count: items.length });
        if (items.length === 0) continue;
        const out: { id: string; title: string }[] = [];
        items.forEach((el) => {
          const a = (el.tagName === "A" ? el : el.querySelector("a")) as HTMLAnchorElement | null;
          if (!a) return;
          const m = a.href.match(/\/c\/([0-9a-f-]{36})/i);
          if (!m) return;
          const text = (a.textContent ?? "").trim();
          out.push({ id: m[1], title: text.length > 0 ? text : "(untitled)" });
        });
        if (out.length > 0) return { tried, out };
      }
      return { tried, out: [] };
    }, SELECTORS.conversationItem)
    .catch((e) => {
      log(`DOM evaluate threw: ${(e as Error).message}`);
      return { tried: [] as { sel: string; count: number }[], out: [] as { id: string; title: string }[] };
    });

  for (const t of links.tried) {
    log(`dom selector "${t.sel}": ${t.count} matches`);
  }
  return links.out.slice(0, limit).map((l) => ({
    id: l.id,
    title: l.title,
    source: "dom" as const,
  }));
}
