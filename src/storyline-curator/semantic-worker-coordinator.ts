/**
 * Parallel invocation and failure isolation for Outcome and Rationale workers.
 *
 * The coordinator is intentionally not a canonical writer.  It returns
 * accepted outputs in deterministic Outcome-then-Rationale order so the
 * Curator can validate and apply them at its own seam.
 */

import type {
  SemanticBatchPlan,
  SemanticRoleSettlement,
  SemanticWorkerBatch,
  SemanticWorkerRole,
} from "./semantic-batch-planner";

export interface SemanticWorkerContext {
  signal?: AbortSignal;
}

/** Transport metadata retained by concrete worker adapters for audit joins. */
export interface SemanticWorkerInvocationMetadata {
  callId: string;
  requestHash: string;
  model: string;
  reasoningEffort: string;
  usage?: Record<string, unknown>;
  requestBytes: number;
  promptBytes: number;
  durationMs: number;
}

export interface SemanticWorkerAdapter<Output = unknown> {
  readonly name?: string;
  readonly version?: string;
  propose(
    request: SemanticWorkerBatch,
    context?: SemanticWorkerContext,
  ): Promise<Output>;
}

export type SemanticWorkerFailureScope =
  | "transient"
  | "role_schema"
  | "shared_fatal";

/** An adapter can classify a known failure without relying on message text. */
export class SemanticWorkerInvocationError extends Error {
  readonly scope: SemanticWorkerFailureScope;
  readonly cause?: unknown;
  readonly invocation?: SemanticWorkerInvocationMetadata;

  constructor(
    scope: SemanticWorkerFailureScope,
    message: string,
    options: {
      cause?: unknown;
      invocation?: SemanticWorkerInvocationMetadata;
    } = {},
  ) {
    super(message);
    this.name = "SemanticWorkerInvocationError";
    this.scope = scope;
    this.cause = options.cause;
    this.invocation = options.invocation;
  }
}

export type SemanticWorkerHealthStatus =
  | "healthy"
  | "transient_failure"
  | "schema_blocked"
  | "shared_blocked";

export interface SemanticWorkerRoleHealth {
  status: SemanticWorkerHealthStatus;
  consecutiveFailures: number;
  lastError?: string;
}

export interface SemanticWorkerCoordinatorState {
  roles: Record<SemanticWorkerRole, SemanticWorkerRoleHealth>;
  sharedFatal?: { message: string; role: SemanticWorkerRole };
}

export type AcceptedSemanticWorkerOutput<OutcomeOutput, RationaleOutput> =
  | {
      role: "outcome";
      batch: SemanticWorkerBatch;
      output: OutcomeOutput;
    }
  | {
      role: "rationale";
      batch: SemanticWorkerBatch;
      output: RationaleOutput;
    };

export interface SemanticWorkerFailure {
  role: SemanticWorkerRole;
  scope: SemanticWorkerFailureScope;
  error: string;
  facetIds: readonly string[];
  invocation?: SemanticWorkerInvocationMetadata;
}

export interface SemanticWorkerSkip {
  role: SemanticWorkerRole;
  reason: "role_schema_blocked" | "shared_fatal";
  facetIds: readonly string[];
}

export interface SemanticWorkerCycleResult<OutcomeOutput, RationaleOutput> {
  /** Always ordered Outcome then Rationale, irrespective of completion order. */
  accepted: readonly AcceptedSemanticWorkerOutput<OutcomeOutput, RationaleOutput>[];
  failures: readonly SemanticWorkerFailure[];
  skipped: readonly SemanticWorkerSkip[];
  settlements: readonly SemanticRoleSettlement[];
  health: SemanticWorkerCoordinatorState;
}

export interface SemanticWorkerCoordinatorOptions<OutcomeOutput, RationaleOutput> {
  outcome: SemanticWorkerAdapter<OutcomeOutput>;
  rationale: SemanticWorkerAdapter<RationaleOutput>;
  initialState?: SemanticWorkerCoordinatorState;
  classifyError?: (
    error: unknown,
    role: SemanticWorkerRole,
  ) => SemanticWorkerFailureScope;
}

const ROLES = ["outcome", "rationale"] as const;

export class SemanticWorkerCoordinator<OutcomeOutput = unknown, RationaleOutput = unknown> {
  readonly #workers: {
    outcome: SemanticWorkerAdapter<OutcomeOutput>;
    rationale: SemanticWorkerAdapter<RationaleOutput>;
  };
  readonly #classifyError: (
    error: unknown,
    role: SemanticWorkerRole,
  ) => SemanticWorkerFailureScope;
  #state: SemanticWorkerCoordinatorState;

  constructor(options: SemanticWorkerCoordinatorOptions<OutcomeOutput, RationaleOutput>) {
    this.#workers = {
      outcome: options.outcome,
      rationale: options.rationale,
    };
    this.#classifyError = options.classifyError ?? defaultFailureScope;
    this.#state = options.initialState
      ? cloneState(options.initialState)
      : healthyState();
  }

  /**
   * Invoke all eligible roles concurrently, then expose successful outputs in
   * fixed application order.  Failed batches are never acknowledged.
   */
  async run(
    plan: SemanticBatchPlan,
    context: SemanticWorkerContext = {},
  ): Promise<SemanticWorkerCycleResult<OutcomeOutput, RationaleOutput>> {
    throwIfAborted(context.signal);
    const batchByRole = new Map(plan.batches.map((batch) => [batch.role, batch]));
    const skipped: SemanticWorkerSkip[] = [];
    const invocations: Array<{
      role: SemanticWorkerRole;
      batch: SemanticWorkerBatch;
      promise: Promise<unknown>;
    }> = [];

    for (const role of ROLES) {
      const batch = batchByRole.get(role);
      if (!batch) continue;
      const blockedReason = this.#blockedReason();
      if (blockedReason) {
        skipped.push({
          role,
          reason: blockedReason,
          facetIds: batch.facets.map((facet) => facet.id),
        });
        continue;
      }
      const worker = this.#workers[role] as SemanticWorkerAdapter<unknown>;
      // Calling propose before awaiting Promise.allSettled guarantees both
      // adapters start in the same turn rather than serially.
      const promise = Promise.resolve().then(() => worker.propose(batch, context));
      invocations.push({ role, batch, promise });
    }

    const resolved = await withAbort(
      Promise.allSettled(invocations.map((item) => item.promise)),
      context.signal,
    );
    // Cancellation is a control-flow boundary, never a semantic verdict. Check
    // before mutating health or emitting settlements so a deadline cannot
    // consume evidence or make a later finish look complete.
    throwIfAborted(context.signal);
    const aborted = resolved.find((result) =>
      result.status === "rejected" && isAbortError(result.reason)
    );
    if (aborted?.status === "rejected") throw aborted.reason;
    const acceptedByRole = new Map<SemanticWorkerRole, AcceptedSemanticWorkerOutput<OutcomeOutput, RationaleOutput>>();
    const failures: SemanticWorkerFailure[] = [];
    const settlements: SemanticRoleSettlement[] = plan.deterministicDispositions.map(
      (disposition) => ({
        role: disposition.role,
        facetIds: disposition.facetIds,
        status: "deterministic" as const,
      }),
    );

    for (let index = 0; index < invocations.length; index += 1) {
      const invocation = invocations[index];
      const result = resolved[index];
      const facetIds = invocation.batch.facets.map((facet) => facet.id);
      if (result.status === "fulfilled") {
        this.#state.roles[invocation.role] = {
          status: "healthy",
          consecutiveFailures: 0,
        };
        if (invocation.role === "outcome") {
          acceptedByRole.set("outcome", {
            role: "outcome",
            batch: invocation.batch,
            output: result.value as OutcomeOutput,
          });
        } else {
          acceptedByRole.set("rationale", {
            role: "rationale",
            batch: invocation.batch,
            output: result.value as RationaleOutput,
          });
        }
        settlements.push({ role: invocation.role, facetIds, status: "accepted" });
        continue;
      }

      const scope = this.#classifyError(result.reason, invocation.role);
      const error = errorMessage(result.reason);
      const previous = this.#state.roles[invocation.role];
      this.#state.roles[invocation.role] = {
        status: scope === "role_schema"
          ? "schema_blocked"
          : scope === "shared_fatal"
            ? "shared_blocked"
            : "transient_failure",
        consecutiveFailures: previous.consecutiveFailures + 1,
        lastError: error,
      };
      if (scope === "shared_fatal") {
        this.#state.sharedFatal ??= { message: error, role: invocation.role };
        for (const otherRole of ROLES) {
          if (otherRole === invocation.role) continue;
          this.#state.roles[otherRole] = {
            ...this.#state.roles[otherRole],
            status: "shared_blocked",
          };
        }
      }
      const invocationMetadata = result.reason instanceof SemanticWorkerInvocationError
        ? result.reason.invocation
        : undefined;
      failures.push({
        role: invocation.role,
        scope,
        error,
        facetIds,
        ...(invocationMetadata ? { invocation: invocationMetadata } : {}),
      });
      settlements.push({
        role: invocation.role,
        facetIds,
        status: "failed",
        error,
      });
    }

    // A shared transport/configuration failure blocks the transport seam for
    // both roles even if the sibling request happened to complete first or
    // concurrently. Its successful output remains usable for this cycle.
    if (this.#state.sharedFatal) {
      for (const role of ROLES) {
        this.#state.roles[role] = {
          ...this.#state.roles[role],
          status: "shared_blocked",
        };
      }
    }

    return {
      accepted: ROLES.flatMap((role) => {
        const accepted = acceptedByRole.get(role);
        return accepted ? [accepted] : [];
      }),
      failures,
      skipped,
      settlements,
      health: this.snapshot(),
    };
  }

  snapshot(): SemanticWorkerCoordinatorState {
    return cloneState(this.#state);
  }

  #blockedReason(): SemanticWorkerSkip["reason"] | undefined {
    if (this.#state.sharedFatal) return "shared_fatal";
    // Schema failures exhaust only the current bounded batch. A later,
    // unrelated batch must be allowed to prove that the role recovered.
    return undefined;
  }
}

export function defaultFailureScope(error: unknown): SemanticWorkerFailureScope {
  if (error instanceof SemanticWorkerInvocationError) return error.scope;
  if (error && typeof error === "object") {
    const candidate = error as { code?: unknown; name?: unknown };
    if (
      candidate.code === "invalid_delta"
      || candidate.code === "invalid_request"
      || candidate.name === "OutcomeWorkerProtocolError"
      || candidate.name === "RationaleWorkerProtocolError"
    ) return "role_schema";
  }
  const message = errorMessage(error).toLowerCase();
  if (
    /\b(401|403|unauthori[sz]ed|forbidden|invalid api key|authentication failed|refresh token revoked)\b/.test(message)
  ) {
    return "shared_fatal";
  }
  if (
    /\b(invalid (?:response )?schema|schema validation|invalid proposal|invalid reference|unknown revision|unknown slot|malformed semantic delta)\b/.test(message)
  ) {
    return "role_schema";
  }
  return "transient";
}

function healthyState(): SemanticWorkerCoordinatorState {
  return {
    roles: {
      outcome: { status: "healthy", consecutiveFailures: 0 },
      rationale: { status: "healthy", consecutiveFailures: 0 },
    },
  };
}

function cloneState(state: SemanticWorkerCoordinatorState): SemanticWorkerCoordinatorState {
  return {
    roles: {
      outcome: { ...state.roles.outcome },
      rationale: { ...state.roles.rationale },
    },
    sharedFatal: state.sharedFatal ? { ...state.sharedFatal } : undefined,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error(signal.reason ? String(signal.reason) : "Semantic worker cycle aborted.");
  error.name = "AbortError";
  throw error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise<T>((resolvePromise, reject) => {
    const abort = (): void => {
      try {
        throwIfAborted(signal);
      } catch (error) {
        reject(error);
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolvePromise, reject).finally(() => {
      signal.removeEventListener("abort", abort);
    });
  });
}
