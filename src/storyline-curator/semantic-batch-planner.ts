/**
 * Deterministic routing and scheduling for the two semantic workers.
 *
 * This module deliberately knows nothing about canonical Outcomes or
 * Rationales.  It turns observable trace records into bounded, role-specific
 * facet batches and retains them until the caller acknowledges a worker
 * result.  That keeps model invocation policy out of the Curator without
 * giving this module semantic-writing authority.
 */

import {
  IntervalWindowCounter,
  isTraceWindowEvent,
  validateIntervalPolicy,
  type IntervalCounterState,
  type IntervalPolicy,
  type IntervalWindowRef,
} from "./interval-window";

export type SemanticWorkerRole = "outcome" | "rationale";

export type SemanticFacetAuthority =
  | "user_request"
  | "agent_expression"
  | "workspace_observation"
  | "execution_result"
  | "runtime_diagnostic";

export type SemanticFacetKind =
  | "agent_expression"
  /** The answer, recommendation, or verdict stated to the user. */
  | "delivered_answer"
  | "resource_change"
  | "execution_result"
  | "validation_result"
  | "structured_result"
  | "source_context";

export type SemanticBatchReason =
  | "meaningful_validation"
  | "terminal_skeleton_boundary"
  | "quiet_period"
  | "max_wait"
  | "interval_boundary"
  | "finish_drain";

export interface SemanticEvidenceLike {
  id: string;
  kind?: string;
  summary?: string;
  content?: string;
  locator?: {
    path?: string;
    sha256?: string;
    mediaType?: string;
    command?: string;
  };
  metadata?: Record<string, unknown>;
}

/** Minimal structural input accepted from the observation adapter seam. */
export interface SemanticObservationLike {
  id: string;
  cursor: number;
  receivedAt: string;
  kind: string;
  source?: string;
  channel?: string;
  status?: string;
  summary?: string;
  routine?: boolean;
  payload?: unknown;
  evidenceAtoms?: readonly SemanticEvidenceLike[];
}

/**
 * One bounded fact or expression routed to a semantic worker.
 * `payload` is intentionally opaque; worker request builders decide how much
 * of it is safe and useful to serialize.
 */
export interface SemanticFacet {
  id: string;
  observationId: string;
  cursor: number;
  observedAt: string;
  kind: SemanticFacetKind;
  authority: SemanticFacetAuthority;
  summary: string;
  roles: readonly SemanticWorkerRole[];
  resourcePath?: string;
  sha256?: string;
  mediaType?: string;
  payload?: unknown;
  /**
   * Whether this role-specific delivery may include the captured body. A
   * repeated hash remains a new semantic facet, but its potentially large
   * body is sent only on the first dispatch for that worker role.
   */
  includeBody?: boolean;
  /** Context can accompany a later batch but cannot create a call alone. */
  triggering: boolean;
  immediateReason?: "meaningful_validation";
}

export type SemanticPlannerInput = SemanticObservationLike | SemanticFacet;

export interface SemanticQueuedFacet {
  facet: SemanticFacet;
  queuedAtMs: number;
  receiptKey: string;
  bodyReceiptKey?: string;
  failureCount?: number;
  retryNotBeforeMs?: number;
}

/** Fixed-interval scheduling state; present only when interval mode is on. */
export interface SemanticIntervalState {
  counter: IntervalCounterState;
  /** Closed windows not yet relation-processed, oldest first. */
  boundaries: IntervalWindowRef[];
  /** Highest toCursor of any window ever closed, including popped ones. */
  lastClosedToCursor?: number;
}

export interface SemanticBatchPlannerState {
  pending: Record<SemanticWorkerRole, SemanticQueuedFacet[]>;
  receipts: Record<SemanticWorkerRole, string[]>;
  forcedReason: Partial<Record<SemanticWorkerRole, "terminal_skeleton_boundary">>;
  interval?: SemanticIntervalState;
}

export interface SemanticWorkerBatch {
  role: SemanticWorkerRole;
  reason: SemanticBatchReason;
  throughCursor: number;
  facets: readonly SemanticFacet[];
  receiptKeys: readonly string[];
}

export interface SemanticDeterministicDisposition {
  role: SemanticWorkerRole;
  facetIds: readonly string[];
  reason: "context_without_semantic_claim";
}

export interface SemanticBatchPlan {
  batches: readonly SemanticWorkerBatch[];
  deterministicDispositions: readonly SemanticDeterministicDisposition[];
  nextWakeAt?: string;
}

export interface SemanticRoleSettlement {
  role: SemanticWorkerRole;
  facetIds: readonly string[];
  status: "accepted" | "failed" | "deterministic" | "exhausted";
  error?: string;
}

export interface SemanticExhaustedFacet {
  role: SemanticWorkerRole;
  facet: SemanticFacet;
  error?: string;
}

export interface SemanticPlannerSettlementResult {
  exhausted: readonly SemanticExhaustedFacet[];
}

export interface SemanticBatchPlannerOptions {
  quietPeriodMs?: number;
  maxWaitMs?: number;
  maxFacetsPerRole?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  maxFailureCount?: number;
  /**
   * Fixed-interval mode: batches fire only at shared window boundaries (plus
   * the finish drain) instead of the debounce reasons. The same policy must
   * drive the baseline summarizer so boundaries and ordinals align.
   */
  intervalPolicy?: IntervalPolicy;
  initialState?: SemanticBatchPlannerState;
}

export interface SemanticPlannerIngestResult {
  acceptedFacetIds: readonly string[];
  ignoredFacetIds: readonly string[];
  nextWakeAt?: string;
}

const ROLES = ["outcome", "rationale"] as const;
const DEFAULT_QUIET_PERIOD_MS = 2_000;
const DEFAULT_MAX_WAIT_MS = 10_000;
const DEFAULT_MAX_FACETS_PER_ROLE = 12;
const MAX_RATIONALE_SIGNALS_PER_BATCH = 16;
const DEFAULT_RETRY_BASE_MS = 2_000;
const DEFAULT_RETRY_MAX_MS = 30_000;
const DEFAULT_MAX_FAILURE_COUNT = 3;

/**
 * Stateful planner with a JSON-serializable snapshot.  A caller persists the
 * snapshot alongside Curator state and calls `settle` only after worker output
 * has been accepted (or a deterministic disposition has been recorded).
 */
export class SemanticBatchPlanner {
  readonly #quietPeriodMs: number;
  readonly #maxWaitMs: number;
  readonly #maxFacetsPerRole: number;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  readonly #maxFailureCount: number;
  readonly #intervalPolicy?: IntervalPolicy;
  #state: SemanticBatchPlannerState;

  constructor(options: SemanticBatchPlannerOptions = {}) {
    this.#quietPeriodMs = positiveDuration(
      options.quietPeriodMs,
      DEFAULT_QUIET_PERIOD_MS,
      "quietPeriodMs",
    );
    this.#maxWaitMs = positiveDuration(
      options.maxWaitMs,
      DEFAULT_MAX_WAIT_MS,
      "maxWaitMs",
    );
    this.#maxFacetsPerRole = positiveInteger(
      options.maxFacetsPerRole,
      DEFAULT_MAX_FACETS_PER_ROLE,
      "maxFacetsPerRole",
    );
    this.#retryBaseMs = positiveDuration(
      options.retryBaseMs,
      DEFAULT_RETRY_BASE_MS,
      "retryBaseMs",
    );
    this.#retryMaxMs = positiveDuration(
      options.retryMaxMs,
      DEFAULT_RETRY_MAX_MS,
      "retryMaxMs",
    );
    this.#maxFailureCount = positiveInteger(
      options.maxFailureCount,
      DEFAULT_MAX_FAILURE_COUNT,
      "maxFailureCount",
    );
    if (this.#quietPeriodMs > this.#maxWaitMs) {
      throw new Error("quietPeriodMs cannot exceed maxWaitMs.");
    }
    this.#state = options.initialState
      ? clonePlannerState(options.initialState)
      : emptyPlannerState();
    if (options.intervalPolicy) {
      this.#intervalPolicy = validateIntervalPolicy(options.intervalPolicy);
      this.#state.interval ??= {
        counter: new IntervalWindowCounter({ policy: this.#intervalPolicy }).snapshot(),
        boundaries: [],
      };
    }
  }

  #intervalMode(): boolean {
    return Boolean(this.#intervalPolicy && this.#state.interval);
  }

  /**
   * While an unprocessed boundary exists, work is bounded to it so each
   * window's cycles (and its narrative) see only that window's facets; once
   * every boundary is popped, stragglers behind the newest closed boundary
   * (worker retries) may still fire.
   */
  #boundaryCursor(): number | undefined {
    const interval = this.#state.interval;
    if (!interval) return undefined;
    return interval.boundaries[0]?.toCursor ?? interval.lastClosedToCursor;
  }

  /** The oldest closed window awaiting its relation/narrative pass. */
  headBoundary(): IntervalWindowRef | undefined {
    const head = this.#state.interval?.boundaries[0];
    return head ? { ...head } : undefined;
  }

  /** Consume the head boundary after its relation/narrative pass completed. */
  popHeadBoundary(): IntervalWindowRef | undefined {
    return this.#state.interval?.boundaries.shift();
  }

  /** Close the partial trailing window at finish so it can be narrated. */
  flushBoundaries(): IntervalWindowRef | undefined {
    const interval = this.#state.interval;
    if (!interval) return undefined;
    const counter = new IntervalWindowCounter({ state: interval.counter });
    const window = counter.flush();
    interval.counter = counter.snapshot();
    if (!window) return undefined;
    interval.boundaries.push(window);
    interval.lastClosedToCursor = Math.max(
      interval.lastClosedToCursor ?? 0,
      window.toCursor,
    );
    return { ...window };
  }

  /** Add trace records or already-extracted facets without invoking a worker. */
  ingest(
    inputs: readonly SemanticPlannerInput[],
    now: string | number | Date,
  ): SemanticPlannerIngestResult {
    const nowMs = timeMs(now, "now");
    const accepted = new Set<string>();
    const ignored = new Set<string>();
    let sawTerminalBoundary = false;

    for (const input of inputs) {
      if (isSemanticFacet(input)) {
        this.#enqueueFacet(input, nowMs, accepted, ignored);
        continue;
      }
      this.#ingestIntervalObservation(input);
      if (isTerminalSkeletonBoundary(input)) sawTerminalBoundary = true;
      const facets = facetsFromObservation(input);
      if (facets.length === 0) ignored.add(input.id);
      for (const facet of facets) {
        this.#enqueueFacet(facet, nowMs, accepted, ignored);
      }
    }

    if (sawTerminalBoundary && !this.#intervalMode()) {
      for (const role of ROLES) {
        if (hasTriggeringFacet(this.#state.pending[role])) {
          this.#state.forcedReason[role] = "terminal_skeleton_boundary";
        }
      }
    }

    return {
      acceptedFacetIds: [...accepted],
      ignoredFacetIds: [...ignored],
      nextWakeAt: this.#nextWakeAt(nowMs),
    };
  }

  /** Return the next bounded worker batches; planning does not consume them. */
  plan(
    now: string | number | Date,
    options: { finish?: boolean } = {},
  ): SemanticBatchPlan {
    const nowMs = timeMs(now, "now");
    const batches: SemanticWorkerBatch[] = [];
    const deterministicDispositions: SemanticDeterministicDisposition[] = [];

    const boundaryCursor = this.#intervalMode() ? this.#boundaryCursor() : undefined;
    for (const role of ROLES) {
      const pending = this.#state.pending[role];
      let eligible = options.finish
        ? pending
        : pending.filter((item) => (item.retryNotBeforeMs ?? 0) <= nowMs);
      if (this.#intervalMode() && !options.finish) {
        // Facets beyond the newest closed boundary wait for their own window.
        eligible = boundaryCursor === undefined
          ? []
          : eligible.filter((item) => item.facet.cursor <= boundaryCursor);
      }
      const triggering = eligible.filter((item) => item.facet.triggering);
      if (triggering.length === 0) {
        if (options.finish && eligible.length > 0) {
          deterministicDispositions.push({
            role,
            facetIds: eligible.map((item) => item.facet.id),
            reason: "context_without_semantic_claim",
          });
        }
        continue;
      }

      const reason = options.finish
        ? "finish_drain"
        : this.#dueReason(role, nowMs);
      if (!reason) continue;

      const selected = role === "rationale"
        ? selectRationaleBatch(eligible, this.#maxFacetsPerRole)
        : selectBatch(eligible, this.#maxFacetsPerRole);
      batches.push({
        role,
        reason,
        throughCursor: Math.max(...selected.map((item) => item.facet.cursor)),
        facets: selected.map((item) => cloneFacet(item.facet)),
        receiptKeys: selected.map((item) => item.receiptKey),
      });
    }

    return {
      batches,
      deterministicDispositions,
      nextWakeAt: batches.length === 0 && deterministicDispositions.length === 0
        ? this.#nextWakeAt(nowMs)
        : undefined,
    };
  }

  /** Consume only accepted or deterministically-dispositioned facets. */
  settle(
    settlements: readonly SemanticRoleSettlement[],
    now: string | number | Date = Date.now(),
  ): SemanticPlannerSettlementResult {
    const nowMs = timeMs(now, "now");
    const exhausted: SemanticExhaustedFacet[] = [];
    for (const settlement of settlements) {
      const ids = new Set(settlement.facetIds);
      if (settlement.status === "failed") {
        // Preserve failed work, but restart its quiet/max-wait window and drop
        // one-shot immediacy. This prevents a past-due facet from spinning the
        // live poll loop while remaining eligible for one later retry.
        const receipts = new Set(this.#state.receipts[settlement.role]);
        const retained: SemanticQueuedFacet[] = [];
        for (const queued of this.#state.pending[settlement.role]) {
          if (!ids.has(queued.facet.id)) {
            retained.push(queued);
            continue;
          }
          const failureCount = (queued.failureCount ?? 0) + 1;
          if (failureCount >= this.#maxFailureCount) {
            receipts.add(queued.receiptKey);
            if (queued.bodyReceiptKey) receipts.add(queued.bodyReceiptKey);
            exhausted.push({
              role: settlement.role,
              facet: cloneFacet(queued.facet),
              ...(settlement.error ? { error: settlement.error } : {}),
            });
            continue;
          }
          if (queued.bodyReceiptKey) receipts.add(queued.bodyReceiptKey);
          const retryDelay = Math.min(
            this.#retryMaxMs,
            this.#retryBaseMs * (2 ** (failureCount - 1)),
          );
          retained.push({
            ...queued,
            failureCount,
            queuedAtMs: nowMs,
            retryNotBeforeMs: nowMs + retryDelay,
            facet: { ...queued.facet, immediateReason: undefined, includeBody: false },
          });
        }
        this.#state.pending[settlement.role] = retained;
        this.#state.receipts[settlement.role] = [...receipts].sort();
        delete this.#state.forcedReason[settlement.role];
        continue;
      }
      const retained: SemanticQueuedFacet[] = [];
      const receipts = new Set(this.#state.receipts[settlement.role]);
      for (const queued of this.#state.pending[settlement.role]) {
        if (ids.has(queued.facet.id)) {
          receipts.add(queued.receiptKey);
          if (settlement.status === "accepted" && queued.bodyReceiptKey) {
            receipts.add(queued.bodyReceiptKey);
          }
          if (settlement.status === "exhausted") {
            if (queued.bodyReceiptKey) receipts.add(queued.bodyReceiptKey);
            exhausted.push({
              role: settlement.role,
              facet: cloneFacet(queued.facet),
              ...(settlement.error ? { error: settlement.error } : {}),
            });
          }
        } else {
          retained.push(queued);
        }
      }
      this.#state.pending[settlement.role] = retained;
      this.#state.receipts[settlement.role] = [...receipts].sort();
      delete this.#state.forcedReason[settlement.role];
    }
    return { exhausted };
  }

  snapshot(): SemanticBatchPlannerState {
    return clonePlannerState(this.#state);
  }

  #enqueueFacet(
    supplied: SemanticFacet,
    nowMs: number,
    accepted: Set<string>,
    ignored: Set<string>,
  ): void {
    const facet = normalizeFacet(supplied);
    if (facet.roles.length === 0) {
      ignored.add(facet.id);
      return;
    }
    let added = false;
    for (const role of facet.roles) {
      const receiptKey = facetReceiptKey(facet);
      if (
        this.#state.receipts[role].includes(receiptKey)
        || this.#state.pending[role].some((item) => item.receiptKey === receiptKey)
      ) {
        continue;
      }
      const bodyReceiptKey = facetBodyReceiptKey(facet);
      const includeBody = bodyReceiptKey === undefined || !(
        this.#state.receipts[role].includes(bodyReceiptKey)
        || this.#state.pending[role].some((item) => item.bodyReceiptKey === bodyReceiptKey)
      );
      this.#state.pending[role].push({
        facet: cloneFacet({ ...facet, includeBody }),
        queuedAtMs: nowMs,
        receiptKey,
        ...(bodyReceiptKey ? { bodyReceiptKey } : {}),
        failureCount: 0,
      });
      added = true;
    }
    (added ? accepted : ignored).add(facet.id);
  }

  #dueReason(role: SemanticWorkerRole, nowMs: number): SemanticBatchReason | undefined {
    const pending = this.#state.pending[role]
      .filter((item) => (item.retryNotBeforeMs ?? 0) <= nowMs);
    if (this.#intervalMode()) {
      // Fixed-interval mode fires only when a window has closed over the
      // facet; immediacy and the debounce reasons are deliberately inert.
      const boundaryCursor = this.#boundaryCursor();
      if (boundaryCursor === undefined) return undefined;
      const due = pending.some((item) =>
        item.facet.triggering && item.facet.cursor <= boundaryCursor
      );
      return due ? "interval_boundary" : undefined;
    }
    if (this.#state.forcedReason[role]) return this.#state.forcedReason[role];
    if (pending.some((item) => item.facet.immediateReason === "meaningful_validation")) {
      return "meaningful_validation";
    }
    const triggering = pending.filter((item) => item.facet.triggering);
    if (triggering.length === 0) return undefined;
    const firstAt = Math.min(...triggering.map((item) => item.queuedAtMs));
    const lastAt = Math.max(...triggering.map((item) => item.queuedAtMs));
    if (nowMs >= firstAt + this.#maxWaitMs) return "max_wait";
    if (nowMs >= lastAt + this.#quietPeriodMs) return "quiet_period";
    return undefined;
  }

  #ingestIntervalObservation(input: SemanticObservationLike): void {
    const interval = this.#state.interval;
    if (!this.#intervalPolicy || !interval) return;
    if (!isTraceWindowEvent({ channel: input.channel, kind: input.kind })) return;
    const counter = new IntervalWindowCounter({ state: interval.counter });
    const closed = counter.ingest({
      kind: input.kind,
      channel: input.channel,
      cursor: input.cursor,
      receivedAt: input.receivedAt,
    });
    interval.counter = counter.snapshot();
    for (const window of closed) {
      interval.boundaries.push(window);
      interval.lastClosedToCursor = Math.max(
        interval.lastClosedToCursor ?? 0,
        window.toCursor,
      );
    }
  }

  #nextWakeAt(nowMs: number): string | undefined {
    if (this.#intervalMode()) {
      // Windows close on observation arrival, so the only timed wake is a
      // retry of already-due work behind an existing boundary.
      const boundaryCursor = this.#boundaryCursor();
      if (boundaryCursor === undefined) return undefined;
      let earliest: number | undefined;
      for (const role of ROLES) {
        const triggering = this.#state.pending[role].filter((item) =>
          item.facet.triggering && item.facet.cursor <= boundaryCursor
        );
        if (triggering.length === 0) continue;
        const dueAt = Math.min(
          ...triggering.map((item) => Math.max(item.retryNotBeforeMs ?? nowMs, nowMs)),
        );
        earliest = Math.min(earliest ?? dueAt, dueAt);
      }
      return earliest === undefined ? undefined : new Date(earliest).toISOString();
    }
    let earliest: number | undefined;
    for (const role of ROLES) {
      const pending = this.#state.pending[role];
      const triggering = pending.filter((item) => item.facet.triggering);
      if (triggering.length === 0) continue;
      const eligible = triggering.filter((item) => (item.retryNotBeforeMs ?? 0) <= nowMs);
      const delayedWake = Math.min(...triggering.map((item) => item.retryNotBeforeMs ?? nowMs));
      if (eligible.length === 0) {
        earliest = Math.min(earliest ?? delayedWake, delayedWake);
        continue;
      }
      if (
        this.#state.forcedReason[role]
        || eligible.some((item) => item.facet.immediateReason)
      ) {
        earliest = Math.min(earliest ?? nowMs, nowMs);
        continue;
      }
      const firstAt = Math.min(...eligible.map((item) => item.queuedAtMs));
      const lastAt = Math.max(...eligible.map((item) => item.queuedAtMs));
      const dueAt = Math.min(
        firstAt + this.#maxWaitMs,
        lastAt + this.#quietPeriodMs,
      );
      earliest = Math.min(earliest ?? dueAt, dueAt);
      if (Number.isFinite(delayedWake) && delayedWake > nowMs) {
        earliest = Math.min(earliest, delayedWake);
      }
    }
    return earliest === undefined ? undefined : new Date(earliest).toISOString();
  }
}

/** Deterministically route one normalized observation into bounded facets. */
export function facetsFromObservation(
  observation: SemanticObservationLike,
): readonly SemanticFacet[] {
  if (observation.routine || isOperationalNoise(observation)) return [];
  if (observation.kind === "user_message" || observation.kind === "skeleton_op") return [];
  if (observation.kind === "run_state") return [];
  if (observation.status === "started") return [];

  const summary = observation.kind === "agent_message" || observation.kind === "plan_update"
    ? agentExpressionText(observation)
    : cleanSummary(observation.summary);
  if (observation.kind === "error") {
    return summary ? [runtimeDiagnosticFacet(observation, summary)] : [];
  }
  if (observation.kind === "agent_message" || observation.kind === "plan_update") {
    if (!summary || isEmitterInstrumentation(summary)) return [];
    // The answer stated to the user is a delivery, not narration: it is what
    // the user asked for, and it frequently exists nowhere else. It passes the
    // prose gates below, which are tuned for judgment vocabulary a verdict
    // need not use.
    const delivered = observation.kind === "agent_message" && looksDeliveredAnswer(summary);
    // Plan updates carry the agent's task decomposition and progress marks;
    // they rarely use decision vocabulary, so only agent prose is gated on it.
    if (
      !delivered
      && observation.kind === "agent_message"
      && (isWorkflowOnlyAgentExpression(summary) || !isMeaningfulAgentExpression(summary))
    ) return [];
    return [{
      id: `${observation.id}:expression`,
      observationId: observation.id,
      cursor: observation.cursor,
      observedAt: observation.receivedAt,
      kind: delivered ? "delivered_answer" : "agent_expression",
      authority: "agent_expression",
      summary,
      roles: delivered ? ["outcome", "rationale"] : ["rationale"],
      payload: observation.payload,
      triggering: true,
    }];
  }

  const suppliedAtoms = observation.evidenceAtoms ?? [];
  const atoms = suppliedAtoms.filter((atom) => !hasNoSemanticEffect(atom));
  if (suppliedAtoms.length > 0 && atoms.length === 0) return [];
  if (observation.kind === "test_result" || observation.kind === "build_result") {
    const evidence = atoms[0];
    const text = evidenceText(evidence, summary);
    return [facetFromEvidence(observation, evidence, {
      kind: "validation_result",
      authority: "execution_result",
      roles: observation.status === "failed" || looksRationaleBearing(text)
        ? ["outcome", "rationale"]
        : ["outcome"],
      triggering: true,
      immediateReason: "meaningful_validation",
    })];
  }

  if (observation.kind === "file_change") {
    if (atoms.length === 0) {
      return resourcePathsFromPayload(observation.payload).map((path, index) => ({
        ...facetFromEvidence(observation, undefined, {
          kind: "resource_change",
          authority: "workspace_observation",
          roles: summary && looksRationaleBearing(summary)
            ? ["outcome", "rationale"]
            : ["outcome"],
          triggering: true,
        }),
        id: `${observation.id}:resource:${index + 1}`,
        resourcePath: path,
        summary: summary || `Updated ${path}.`,
      }));
    }
    return atoms.map((atom) => {
      const text = evidenceText(atom, summary);
      const structured = looksStructuredResult(text);
      return facetFromEvidence(observation, atom, {
        kind: structured ? "structured_result" : "resource_change",
        authority: "workspace_observation",
        // Persisted metrics/results can establish a product and one or more
        // independently reviewable insights, and a diff whose text carries a
        // decision or finding is a Rationale lead too. One stable facet
        // crosses both isolated worker boundaries; ordinary source/code
        // changes remain an Outcome-only delivery signal.
        roles: structured || looksRationaleBearing(text)
          ? ["outcome", "rationale"]
          : ["outcome"],
        triggering: true,
      });
    });
  }

  if (observation.kind === "command") {
    const routed = atoms.flatMap((atom) => {
      const text = evidenceText(atom, summary);
      if (!hasInspectableCommandResult(atom, text)) return [];
      if (looksValidation(text)) {
        return [facetFromEvidence(observation, atom, {
          kind: "validation_result",
          authority: "execution_result",
          roles: observation.status === "failed" || looksRationaleBearing(text)
            ? ["outcome", "rationale"]
            : ["outcome"],
          triggering: true,
          immediateReason: "meaningful_validation",
        })];
      }
      if (looksStructuredResult(text)) {
        return [facetFromEvidence(observation, atom, {
          kind: "structured_result",
          authority: "execution_result",
          roles: looksDurableResult(text) ? ["outcome", "rationale"] : ["rationale"],
          triggering: true,
        })];
      }
      if (!looksDurableResult(text)) return [];
      return [facetFromEvidence(observation, atom, {
        kind: "execution_result",
        authority: "execution_result",
        roles: ["outcome"],
        triggering: true,
      })];
    });
    if (routed.length > 0) return routed;
    return observation.status === "failed" && summary
      ? [runtimeDiagnosticFacet(observation, summary)]
      : [];
  }

  if (
    observation.kind === "tool_call"
    && (
      atoms.length === 0
      || atoms.every((atom) => isGenericExecutionReceipt(evidenceText(atom, summary)))
    )
  ) return [];

  // A web search records the queries and never the answers, so nothing in it
  // can establish that a product exists or ground a judgement. Left to the
  // generic branch below it reads as a durable result, because query strings
  // are full of the same nouns durable work is described with — a
  // `stops_near.html` inside a site: filter was enough to make one search a
  // Result card with nothing to open. The queries stay visible as observations,
  // which is what the period narrative is written from; they wake no worker.
  if (observation.kind === "tool_call" && isSearchToolCall(observation)) return [];

  return atoms.flatMap((atom) => {
    const text = evidenceText(atom, summary);
    if (isSourceContext(text, atom)) {
      return [facetFromEvidence(observation, atom, {
        kind: "source_context",
        authority: "workspace_observation",
        roles: ["rationale"],
        triggering: false,
      })];
    }
    if (!text) return [];
    const roles: SemanticWorkerRole[] = [];
    if (looksDurableResult(text) || atom.locator?.path) roles.push("outcome");
    if (looksRationaleBearing(text)) roles.push("rationale");
    if (roles.length === 0) return [];
    return [facetFromEvidence(observation, atom, {
      kind: looksStructuredResult(text) ? "structured_result" : "execution_result",
      authority: atom.kind === "agent_message"
        ? "agent_expression"
        : "workspace_observation",
      roles,
      triggering: true,
    })];
  });
}

function runtimeDiagnosticFacet(
  observation: SemanticObservationLike,
  summary: string,
): SemanticFacet {
  return {
    id: `${observation.id}:runtime-diagnostic`,
    observationId: observation.id,
    cursor: observation.cursor,
    observedAt: observation.receivedAt,
    kind: "execution_result",
    authority: "runtime_diagnostic",
    summary: boundedDiagnosticSummary(summary),
    roles: ["rationale"],
    payload: observation.payload,
    // Infrastructure chatter remains observable in Other activity but must not
    // wake a semantic worker by itself. Task-affecting failures still do.
    triggering: !isOperationalRuntimeNoise(summary),
  };
}

function isOperationalRuntimeNoise(summary: string): boolean {
  return /(?:codex_models_manager|cache ttl|hook trust|inspector port|vite|wrangler|sse reconnect|renderer probe)/iu.test(summary);
}

function hasNoSemanticEffect(evidence: SemanticEvidenceLike): boolean {
  const metadata = evidence.metadata ?? {};
  const semanticEffect = typeof metadata.semanticEffect === "string"
    ? metadata.semanticEffect.toLowerCase()
    : "";
  const disposition = typeof metadata.contentDisposition === "string"
    ? metadata.contentDisposition.toLowerCase()
    : "";
  const changeType = typeof metadata.changeType === "string"
    ? metadata.changeType.toLowerCase()
    : "";
  return semanticEffect === "none"
    || semanticEffect === "unchanged"
    || disposition === "no_effect"
    || disposition === "unchanged"
    || changeType === "unchanged"
    || metadata.unchanged === true;
}

function boundedDiagnosticSummary(value: string): string {
  const cleaned = cleanSummary(value);
  return cleaned.length <= 500 ? cleaned : `${cleaned.slice(0, 497)}...`;
}

export function facetReceiptKey(facet: Pick<SemanticFacet, "id">): string {
  return `facet:${facet.id}`;
}

export function facetBodyReceiptKey(
  facet: Pick<SemanticFacet, "sha256" | "payload">,
): string | undefined {
  const payload = asRecord(facet.payload);
  if (typeof payload?.content !== "string" || !payload.content.trim()) return undefined;
  const sha256 = facet.sha256?.trim().toLowerCase();
  return sha256 ? `body:sha256:${sha256}` : undefined;
}

function facetFromEvidence(
  observation: SemanticObservationLike,
  evidence: SemanticEvidenceLike | undefined,
  classification: Pick<
    SemanticFacet,
    "kind" | "authority" | "roles" | "triggering" | "immediateReason"
  >,
): SemanticFacet {
  const summary = evidenceText(evidence, cleanSummary(observation.summary))
    || `Observed ${observation.kind.replaceAll("_", " ")}.`;
  return {
    id: evidence?.id ?? `${observation.id}:${classification.kind}`,
    observationId: observation.id,
    cursor: observation.cursor,
    observedAt: observation.receivedAt,
    summary,
    resourcePath: evidence?.locator?.path,
    sha256: evidence?.locator?.sha256,
    mediaType: evidence?.locator?.mediaType,
    payload: evidence ?? observation.payload,
    ...classification,
  };
}

function evidenceText(evidence: SemanticEvidenceLike | undefined, fallback = ""): string {
  return cleanSummary([evidence?.summary, evidence?.content, fallback]
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .join("\n"));
}

function hasInspectableCommandResult(evidence: SemanticEvidenceLike, text: string): boolean {
  if (evidence.kind && evidence.kind !== "command_result") return false;
  if (evidence.content?.trim()) return true;
  if (evidence.locator?.path || evidence.locator?.sha256) return true;
  return looksStructuredResult(text) || looksValidation(text) || looksProducedDurableResult(text);
}

function looksProducedDurableResult(text: string): boolean {
  return /\b(created|generated|produced|wrote|written|saved|updated|added|delivered|built|assembled|exported)\b/i.test(text)
    && /\b(dataset|table|chart|plot|report|webpage|website|html|slides?|deck|model|pipeline|script|notebook|package|artifact|output|result file)\b/i.test(text);
}

function looksValidation(text: string): boolean {
  return /\b(test(?:ed|s|ing)?|build|validat(?:e|ed|ion)|audit|lint|typecheck|compile|verification|qa)\b/i.test(text);
}

function looksStructuredResult(text: string): boolean {
  return /\b(metric|mae|rmse|accuracy|precision|recall|f1|auc|association|correlat|importance|comparison|baseline|holdout|backtest|robust|sensitivity|confidence|uncertainty|limitation|threshold|cohort|exceptions?|counts?|rates?|trends?|distributions?|regions?|geograph(?:y|ic|ical)?|hotspots?|ranks?|shares?|segments?|breakdowns?|deltas?|differences?)\b/i.test(text);
}

function looksRationaleBearing(text: string): boolean {
  if (isGenericExecutionReceipt(text)) return false;
  return /\b(because|therefore|so that|decision|decided|choose|chose|selected|strategy|insight|learned|found|finding|observed|indicat(?:e|es|ed)|suggest(?:s|ed)?|implies?|require(?:s|d)?|needed?|must|assum(?:e|ed|ption)|hypothesis|association|correlat|importance|metric|baseline|holdout|backtest|robust|sensitivity|limitation|uncertain|constraint|trade[- ]?off|threshold|cohort|exception|risk|outperform|underperform|missed)\b/i.test(text);
}

/**
 * The Agent stating the answer to the user, as opposed to narrating progress.
 * Deliberately narrow: a heading that announces the answer, or one of a few
 * fixed lead-ins. A verdict often carries none of the judgment vocabulary the
 * other agent-prose gates look for ("Sell the car now, after: …"), so it has
 * to be recognized by its own shape.
 */
function looksDeliveredAnswer(text: string): boolean {
  if (text.trim().length < 40) return false;
  // Line structure is already gone by here (summaries are whitespace
  // collapsed), so the answer is recognized by its markdown heading marker or
  // by a labelled lead-in at a sentence boundary — never by the bare word,
  // which appears constantly in narration ("the recommendation slot").
  const ANSWER = "(?:final |our |my |overall )?(?:recommendations?|answers?|verdict|bottom line|judge?ments?|conclusions?)";
  if (new RegExp(`#{1,6}\\s*${ANSWER}\\b`, "iu").test(text)) return true;
  if (new RegExp(`(?:^|[.!?]\\s+|\\*\\*)${ANSWER}\\s*[:—]`, "iu").test(text)) return true;
  return /\b(?:we|i) recommend\b|\b(?:our|my) recommendation is\b|\bbottom line[,:]|\bshort answer[,:]|\bthe answer is\b|\bin short,/iu
    .test(text);
}

function looksDurableResult(text: string): boolean {
  return /\b(created|generated|produced|wrote|written|saved|updated|added|delivered|built|assembled|exported|dataset|table|chart|plot|report|webpage|website|html|slides?|deck|model|pipeline|script|notebook|package|artifact|output|result file)\b/i.test(
    withoutAddresses(text),
  );
}

/**
 * URLs, `site:` filters and bare paths carry the vocabulary of durable work —
 * `.html`, `dataset`, `report`, `chart` — without describing any. Reading them
 * as prose turns an address someone typed into a product someone made, so the
 * prose tests run on what is left once the addresses are removed.
 */
function withoutAddresses(text: string): string {
  return text
    .replace(/\bhttps?:\/\/\S+/gi, " ")
    .replace(/\b\w+:[^\s"]+/g, " ");
}

function isSourceContext(text: string, evidence: SemanticEvidenceLike): boolean {
  return evidence.kind === "runtime_observation"
    && /\b(source|documentation|paper|research|excerpt|dataset description|reference)\b/i.test(text)
    && !looksStructuredResult(text);
}

function isOperationalNoise(observation: SemanticObservationLike): boolean {
  const text = cleanSummary(observation.summary).toLowerCase();
  return (
    text.includes("--dangerously-bypass-hook-trust")
    || text.includes("failed to renew cache ttl")
    || text.includes("supports_reasoning_summaries")
    || text.includes("agent run state changed")
  );
}

function isEmitterInstrumentation(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes("storyline-emitter") || lower.includes("skeleton op");
}

function agentExpressionText(observation: SemanticObservationLike): string {
  const payload = asRecord(observation.payload);
  const event = asRecord(payload?.event) ?? payload;
  const item = asRecord(event?.item) ?? event;
  const original = typeof item?.text === "string"
    ? item.text
    : typeof event?.text === "string"
      ? event.text
      : undefined;
  return cleanSummary(original ?? observation.summary);
}

function isMeaningfulAgentExpression(text: string): boolean {
  if (isGenericExecutionReceipt(text)) return false;
  return /\b(because|therefore|so(?: that)?|in order to|decid(?:e|ed)|cho(?:ose|se)|selected|instead|treat(?:ing|ed)?|separat(?:e|ed|ing)|prioriti[sz](?:e|ed|ing)|guardrail|trade[- ]?off|learned|found|finding|observed|this (?:shows|means|suggests|indicates|implies)|support(?:s|ed|ing)?\b[^.]{0,100}\bwhile|constraint|limitat(?:ion|ions|i)|uncertain(?:ty)?|unavailable|partial|cannot|assum(?:e|ed|ption)|hypothesis|failed,? so|blocked by|requires? us to)\b/i.test(text);
}

function isWorkflowOnlyAgentExpression(text: string): boolean {
  const sequencing = /\b(?:assembling|collecting|gathering|starting|beginning|moving|proceeding|next|first|in progress|will now|going to)\b/iu.test(text);
  if (!sequencing) return false;
  const presentDecision = /\b(?:I(?:’m|'m| am)|we(?:’re|'re| are)) treating\b|\b(?:I|we) (?:chose|decided|selected)\b/iu.test(text);
  if (presentDecision) return false;
  const observedConsequence = /\b(?:found|showed|revealed|changed|revised|corrected|conflict(?:s|ed)?|contradict(?:s|ed)?|failed because|blocked because|evidence (?:shows?|indicates?|suggests?))\b/iu.test(text);
  const onlyFutureConsequence = /\b(?:can|could|will|would|may|might|to)\s+(?:be\s+)?(?:changed|revised|corrected)\b/iu.test(text)
    && !/\b(?:found|showed|revealed|has changed|was changed|changed the|has revised|was revised|evidence (?:shows?|indicates?|suggests?))\b/iu.test(text);
  return !observedConsequence || onlyFutureConsequence;
}

function isGenericExecutionReceipt(text: string): boolean {
  const residue = text.replace(
    /(?:observed|used) (?:an external )?tool(?: call)?\.?/gi,
    "",
  ).replace(/[\s.;,]+/g, "");
  return text.trim().length > 0 && residue.length === 0;
}

function isSearchToolCall(observation: SemanticObservationLike): boolean {
  const root = asRecord(observation.payload);
  const event = asRecord(root?.event) ?? root;
  const item = asRecord(event?.item) ?? event;
  return item?.type === "web_search";
}

function resourcePathsFromPayload(payload: unknown): string[] {
  const root = asRecord(payload);
  const event = asRecord(root?.event) ?? root;
  const item = asRecord(event?.item) ?? event;
  const changes = Array.isArray(item?.changes) ? item.changes : [];
  return changes.flatMap((candidate) => {
    const change = asRecord(candidate);
    const semanticEffect = typeof change?.semanticEffect === "string"
      ? change.semanticEffect.toLowerCase()
      : "";
    if (
      semanticEffect === "none"
      || semanticEffect === "unchanged"
      || change?.unchanged === true
    ) return [];
    const path = typeof change?.path === "string" ? change.path.trim() : "";
    return path ? [path] : [];
  });
}

function isTerminalSkeletonBoundary(observation: SemanticObservationLike): boolean {
  if (observation.kind !== "skeleton_op") return false;
  const operation = findSkeletonOperation(observation.payload);
  return operation?.op === "mark_slot"
    && ["claimed_done", "blocked", "abandoned"].includes(String(operation.status));
}

function findSkeletonOperation(payload: unknown): Record<string, unknown> | undefined {
  const root = asRecord(payload);
  const event = asRecord(root?.event) ?? root;
  return asRecord(event?.operation) ?? asRecord(event?.op);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isSemanticFacet(input: SemanticPlannerInput): input is SemanticFacet {
  return Array.isArray((input as SemanticFacet).roles)
    && typeof (input as SemanticFacet).authority === "string";
}

function hasTriggeringFacet(pending: readonly SemanticQueuedFacet[]): boolean {
  return pending.some((item) => item.facet.triggering);
}

function selectBatch(
  pending: readonly SemanticQueuedFacet[],
  maximum: number,
): SemanticQueuedFacet[] {
  if (pending.length <= maximum) return [...pending];
  const firstTriggeringIndex = pending.findIndex((item) => item.facet.triggering);
  if (firstTriggeringIndex < maximum) return pending.slice(0, maximum);
  const start = Math.max(0, firstTriggeringIndex - (maximum - 1));
  return pending.slice(start, firstTriggeringIndex + 1);
}

/**
 * Pack complete Rationale facets rather than truncating their derived claims.
 * Structured bodies may expose up to eight signals; ordinary prose usually
 * exposes one. This keeps low-signal calls wide while guaranteeing the
 * sixteen-signal worker envelope can never partially consume a selected facet.
 */
function selectRationaleBatch(
  pending: readonly SemanticQueuedFacet[],
  maximumFacets: number,
): SemanticQueuedFacet[] {
  const candidates = selectBatch(pending, maximumFacets);
  const triggeringIndex = candidates.findIndex((item) => item.facet.triggering);
  const triggeringCost = triggeringIndex >= 0
    ? estimatedRationaleSignalCount(candidates[triggeringIndex].facet)
    : 0;
  const selected: SemanticQueuedFacet[] = [];
  let usedSignals = 0;
  for (const [index, candidate] of candidates.entries()) {
    const cost = estimatedRationaleSignalCount(candidate.facet);
    const reserve = index < triggeringIndex ? triggeringCost : 0;
    // Stop at the first facet that no longer fits instead of skipping past
    // it: cherry-picking cheap later facets would starve an expensive
    // mid-queue facet indefinitely under order-dependent budgets. What stays
    // behind is picked up by the next cycle of the same boundary.
    if (usedSignals + cost + reserve > MAX_RATIONALE_SIGNALS_PER_BATCH) {
      if (index < triggeringIndex || selected.length === 0) continue;
      break;
    }
    selected.push(candidate);
    usedSignals += cost;
  }
  return selected;
}

function estimatedRationaleSignalCount(facet: SemanticFacet): number {
  const payload = asRecord(facet.payload);
  const hasBody = facet.includeBody !== false
    && typeof payload?.content === "string"
    && payload.content.trim().length > 0;
  if (
    hasBody
    && ["structured_result", "validation_result", "execution_result"].includes(facet.kind)
  ) {
    // Request construction caps every structured facet at eight drafts. Use
    // that exact upper bound so a whole facet always fits or remains pending.
    return 8;
  }
  const statements = facet.summary
    .replace(/^[+\-]\s*/gm, "")
    .split(/(?<=[.!?])\s+|\s*[;•]\s*|\s+[-–—]\s+/u)
    .map((item) => item.replace(/\s+/g, " ").trim())
    .filter((item) => item.length >= 12)
    .slice(0, 4);
  return Math.max(1, statements.length);
}

function normalizeFacet(facet: SemanticFacet): SemanticFacet {
  if (!facet.id.trim()) throw new Error("Semantic facet id must not be empty.");
  if (!Number.isSafeInteger(facet.cursor) || facet.cursor < 0) {
    throw new Error(`Semantic facet ${facet.id} has an invalid cursor.`);
  }
  timeMs(facet.observedAt, `Semantic facet ${facet.id} observedAt`);
  const roles = [...new Set(facet.roles)];
  if (roles.some((role) => !ROLES.includes(role))) {
    throw new Error(`Semantic facet ${facet.id} has an invalid worker role.`);
  }
  return {
    ...facet,
    id: facet.id.trim(),
    observationId: facet.observationId.trim(),
    summary: cleanSummary(facet.summary),
    roles,
    sha256: facet.sha256?.trim().toLowerCase() || undefined,
  };
}

function emptyPlannerState(): SemanticBatchPlannerState {
  return {
    pending: { outcome: [], rationale: [] },
    receipts: { outcome: [], rationale: [] },
    forcedReason: {},
  };
}

function clonePlannerState(state: SemanticBatchPlannerState): SemanticBatchPlannerState {
  return {
    pending: {
      outcome: state.pending.outcome.map(cloneQueuedFacet),
      rationale: state.pending.rationale.map(cloneQueuedFacet),
    },
    receipts: {
      outcome: [...state.receipts.outcome],
      rationale: [...state.receipts.rationale],
    },
    forcedReason: { ...state.forcedReason },
    ...(state.interval ? { interval: structuredClone(state.interval) } : {}),
  };
}

function cloneQueuedFacet(item: SemanticQueuedFacet): SemanticQueuedFacet {
  return {
    facet: cloneFacet(item.facet),
    queuedAtMs: item.queuedAtMs,
    receiptKey: item.receiptKey,
    ...(item.bodyReceiptKey ? { bodyReceiptKey: item.bodyReceiptKey } : {}),
    ...(item.failureCount !== undefined ? { failureCount: item.failureCount } : {}),
    ...(item.retryNotBeforeMs !== undefined ? { retryNotBeforeMs: item.retryNotBeforeMs } : {}),
  };
}

function cloneFacet(facet: SemanticFacet): SemanticFacet {
  return {
    ...facet,
    roles: [...facet.roles],
    payload: cloneUnknown(facet.payload),
  };
}

function cloneUnknown<T>(value: T): T {
  if (value === undefined) return value;
  return structuredClone(value);
}

function positiveDuration(value: number | undefined, fallback: number, name: string): number {
  const selected = value ?? fallback;
  if (!Number.isFinite(selected) || selected < 0) {
    throw new Error(`${name} must be a non-negative finite number.`);
  }
  return selected;
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return selected;
}

function timeMs(value: string | number | Date, name: string): number {
  const parsed = value instanceof Date
    ? value.getTime()
    : typeof value === "number"
      ? value
      : Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a valid timestamp.`);
  return parsed;
}

function cleanSummary(value: string | undefined): string {
  return value?.replace(/\s+/g, " ").trim() ?? "";
}
