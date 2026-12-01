/**
 * Shared fixed-interval window slicer.
 *
 * The periodic-summary baseline and the semantic worker cycle are scheduled by
 * the same window boundaries so that WOT board periods, baseline summary
 * cards, and per-interval relation narratives all describe the same slice of
 * the trace. Window membership is a pure function of the observation stream —
 * cursor order plus each observation's own receivedAt — never of wall-clock
 * time at processing time. Two independently scheduled consumers that feed the
 * same stream therefore close identical windows with identical ordinals.
 */

export type IntervalPolicy =
  | { mode: "events"; size: number }
  | {
    mode: "seconds";
    size: number;
    /**
     * Safety valve: a burst of tool activity must not build a window so large
     * that the baseline summary request no longer fits its byte budget. Part
     * of the policy, so both arms still cut identical windows.
     */
    maxEvents?: number;
  };

export const DEFAULT_INTERVAL_EVENTS = 30;
/** ~20 KiB of baseline request per 30 events, against a 64 KiB budget. */
export const DEFAULT_INTERVAL_MAX_EVENTS = 90;

export interface IntervalWindowRef {
  /** 1-based; matches the baseline summary card ordinal by construction. */
  ordinal: number;
  fromCursor: number;
  toCursor: number;
  eventCount: number;
  /** Set on the finish-time flush of a partial trailing window. */
  open?: boolean;
}

/** JSON-serializable counter state. */
export interface IntervalCounterState {
  policy: IntervalPolicy;
  closedCount: number;
  pendingCount: number;
  pendingFromCursor?: number;
  pendingLastCursor?: number;
  /** Seconds mode anchor: the first pending qualifying event's receivedAt. */
  pendingStartedAt?: string;
}

export interface IntervalObservationLike {
  kind: string;
  channel?: string;
  cursor: number;
  receivedAt: string;
}

/** The baseline's qualifying predicate: trace-channel, non-user events. */
export function isTraceWindowEvent(
  observation: Pick<IntervalObservationLike, "channel" | "kind">,
): boolean {
  return observation.channel === "trace" && observation.kind !== "user_message";
}

/**
 * One piece of a period's WOT narrative. Plain segments are prose; segments
 * carrying an entityId render as a link to that result's card. Hosted here so
 * both the baseline (cards) and the curator (interval stories) can use it
 * without an import cycle; re-exported from storyline-baseline/types.
 */
export interface WotStorySegment {
  text: string;
  entityId?: string;
  revisionId?: string;
}

export function validateIntervalPolicy(policy: IntervalPolicy): IntervalPolicy {
  if (policy.mode !== "events" && policy.mode !== "seconds") {
    throw new Error(`Interval policy mode ${String((policy as { mode: unknown }).mode)} is invalid.`);
  }
  if (!Number.isFinite(policy.size) || policy.size < 1) {
    throw new Error(`Interval policy size must be a positive number.`);
  }
  if (policy.mode === "events" && !Number.isSafeInteger(policy.size)) {
    throw new Error("Interval policy event size must be an integer.");
  }
  if (policy.mode === "seconds" && policy.maxEvents !== undefined) {
    if (!Number.isSafeInteger(policy.maxEvents) || policy.maxEvents < 1) {
      throw new Error("Interval policy maxEvents must be a positive integer.");
    }
  }
  return policy;
}

export class IntervalWindowCounter {
  #state: IntervalCounterState;

  constructor(init: { policy?: IntervalPolicy; state?: IntervalCounterState } = {}) {
    if (init.state) {
      this.#state = structuredClone(init.state);
      validateIntervalPolicy(this.#state.policy);
    } else {
      this.#state = {
        policy: validateIntervalPolicy(
          init.policy ?? { mode: "events", size: DEFAULT_INTERVAL_EVENTS },
        ),
        closedCount: 0,
        pendingCount: 0,
      };
    }
  }

  /**
   * Feed one observation in stream order. Returns the windows this
   * observation closed (0 or 1). In events mode a window closes with its
   * size-th qualifying event inside it; in seconds mode a qualifying event
   * arriving at or past the window's span closes the pending window and
   * opens the next one with itself, and a window that reaches maxEvents
   * closes early. Nothing closes during silence: with no observations there
   * is also nothing to summarize, and staying a pure function of the stream
   * is what keeps the two arms' ordinals identical.
   */
  ingest(observation: IntervalObservationLike): IntervalWindowRef[] {
    if (!isTraceWindowEvent(observation)) return [];
    const closed: IntervalWindowRef[] = [];
    const state = this.#state;
    if (state.policy.mode === "seconds" && state.pendingCount > 0) {
      const startedAt = Date.parse(state.pendingStartedAt ?? "");
      const receivedAt = Date.parse(observation.receivedAt);
      if (
        Number.isFinite(startedAt)
        && Number.isFinite(receivedAt)
        && receivedAt - startedAt >= state.policy.size * 1000
      ) {
        closed.push(this.#close());
      }
    }
    if (state.pendingCount === 0) {
      state.pendingFromCursor = observation.cursor;
      state.pendingStartedAt = observation.receivedAt;
    }
    state.pendingCount += 1;
    state.pendingLastCursor = observation.cursor;
    if (state.policy.mode === "events" && state.pendingCount >= state.policy.size) {
      closed.push(this.#close());
    } else if (
      state.policy.mode === "seconds"
      && state.policy.maxEvents !== undefined
      && state.pendingCount >= state.policy.maxEvents
    ) {
      closed.push(this.#close());
    }
    return closed;
  }

  /** Close the partial trailing window, if any; used at finish. */
  flush(): IntervalWindowRef | undefined {
    if (this.#state.pendingCount === 0) return undefined;
    return { ...this.#close(), open: true };
  }

  pendingEventCount(): number {
    return this.#state.pendingCount;
  }

  snapshot(): IntervalCounterState {
    return structuredClone(this.#state);
  }

  #close(): IntervalWindowRef {
    const state = this.#state;
    if (
      state.pendingCount === 0
      || state.pendingFromCursor === undefined
      || state.pendingLastCursor === undefined
    ) {
      throw new Error("Cannot close an empty interval window.");
    }
    state.closedCount += 1;
    const window: IntervalWindowRef = {
      ordinal: state.closedCount,
      fromCursor: state.pendingFromCursor,
      toCursor: state.pendingLastCursor,
      eventCount: state.pendingCount,
    };
    state.pendingCount = 0;
    delete state.pendingFromCursor;
    delete state.pendingLastCursor;
    delete state.pendingStartedAt;
    return window;
  }
}
