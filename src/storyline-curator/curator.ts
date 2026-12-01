import {
  applyJudgeProposal,
  clone,
  conservativeIntentProposal,
  createEmptyRunState,
  deriveObservationAtoms,
  highSignalTrigger,
  isNowEligible,
  isOperationalOnlyObservation,
  nowFromObservation,
  snapshotAt,
  stableHash,
  stableStringify,
  validateEvidenceAtomProvenance,
  validateJudgeProposal,
} from "./rules";
import type {
  CuratorCommand,
  CuratorDiagnostic,
  CuratorResult,
  CuratorRunState,
  CuratorProcessContext,
  CuratorTrigger,
  EvidenceAtom,
  FinishRun,
  IngestObservations,
  JudgeRequest,
  JsonValue,
  ObservationEnvelope,
  StartRun,
  StorylineCurator as StorylineCuratorInterface,
  StorylineCuratorOptions,
  StorylineSnapshot,
} from "./types";
import {
  applySkeletonObservation,
  refreshDeterministicReconciliation,
} from "./skeleton";
import { SemanticBatchPlanner, type SemanticRoleSettlement } from "./semantic-batch-planner";
import { SemanticWorkerCoordinator } from "./semantic-worker-coordinator";
import {
  applyOutcomeWorkerDelta,
  applyRationaleWorkerDelta,
  buildOutcomeWorkerRepairRequest,
  buildOutcomeWorkerRequest,
  buildRationaleWorkerRepairRequest,
  buildRationaleWorkerRequest,
  ingestResourceLineage,
} from "./semantic-worker-integration";
import type { OutcomeWorker, OutcomeWorkerRequest } from "./outcome-worker";
import type { RationaleWorker, RationaleWorkerRequest } from "./rationale-worker";
import {
  applyProvenanceDelta,
  buildProvenanceRequest,
  enqueueProvenanceHints,
  extractIntervalStory,
  type ProvenanceDelta,
  type ProvenanceReconciler,
  type ProvenanceWindowContext,
} from "./provenance-reconciler";
import {
  validateIntervalPolicy,
  type IntervalPolicy,
  type IntervalWindowRef,
  type WotStorySegment,
} from "./interval-window";

const SYSTEM_CLOCK = {
  now: (): string => new Date().toISOString(),
};

/**
 * The Curator is the single semantic seam: callers submit normalized evidence
 * and receive a prefix-safe semantic graph. Triggering, retries, causal
 * validation, identity lineage, intent evolution, and evidence disposition are
 * deliberately hidden behind its two-method interface.
 */
export class StorylineCurator implements StorylineCuratorInterface {
  readonly #store: StorylineCuratorOptions["store"];
  readonly #outcomeWorker: OutcomeWorker;
  readonly #rationaleWorker: RationaleWorker;
  readonly #provenanceReconciler?: ProvenanceReconciler;
  readonly #intervalPolicy?: IntervalPolicy;
  readonly #clock: NonNullable<StorylineCuratorOptions["clock"]>;
  readonly #queues = new Map<string, Promise<void>>();

  constructor(options: StorylineCuratorOptions) {
    if (!options.outcomeWorker || !options.rationaleWorker) {
      throw new Error("The Outcome and Rationale workers are both required.");
    }
    this.#store = options.store;
    this.#outcomeWorker = options.outcomeWorker;
    this.#rationaleWorker = options.rationaleWorker;
    this.#provenanceReconciler = options.provenanceReconciler;
    this.#intervalPolicy = options.intervalPolicy
      ? validateIntervalPolicy(options.intervalPolicy)
      : undefined;
    this.#clock = options.clock ?? SYSTEM_CLOCK;
  }

  async process(
    command: CuratorCommand,
    context: CuratorProcessContext = {},
  ): Promise<CuratorResult> {
    return this.#serialized(command.runId, async () => {
      throwIfAborted(context.signal);
      switch (command.type) {
        case "start_run":
          return this.#start(command, context.signal);
        case "ingest_observations":
          return this.#ingest(command, context.signal);
        case "finish_run":
          return this.#finish(command, context.signal);
      }
    });
  }

  async read(runId: string, throughCursor?: number): Promise<StorylineSnapshot> {
    return this.#serialized(runId, async () => {
      const state = await this.#store.load(runId);
      if (!state) throw new Error(`Unknown storyline run: ${runId}.`);
      return snapshotAt(clone(state), throughCursor);
    });
  }

  async #start(command: StartRun, signal?: AbortSignal): Promise<CuratorResult> {
    const runId = command.runId.trim();
    const userPrompt = command.userPrompt.trim();
    if (!runId) throw new Error("runId must not be empty.");
    if (!userPrompt) throw new Error("userPrompt must not be empty.");

    const existing = await this.#store.load(runId);
    if (existing) {
      if (existing.userPrompt !== userPrompt) {
        throw new Error(
          `Run ${runId} already exists with a different user prompt.`,
        );
      }
      return this.#result(existing, false, [], [], [], []);
    }

    const startedAt = command.startedAt ?? this.#clock.now();
    requireTimestamp(startedAt, "startedAt");
    const state = createEmptyRunState(runId, userPrompt, startedAt);
    const diagnosticStart = state.diagnostics.length;
    throwIfAborted(signal);
    // Every run starts from one conservative user-request intent; it is
    // committed through the same validated proposal format the workers use.
    const proposal = conservativeIntentProposal(userPrompt);
    const request = intentBootstrapRequest(state);
    const validation = validateJudgeProposal(state, request, proposal);
    if (!validation.valid) {
      throw new Error(
        `Internal conservative intent proposal was invalid: ${validation.errors.join(" ")}`,
      );
    }
    applyJudgeProposal(state, request, proposal);

    state.updatedAt = this.#clock.now();
    state.version = 0;
    throwIfAborted(signal);
    await this.#store.save(clone(state), null);
    return this.#result(
      state,
      true,
      ["intent_bootstrap"],
      [],
      [],
      state.diagnostics.slice(diagnosticStart).map((item) => item.id),
    );
  }

  async #ingest(command: IngestObservations, signal?: AbortSignal): Promise<CuratorResult> {
    const stored = await this.#store.load(command.runId);
    if (!stored) throw new Error(`Unknown storyline run: ${command.runId}.`);
    if (stored.status === "completed") {
      if (command.observations.length === 0) {
        return this.#result(stored, false, [], [], [], []);
      }
      throw new Error(`Run ${command.runId} is already completed.`);
    }

    const state = clone(stored);
    state.observationInputHashes ??= {};
    const before = stableStringify(state);
    const accepted: string[] = [];
    const ignored: string[] = [];
    const triggers: CuratorTrigger[] = [];
    const diagnosticStart = state.diagnostics.length;
    let deferredHighSignal: CuratorTrigger | undefined;

    let newestNewCursor = state.lastCursor;
    for (const supplied of command.observations) {
      const observation = clone(supplied);
      this.#validateObservationShape(observation, state.runId);
      const observationInputHash = await stableHash({
        schemaVersion: 6,
        observation,
      });

      const existingById = state.observations.find(
        (candidate) => candidate.id === observation.id,
      );
      const existingByCursor = state.observations.find(
        (candidate) => candidate.cursor === observation.cursor,
      );
      if (existingById || existingByCursor) {
        const existing = existingById ?? existingByCursor;
        const storedInputHash = existing
          ? state.observationInputHashes[existing.id]
          : undefined;
        if (
          existing &&
          existing.id === observation.id &&
          existing.cursor === observation.cursor &&
          (storedInputHash === observationInputHash ||
            (!storedInputHash && sameObservationInput(existing, observation)))
        ) {
          ignored.push(observation.id);
          continue;
        }
        throw new Error(
          `Observation ${observation.id} conflicts with an existing ID or cursor.`,
        );
      }
      if (observation.cursor <= newestNewCursor) {
        throw new Error(
          `Observation cursor ${observation.cursor} is not strictly greater than ${newestNewCursor}.`,
        );
      }

      newestNewCursor = observation.cursor;
      const acceptedObservation = this.#acceptObservation(
        state,
        observation,
        observationInputHash,
      );
      accepted.push(observation.id);

      const highSignal = highSignalTrigger(acceptedObservation);
      if (highSignal && state.pendingObservationIds.length > 0) {
        deferredHighSignal = highSignal;
      } else if (
        acceptedObservation.kind === "skeleton_op"
        && skeletonMarkedTerminal(acceptedObservation)
        && state.pendingObservationIds.length > 0
      ) {
        deferredHighSignal = "semantic_cycle";
      }
    }

    if (deferredHighSignal === "user_message") {
      // Reported so callers can see that a user message interrupted pending
      // work; intents themselves stay as bootstrapped at start_run.
      throwIfAborted(signal);
      triggers.push("user_message");
    }
    if (this.#usesIntervalMode()) {
      const ran = await this.#drainIntervalBoundaries(state, false, signal);
      throwIfAborted(signal);
      if (ran) triggers.push("semantic_cycle");
    } else {
      const ran = await this.#runSemanticWorkers(state, false, signal);
      throwIfAborted(signal);
      if (ran) triggers.push("semantic_cycle");
    }

    const changed = stableStringify(state) !== before;
    if (changed) {
      const expectedVersion = stored.version;
      state.updatedAt = this.#clock.now();
      state.version = expectedVersion + 1;
      throwIfAborted(signal);
      await this.#store.save(clone(state), expectedVersion);
    }
    return this.#result(
      changed ? state : stored,
      changed,
      triggers,
      accepted,
      ignored,
      state.diagnostics.slice(diagnosticStart).map((item) => item.id),
    );
  }

  async #finish(command: FinishRun, signal?: AbortSignal): Promise<CuratorResult> {
    const stored = await this.#store.load(command.runId);
    if (!stored) throw new Error(`Unknown storyline run: ${command.runId}.`);
    if (stored.status === "completed") {
      return this.#result(stored, false, [], [], [], []);
    }

    const state = clone(stored);
    const triggers: CuratorTrigger[] = [];
    const diagnosticStart = state.diagnostics.length;
    if (this.#usesIntervalMode()) {
      // Close the trailing partial window so the finish drain narrates it,
      // then drain boundary by boundary exactly like a live boundary pass.
      const planner = this.#planner(state);
      planner.flushBoundaries();
      state.semanticPlanner = planner.snapshot();
      const ran = await this.#drainIntervalBoundaries(state, true, signal);
      throwIfAborted(signal);
      if (ran) triggers.push("finish_run");
      // Bounded terminal drain of leftover relation debt, mirroring the
      // legacy loop's explicit-stop diagnostics.
      while (this.#provenanceReconciler && pendingProvenanceCandidateCount(state) > 0) {
        throwIfAborted(signal);
        const before = pendingProvenanceCandidateCount(state);
        await this.#runRelation(state, {
          changedRevisionIds: [],
          finish: true,
        }, signal);
        const after = pendingProvenanceCandidateCount(state);
        if (after >= before) {
          this.#diagnostic(
            state,
            "unresolved_relation_drain",
            "warning",
            `Terminal connection drain stopped explicitly with ${after} candidate(s) still deferred or unavailable.`,
            state.lastCursor,
            [],
            { before, after },
          );
          break;
        }
        if (!triggers.includes("finish_run")) triggers.push("finish_run");
      }
    } else {
      // Finish is a drain, not one final batch. Each accepted cycle removes a
      // bounded prefix (at most 12 facets per role); keep draining while the
      // queue makes progress so a complex run cannot silently complete with a
      // semantic suffix still waiting behind the first batch.
      while (semanticPendingFacetCount(state) > 0) {
        throwIfAborted(signal);
        const beforePending = semanticPendingFacetCount(state);
        const ran = await this.#runSemanticWorkers(state, true, signal);
        throwIfAborted(signal);
        if (!ran) {
          throw new Error(
            `Semantic finish drain stalled with ${beforePending} pending facet(s): no batch was runnable.`,
          );
        }
        if (!triggers.includes("finish_run")) triggers.push("finish_run");
        const afterPending = semanticPendingFacetCount(state);
        if (afterPending >= beforePending) {
          throw new Error(
            `Semantic finish drain made no progress (${beforePending} -> ${afterPending} pending facets).`,
          );
        }
      }
      while (this.#provenanceReconciler && pendingProvenanceCandidateCount(state) > 0) {
        throwIfAborted(signal);
        const before = pendingProvenanceCandidateCount(state);
        const ran = await this.#runSemanticWorkers(state, true, signal);
        if (ran && !triggers.includes("finish_run")) triggers.push("finish_run");
        const after = pendingProvenanceCandidateCount(state);
        if (!ran || after >= before) {
          this.#diagnostic(
            state,
            "unresolved_relation_drain",
            "warning",
            `Terminal connection drain stopped explicitly with ${after} candidate(s) still deferred or unavailable.`,
            state.lastCursor,
            [],
            { before, after },
          );
          break;
        }
      }
    }
    throwIfAborted(signal);
    const pendingAfterDrain = semanticPendingFacetCount(state);
    if (pendingAfterDrain > 0) {
      throw new Error(
        `Refusing to complete ${state.runId} with ${pendingAfterDrain} pending semantic facet(s).`,
      );
    }
    refreshDeterministicReconciliation(state, state.lastCursor);
    state.status = "completed";
    const finishedAt = command.finishedAt ?? this.#clock.now();
    requireTimestamp(finishedAt, "finishedAt");
    state.finishedAt = finishedAt;
    state.updatedAt = this.#clock.now();
    state.version = stored.version + 1;
    throwIfAborted(signal);
    await this.#store.save(clone(state), stored.version);
    return this.#result(
      state,
      true,
      triggers,
      [],
      [],
      state.diagnostics.slice(diagnosticStart).map((item) => item.id),
    );
  }

  #acceptObservation(
    state: CuratorRunState,
    supplied: ObservationEnvelope,
    inputHash: string,
  ): ObservationEnvelope {
    const observation = clone(supplied);
    const protocolValid = this.#updateSkeletonState(state, observation);
    if (!protocolValid) observation.routine = true;
    const atoms = protocolValid && !isOperationalOnlyObservation(observation)
      ? [...(observation.evidenceAtoms ?? [])]
      : [];
    if (protocolValid && atoms.length === 0) {
      atoms.push(...deriveObservationAtoms(observation));
    }
    this.#acceptAtoms(state, observation, atoms);
    observation.evidenceAtoms = atoms;
    state.observations.push(observation);
    state.observationInputHashes[observation.id] = inputHash;
    state.lastCursor = observation.cursor;
    if (isNowEligible(observation)) state.now = nowFromObservation(observation);
    ingestResourceLineage(state, observation);
    const planner = this.#planner(state);
    planner.ingest([observation], this.#clock.now());
    state.semanticPlanner = planner.snapshot();
    state.pendingObservationIds = semanticPendingObservationIds(state);
    return observation;
  }

  #acceptAtoms(
    state: CuratorRunState,
    observation: ObservationEnvelope,
    atoms: EvidenceAtom[],
  ): void {
    const localIds = new Set<string>();
    for (const atom of atoms) {
      if (!atom.id.trim()) throw new Error("Evidence atom id must not be empty.");
      if (localIds.has(atom.id)) {
        throw new Error(`Observation ${observation.id} repeats atom ${atom.id}.`);
      }
      localIds.add(atom.id);
      if (state.evidenceAtoms.some((candidate) => candidate.id === atom.id)) {
        throw new Error(`Evidence atom id ${atom.id} is already in use.`);
      }
      if (atom.observationId !== observation.id) {
        throw new Error(
          `Evidence atom ${atom.id} must reference observation ${observation.id}.`,
        );
      }
      if (atom.cursor !== observation.cursor) {
        throw new Error(
          `Evidence atom ${atom.id} cursor must equal its observation cursor.`,
        );
      }
      if (!atom.summary.trim()) {
        throw new Error(`Evidence atom ${atom.id} summary must not be empty.`);
      }
      const provenanceErrors = validateEvidenceAtomProvenance(
        observation,
        atom,
      );
      if (provenanceErrors.length > 0) {
        throw new Error(provenanceErrors.join(" "));
      }
      state.evidenceAtoms.push(clone(atom));
    }
  }

  #updateSkeletonState(
    state: CuratorRunState,
    observation: ObservationEnvelope,
  ): boolean {
    if (observation.kind !== "skeleton_op") return true;
    const result = applySkeletonObservation(state, observation);
    if (result.accepted) return true;
    this.#diagnostic(
      state,
      "skeleton_protocol_violation",
      "warning",
      result.error ?? "Invalid Skeleton operation.",
      observation.cursor,
      [observation.id],
    );
    return false;
  }

  #validateObservationShape(
    observation: ObservationEnvelope,
    runId: string,
  ): void {
    if (!observation.id.trim()) throw new Error("Observation id must not be empty.");
    if (observation.runId !== runId) {
      throw new Error(
        `Observation ${observation.id} belongs to run ${observation.runId}, not ${runId}.`,
      );
    }
    if (!Number.isInteger(observation.cursor) || observation.cursor < 1) {
      throw new Error(
        `Observation ${observation.id} cursor must be a positive integer.`,
      );
    }
    requireTimestamp(observation.receivedAt, `${observation.id}.receivedAt`);
    if (
      observation.kind === "user_message" &&
      observation.source !== "user"
    ) {
      throw new Error(
        `Observation ${observation.id} is a user_message but its source is not user.`,
      );
    }
    if (observation.kind === "skeleton_op" && observation.source !== "emitter") {
      throw new Error(`Observation ${observation.id} is a skeleton_op but its source is not emitter.`);
    }
    const expectedChannel = observation.source === "emitter" ? "skeleton" : "trace";
    if (observation.channel !== expectedChannel) {
      throw new Error(
        `Observation ${observation.id} must use ${expectedChannel} channel, not ${observation.channel}.`,
      );
    }
  }

  async #runSemanticWorkers(
    state: CuratorRunState,
    finish: boolean,
    signal?: AbortSignal,
    collectChangedRevisionIds?: string[],
  ): Promise<boolean> {
    throwIfAborted(signal);
    const planner = this.#planner(state);
    const plan = planner.plan(this.#clock.now(), { finish });
    // Legacy debounce mode drains terminal relation debt through this method;
    // interval mode drains it explicitly in #finish, so it must not keep this
    // method reporting progress after the batches are gone.
    const hasTerminalRelationDebt = Boolean(
      !this.#usesIntervalMode()
      && finish && this.#provenanceReconciler && pendingProvenanceCandidateCount(state) > 0,
    );
    if (
      plan.batches.length === 0
      && plan.deterministicDispositions.length === 0
      && !hasTerminalRelationDebt
    ) {
      state.semanticPlanner = planner.snapshot();
      throwIfAborted(signal);
      return false;
    }

    const outcomeWorker = this.#outcomeWorker;
    const rationaleWorker = this.#rationaleWorker;
    const revisionIdsBefore = semanticRevisionIds(state);
    const requests: {
      outcome?: OutcomeWorkerRequest;
      rationale?: RationaleWorkerRequest;
    } = {};
    const initialRequests: {
      outcome?: OutcomeWorkerRequest;
      rationale?: RationaleWorkerRequest;
    } = {};
    const attempts: Record<"outcome" | "rationale", number> = {
      outcome: 0,
      rationale: 0,
    };
    const startedAt: Partial<Record<"outcome" | "rationale", string>> = {};
    const invokeOutcome = async (
      batch: Parameters<typeof buildOutcomeWorkerRequest>[0]["batch"],
      priorValidationErrors: string[] = [],
    ) => {
      attempts.outcome += 1;
      const attempt = attempts.outcome as 1 | 2;
      let request: OutcomeWorkerRequest;
      if (attempt === 1) {
        request = buildOutcomeWorkerRequest({ state, batch, attempt });
        initialRequests.outcome = request;
      } else {
        if (!initialRequests.outcome) {
          throw new Error("Outcome repair requires its frozen first-attempt request.");
        }
        request = buildOutcomeWorkerRepairRequest(
          initialRequests.outcome,
          priorValidationErrors,
        );
      }
      requests.outcome = request;
      try {
        return await withAbort(outcomeWorker.propose(request, { signal }), signal);
      } catch (error) {
        const correction = retryableWorkerValidationError(error);
        if (attempt === 1 && correction) return invokeOutcome(batch, correction);
        throw error;
      }
    };
    const invokeRationale = async (
      batch: Parameters<typeof buildRationaleWorkerRequest>[0]["batch"],
      priorValidationErrors: string[] = [],
    ) => {
      attempts.rationale += 1;
      const attempt = attempts.rationale as 1 | 2;
      let request: RationaleWorkerRequest;
      if (attempt === 1) {
        request = buildRationaleWorkerRequest({ state, batch, attempt });
        initialRequests.rationale = request;
      } else {
        if (!initialRequests.rationale) {
          throw new Error("Rationale repair requires its frozen first-attempt request.");
        }
        request = buildRationaleWorkerRepairRequest(
          initialRequests.rationale,
          priorValidationErrors,
        );
      }
      requests.rationale = request;
      try {
        return await withAbort(rationaleWorker.propose(request, { signal }), signal);
      } catch (error) {
        const correction = retryableWorkerValidationError(error);
        if (attempt === 1 && correction) return invokeRationale(batch, correction);
        throw error;
      }
    };
    const coordinator = new SemanticWorkerCoordinator({
      outcome: {
        name: outcomeWorker.name,
        version: outcomeWorker.version,
        propose: async (batch) => {
          startedAt.outcome = this.#clock.now();
          return invokeOutcome(batch);
        },
      },
      rationale: {
        name: rationaleWorker.name,
        version: rationaleWorker.version,
        propose: async (batch) => {
          startedAt.rationale = this.#clock.now();
          return invokeRationale(batch);
        },
      },
      initialState: state.semanticWorkerHealth,
    });
    const cycle = await coordinator.run(plan, { signal });
    throwIfAborted(signal);
    const settlements: SemanticRoleSettlement[] = plan.deterministicDispositions.map(
      (item) => ({ role: item.role, facetIds: item.facetIds, status: "deterministic" }),
    );
    const hostFailedRoles = new Set<"outcome" | "rationale">();
    state.semanticWorkerCalls ??= [];

    for (const accepted of cycle.accepted) {
      throwIfAborted(signal);
      const role = accepted.role;
      const completedAt = this.#clock.now();
      let appliedOutput: unknown = accepted.output;
      let relationApplication: { hints: import("./provenance-reconciler").ProvenanceHint[]; relationDiagnostics: string[] } | undefined;
      try {
        if (role === "outcome") {
          try {
            relationApplication = applyOutcomeWorkerDelta(state, accepted.batch, accepted.output);
          } catch (error) {
            const correction = canonicalWorkerValidationError(error);
            if (attempts.outcome !== 1 || !correction) throw error;
            const retried = await invokeOutcome(accepted.batch, correction);
            relationApplication = applyOutcomeWorkerDelta(state, accepted.batch, retried);
            appliedOutput = retried;
          }
        } else {
          try {
            relationApplication = applyRationaleWorkerDelta(
              state,
              accepted.batch,
              accepted.output,
              requests.rationale,
            );
          } catch (error) {
            const correction = canonicalWorkerValidationError(error);
            if (attempts.rationale !== 1 || !correction) throw error;
            const retried = await invokeRationale(accepted.batch, correction);
            relationApplication = applyRationaleWorkerDelta(
              state,
              accepted.batch,
              retried,
              requests.rationale,
            );
            appliedOutput = retried;
          }
        }
        if (relationApplication) {
          enqueueProvenanceHints(state, relationApplication.hints);
          for (const relationError of relationApplication.relationDiagnostics) {
            this.#diagnostic(
              state,
              "invalid_relation_hint",
              "warning",
              "A malformed provisional connection hint was ignored; the entity delta was retained.",
              accepted.batch.throughCursor,
              accepted.batch.facets.map((facet) => facet.observationId),
              { role, error: boundedDiagnostic(relationError) },
            );
          }
        }
        const request = requests[role];
        const invocation = semanticWorkerInvocation(appliedOutput);
        settlements.push({
          role,
          facetIds: accepted.batch.facets.map((facet) => facet.id),
          status: "accepted",
        });
        state.semanticWorkerCalls.push({
          id: this.#nextSemanticWorkerAuditId(state),
          role,
          trigger: accepted.batch.reason,
          throughCursor: accepted.batch.throughCursor,
          inputHash: await stableHash(request ?? accepted.batch),
          workerName: role === "outcome" ? outcomeWorker.name : rationaleWorker.name,
          workerVersion: role === "outcome" ? outcomeWorker.version : rationaleWorker.version,
          startedAt: startedAt[role] ?? completedAt,
          completedAt,
          verdict: "accepted",
          facetIds: accepted.batch.facets.map((facet) => facet.id),
          receiptKeys: [...accepted.batch.receiptKeys],
          ...(invocation?.callId ? { childCallId: invocation.callId } : {}),
          ...(invocation?.requestHash ? { childRequestHash: invocation.requestHash } : {}),
          request: jsonValue(request),
          delta: jsonValue(appliedOutput),
        });
      } catch (error) {
        throwIfAborted(signal);
        if (isAbortError(error)) throw error;
        const message = errorMessage(error);
        const request = requests[role];
        const invocation = semanticWorkerInvocation(appliedOutput);
        hostFailedRoles.add(role);
        settlements.push({
          role,
          facetIds: accepted.batch.facets.map((facet) => facet.id),
          status: "exhausted",
          error: message,
        });
        state.semanticWorkerCalls.push({
          id: this.#nextSemanticWorkerAuditId(state),
          role,
          trigger: accepted.batch.reason,
          throughCursor: accepted.batch.throughCursor,
          inputHash: await stableHash(request ?? accepted.batch),
          workerName: role === "outcome" ? outcomeWorker.name : rationaleWorker.name,
          workerVersion: role === "outcome" ? outcomeWorker.version : rationaleWorker.version,
          startedAt: startedAt[role] ?? completedAt,
          completedAt,
          verdict: "error",
          facetIds: accepted.batch.facets.map((facet) => facet.id),
          receiptKeys: [...accepted.batch.receiptKeys],
          ...(invocation?.callId ? { childCallId: invocation.callId } : {}),
          ...(invocation?.requestHash ? { childRequestHash: invocation.requestHash } : {}),
          request: jsonValue(request),
          delta: jsonValue(appliedOutput),
          error: message,
        });
        this.#diagnostic(
          state,
          "invalid_worker_delta",
          "error",
          `${role} worker delta failed canonical validation; its facets remain queued.`,
          accepted.batch.throughCursor,
          accepted.batch.facets.map((facet) => facet.observationId),
          { role, error: message },
        );
      }
    }

    for (const failure of cycle.failures) {
      throwIfAborted(signal);
      const batch = plan.batches.find((item) => item.role === failure.role);
      const completedAt = this.#clock.now();
      const request = requests[failure.role];
      settlements.push({
        role: failure.role,
        facetIds: [...failure.facetIds],
        status: finish || failure.scope !== "transient" ? "exhausted" : "failed",
        error: failure.error,
      });
      state.semanticWorkerCalls.push({
        id: this.#nextSemanticWorkerAuditId(state),
        role: failure.role,
        trigger: batch?.reason ?? "worker_failure",
        throughCursor: batch?.throughCursor ?? state.lastCursor,
        inputHash: await stableHash(request ?? batch ?? failure),
        workerName: failure.role === "outcome" ? outcomeWorker.name : rationaleWorker.name,
        workerVersion: failure.role === "outcome" ? outcomeWorker.version : rationaleWorker.version,
        startedAt: startedAt[failure.role] ?? completedAt,
        completedAt,
        verdict: "error",
        facetIds: [...failure.facetIds],
        receiptKeys: [...(batch?.receiptKeys ?? [])],
        ...(failure.invocation?.callId
          ? { childCallId: failure.invocation.callId }
          : {}),
        ...(failure.invocation?.requestHash
          ? { childRequestHash: failure.invocation.requestHash }
          : {}),
        request: jsonValue(request),
        error: failure.error,
      });
      this.#diagnostic(
        state,
        "semantic_worker_error",
        failure.scope === "transient" ? "warning" : "error",
        `${failure.role} worker failed independently; the sibling result, if any, was retained.`,
        batch?.throughCursor ?? state.lastCursor,
        batch?.facets.map((facet) => facet.observationId) ?? [],
        { role: failure.role, scope: failure.scope, error: failure.error },
      );
    }

    for (const skipped of cycle.skipped) {
      throwIfAborted(signal);
      const batch = plan.batches.find((item) => item.role === skipped.role);
      const at = this.#clock.now();
      state.semanticWorkerCalls.push({
        id: this.#nextSemanticWorkerAuditId(state),
        role: skipped.role,
        trigger: batch?.reason ?? skipped.reason,
        throughCursor: batch?.throughCursor ?? state.lastCursor,
        inputHash: await stableHash(batch ?? skipped),
        workerName: skipped.role === "outcome" ? outcomeWorker.name : rationaleWorker.name,
        workerVersion: skipped.role === "outcome" ? outcomeWorker.version : rationaleWorker.version,
        startedAt: at,
        completedAt: at,
        verdict: "skipped",
        facetIds: [...skipped.facetIds],
        receiptKeys: [...(batch?.receiptKeys ?? [])],
        error: skipped.reason,
      });
      settlements.push({
        role: skipped.role,
        facetIds: [...skipped.facetIds],
        status: "exhausted",
        error: skipped.reason,
      });
    }

    const changedRevisionIds = [...semanticRevisionIds(state)].filter((id) => !revisionIdsBefore.has(id));
    collectChangedRevisionIds?.push(...changedRevisionIds);
    if (
      !this.#usesIntervalMode()
      && (changedRevisionIds.length > 0 || hasTerminalRelationDebt)
    ) {
      await this.#runRelation(state, { changedRevisionIds, finish }, signal);
    }

    throwIfAborted(signal);
    const settlementResult = planner.settle(settlements, this.#clock.now());
    state.semanticPlanner = planner.snapshot();
    state.semanticWorkerHealth = cycle.health;
    for (const role of hostFailedRoles) {
      const prior = state.semanticWorkerHealth.roles[role];
      state.semanticWorkerHealth.roles[role] = {
        status: "schema_blocked",
        consecutiveFailures: prior.consecutiveFailures + 1,
        lastError: "The worker output failed canonical host validation.",
      };
    }
    const exhaustedByRole = new Map<"outcome" | "rationale", typeof settlementResult.exhausted>();
    for (const exhausted of settlementResult.exhausted) {
      const group = exhaustedByRole.get(exhausted.role) ?? [];
      exhaustedByRole.set(exhausted.role, [...group, exhausted]);
    }
    for (const [role, exhausted] of exhaustedByRole) {
      const atomIds = [...new Set(exhausted.flatMap((item) =>
        semanticFacetEvidenceAtomIds(state, item.facet)
      ))];
      if (atomIds.length === 0) continue;
      const error = exhausted.find((item) => item.error)?.error;
      state.unresolvedEvidence.push({
        id: this.#nextUnresolvedId(state),
        discoveredAtCursor: Math.max(...exhausted.map((item) => item.facet.cursor)),
        summary: `${role === "outcome" ? "Outcome" : "Rationale"} evidence exhausted its bounded semantic attempts.`,
        reason: error
          ? `The role-specific worker could not accept this evidence: ${boundedDiagnostic(error)}`
          : "The role-specific worker could not accept this evidence within its bounded attempts.",
        evidenceAtomIds: atomIds,
        resolutions: [],
        status: "open",
      });
      preservePendingAsUnattributed(
        state,
        Math.max(...exhausted.map((item) => item.facet.cursor)),
        `The ${role} worker exhausted its bounded attempts.`,
        atomIds,
      );
    }
    const queuedObservationIds = new Set([
      ...state.semanticPlanner.pending.outcome,
      ...state.semanticPlanner.pending.rationale,
    ].map((item) => item.facet.observationId));
    state.pendingObservationIds = state.pendingObservationIds.filter((id) =>
      queuedObservationIds.has(id)
    );
    refreshDeterministicReconciliation(state, state.lastCursor);
    throwIfAborted(signal);
    return true;
  }

  #usesIntervalMode(): boolean {
    return Boolean(this.#intervalPolicy);
  }

  #planner(state: CuratorRunState): SemanticBatchPlanner {
    return new SemanticBatchPlanner({
      initialState: state.semanticPlanner,
      ...(this.#intervalPolicy ? { intervalPolicy: this.#intervalPolicy } : {}),
    });
  }

  /**
   * Fixed-interval processing: for each closed window, run worker cycles
   * until the window's facets are consumed, then run the relation worker once
   * over the window (narrative plus link decisions) and pop the boundary.
   * Cycles that fire outside any boundary (worker retries after their window
   * was processed) still get their relations decided, without a narrative.
   */
  async #drainIntervalBoundaries(
    state: CuratorRunState,
    finish: boolean,
    signal?: AbortSignal,
  ): Promise<boolean> {
    let anyRan = false;
    let guard = 0;
    while (true) {
      throwIfAborted(signal);
      if (guard += 1, guard > 500) {
        throw new Error("Interval boundary drain did not converge.");
      }
      const window = this.#planner(state).headBoundary();
      const changedRevisionIds: string[] = [];
      while (await this.#runSemanticWorkers(state, finish, signal, changedRevisionIds)) {
        anyRan = true;
        throwIfAborted(signal);
        if (guard += 1, guard > 500) {
          throw new Error("Interval boundary drain did not converge.");
        }
      }
      if (window) {
        await this.#runRelation(state, { changedRevisionIds, finish, window }, signal);
        anyRan = true;
        const planner = this.#planner(state);
        planner.popHeadBoundary();
        state.semanticPlanner = planner.snapshot();
        continue;
      }
      if (changedRevisionIds.length > 0) {
        await this.#runRelation(state, { changedRevisionIds, finish }, signal);
      }
      return anyRan;
    }
  }

  /**
   * One relation-worker pass. With a window, the call is narrative-first: the
   * accepted story is recorded as the window's interval story, and (when the
   * story came from the worker) links whose endpoints the story does not name
   * are demoted to retryable relation debt.
   */
  async #runRelation(
    state: CuratorRunState,
    options: {
      changedRevisionIds: readonly string[];
      finish: boolean;
      window?: IntervalWindowRef;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.#provenanceReconciler) return;
    state.semanticWorkerCalls ??= [];
    const relationRequest = buildProvenanceRequest({
      state,
      changedRevisionIds: options.changedRevisionIds,
      finish: options.finish,
      ...(options.window ? { window: options.window } : {}),
    });
    if (!relationRequest) return;
    const startedAt = this.#clock.now();
    let relationOutput: ProvenanceDelta | undefined;
    try {
      relationOutput = await withAbort(
        this.#provenanceReconciler.propose(relationRequest, { signal }),
        signal,
      );
      let storyEntityIds: Set<string> | undefined;
      if (relationRequest.window) {
        const validEntityIds = new Set([
          ...state.outcomes.map((outcome) => outcome.id),
          ...state.rationales.map((rationale) => rationale.id),
        ]);
        const entityByRevision = new Map<string, string>();
        for (const outcome of state.outcomes) {
          for (const revision of outcome.revisions) entityByRevision.set(revision.id, outcome.id);
        }
        for (const rationale of state.rationales) {
          for (const revision of rationale.revisions) entityByRevision.set(revision.id, rationale.id);
        }
        const story = extractIntervalStory(
          relationRequest.window,
          relationOutput,
          validEntityIds,
          entityByRevision,
        );
        if (story) {
          // A deterministic fallback story must not veto the worker's link
          // decisions; only a worker-authored story gates them.
          if (story.origin === "worker") {
            storyEntityIds = new Set(
              story.story.flatMap((segment) => segment.entityId ? [segment.entityId] : []),
            );
          }
          this.#recordIntervalStory(state, relationRequest.window, story);
        }
      }
      const applied = applyProvenanceDelta(
        state,
        relationRequest,
        relationOutput,
        storyEntityIds ? { storyEntityIds } : {},
      );
      if (applied.diagnostics.length) {
        // The window's story and its usable links were kept; say what was not,
        // so a worker that keeps mistyping candidate ids is visible rather than
        // silently costing links every window.
        this.#diagnostic(
          state,
          "invalid_worker_delta",
          "warning",
          `Provenance reconciliation dropped ${applied.diagnostics.length} unusable decision(s); `
            + "their candidates remain queued for a later window.",
          relationRequest.run.throughCursor,
          [],
          { role: "relation", errors: applied.diagnostics },
        );
      }
      const completedAt = this.#clock.now();
      const invocation = semanticWorkerInvocation(relationOutput);
      state.semanticWorkerCalls.push({
        id: this.#nextSemanticWorkerAuditId(state),
        role: "relation",
        trigger: relationRequest.run.trigger,
        throughCursor: relationRequest.run.throughCursor,
        inputHash: await stableHash(relationRequest),
        workerName: this.#provenanceReconciler.name,
        workerVersion: this.#provenanceReconciler.version,
        startedAt,
        completedAt,
        verdict: "accepted",
        facetIds: relationRequest.candidates.map((candidate) => candidate.id),
        receiptKeys: [...options.changedRevisionIds],
        ...(invocation?.callId ? { childCallId: invocation.callId } : {}),
        ...(invocation?.requestHash ? { childRequestHash: invocation.requestHash } : {}),
        request: jsonValue(relationRequest),
        delta: jsonValue(relationOutput),
      });
    } catch (error) {
      throwIfAborted(signal);
      if (isAbortError(error)) throw error;
      const completedAt = this.#clock.now();
      state.provenanceRelationDebt ??= [];
      for (const candidate of relationRequest.candidates) {
        state.provenanceRelationDebt = state.provenanceRelationDebt.filter(
          (item) => item.candidateId !== candidate.id,
        );
        state.provenanceRelationDebt.push({
          candidateId: candidate.id,
          revisionIds: [candidate.leftRevisionId, candidate.rightRevisionId],
          reason: boundedDiagnostic(errorMessage(error)),
          evidenceIds: [...candidate.evidenceIds],
          lastAttemptCursor: relationRequest.run.throughCursor,
          inputHash: await stableHash(candidate),
        });
      }
      if (relationRequest.window) {
        // The board still gets a deterministic account of the window.
        const story = extractIntervalStory(relationRequest.window, undefined, new Set());
        if (story) this.#recordIntervalStory(state, relationRequest.window, story);
      }
      state.semanticWorkerCalls.push({
        id: this.#nextSemanticWorkerAuditId(state),
        role: "relation",
        trigger: relationRequest.run.trigger,
        throughCursor: relationRequest.run.throughCursor,
        inputHash: await stableHash(relationRequest),
        workerName: this.#provenanceReconciler.name,
        workerVersion: this.#provenanceReconciler.version,
        startedAt,
        completedAt,
        verdict: "error",
        facetIds: relationRequest.candidates.map((candidate) => candidate.id),
        receiptKeys: [...options.changedRevisionIds],
        request: jsonValue(relationRequest),
        ...(relationOutput === undefined ? {} : { delta: jsonValue(relationOutput) }),
        error: errorMessage(error),
      });
      this.#diagnostic(
        state,
        "semantic_worker_error",
        "warning",
        "Provenance reconciliation failed; accepted entities were retained and relation candidates remain inspectable.",
        relationRequest.run.throughCursor,
        [],
        { role: "relation", error: errorMessage(error) },
      );
    }
  }

  #recordIntervalStory(
    state: CuratorRunState,
    window: ProvenanceWindowContext,
    story: { story: WotStorySegment[]; origin: "worker" | "fallback" },
  ): void {
    state.intervalStories ??= [];
    state.intervalStories = state.intervalStories.filter(
      (item) => item.ordinal !== window.ordinal,
    );
    state.intervalStories.push({
      ordinal: window.ordinal,
      fromCursor: window.fromCursor,
      toCursor: window.toCursor,
      ...(window.open ? { open: true } : {}),
      story: story.story,
      origin: story.origin,
      createdAt: this.#clock.now(),
    });
    state.intervalStories.sort((left, right) => left.ordinal - right.ordinal);
  }

  #diagnostic(
    state: CuratorRunState,
    code: CuratorDiagnostic["code"],
    severity: CuratorDiagnostic["severity"],
    summary: string,
    cursor: number,
    observationIds: string[],
    details?: CuratorDiagnostic["details"],
  ): void {
    state.counters.diagnostic += 1;
    state.diagnostics.push({
      id: `diagnostic-${String(state.counters.diagnostic).padStart(4, "0")}`,
      code,
      severity,
      summary,
      discoveredAtCursor: cursor,
      observationIds: [...new Set(observationIds)],
      details,
    });
  }

  #nextSemanticWorkerAuditId(state: CuratorRunState): string {
    state.counters.audit += 1;
    return `semantic-worker-call-${String(state.counters.audit).padStart(4, "0")}`;
  }

  #nextUnresolvedId(state: CuratorRunState): string {
    state.counters.unresolved += 1;
    return `unresolved-${String(state.counters.unresolved).padStart(4, "0")}`;
  }

  #result(
    state: CuratorRunState,
    changed: boolean,
    triggerCalls: CuratorTrigger[],
    acceptedObservationIds: string[],
    ignoredObservationIds: string[],
    addedDiagnosticIds: string[],
  ): CuratorResult {
    return {
      changed,
      triggerCalls,
      acceptedObservationIds,
      ignoredObservationIds,
      addedDiagnosticIds,
      nextWakeAt: semanticNextWakeAt(state, this.#clock.now(), this.#intervalPolicy),
      snapshot: snapshotAt(clone(state)),
    };
  }

  async #serialized<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(runId) ?? Promise.resolve();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.catch(() => undefined).then(() => gate);
    this.#queues.set(runId, queued);
    await previous.catch(() => undefined);
    try {
      return await work();
    } finally {
      release();
      if (this.#queues.get(runId) === queued) this.#queues.delete(runId);
    }
  }
}

function semanticRevisionIds(state: CuratorRunState): Set<string> {
  return new Set([
    ...state.outcomes.flatMap((outcome) => outcome.revisions.map((revision) => revision.id)),
    ...state.rationales.flatMap((rationale) => rationale.revisions.map((revision) => revision.id)),
  ]);
}

function semanticPendingFacetCount(state: CuratorRunState): number {
  return (state.semanticPlanner?.pending.outcome.length ?? 0)
    + (state.semanticPlanner?.pending.rationale.length ?? 0);
}

function semanticPendingObservationIds(state: CuratorRunState): string[] {
  if (!state.semanticPlanner) return [];
  return [...new Set([
    ...state.semanticPlanner.pending.outcome,
    ...state.semanticPlanner.pending.rationale,
  ].map((item) => item.facet.observationId))];
}

function semanticFacetEvidenceAtomIds(
  state: CuratorRunState,
  facet: { id: string; observationId: string },
): string[] {
  if (state.evidenceAtoms.some((atom) => atom.id === facet.id)) return [facet.id];
  return state.evidenceAtoms
    .filter((atom) => atom.observationId === facet.observationId)
    .map((atom) => atom.id);
}

function boundedDiagnostic(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= 240 ? normalized : `${normalized.slice(0, 237)}...`;
}

function semanticNextWakeAt(
  state: CuratorRunState,
  now: string,
  intervalPolicy?: IntervalPolicy,
): string | undefined {
  if (!state.semanticPlanner) return undefined;
  const plannerState = clone(state.semanticPlanner);
  for (const role of ["outcome", "rationale"] as const) {
    const status = state.semanticWorkerHealth?.roles[role].status;
    // A schema-invalid batch is exhausted locally, but the role is allowed to
    // recover on later evidence. Only a transport-wide fatal condition may
    // suppress wake scheduling for pending work.
    if (status === "shared_blocked") {
      plannerState.pending[role] = [];
    }
  }
  return new SemanticBatchPlanner({
    initialState: plannerState,
    ...(intervalPolicy ? { intervalPolicy } : {}),
  }).plan(now).nextWakeAt;
}

function retryableWorkerValidationError(error: unknown): string[] | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { code?: unknown; validationErrors?: unknown };
  if (candidate.code !== "invalid_delta") return undefined;
  if (
    Array.isArray(candidate.validationErrors)
    && candidate.validationErrors.every((item) => typeof item === "string")
  ) return [...candidate.validationErrors];
  return [errorMessage(error)];
}

function canonicalWorkerValidationError(error: unknown): string[] | undefined {
  const message = errorMessage(error);
  return message.startsWith("Worker delta failed canonical validation:")
    ? [message]
    : undefined;
}

export function createStorylineCurator(
  options: StorylineCuratorOptions,
): StorylineCuratorInterface {
  return new StorylineCurator(options);
}

/**
 * The request against which the bootstrap intent proposal is validated and
 * applied. The run has no observations yet, so every evidence view is empty.
 */
function intentBootstrapRequest(state: CuratorRunState): JudgeRequest {
  return {
    protocol: "storyline-semantic-judge/v3",
    mode: "intent_bootstrap",
    runId: state.runId,
    trigger: "intent_bootstrap",
    attempt: 1,
    throughCursor: state.lastCursor,
    intents: [],
    skeleton: { revision: 0, slots: [], recentStructuralChanges: [] },
    testimony: [],
    artifact: [],
    identityCandidates: [],
    openItems: { unattributed: [], unsupported: [] },
  };
}

function requireTimestamp(value: string, label: string): void {
  if (!Number.isFinite(Date.parse(value))) {
    throw new Error(`${label} must be a valid timestamp.`);
  }
}

function objectPayload(
  observation: ObservationEnvelope,
): Record<string, unknown> | undefined {
  const payload = observation.payload;
  if (!payload || Array.isArray(payload) || typeof payload !== "object") {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const nested = record.event;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return nested as Record<string, unknown>;
  }
  return record;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function jsonValue(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error(signal.reason ? String(signal.reason) : "Curator operation aborted.");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise<T>((resolvePromise, reject) => {
    const abort = (): void => reject(abortReason(signal));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolvePromise, reject).finally(() => {
      signal.removeEventListener("abort", abort);
    });
  });
}

function sameObservationInput(
  stored: ObservationEnvelope,
  supplied: ObservationEnvelope,
): boolean {
  const normalized = clone(supplied);
  // These are the only two enrichments performed by the core itself. Replaying
  // the original adapter envelope must remain idempotent after they are stored.
  normalized.evidenceAtoms = [...(normalized.evidenceAtoms ?? [])];
  if (normalized.evidenceAtoms.length === 0) {
    normalized.evidenceAtoms = deriveObservationAtoms(normalized);
  }
  return stableStringify(stored) === stableStringify(normalized);
}

function preservePendingAsUnattributed(
  state: CuratorRunState,
  cursor: number,
  note: string,
  suppliedIds?: string[],
): void {
  const pending = new Set(state.pendingObservationIds);
  const ids = suppliedIds ?? state.evidenceAtoms.filter((atom) =>
    atom.channel === "trace" && pending.has(atom.observationId)
  ).map((atom) => atom.id);
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return;
  const alreadyOpen = new Set(state.reconciliations.filter((item) =>
    item.class === "unattributed" && item.status === "open"
  ).flatMap((item) => item.evidenceAtomIds));
  const fresh = uniqueIds.filter((id) => !alreadyOpen.has(id));
  if (fresh.length === 0) return;
  state.counters.reconciliation += 1;
  state.reconciliations.push({
    id: `reconciliation-${String(state.counters.reconciliation).padStart(4, "0")}`,
    class: "unattributed",
    evidenceAtomIds: fresh,
    note,
    discoveredAtCursor: cursor,
    status: "open",
  });
}

function skeletonMarkedTerminal(observation: ObservationEnvelope): boolean {
  const payload = objectPayload(observation);
  const operation = objectRecord(payload?.operation) ?? payload;
  return operation?.op === "mark_slot"
    && ["claimed_done", "blocked", "abandoned"].includes(String(operation.status));
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function semanticWorkerInvocation(
  value: unknown,
): { callId?: string; requestHash?: string } | undefined {
  const invocation = objectRecord(objectRecord(value)?.invocation);
  if (!invocation) return undefined;
  return {
    ...(typeof invocation.callId === "string" ? { callId: invocation.callId } : {}),
    ...(typeof invocation.requestHash === "string"
      ? { requestHash: invocation.requestHash }
      : {}),
  };
}

function pendingProvenanceCandidateCount(state: CuratorRunState): number {
  return new Set([
    ...(state.provenanceCandidateQueue ?? []).map((item) => item.id),
    ...(state.provenanceRelationDebt ?? []).map((item) => item.candidateId),
  ]).size;
}
