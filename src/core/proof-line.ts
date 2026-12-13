/**
 * P-035 G22 (Maik 2026-12-13 10:49): one line per turn, written just before the
 * send, that proves which model and Pro power the composer had and whether
 * native Deep Research was selected. The daemon's stderr log carries no time
 * stamps, so the line names its own time and the facade invocation id; that is
 * what ties it to one turn after the fact.
 */
export interface PreSendProof {
  at: Date;
  invocationId?: string;
  model: string;
  power: number;
  deepResearch: boolean;
  /** The app attached as the Deep Research source, if any. */
  deepResearchSource?: string;
}

export function formatPreSendProof(proof: PreSendProof): string {
  const label = proof.model.replace(/["\r\n]/g, " ").trim().slice(0, 80);
  const invocation = (proof.invocationId ?? "").replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 80) || "none";
  return (
    `[cgpro:turn] pre-send proof at=${proof.at.toISOString()} invocation=${invocation} ` +
    `model="${label}" power=${proof.power} deepResearch=${proof.deepResearch ? "selected" : "off"}` +
    (proof.deepResearchSource
      ? ` source="${proof.deepResearchSource.replace(/["\r\n]/g, " ").trim().slice(0, 80)}"`
      : "")
  );
}
