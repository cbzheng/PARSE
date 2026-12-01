export interface RendererTraceDetail {
  label: string;
  value: string;
}

export interface RendererTraceFileChange {
  path: string;
  changeKind: string;
  evidenceAtomIds: string[];
}

export interface RendererTraceEntry {
  id: string;
  cursor: number;
  observedAt: string;
  kind: string;
  status?: string;
  agentId?: string;
  source: string;
  authority: string;
  routine: boolean;
  isFinalAnswer: boolean;
  summary: string;
  evidenceAtomIds: string[];
  details: RendererTraceDetail[];
  fileChanges: RendererTraceFileChange[];
}

export interface RendererInspectionFileVersion {
  cursor: number;
  changeKind: string;
  state: "present" | "deleted";
  kind: string;
  sizeBytes: number;
  mediaType?: string;
  textExcerpt?: string;
  textTruncated?: boolean;
  evidenceAtomIds: string[];
}

export interface RendererInspectionFileHistory {
  path: string;
  baseline?: RendererInspectionFileVersion;
  changes: RendererInspectionFileVersion[];
}

export interface RendererInspectionSnapshot {
  schemaVersion: 1;
  runId: string;
  throughCursor: number;
  traceEntries: RendererTraceEntry[];
  files: RendererInspectionFileHistory[];
}

export interface RendererVisibleFile extends RendererInspectionFileVersion {
  path: string;
  historicalEvidenceAtomIds: string[];
}

export function parseStorylineInspection(
  value: unknown,
  expectedRunId?: string,
): RendererInspectionSnapshot {
  const input = record(value, "inspection");
  if (input.schemaVersion !== 1) throw new Error("Unsupported inspection schema version.");
  const runId = string(input.runId, "inspection.runId");
  if (expectedRunId && runId !== expectedRunId) {
    throw new Error(`Inspection belongs to run ${runId}, not ${expectedRunId}.`);
  }
  const throughCursor = integer(input.throughCursor, "inspection.throughCursor");
  const traceEntries = array(input.traceEntries, "inspection.traceEntries").map((candidate, index) => {
    const item = record(candidate, `inspection.traceEntries[${index}]`);
    const evidenceAtomIds = strings(item.evidenceAtomIds, `${index}.evidenceAtomIds`, 64);
    const details = array(item.details, `${index}.details`, 8).map((detail, detailIndex) => {
      const entry = record(detail, `${index}.details[${detailIndex}]`);
      return { label: string(entry.label, "detail.label"), value: string(entry.value, "detail.value") };
    });
    const fileChanges = array(item.fileChanges, `${index}.fileChanges`, 64).map((change, changeIndex) => {
      const entry = record(change, `${index}.fileChanges[${changeIndex}]`);
      return {
        path: relativePath(entry.path, "fileChange.path"),
        changeKind: string(entry.changeKind, "fileChange.changeKind"),
        evidenceAtomIds: strings(entry.evidenceAtomIds, "fileChange.evidenceAtomIds", 64),
      };
    });
    return {
      id: string(item.id, "trace.id"),
      cursor: integer(item.cursor, "trace.cursor", 1),
      observedAt: string(item.observedAt, "trace.observedAt"),
      kind: string(item.kind, "trace.kind"),
      ...(item.status === undefined ? {} : { status: string(item.status, "trace.status") }),
      ...(item.agentId === undefined ? {} : { agentId: string(item.agentId, "trace.agentId") }),
      source: string(item.source, "trace.source"),
      authority: string(item.authority, "trace.authority"),
      routine: item.routine === true,
      isFinalAnswer: item.isFinalAnswer === true,
      summary: string(item.summary, "trace.summary"),
      evidenceAtomIds,
      details,
      fileChanges,
    } satisfies RendererTraceEntry;
  });
  let priorCursor = 0;
  for (const item of traceEntries) {
    if (item.cursor <= priorCursor) throw new Error("Inspection trace cursors must be strictly increasing.");
    priorCursor = item.cursor;
  }
  const files = array(input.files, "inspection.files").map((candidate, index) => {
    const item = record(candidate, `inspection.files[${index}]`);
    return {
      path: relativePath(item.path, `inspection.files[${index}].path`),
      ...(item.baseline === undefined ? {} : {
        baseline: parseFileVersion(item.baseline, `inspection.files[${index}].baseline`),
      }),
      changes: array(item.changes, `inspection.files[${index}].changes`).map((change, changeIndex) =>
        parseFileVersion(change, `inspection.files[${index}].changes[${changeIndex}]`)
      ),
    } satisfies RendererInspectionFileHistory;
  });
  return { schemaVersion: 1, runId, throughCursor, traceEntries, files };
}

export function inspectionFilesAtCursor(
  inspection: RendererInspectionSnapshot | undefined,
  throughCursor: number,
): RendererVisibleFile[] {
  if (!inspection) return [];
  return inspection.files.flatMap((history) => {
    const versions = [
      ...(history.baseline && history.baseline.cursor <= throughCursor ? [history.baseline] : []),
      ...history.changes.filter((change) => change.cursor <= throughCursor),
    ];
    const latest = versions.at(-1);
    if (!latest) return [];
    return [{
      ...latest,
      path: history.path,
      historicalEvidenceAtomIds: unique(versions.flatMap((version) => version.evidenceAtomIds)),
    }];
  });
}

function parseFileVersion(value: unknown, label: string): RendererInspectionFileVersion {
  const item = record(value, label);
  const state = string(item.state, `${label}.state`);
  if (state !== "present" && state !== "deleted") throw new Error(`${label}.state is invalid.`);
  return {
    cursor: integer(item.cursor, `${label}.cursor`),
    changeKind: string(item.changeKind, `${label}.changeKind`),
    state,
    kind: string(item.kind, `${label}.kind`),
    sizeBytes: integer(item.sizeBytes, `${label}.sizeBytes`),
    ...(item.mediaType === undefined ? {} : { mediaType: string(item.mediaType, `${label}.mediaType`) }),
    ...(item.textExcerpt === undefined ? {} : {
      textExcerpt: previewText(item.textExcerpt, `${label}.textExcerpt`),
      textTruncated: item.textTruncated === true,
    }),
    evidenceAtomIds: strings(item.evidenceAtomIds, `${label}.evidenceAtomIds`, 64),
  };
}

function previewText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length > 64_000) {
    throw new Error(`${label} must be bounded text.`);
  }
  return value;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

function array(value: unknown, label: string, max = 100_000): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new Error(`${label} must be an array with at most ${max} entries.`);
  return value;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || !value || value.length > 16_384) throw new Error(`${label} must be a bounded string.`);
  return value;
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new Error(`${label} must be an integer.`);
  return value as number;
}

function strings(value: unknown, label: string, max: number): string[] {
  return array(value, label, max).map((item, index) => string(item, `${label}[${index}]`));
}

function relativePath(value: unknown, label: string): string {
  const path = string(value, label).replaceAll("\\", "/");
  if (path.startsWith("/") || path.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`${label} must be a safe relative path.`);
  }
  return path;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
