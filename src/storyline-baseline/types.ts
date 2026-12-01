import type {
  EvidenceAtom,
  ObservationEnvelope,
  SkeletonRevision,
  SkeletonSlot,
} from "../storyline-curator/types";
import type { IntervalPolicy, WotStorySegment } from "../storyline-curator/interval-window";

export type { IntervalPolicy, WotStorySegment };

export const BASELINE_PROTOCOL = "storyline-baseline-summary/v1" as const;
export const BASELINE_DELTA_PROTOCOL = "storyline-baseline-summary-delta/v1" as const;
export const DEFAULT_BASELINE_WINDOW_EVENTS = 30;
// Time-based windows carry more events than the 30-event windows this budget
// was first sized for; 64 KiB matches the relation worker's request budget.
export const BASELINE_REQUEST_MAX_BYTES = 64 * 1024;

export type BaselineSummaryStatus = "ready" | "unavailable";

export interface BaselineSummaryItem {
  text: string;
  evidenceAtomIds: string[];
}

// WotStorySegment (re-exported above) is the window narrative shown at the top
// of each time window on the PARSE board. It is written by the narrative and
// relationship call. The activity-summary view never reads it.

export interface BaselineSummaryCard {
  id: string;
  ordinal: number;
  fromCursor: number;
  toCursor: number;
  eventCount: number;
  title: string;
  items: BaselineSummaryItem[];
  status: BaselineSummaryStatus;
  createdAt: string;
  diagnostic?: string;
  /** The window narrative; rendered by the PARSE board alone. */
  wotStory?: WotStorySegment[];
}

export interface BaselineProgressSnapshot {
  schemaVersion: 1;
  runId: string;
  userPrompt: string;
  status: "active" | "completed";
  version: number;
  throughCursor: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  windowEventCount: number;
  todos: SkeletonSlot[];
  summaries: BaselineSummaryCard[];
  evidenceIndex: Record<string, {
    kind: string;
    cursor: number;
    summary: string;
    locator?: { path?: string; command?: string };
    redacted: boolean;
    truncated: boolean;
  }>;
  pendingTraceEventCount: number;
  diagnostics: BaselineDiagnostic[];
}

export interface BaselineDiagnostic {
  id: string;
  code: "invalid_skeleton" | "summary_unavailable";
  summary: string;
  fromCursor: number;
  toCursor: number;
}

export interface BaselineSummaryRequest {
  protocol: typeof BASELINE_PROTOCOL;
  run: {
    id: string;
    attempt: 1 | 2;
    fromCursor: number;
    toCursor: number;
    eventCount: number;
  };
  userPrompt: string;
  events: Array<{
    cursor: number;
    kind: string;
    status: string;
    summary: string;
    evidenceAtomIds: string[];
  }>;
  evidence: Array<{
    id: string;
    cursor: number;
    kind: string;
    authority: string;
    summary: string;
    path?: string;
    command?: string;
    excerpt?: string;
  }>;
  priorValidationErrors: string[];
}

export interface BaselineSummaryDelta {
  protocol: typeof BASELINE_DELTA_PROTOCOL;
  title: string;
  items: BaselineSummaryItem[];
}

export interface BaselineSummaryAuthor {
  readonly name?: string;
  readonly version?: string;
  summarize(
    request: BaselineSummaryRequest,
    context?: { signal?: AbortSignal },
  ): Promise<BaselineSummaryDelta>;
}

export interface BaselineRunState extends BaselineProgressSnapshot {
  pendingTrace: ObservationEnvelope[];
  skeletonRevisions: SkeletonRevision[];
  skeletonObservations: ObservationEnvelope[];
  lastObservationId?: string;
  summaryCounter: number;
  diagnosticCounter: number;
}

export interface BaselineStore {
  load(runId: string): Promise<BaselineRunState | undefined>;
  save(state: BaselineRunState, expectedVersion: number | null): Promise<void>;
}

export interface BaselineAuditRecord {
  runId: string;
  cardId: string;
  attempt: 1 | 2;
  request: BaselineSummaryRequest;
  delta?: BaselineSummaryDelta;
  verdict: "accepted" | "rejected" | "error";
  errors: string[];
  startedAt: string;
  completedAt: string;
}

export interface BaselineAuditSink {
  append(record: BaselineAuditRecord): void | Promise<void>;
}

export type BaselineCommand =
  | { type: "start_run"; runId: string; userPrompt: string; startedAt?: string }
  | { type: "ingest_observations"; runId: string; observations: ObservationEnvelope[] }
  | { type: "finish_run"; runId: string; finishedAt?: string };

export interface BaselineProcessResult {
  changed: boolean;
  snapshot: BaselineProgressSnapshot;
}

export interface BaselineProgressProcessor {
  process(command: BaselineCommand, context?: { signal?: AbortSignal }): Promise<BaselineProcessResult>;
  read(runId: string): Promise<BaselineProgressSnapshot>;
}

export interface BaselineSummarizerOptions {
  author: BaselineSummaryAuthor;
  store: BaselineStore;
  auditSink: BaselineAuditSink;
  /** Back-compat alias for `{ mode: "events", size: windowEventCount }`. */
  windowEventCount?: number;
  /** Shared interval slicing; takes precedence over windowEventCount. */
  windowPolicy?: IntervalPolicy;
  now?: () => string;
}

export interface BaselineWindow {
  observations: ObservationEnvelope[];
  atoms: EvidenceAtom[];
}
