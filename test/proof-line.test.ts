import { describe, expect, it } from "vitest";
import { formatPreSendProof } from "../src/core/proof-line.js";

describe("formatPreSendProof (P-035 G22)", () => {
  const at = new Date("2026-12-13T03:30:00.000Z");

  it("names time, invocation, picker label, power and Deep Research", () => {
    expect(formatPreSendProof({ at, invocationId: "inv-123", model: "GPT-6", power: 4, deepResearch: true })).toBe(
      '[cgpro:turn] pre-send proof at=2026-12-13T03:30:00.000Z invocation=inv-123 model="GPT-6" power=4 deepResearch=selected',
    );
  });

  it("says none and off when there is no invocation and no Deep Research", () => {
    const line = formatPreSendProof({ at, model: "Latest", power: 3, deepResearch: false });
    expect(line).toContain("invocation=none");
    expect(line).toContain("deepResearch=off");
  });

  it("names the Deep Research source app when one is attached", () => {
    const line = formatPreSendProof({ at, invocationId: "inv-9", model: "Latest", power: 4, deepResearch: true, deepResearchSource: 'p035-low-risk-workstation' });
    expect(line.endsWith('deepResearch=selected source="p035-low-risk-workstation"')).toBe(true);
    const plain = formatPreSendProof({ at, model: "Latest", power: 4, deepResearch: true });
    expect(plain).not.toContain("source=");
    const hostile = formatPreSendProof({ at, model: "Latest", power: 4, deepResearch: true, deepResearchSource: 'a"b\nc' });
    expect(hostile.split("\n")).toHaveLength(1);
    expect(hostile).toContain('source="a b c"');
  });

  it("keeps a hostile label or id on one line and inside its quotes", () => {
    const line = formatPreSendProof({ at, invocationId: "a b\n[cgpro:turn] x", model: 'G"6\nfake', power: 1, deepResearch: false });
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toContain('model="G 6 fake"');
    expect(line).toContain("invocation=abcgpro:turnx model=");
  });
});
