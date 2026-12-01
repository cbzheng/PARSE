import { isNowEligible, nowFromObservation } from "../storyline-curator/rules";
import type { ObservationEnvelope, StorylineNow } from "../storyline-curator/types";
import type { BaselineProcessResult } from "../storyline-baseline/types";
import type {
  LiveBaselineResult,
  LiveBaselineSessionOptions,
  LiveRunState,
  LiveStorylineRunInput,
  StorylineStreamEvent,
} from "./types";

const SYSTEM_CLOCK = { now: (): string => new Date().toISOString() };

/** Baseline-only live adapter: one capture, one summarizer, no semantic Curator. */
export class LiveBaselineSession {
  readonly #baseline: LiveBaselineSessionOptions["baseline"];
  readonly #sink: LiveBaselineSessionOptions["sink"];
  readonly #journal: LiveBaselineSessionOptions["journal"];
  readonly #clock: NonNullable<LiveBaselineSessionOptions["clock"]>;
  readonly #drainTimeoutMs: number;
  #streamRevision = 0;
  #publishQueue = Promise.resolve();
  #used = false;

  constructor(options: LiveBaselineSessionOptions) {
    this.#baseline = options.baseline;
    this.#sink = options.sink;
    this.#journal = options.journal;
    this.#clock = options.clock ?? SYSTEM_CLOCK;
    this.#drainTimeoutMs = positiveInteger(options.drainTimeoutMs ?? 300_000, "drainTimeoutMs");
  }

  async run(input: LiveStorylineRunInput): Promise<LiveBaselineResult> {
    if (this.#used) throw new Error("LiveBaselineSession instances support one run.");
    this.#used = true;
    const runId = input.runId.trim();
    const userPrompt = input.userPrompt.trim();
    if (!runId || !userPrompt) throw new Error("runId and userPrompt must not be empty.");
    const startedAt = input.startedAt ?? this.#clock.now();
    const controller = new AbortController();
    const abort = (): void => controller.abort(input.signal?.reason);
    input.signal?.addEventListener("abort", abort, { once: true });
    let observationCount = 0;
    let now: StorylineNow | undefined;
    try {
      this.#streamRevision = await this.#sink.lastRevision?.() ?? 0;
      await this.#publishStatus(runId, "starting", "Starting baseline progress capture.");
      let result = await this.#baseline.process({
        type: "start_run",
        runId,
        userPrompt,
        startedAt,
      }, { signal: controller.signal });
      await this.#publishBaseline(result, "start_run");
      await this.#publishStatus(runId, "running");

      for await (const observation of input.source.stream({
        runId,
        afterCursor: 0,
        signal: controller.signal,
      })) {
        validateObservation(observation, runId);
        await this.#journal.append(observation);
        observationCount += 1;
        const candidate = nowFromObservation(observation);
        if (candidate && (!now || candidate.cursor > now.cursor)) now = candidate;
        if (isNowEligible(observation) && now) await this.#publishActivity(runId, now);
        result = await this.#baseline.process({
          type: "ingest_observations",
          runId,
          observations: [observation],
        }, { signal: controller.signal });
        if (result.changed) await this.#publishBaseline(result, "observation_window");
      }

      const completion = input.completion
        ? await input.completion
        : { state: "completed" as const };
      await this.#publishStatus(runId, "draining", completion.summary ?? "Draining baseline summaries.");
      result = await withDeadline(this.#baseline.process({
        type: "finish_run",
        runId,
        finishedAt: this.#clock.now(),
      }, { signal: controller.signal }), this.#drainTimeoutMs, controller);
      await this.#publishBaseline(result, "finish_run");
      const state = completion.state === "failed" ? "failed" : "completed";
      await this.#publishStatus(runId, state, completion.summary);
      await this.#publishQueue;
      await this.#journal.close?.();
      await this.#sink.close?.();
      return {
        runId,
        state,
        ...(completion.summary ? { failureSummary: completion.summary } : {}),
        observationCount,
        streamEventCount: this.#streamRevision,
        finalBaselineSnapshot: result.snapshot,
      };
    } catch (error) {
      controller.abort(error);
      await this.#publishStatus(runId, "failed", errorMessage(error)).catch(() => undefined);
      await this.#publishQueue.catch(() => undefined);
      await this.#journal.close?.().catch(() => undefined);
      await this.#sink.close?.().catch(() => undefined);
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", abort);
    }
  }

  async #publishBaseline(result: BaselineProcessResult, cause: string): Promise<void> {
    await this.#publish((deliveryRevision, deliveredAt) => ({
      schemaVersion: 1,
      type: "baseline_snapshot",
      runId: result.snapshot.runId,
      deliveryRevision,
      deliveredAt,
      cause,
      baseline: structuredClone(result.snapshot),
    }));
  }

  async #publishActivity(runId: string, now: StorylineNow): Promise<void> {
    await this.#publish((deliveryRevision, deliveredAt) => ({
      schemaVersion: 1,
      type: "activity",
      runId,
      deliveryRevision,
      deliveredAt,
      cursor: now.cursor,
      now: structuredClone(now),
      activeSlotIds: [],
      queuedObservationCount: 0,
    }));
  }

  async #publishStatus(runId: string, state: LiveRunState, summary?: string): Promise<void> {
    await this.#publish((deliveryRevision, deliveredAt) => ({
      schemaVersion: 1,
      type: "status",
      runId,
      deliveryRevision,
      deliveredAt,
      state,
      ...(summary ? { summary } : {}),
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
  if (observation.runId !== runId || !Number.isSafeInteger(observation.cursor) || observation.cursor < 1) {
    throw new Error("Invalid baseline observation envelope.");
  }
}

async function withDeadline<T>(work: Promise<T>, timeoutMs: number, controller: AbortController): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Baseline drain exceeded ${timeoutMs}ms.`);
      error.name = "BaselineDrainTimeoutError";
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

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive integer.`);
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
