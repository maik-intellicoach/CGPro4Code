/**
 * P-035 2026-12-15. The served-model identity rule for a Pro turn.
 *
 * Live 10:13 SGT: a connector planning turn on "6.3 Astra Pro" succeeded, yet
 * the facade failed it `model_mismatch`: the record's slug was
 * `gpt-6.3-astra-wm`, and the old rule wanted "pro" in the slug. The same turn's
 * pre-send proof (`ensureProSixMaximum`) had verified Pro effort at maximum
 * power on the picker's newest model, and Maik ruled the same day that
 * "6.3 Astra Pro" is the model to select. So that slug family is accepted, but
 * only with that same turn's proof; without it the mismatch stands as before.
 */

/** The 6.x Astra slug family, narrowly: `gpt-6.3-astra`, `gpt-6.3-astra-wm`. */
export const ASTRA_PRO_SLUG = /^gpt-6\.\d+-astra(-[a-z]+)?$/;

export interface ServedModelInput {
  /** The slug cgpro asked for (e.g. `gpt-6-pro`). */
  wanted: string | null | undefined;
  /** The slug the response came from (DOM or record), or null. */
  served: string | null;
  /** A native Deep Research report answered this turn. */
  nativeReport: boolean;
  /** Native Deep Research's verified maximum UI setting (2026-09-09 basis). */
  nativeMaximumVerified: boolean;
  /**
   * This same turn's pre-send proof returned: Pro effort, maximum power, on the
   * picker's newest model (`ensureProSixMaximum` resolved, never re-read).
   */
  proPreSendVerified: boolean;
}

export type ServedModelVerdict =
  | { mismatch: false; basis: "not-pro" | "slug" | "native-maximum" | "pre-send-proof" }
  | { mismatch: true };

export function servedModelVerdict(input: ServedModelInput): ServedModelVerdict {
  const wantedPro = (input.wanted ?? "").toLowerCase().includes("pro");
  if (!wantedPro) return { mismatch: false, basis: "not-pro" };
  if ((input.served ?? "").toLowerCase().includes("pro")) return { mismatch: false, basis: "slug" };
  if (input.nativeReport && input.nativeMaximumVerified) return { mismatch: false, basis: "native-maximum" };
  if (input.proPreSendVerified && input.served !== null && ASTRA_PRO_SLUG.test(input.served)) {
    return { mismatch: false, basis: "pre-send-proof" };
  }
  return { mismatch: true };
}

/** Metadata keys whose values are logged (identity evidence only). */
const IDENTITY_KEY = /model|effort|thinking|pro|reasoning/i;
const IDENTITY_VALUE_MAX = 60;

/**
 * One content-light line on the finished message record's metadata: every
 * key NAME, plus the values of identity-looking keys only, each capped at 60
 * characters. Evidence of whether the record itself marks Pro.
 */
export function formatRecordMetadataShape(metadata: Record<string, unknown> | null): string {
  if (!metadata) return "[cgpro:model] record metadata=none";
  const keys = Object.keys(metadata);
  const values: Record<string, string> = {};
  for (const key of keys) {
    if (!IDENTITY_KEY.test(key)) continue;
    const value = metadata[key];
    const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
    values[key] = text.replace(/[\r\n]+/g, " ").slice(0, IDENTITY_VALUE_MAX);
  }
  return `[cgpro:model] record metadata keys=${JSON.stringify(keys)} values=${JSON.stringify(values)}`;
}
