import type {
  ObservationEnvelope,
  StorylineCurator,
  StorylineNow,
  StorylineSnapshot,
} from "../storyline-curator/types";
import type {
  RendererOperationalState,
  RendererStorylineInput,
} from "../storyline-curator/renderer-input";
import type {
  BaselineProgressProcessor,
  BaselineProgressSnapshot,
} from "../storyline-baseline/types";

export type { StorylineNow } from "../storyline-curator/types";

export interface ObservationSourceContext {
  runId: string;
  afterCursor: number;
  signal: AbortSignal;
}

/** Runtime-neutral source of normalized, append-only observations. */
export interface ObservationSource {
  stream(context: ObservationSourceContext): AsyncIterable<ObservationEnvelope>;
}

/** Durable canonical input journal. Append resolves only after the record is committed. */
export interface ObservationJournal {
  append(observation: ObservationEnvelope): Promise<void>;
  close?(): Promise<void>;
}

export type LiveRunState =
  | "starting"
  | "running"
  | "draining"
  | "completed"
  | "degraded"
  | "failed";

interface StorylineStreamBase {
  schemaVersion: 1;
  runId: string;
  deliveryRevision: number;
  deliveredAt: string;
}

export interface StorylineActivityEvent extends StorylineStreamBase {
  type: "activity";
  cursor: number;
  now: StorylineNow;
  activeSlotIds: string[];
  queuedObservationCount: number;
  /** Additive v1 overlay; legacy producers may omit it. */
  operational?: RendererOperationalState;
}

export interface StorylineSnapshotEvent extends StorylineStreamBase {
  type: "snapshot";
  cause: string;
  storyline: RendererStorylineInput;
}

export interface BaselineSnapshotEvent extends StorylineStreamBase {
  type: "baseline_snapshot";
  cause: string;
  baseline: BaselineProgressSnapshot;
}

export interface StorylineStatusEvent extends StorylineStreamBase {
  type: "status";
  state: LiveRunState;
  summary?: string;
  /** Additive v1 overlay; lifecycle remains represented by `state`. */
  operational?: RendererOperationalState;
}

export type StorylineStreamEvent =
  | StorylineActivityEvent
  | StorylineSnapshotEvent
  | BaselineSnapshotEvent
  | StorylineStatusEvent;

/** Transport sink seam. JSONL and in-memory adapters both satisfy it. */
export interface StorylineDeliverySink {
  append(event: StorylineStreamEvent): Promise<void>;
  /** Last durably committed revision, used when a session resumes a stream. */
  lastRevision?(): Promise<number>;
  close?(): Promise<void>;
}

export interface LiveStorylineClock {
  now(): string;
}

export interface LiveStorylineSessionOptions {
  curator: StorylineCurator;
  /** Optional sibling processor used by progress-mode=both. */
  baseline?: BaselineProgressProcessor;
  sink: StorylineDeliverySink;
  journal: ObservationJournal;
  curationMode?: "full" | "degraded";
  drainTimeoutMs?: number;
  clock?: LiveStorylineClock;
  wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

export interface LiveStorylineCompletion {
  state: "completed" | "failed";
  summary?: string;
}

export interface LiveStorylineRunInput {
  runId: string;
  userPrompt: string;
  source: ObservationSource;
  startedAt?: string;
  signal?: AbortSignal;
  /** Main-runtime terminal result, resolved before the observation source closes. */
  completion?: Promise<LiveStorylineCompletion>;
}

export interface LiveStorylineResult {
  runId: string;
  state: "completed" | "degraded" | "failed";
  failureSummary?: string;
  observationCount: number;
  streamEventCount: number;
  finalSnapshot: StorylineSnapshot;
  finalBaselineSnapshot?: BaselineProgressSnapshot;
}

export interface LiveBaselineSessionOptions {
  baseline: BaselineProgressProcessor;
  sink: StorylineDeliverySink;
  journal: ObservationJournal;
  drainTimeoutMs?: number;
  clock?: LiveStorylineClock;
}

export interface LiveBaselineResult {
  runId: string;
  state: "completed" | "failed";
  failureSummary?: string;
  observationCount: number;
  streamEventCount: number;
  finalBaselineSnapshot: BaselineProgressSnapshot;
}
