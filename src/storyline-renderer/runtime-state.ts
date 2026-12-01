import type {
  RendererActivitySummary,
  RendererCurationPhase,
  RendererOperationalState,
  RendererStorylineInput,
} from "../storyline-curator/renderer-input";
import type {
  LiveRunState,
  StorylineNow,
  StorylineStreamEvent,
} from "../storyline-live/types";
import {
  parseStorylineStreamEvent,
  type StorylineHostContext,
  type StorylineConnection,
  type StorylineSourceMessage,
} from "./source";
import type { RendererInspectionSnapshot } from "./inspection";
import type { BaselineProgressSnapshot } from "../storyline-baseline/types";

export interface StorylineRuntimeState {
  runId?: string;
  storyline?: RendererStorylineInput;
  baseline?: BaselineProgressSnapshot;
  hostContext?: StorylineHostContext;
  now?: StorylineNow;
  lifecycle?: LiveRunState;
  statusSummary?: string;
  connection: StorylineConnection;
  sourceError?: string;
  lastTransportRevision: number;
  lastSnapshotCause?: string;
  lastSnapshotTransportRevision?: number;
  lastEventAt?: string;
  /**
   * When each observation was seen, in cursor order. Only `now` carries a wall
   * clock, so this is the one place the renderer can learn how long the Agent
   * spent between deliveries. Append-only and deduplicated by cursor.
   */
  observedAtByCursor: Array<{ cursor: number; observedAt: string }>;
  activeSlotIds: string[];
  queuedObservationCount: number;
  pendingObservationCount: number;
  observedThroughCursor: number;
  activityCount: number;
  recentActivity: RendererActivitySummary[];
  inspection?: RendererInspectionSnapshot;
  curationPhase?: RendererCurationPhase;
  curationPhaseStartedAt?: string;
  sourceState?: "open" | "closed";
  lastSemanticUpdateAt?: string;
  /** Count of moments added after the first snapshot; presentation may reset it. */
  unseen: number;
}

export interface StorylineObservability {
  /** Latest transport lifecycle, or the equivalent canonical snapshot phase. */
  lifecycle: LiveRunState | "pending";
  runStatus: RendererStorylineInput["run"]["status"] | "pending";
  curationMode: RendererStorylineInput["run"]["curation"]["mode"] | "unknown";
  curationState: RendererStorylineInput["run"]["curation"]["state"];
  /** True only for the terminal renderer contract: completed + full/ready. */
  terminalReady: boolean;
}

export function createInitialRuntimeState(
  expectedRunId?: string,
): StorylineRuntimeState {
  return {
    runId: expectedRunId,
    connection: { state: "idle" },
    lastTransportRevision: 0,
    activeSlotIds: [],
    queuedObservationCount: 0,
    pendingObservationCount: 0,
    observedThroughCursor: 0,
    activityCount: 0,
    recentActivity: [],
    observedAtByCursor: [],
    unseen: 0,
  };
}

/**
 * Derive stable browser-observable state without collapsing transport and
 * canonical lifecycle. A bootstrap snapshot can recover the canonical run
 * status even when earlier status events are not replayed after refresh.
 */
export function deriveStorylineObservability(
  state: StorylineRuntimeState,
): StorylineObservability {
  const run = state.storyline?.run;
  return {
    lifecycle: state.lifecycle
      ?? (run?.status === "active" ? "running" : run?.status)
      ?? "pending",
    runStatus: run?.status ?? "pending",
    curationMode: run?.curation.mode ?? "unknown",
    curationState: run?.curation.state ?? "pending",
    terminalReady: run?.status === "completed"
      && run.curation.mode === "full"
      && run.curation.state === "ready",
  };
}

/**
 * Apply one source message without mutating the previous view. Transport and
 * lifecycle state stay separate from the curator's canonical run status.
 */
export function reduceStorylineMessage(
  state: StorylineRuntimeState,
  message: StorylineSourceMessage,
): StorylineRuntimeState {
  if (message.kind === "reset") {
    return createInitialRuntimeState(message.runId ?? state.runId);
  }
  if (message.kind === "connection") {
    return {
      ...state,
      connection: message.connection,
      sourceError: message.connection.state === "error"
        ? message.connection.message ?? "Storyline source error."
        : undefined,
    };
  }
  if (message.kind === "context") {
    if (state.runId && message.context.runId !== state.runId) {
      return sourceFailure(
        state,
        new Error(`HostContext belongs to run ${message.context.runId}, not ${state.runId}.`),
      );
    }
    return {
      ...state,
      runId: state.runId ?? message.context.runId,
      hostContext: structuredClone(message.context),
    };
  }
  if (message.kind === "inspection") {
    if (state.runId && message.inspection.runId !== state.runId) {
      return sourceFailure(
        state,
        new Error(`Inspection belongs to run ${message.inspection.runId}, not ${state.runId}.`),
      );
    }
    if ((state.inspection?.throughCursor ?? -1) > message.inspection.throughCursor) return state;
    return {
      ...state,
      runId: state.runId ?? message.inspection.runId,
      inspection: structuredClone(message.inspection),
    };
  }

  const candidateRevision = deliveryRevisionOf(message.event);
  if (
    candidateRevision !== undefined
    && candidateRevision <= state.lastTransportRevision
  ) {
    return state;
  }

  let event: StorylineStreamEvent;
  try {
    event = parseStorylineStreamEvent(message.event, {
      expectedRunId: state.runId,
    });
  } catch (error) {
    return sourceFailure(state, error);
  }

  if (event.deliveryRevision <= state.lastTransportRevision) return state;

  const common = {
    ...state,
    runId: state.runId ?? event.runId,
    lastTransportRevision: event.deliveryRevision,
    lastEventAt: event.deliveredAt,
    observedAtByCursor: recordObservedAt(state, eventNow(event)),
    connection: { state: "connected" as const },
    sourceError: undefined,
  };

  switch (event.type) {
    case "activity":
      return reduceActivity(common, event);
    case "snapshot":
      return reduceSnapshot(common, event.storyline, event.cause, event.deliveryRevision);
    case "baseline_snapshot":
      return {
        ...common,
        baseline: structuredClone(event.baseline),
        lastSnapshotCause: event.cause,
        lastSnapshotTransportRevision: event.deliveryRevision,
        observedThroughCursor: Math.max(
          common.observedThroughCursor,
          event.baseline.throughCursor,
        ),
      };
    case "status":
      return {
        ...common,
        lifecycle: event.state,
        statusSummary: event.summary,
        ...mergeOperational(common, event.operational),
      };
  }
}

/** The observation a stream event reports as current, if it reports one. */
function eventNow(
  event: StorylineStreamEvent,
): { cursor: number; observedAt: string } | undefined {
  if (event.type === "activity") return event.now;
  if (event.type === "snapshot") return event.storyline.now;
  return undefined;
}

/**
 * Keep the wall clock of each observation as it goes past. Nothing downstream
 * of the transport carries a time, so a delivery's own record cannot say how
 * long the Agent worked before it appeared; this is where that is recovered.
 * Appending only on a new cursor keeps it bounded by the run's length.
 */
function recordObservedAt(
  state: StorylineRuntimeState,
  now: { cursor: number; observedAt: string } | undefined,
): StorylineRuntimeState["observedAtByCursor"] {
  const marks = state.observedAtByCursor;
  if (!now || marks.at(-1)?.cursor === now.cursor) return marks;
  return [...marks, { cursor: now.cursor, observedAt: now.observedAt }];
}

function reduceActivity(
  state: StorylineRuntimeState,
  event: Extract<StorylineStreamEvent, { type: "activity" }>,
): StorylineRuntimeState {
  const advancesNow = !state.now || event.now.cursor > state.now.cursor;
  return {
    ...state,
    now: advancesNow ? event.now : state.now,
    ...mergeOperational(state, event.operational, {
      observedThroughCursor: event.now.cursor,
      activeSlotIds: event.activeSlotIds,
      queuedObservationCount: event.queuedObservationCount,
    }),
  };
}

function reduceSnapshot(
  state: StorylineRuntimeState,
  storyline: RendererStorylineInput,
  cause: string,
  deliveryRevision: number,
): StorylineRuntimeState {
  const previousMomentIds = new Set(
    state.storyline?.moments.map((moment) => moment.id) ?? [],
  );
  const addedMomentCount = state.storyline
    ? storyline.moments.reduce(
      (count, moment) => count + (previousMomentIds.has(moment.id) ? 0 : 1),
      0,
    )
    : 0;
  const snapshotNow = storyline.now;
  const advancesNow = Boolean(
    snapshotNow && (!state.now || snapshotNow.cursor > state.now.cursor),
  );
  return {
    ...state,
    storyline,
    lastSnapshotCause: cause,
    lastSnapshotTransportRevision: deliveryRevision,
    now: advancesNow ? snapshotNow : state.now,
    ...mergeOperational(state, storyline.operational, {
      observedThroughCursor: snapshotNow?.cursor ?? storyline.run.throughCursor,
      activeSlotIds: storyline.operational.activeSlotIds,
      queuedObservationCount: storyline.operational.pendingObservationCount,
    }),
    unseen: state.unseen + addedMomentCount,
  };
}

function mergeOperational(
  state: StorylineRuntimeState,
  candidate?: RendererOperationalState,
  fallback: Partial<RendererOperationalState> = {},
): Pick<
  StorylineRuntimeState,
  | "activeSlotIds"
  | "queuedObservationCount"
  | "pendingObservationCount"
  | "observedThroughCursor"
  | "activityCount"
  | "recentActivity"
  | "curationPhase"
  | "curationPhaseStartedAt"
  | "sourceState"
  | "lastSemanticUpdateAt"
> {
  const operational = { ...fallback, ...candidate };
  const observedThroughCursor = operational.observedThroughCursor
    ?? state.observedThroughCursor;
  const advancesObserved = observedThroughCursor >= state.observedThroughCursor;
  const recentActivity = mergeRecentActivity(
    state.recentActivity,
    operational.recentActivity ?? [],
  );
  return {
    activeSlotIds: advancesObserved && operational.activeSlotIds
      ? [...operational.activeSlotIds]
      : state.activeSlotIds,
    queuedObservationCount: advancesObserved
      ? operational.queuedObservationCount ?? state.queuedObservationCount
      : state.queuedObservationCount,
    pendingObservationCount:
      operational.pendingObservationCount ?? state.pendingObservationCount,
    observedThroughCursor: Math.max(
      state.observedThroughCursor,
      observedThroughCursor,
    ),
    activityCount: Math.max(
      state.activityCount,
      operational.activityCount ?? recentActivity.length,
    ),
    recentActivity,
    curationPhase: operational.phase ?? state.curationPhase,
    curationPhaseStartedAt:
      operational.phaseStartedAt ?? state.curationPhaseStartedAt,
    sourceState: operational.sourceState ?? state.sourceState,
    lastSemanticUpdateAt:
      operational.lastSemanticUpdateAt ?? state.lastSemanticUpdateAt,
  };
}

function mergeRecentActivity(
  current: RendererActivitySummary[],
  incoming: RendererActivitySummary[],
): RendererActivitySummary[] {
  const byId = new Map(
    current.map((activity) => [activity.id, structuredClone(activity)]),
  );
  for (const activity of incoming) {
    const prior = byId.get(activity.id);
    if (!prior || activity.cursor >= prior.cursor) {
      byId.set(activity.id, structuredClone(activity));
    }
  }
  return [...byId.values()]
    .sort((left, right) =>
      left.cursor - right.cursor || left.id.localeCompare(right.id)
    )
    .slice(-50);
}

function deliveryRevisionOf(event: unknown): number | undefined {
  if (!event || typeof event !== "object" || Array.isArray(event)) return undefined;
  const deliveryRevision = (event as { deliveryRevision?: unknown }).deliveryRevision;
  return Number.isSafeInteger(deliveryRevision) && (deliveryRevision as number) > 0
    ? deliveryRevision as number
    : undefined;
}

function sourceFailure(
  state: StorylineRuntimeState,
  error: unknown,
): StorylineRuntimeState {
  const message = error instanceof Error ? error.message : String(error);
  return {
    ...state,
    connection: { state: "error", message },
    sourceError: message,
  };
}
