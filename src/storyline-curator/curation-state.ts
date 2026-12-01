import type { StorylineSnapshot } from "./types";

/**
 * Canonical terminal curation health shared by live delivery and replay.
 *
 * Historical failures are audit evidence, not current health. A role that
 * later accepts work has recovered; pending or still-open evidence remains
 * degraded regardless of the Agent runtime's terminal state.
 */
export function isStorylineCurationDegraded(
  snapshot: Pick<
    StorylineSnapshot,
    "pendingObservationCount" | "unresolvedEvidence" | "semanticWorkerCalls" | "reconciliations"
  >,
): boolean {
  if (snapshot.pendingObservationCount > 0) return true;
  if (snapshot.unresolvedEvidence.some((item) => item.status === "open")) return true;
  if (snapshot.reconciliations.some((item) =>
    item.class === "unsupported" && item.status === "open"
  )) return true;

  const lastVerdictByRole = new Map<string, string>();
  for (const call of snapshot.semanticWorkerCalls ?? []) {
    lastVerdictByRole.set(call.role, call.verdict);
  }
  return [...lastVerdictByRole.values()].some((verdict) => verdict !== "accepted");
}
