import {
  isNowEligible,
  nowFromObservation,
} from "../storyline-curator/rules";
import { isStorylineCurationDegraded } from "../storyline-curator/curation-state";
import {
  projectRendererStorylineInput,
  type RendererActivitySummary,
  type RendererCurationPhase,
  type RendererOperationalState,
} from "../storyline-curator/renderer-input";
import type {
  CuratorResult,
  IntervalStoryRecord,
  JsonValue,
  ObservationEnvelope,
  StorylineNow,
  StorylineSnapshot,
} from "../storyline-curator/types";
import type {
  BaselineProcessResult,
  BaselineProgressSnapshot,
} from "../storyline-baseline/types";
import type {
  LiveRunState,
  LiveStorylineResult,
  LiveStorylineRunInput,
  LiveStorylineSessionOptions,
  StorylineStreamEvent,
} from "./types";

const SYSTEM_CLOCK = { now: (): string => new Date().toISOString() };
const SYSTEM_WAIT = (milliseconds: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolvePromise) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolvePromise();
    };
    const timer = setTimeout(finish, milliseconds);
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) finish();
  });
const MAX_INGEST_BATCH = 5;
const MAX_RECENT_ACTIVITY = 50;

interface LiveOverlayState {
  observedThroughCursor: number;
  pendingObservationCount: number;
  activityCount: number;
  seenActivityIds: Set<string>;
  recentActivity: RendererActivitySummary[];
  activeSlotIds: Set<string>;
  phase: RendererCurationPhase;
  phaseStartedAt: string;
  sourceState: "open" | "closed";
  lastSemanticUpdateAt?: string;
  now?: StorylineNow;
}

/**
 * Deep live module: source intake, semantic scheduling, projection, outcome,
 * and final drain are hidden behind one run operation.
 */
export class LiveStorylineSession {
  readonly #curator: LiveStorylineSessionOptions["curator"];
  readonly #baseline?: LiveStorylineSessionOptions["baseline"];
  readonly #sink: LiveStorylineSessionOptions["sink"];
  readonly #journal: LiveStorylineSessionOptions["journal"];
  readonly #clock: NonNullable<LiveStorylineSessionOptions["clock"]>;
  readonly #wait: NonNullable<LiveStorylineSessionOptions["wait"]>;
  readonly #curationMode: NonNullable<LiveStorylineSessionOptions["curationMode"]>;
  readonly #drainTimeoutMs: number;
  #streamRevision = 0;
  #publishQueue = Promise.resolve();
  #used = false;
  /** Latest per-window narratives from the curator's relation worker. */
  #intervalStories: IntervalStoryRecord[] = [];
  #lastBaselineResult?: BaselineProcessResult;
  #publishedStoryOrdinals = new Set<number>();

  constructor(options: LiveStorylineSessionOptions) {
    this.#curator = options.curator;
    this.#baseline = options.baseline;
    this.#sink = options.sink;
    this.#journal = options.journal;
    this.#clock = options.clock ?? SYSTEM_CLOCK;
    this.#wait = options.wait ?? SYSTEM_WAIT;
    this.#curationMode = options.curationMode ?? "full";
    this.#drainTimeoutMs = positiveDuration(
      options.drainTimeoutMs ?? 5 * 60 * 1000,
      "drainTimeoutMs",
    );
  }

  async run(input: LiveStorylineRunInput): Promise<LiveStorylineResult> {
    if (this.#used) throw new Error("LiveStorylineSession instances support one run.");
    this.#used = true;
    const runId = input.runId.trim();
    const userPrompt = input.userPrompt.trim();
    if (!runId) throw new Error("runId must not be empty.");
    if (!userPrompt) throw new Error("userPrompt must not be empty.");
    const startedAt = input.startedAt ?? this.#clock.now();
    const controller = new AbortController();
    const abort = (): void => controller.abort(input.signal?.reason);
    input.signal?.addEventListener("abort", abort, { once: true });

    const queue: ObservationEnvelope[] = [];
    const baselineQueue: ObservationEnvelope[] = [];
    const signal = new AsyncSignal();
    let sourceClosed = false;
    let observationCount = 0;
    let inFlightObservationCount = 0;
    const overlay = createLiveOverlay(startedAt);
    const operational = (): RendererOperationalState =>
      operationalView(overlay, queue.length + inFlightObservationCount);
    const publishSemantic = async (
      result: CuratorResult,
      cause: string,
      forcedState?: "failed",
    ): Promise<void> => {
      await this.#publishSnapshot(
        result,
        cause,
        operational(),
        overlay.now,
        forcedState,
      );
    };

    try {
      this.#streamRevision = await this.#sink.lastRevision?.() ?? 0;
      await this.#publishStatus(
        runId,
        "starting",
        operational(),
        "Starting agent capture and intent curation.",
      );
      const startPromise = this.#curator.process({
        type: "start_run",
        runId,
        userPrompt,
        startedAt,
      }, { signal: controller.signal });
      const baselineStartPromise = this.#baseline?.process({
        type: "start_run",
        runId,
        userPrompt,
        startedAt,
      }, { signal: controller.signal });
      await this.#publishStatus(runId, "running", operational());

      const sourcePump = (async (): Promise<void> => {
        try {
          for await (const observation of input.source.stream({
            runId,
            afterCursor: 0,
            signal: controller.signal,
          })) {
            validateObservation(observation, runId);
            await this.#journal.append(observation);
            observationCount += 1;
            recordLiveObservation(overlay, observation);
            queue.push(observation);
            if (this.#baseline) baselineQueue.push(structuredClone(observation));
            signal.notify();
            if (isNowEligible(observation) && overlay.now) {
              const eventOperational = operational();
              const eventNow = structuredClone(overlay.now);
              await this.#publish((deliveryRevision, deliveredAt) => ({
                schemaVersion: 1,
                type: "activity",
                runId,
                deliveryRevision,
                deliveredAt,
                cursor: observation.cursor,
                now: eventNow,
                activeSlotIds: [...eventOperational.activeSlotIds],
                queuedObservationCount: eventOperational.queuedObservationCount ?? 0,
                operational: eventOperational,
              }));
            }
          }
        } finally {
          sourceClosed = true;
          overlay.sourceState = "closed";
          signal.notify();
        }
      })();

      const semanticWorker = (async (): Promise<StorylineSnapshot> => {
        let result = await startPromise;
        updateSemanticOverlay(overlay, result.snapshot, this.#clock.now());
        setOverlayPhase(
          overlay,
          queue.length > 0 || result.snapshot.pendingObservationCount > 0
            ? "processing"
            : "caught_up",
          this.#clock.now(),
        );
        await publishSemantic(result, "start_run");
        let nextWakeAt = result.nextWakeAt;

        while (true) {
          const batch = takeObservationBatch(queue);
          if (batch.length > 0) {
            inFlightObservationCount = batch.length;
            setOverlayPhase(
              overlay,
              sourceClosed ? "draining" : "processing",
              this.#clock.now(),
            );
            await this.#publishStatus(
              runId,
              sourceClosed ? "draining" : "running",
              operational(),
              `Curator processing ${batch.length} observation${batch.length === 1 ? "" : "s"}.`,
            );
            try {
              result = await this.#curator.process({
                type: "ingest_observations",
                runId,
                observations: batch,
              }, { signal: controller.signal });
            } finally {
              inFlightObservationCount = 0;
            }
            nextWakeAt = result.nextWakeAt;
            updateSemanticOverlay(overlay, result.snapshot, this.#clock.now());
            setOverlayPhase(
              overlay,
              sourceClosed
                ? "draining"
                : queue.length > 0 || result.snapshot.pendingObservationCount > 0
                  ? "processing"
                  : "caught_up",
              this.#clock.now(),
            );
            if (result.changed) {
              await publishSemantic(result, resultCause(result));
            }
            continue;
          }

          if (sourceClosed) return result.snapshot;
          const delay = wakeDelay(nextWakeAt, this.#clock.now());
          if (delay === 0) {
            setOverlayPhase(
              overlay,
              sourceClosed ? "draining" : "processing",
              this.#clock.now(),
            );
            await this.#publishStatus(
              runId,
              sourceClosed ? "draining" : "running",
              operational(),
              "Curator processing aged evidence.",
            );
            result = await this.#curator.process({
              type: "ingest_observations",
              runId,
              observations: [],
            }, { signal: controller.signal });
            nextWakeAt = result.nextWakeAt;
            updateSemanticOverlay(overlay, result.snapshot, this.#clock.now());
            setOverlayPhase(
              overlay,
              sourceClosed
                ? "draining"
                : result.snapshot.pendingObservationCount > 0
                  ? "processing"
                  : "caught_up",
              this.#clock.now(),
            );
            if (result.changed) {
              await publishSemantic(result, resultCause(result));
            }
            continue;
          }
          if (delay === undefined) {
            await signal.wait();
          } else {
            const sleep = new AbortController();
            try {
              await Promise.race([
                signal.wait(),
                this.#wait(delay, sleep.signal),
              ]);
            } finally {
              sleep.abort();
            }
          }
        }
      })();

      const baselineWorker = this.#baseline && baselineStartPromise
        ? (async (): Promise<BaselineProgressSnapshot> => {
            let result = await baselineStartPromise;
            await this.#publishBaselineSnapshot(result, "start_run");
            while (true) {
              const batch = takeObservationBatch(baselineQueue);
              if (batch.length > 0) {
                result = await this.#baseline!.process({
                  type: "ingest_observations",
                  runId,
                  observations: batch,
                }, { signal: controller.signal });
                if (result.changed) {
                  await this.#publishBaselineSnapshot(result, "observation_window");
                }
                continue;
              }
              if (sourceClosed) return result.snapshot;
              await signal.wait();
            }
          })()
        : undefined;

      await rejectFast(
        sourcePump,
        [semanticWorker, ...(baselineWorker ? [baselineWorker] : [])],
        controller,
      );
      const completion = input.completion
        ? await input.completion
        : { state: "completed" as const };
      overlay.sourceState = "closed";
      setOverlayPhase(overlay, "draining", this.#clock.now());
      await this.#publishStatus(
        runId,
        "draining",
        operational(),
        completion.summary ?? "Codex ended; draining semantic work.",
      );
      const drained = await drainWithDeadline((async () => {
        await semanticWorker;
        const storyline = await this.#curator.process({
          type: "finish_run",
          runId,
          finishedAt: this.#clock.now(),
        }, { signal: controller.signal });
        const baseline = baselineWorker && this.#baseline
          ? await baselineWorker.then(() => this.#baseline!.process({
              type: "finish_run",
              runId,
              finishedAt: this.#clock.now(),
            }, { signal: controller.signal }))
          : undefined;
        updateSemanticOverlay(overlay, storyline.snapshot, this.#clock.now());
        setOverlayPhase(overlay, "caught_up", this.#clock.now());
        return { storyline, baseline };
      })(), this.#drainTimeoutMs, controller);
      const finish = drained.storyline;
      await publishSemantic(
        finish,
        "finish_run",
        completion.state === "failed" ? "failed" : undefined,
      );
      if (drained.baseline) {
        await this.#publishBaselineSnapshot(drained.baseline, "finish_run");
      }
      if (completion.state === "failed") {
        await this.#publishStatus(runId, "failed", operational(), completion.summary);
        await this.#publishQueue;
        await this.#journal.close?.();
        await this.#sink.close?.();
        return {
          runId,
          state: "failed",
          failureSummary: completion.summary,
          observationCount,
          streamEventCount: this.#streamRevision,
          finalSnapshot: finish.snapshot,
          ...(drained.baseline
            ? { finalBaselineSnapshot: this.#graftedBaselineSnapshot(drained.baseline.snapshot) }
            : {}),
        };
      }
      const degraded = isStorylineCurationDegraded(finish.snapshot);
      const state: "completed" | "degraded" = degraded ? "degraded" : "completed";
      await this.#publishStatus(
        runId,
        state,
        operational(),
        degraded ? "The run completed with unresolved semantic evidence." : undefined,
      );
      await this.#publishQueue;
      await this.#journal.close?.();
      await this.#sink.close?.();
      return {
        runId,
        state,
        observationCount,
        streamEventCount: this.#streamRevision,
        finalSnapshot: finish.snapshot,
        ...(drained.baseline
          ? { finalBaselineSnapshot: this.#graftedBaselineSnapshot(drained.baseline.snapshot) }
          : {}),
      };
    } catch (error) {
      controller.abort(error);
      overlay.sourceState = "closed";
      await this.#publishStatus(
        runId,
        "failed",
        operational(),
        errorMessage(error),
      ).catch(() => undefined);
      await this.#publishQueue.catch(() => undefined);
      await this.#journal.close?.().catch(() => undefined);
      await this.#sink.close?.().catch(() => undefined);
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", abort);
    }
  }

  async #publishSnapshot(
    result: CuratorResult,
    cause: string,
    operational: RendererOperationalState,
    now?: StorylineNow,
    forcedState?: "failed",
  ): Promise<void> {
    if (result.snapshot.intervalStories) {
      this.#intervalStories = structuredClone(result.snapshot.intervalStories);
    }
    await this.#publishSnapshotState(
      result.snapshot,
      cause,
      operational,
      now,
      forcedState,
    );
    await this.#republishBaselineIfStoryArrived();
  }

  async #publishBaselineSnapshot(
    result: BaselineProcessResult,
    cause: string,
  ): Promise<void> {
    this.#lastBaselineResult = result;
    await this.#publish((deliveryRevision, deliveredAt) => ({
      schemaVersion: 1,
      type: "baseline_snapshot",
      runId: result.snapshot.runId,
      deliveryRevision,
      deliveredAt,
      cause,
      baseline: this.#graftedBaselineSnapshot(result.snapshot),
    }));
  }

  /**
   * The two arms run on independent schedules; whichever side publishes last
   * carries the other's contribution. A baseline publish grafts every story
   * already narrated; a curator publish that delivered a new story re-issues
   * the latest baseline snapshot so the board's period gains its narrative.
   */
  async #republishBaselineIfStoryArrived(): Promise<void> {
    const last = this.#lastBaselineResult;
    if (!last) return;
    const pending = this.#intervalStories.some((story) =>
      !this.#publishedStoryOrdinals.has(story.ordinal)
      && last.snapshot.summaries.some((card) => card.ordinal === story.ordinal)
    );
    if (pending) await this.#publishBaselineSnapshot(last, "wot_story");
  }

  #graftedBaselineSnapshot(snapshot: BaselineProgressSnapshot): BaselineProgressSnapshot {
    const grafted = structuredClone(snapshot);
    for (const story of this.#intervalStories) {
      const card = grafted.summaries.find((item) => item.ordinal === story.ordinal);
      if (!card) continue;
      if (card.fromCursor !== story.fromCursor || card.toCursor !== story.toCursor) {
        // Boundary parity between the two arms is broken; never mislabel a
        // window with another window's narrative.
        console.warn(
          `[storyline] Interval story ${story.ordinal} (${story.fromCursor}-${story.toCursor}) `
          + `does not match baseline window ${card.fromCursor}-${card.toCursor}; skipped.`,
        );
        continue;
      }
      card.wotStory = structuredClone(story.story);
      this.#publishedStoryOrdinals.add(story.ordinal);
    }
    return grafted;
  }

  async #publishSnapshotState(
    snapshot: StorylineSnapshot,
    cause: string,
    operational: RendererOperationalState,
    now?: StorylineNow,
    forcedState?: "failed",
  ): Promise<void> {
    await this.#publish((deliveryRevision, deliveredAt) => {
      const state = forcedState ?? (isStorylineCurationDegraded(snapshot)
        ? "degraded"
        : snapshot.pendingObservationCount > 0
          ? "pending"
          : "ready");
      return {
        schemaVersion: 1,
        type: "snapshot",
        runId: snapshot.runId,
        deliveryRevision,
        deliveredAt,
        cause,
        storyline: projectRendererStorylineInput(snapshot, {
          curationMode: this.#curationMode,
          curationState: state,
          acceptance: "unrun",
          deliveryRevision,
          now: now ? structuredClone(now) : undefined,
          operational: structuredClone(operational),
        }),
      };
    });
  }

  async #publishStatus(
    runId: string,
    state: LiveRunState,
    operational: RendererOperationalState,
    summary?: string,
  ): Promise<void> {
    await this.#publish((deliveryRevision, deliveredAt) => ({
      schemaVersion: 1,
      type: "status",
      runId,
      deliveryRevision,
      deliveredAt,
      state,
      summary,
      operational: structuredClone(operational),
    }));
  }

  async #publish(
    factory: (deliveryRevision: number, deliveredAt: string) => StorylineStreamEvent,
  ): Promise<void> {
    const work = this.#publishQueue.then(async () => {
      this.#streamRevision += 1;
      await this.#sink.append(factory(this.#streamRevision, this.#clock.now()));
    });
    this.#publishQueue = work.catch(() => undefined);
    return work;
  }
}

function validateObservation(observation: ObservationEnvelope, runId: string): void {
  if (observation.runId !== runId) {
    throw new Error(`Observation ${observation.id} belongs to ${observation.runId}, not ${runId}.`);
  }
  if (!observation.id || !Number.isSafeInteger(observation.cursor) || observation.cursor < 1) {
    throw new Error("Observation must have a stable ID and positive cursor.");
  }
}

function createLiveOverlay(startedAt: string): LiveOverlayState {
  return {
    observedThroughCursor: 0,
    pendingObservationCount: 0,
    activityCount: 0,
    seenActivityIds: new Set(),
    recentActivity: [],
    activeSlotIds: new Set(),
    phase: "initializing",
    phaseStartedAt: startedAt,
    sourceState: "open",
  };
}

function operationalView(
  overlay: LiveOverlayState,
  queuedObservationCount: number,
): RendererOperationalState {
  return {
    pendingObservationCount: overlay.pendingObservationCount,
    lastEventAt: overlay.now?.observedAt ?? overlay.recentActivity.at(-1)?.observedAt,
    activeSlotIds: [...overlay.activeSlotIds].sort(),
    observedThroughCursor: overlay.observedThroughCursor,
    queuedObservationCount,
    activityCount: overlay.activityCount,
    phase: overlay.phase,
    phaseStartedAt: overlay.phaseStartedAt,
    sourceState: overlay.sourceState,
    lastSemanticUpdateAt: overlay.lastSemanticUpdateAt,
    recentActivity: structuredClone(overlay.recentActivity),
  };
}

function recordLiveObservation(
  overlay: LiveOverlayState,
  observation: ObservationEnvelope,
): void {
  overlay.observedThroughCursor = Math.max(
    overlay.observedThroughCursor,
    observation.cursor,
  );
  updateLiveSkeletonActivity(overlay.activeSlotIds, observation);
  const activity = rendererActivity(observation);
  if (activity) {
    const existing = overlay.recentActivity.findIndex(
      (candidate) => candidate.id === activity.id,
    );
    if (existing >= 0) {
      overlay.recentActivity[existing] = activity;
    } else {
      if (!overlay.seenActivityIds.has(activity.id)) {
        overlay.seenActivityIds.add(activity.id);
        overlay.activityCount += 1;
      }
      overlay.recentActivity.push(activity);
      if (overlay.recentActivity.length > MAX_RECENT_ACTIVITY) {
        overlay.recentActivity.splice(
          0,
          overlay.recentActivity.length - MAX_RECENT_ACTIVITY,
        );
      }
    }
  }
  if (isNowEligible(observation)) {
    const now = nowFromObservation(observation);
    overlay.now = {
      ...now,
      summary: activity?.summary ?? now.summary,
    };
  }
}

function updateLiveSkeletonActivity(
  activeSlotIds: Set<string>,
  observation: ObservationEnvelope,
): void {
  if (observation.kind !== "skeleton_op") return;
  const payload = recordValue(observation.payload);
  const event = recordValue(payload?.event) ?? payload;
  const operation = recordValue(event?.operation) ?? event;
  if (operation?.op !== "mark_slot") return;
  const slotId = stringValue(operation.slot_id);
  const status = stringValue(operation.status);
  if (!slotId) return;
  if (status === "in_progress") activeSlotIds.add(slotId);
  else activeSlotIds.delete(slotId);
}

function rendererActivity(
  observation: ObservationEnvelope,
): RendererActivitySummary | undefined {
  if (observation.routine) return undefined;
  const payload = recordValue(observation.payload);
  const itemId = stringValue(payload?.itemId);
  return {
    id: itemId
      ? `native:${observation.agentId ?? "main"}:${itemId}`
      : observation.id,
    cursor: observation.cursor,
    observedAt: observation.receivedAt,
    kind: observation.kind,
    status: observation.status,
    summary: rendererActivitySummary(observation),
    agentId: observation.agentId,
  };
}

function rendererActivitySummary(observation: ObservationEnvelope): string {
  switch (observation.kind) {
    case "skeleton_op":
    case "agent_message":
    case "user_message":
    case "error":
      return boundedOneLine(
        observation.summary ?? defaultActivitySummary(observation.kind),
        180,
      );
    case "command":
      return observation.status === "started"
        ? "Running a workspace command"
        : observation.status === "failed"
          ? "Workspace command failed"
          : "Workspace command completed";
    case "file_change": {
      const paths = uniquePaths(observation);
      if (paths.length === 1) return `Updated ${paths[0]}`;
      if (paths.length > 1) return `Updated ${paths.length} workspace files`;
      return "Updated workspace files";
    }
    case "test_result":
      return observation.status === "failed"
        ? "Tests failed"
        : observation.status === "started"
          ? "Running tests"
          : "Tests passed";
    case "build_result":
      return observation.status === "failed"
        ? "Build failed"
        : observation.status === "started"
          ? "Running a build"
          : "Build completed";
    case "plan_update":
      return "Updated the work plan";
    case "tool_call":
      return "Used an external tool";
    case "run_state":
      return "Agent run state changed";
    default:
      return boundedOneLine(
        observation.summary ?? defaultActivitySummary(observation.kind),
        180,
      );
  }
}

function defaultActivitySummary(kind: ObservationEnvelope["kind"]): string {
  return `Observed ${kind.replaceAll("_", " ")}`;
}

function uniquePaths(observation: ObservationEnvelope): string[] {
  return [...new Set((observation.evidenceAtoms ?? []).flatMap((atom) => {
    const candidate = atom.locator?.path?.trim();
    if (!candidate || candidate.startsWith("/") || candidate.includes("..")) return [];
    const parts = candidate.split("/").filter(Boolean);
    return [parts.slice(-2).join("/")];
  }))].slice(0, 3);
}

function boundedOneLine(value: string, maxCodePoints: number): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  const points = [...normalized];
  return points.length <= maxCodePoints
    ? normalized
    : `${points.slice(0, maxCodePoints - 1).join("").trimEnd()}…`;
}

function recordValue(value: JsonValue | undefined): Record<string, JsonValue> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, JsonValue>
    : undefined;
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function updateSemanticOverlay(
  overlay: LiveOverlayState,
  snapshot: StorylineSnapshot,
  updatedAt: string,
): void {
  overlay.pendingObservationCount = snapshot.pendingObservationCount;
  overlay.activeSlotIds = new Set(
    snapshot.skeletonRevisions.at(-1)?.slots
      .filter((slot) => slot.status === "in_progress")
      .map((slot) => slot.slotId) ?? [],
  );
  overlay.lastSemanticUpdateAt = updatedAt;
}

function setOverlayPhase(
  overlay: LiveOverlayState,
  phase: RendererCurationPhase,
  at: string,
): void {
  if (overlay.phase === phase) return;
  overlay.phase = phase;
  overlay.phaseStartedAt = at;
}

function takeObservationBatch(queue: ObservationEnvelope[]): ObservationEnvelope[] {
  const batch: ObservationEnvelope[] = [];
  while (queue.length > 0 && batch.length < MAX_INGEST_BATCH) {
    const observation = queue.shift();
    if (!observation) break;
    batch.push(observation);
    if (isBatchBoundary(observation)) break;
  }
  return batch;
}

function isBatchBoundary(observation: ObservationEnvelope): boolean {
  return observation.kind === "skeleton_op" ||
    observation.kind === "user_message" ||
    observation.kind === "test_result" ||
    observation.kind === "build_result";
}

function wakeDelay(nextWakeAt: string | undefined, now: string): number | undefined {
  if (!nextWakeAt) return undefined;
  const due = Date.parse(nextWakeAt);
  const current = Date.parse(now);
  if (!Number.isFinite(due) || !Number.isFinite(current)) return undefined;
  return Math.max(0, due - current);
}

function resultCause(result: CuratorResult): string {
  return result.triggerCalls.length > 0
    ? result.triggerCalls.join(",")
    : result.acceptedObservationIds.length > 0
      ? "observation"
      : "poll";
}

async function rejectFast<T>(
  sourcePump: Promise<T>,
  workers: Promise<unknown>[],
  controller: AbortController,
): Promise<T> {
  const workerFailures = workers.map((worker) => worker.then(
    () => new Promise<never>(() => undefined),
    (error: unknown) => Promise.reject(error),
  ));
  try {
    return await Promise.race([sourcePump, ...workerFailures]);
  } catch (error) {
    controller.abort(error);
    await Promise.allSettled([sourcePump, ...workers]);
    throw error;
  }
}

async function drainWithDeadline<T>(
  work: Promise<T>,
  timeoutMs: number,
  controller: AbortController,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Semantic drain exceeded ${timeoutMs}ms.`);
      error.name = "StorylineDrainTimeoutError";
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function positiveDuration(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

class AsyncSignal {
  #promise: Promise<void>;
  #resolve: () => void = () => undefined;

  constructor() {
    this.#promise = new Promise((resolvePromise) => {
      this.#resolve = resolvePromise;
    });
  }

  wait(): Promise<void> {
    return this.#promise;
  }

  notify(): void {
    const resolve = this.#resolve;
    this.#promise = new Promise((resolvePromise) => {
      this.#resolve = resolvePromise;
    });
    resolve();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
