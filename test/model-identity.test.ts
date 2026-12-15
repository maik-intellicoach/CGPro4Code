import { describe, expect, it } from "vitest";
import { ASTRA_PRO_SLUG, formatRecordMetadataShape, servedModelVerdict } from "../src/core/model-identity.js";
import { extractLatestTurnConnectorState } from "../src/api/conversations.js";

// P-035 2026-12-15. Live 10:13 SGT: a correct "6.3 Astra Pro" connector turn
// failed `model_mismatch` on slug `gpt-6.3-astra-wm` although its own
// pre-send proof had verified Pro effort at 5/5 on the picker's newest model.
describe("served model identity (P-035 2026-12-15)", () => {
  const base = { wanted: "gpt-6-pro", nativeReport: false, nativeMaximumVerified: false };

  it("accepts the 6.3 Astra slug with this turn's pre-send proof", () => {
    expect(servedModelVerdict({ ...base, served: "gpt-6.3-astra-wm", proPreSendVerified: true }))
      .toEqual({ mismatch: false, basis: "pre-send-proof" });
    expect(servedModelVerdict({ ...base, served: "gpt-6.3-astra", proPreSendVerified: true }))
      .toEqual({ mismatch: false, basis: "pre-send-proof" });
  });

  it("keeps the mismatch for the same slug without the proof", () => {
    expect(servedModelVerdict({ ...base, served: "gpt-6.3-astra-wm", proPreSendVerified: false }))
      .toEqual({ mismatch: true });
  });

  it("keeps the mismatch for other slugs even with the proof (narrow match)", () => {
    for (const served of ["gpt-5-thinking", "gpt-6.3-astra-wm-mini2", "gpt-6-astra", "x-gpt-6.3-astra", null]) {
      expect(servedModelVerdict({ ...base, served, proPreSendVerified: true })).toEqual({ mismatch: true });
    }
    expect(ASTRA_PRO_SLUG.test("gpt-6.10-astra-wm")).toBe(true);
    expect(ASTRA_PRO_SLUG.test("gpt-6.3-astra-wm-2")).toBe(false);
  });

  it("leaves the old gpt-6-pro path unchanged, with or without the proof", () => {
    expect(servedModelVerdict({ ...base, served: "gpt-6-pro", proPreSendVerified: false }))
      .toEqual({ mismatch: false, basis: "slug" });
    expect(servedModelVerdict({ ...base, served: "gpt-6-pro", proPreSendVerified: true }))
      .toEqual({ mismatch: false, basis: "slug" });
  });

  it("leaves the native Deep Research basis and non-Pro asks unchanged", () => {
    expect(servedModelVerdict({
      wanted: "gpt-6-pro", served: "research-engine", nativeReport: true, nativeMaximumVerified: true, proPreSendVerified: true,
    })).toEqual({ mismatch: false, basis: "native-maximum" });
    expect(servedModelVerdict({
      wanted: "gpt-6-pro", served: "research-engine", nativeReport: true, nativeMaximumVerified: false, proPreSendVerified: false,
    })).toEqual({ mismatch: true });
    expect(servedModelVerdict({ ...base, wanted: "gpt-5-thinking", served: "gpt-6.3-astra-wm", proPreSendVerified: false }))
      .toEqual({ mismatch: false, basis: "not-pro" });
  });
});

describe("record metadata identity line (P-035 2026-12-15)", () => {
  it("names every key and gives values only for identity keys, capped at 60", () => {
    const line = formatRecordMetadataShape({
      resolved_model_slug: "gpt-6.3-astra-wm",
      thinking_effort: { level: "pro", detail: "x".repeat(100) },
      citations: [{ url: "https://example.com" }],
      message_type: "next",
    });
    const values = JSON.parse(line.slice(line.indexOf("values=") + 7)) as Record<string, string>;
    expect(line).toContain('keys=["resolved_model_slug","thinking_effort","citations","message_type"]');
    expect(values.resolved_model_slug).toBe("gpt-6.3-astra-wm");
    expect(values.thinking_effort).toHaveLength(60);
    expect(values).not.toHaveProperty("citations");
    expect(values).not.toHaveProperty("message_type");
  });

  it("says none for a record without metadata", () => {
    expect(formatRecordMetadataShape(null)).toBe("[cgpro:model] record metadata=none");
  });

  it("carries the current message's metadata through the record extraction", () => {
    const state = extractLatestTurnConnectorState({
      current_node: "a",
      mapping: {
        u: { message: { author: { role: "user" } } },
        a: {
          parent: "u",
          message: {
            author: { role: "assistant" },
            status: "finished_successfully",
            end_turn: true,
            content: { content_type: "text", parts: ["ok"] },
            metadata: { resolved_model_slug: "gpt-6.3-astra-wm" },
          },
        },
      },
    });
    expect(state.currentModelSlug).toBe("gpt-6.3-astra-wm");
    expect(state.currentMetadata).toEqual({ resolved_model_slug: "gpt-6.3-astra-wm" });
  });
});
