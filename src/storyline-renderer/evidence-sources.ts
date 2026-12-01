export interface EvidenceSourceCounts {
  traces: number;
  files: number;
  evidence: number;
}

interface EvidenceReference {
  atomId: string;
}

interface EvidenceCarrier {
  evidenceAtomIds: readonly string[];
}

interface HistoricalEvidenceCarrier {
  historicalEvidenceAtomIds: readonly string[];
}

export function deriveEvidenceSourceCounts(
  card: { evidence: readonly EvidenceReference[] },
  traceEntries: readonly EvidenceCarrier[],
  visibleFiles: readonly HistoricalEvidenceCarrier[],
): EvidenceSourceCounts {
  const evidenceIds = new Set(card.evidence.map((item) => item.atomId));
  const intersects = (ids: readonly string[]) => ids.some((id) => evidenceIds.has(id));
  return {
    traces: traceEntries.filter((entry) => intersects(entry.evidenceAtomIds)).length,
    files: visibleFiles.filter((file) => intersects(file.historicalEvidenceAtomIds)).length,
    evidence: evidenceIds.size,
  };
}

export function deriveEvidenceSourceCountsForAtoms(
  atomIds: readonly string[],
  traceEntries: readonly EvidenceCarrier[],
  visibleFiles: readonly HistoricalEvidenceCarrier[],
): EvidenceSourceCounts {
  return deriveEvidenceSourceCounts(
    { evidence: atomIds.map((atomId) => ({ atomId })) },
    traceEntries,
    visibleFiles,
  );
}

export function evidenceSourceLabel(counts: EvidenceSourceCounts): string {
  const sources = [
    counts.traces ? `${counts.traces} trace${counts.traces === 1 ? "" : "s"}` : "",
    counts.files ? `${counts.files} file${counts.files === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  if (sources.length) return `@ ${sources.join(" · ")}`;
  return `@ ${counts.evidence} evidence`;
}

interface TraceCarrier extends EvidenceCarrier {
  cursor: number;
}

/**
 * The baseline summarizer mints `<observation>:baseline-trace` for an
 * observation that carried no evidence of its own, so a summary sentence can
 * still cite it. The trace panel shows a call and its result as one entry,
 * though, so the cited id is often the call — an id no visible row carries,
 * which left the sentence reading "@ 1 evidence" and highlighting nothing when
 * opened. Hand each such atom to the row that absorbed its observation: the
 * entry at the atom's own cursor, or the immediately following one it
 * collapsed into. An atom no row absorbed (our own instrumentation, folded out
 * of the panel entirely) is left alone and still reads as bare evidence.
 */
export function attachBaselineTraceAtoms<T extends TraceCarrier>(
  traceEntries: T[],
  evidenceIndex: Readonly<Record<string, { cursor: number }>> | undefined,
): T[] {
  if (!evidenceIndex) return traceEntries;
  const carried = new Set(traceEntries.flatMap((entry) => entry.evidenceAtomIds));
  const additions = new Map<number, string[]>();
  for (const [atomId, evidence] of Object.entries(evidenceIndex)) {
    if (!atomId.endsWith(":baseline-trace") || carried.has(atomId)) continue;
    const index = traceEntries.findIndex((entry) =>
      entry.cursor >= evidence.cursor && entry.cursor <= evidence.cursor + 1);
    if (index < 0) continue;
    additions.set(index, [...additions.get(index) ?? [], atomId]);
  }
  if (!additions.size) return traceEntries;
  return traceEntries.map((entry, index) => {
    const added = additions.get(index);
    return added
      ? { ...entry, evidenceAtomIds: [...entry.evidenceAtomIds, ...added] }
      : entry;
  });
}
