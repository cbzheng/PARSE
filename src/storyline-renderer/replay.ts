import type { StorylineStreamEvent } from "../storyline-live/types";
import {
  parseStorylineHostContext,
  parseStorylineStreamEvent,
  type StorylineHostContext,
  type StorylineSource,
  type StorylineSourceMessage,
} from "./source";
import {
  parseStorylineInspection,
  type RendererInspectionSnapshot,
} from "./inspection";

const MAX_RECORDED_EVENTS = 100_000;

export type StorylineReplayPhase = "idle" | "loading" | "ready" | "error";

export interface StorylineRecording {
  schemaVersion: 1;
  runId: string;
  recordedAt: string;
  completeThroughDeliveryRevision: number;
  eventCount: number;
  context: StorylineHostContext;
  inspection?: RendererInspectionSnapshot;
  events: StorylineStreamEvent[];
}

export interface StorylineReplayState {
  phase: StorylineReplayPhase;
  playing: boolean;
  rate: number;
  positionMs: number;
  durationMs: number;
  eventIndex: number;
  eventCount: number;
  error?: string;
}

export interface RecordedStorylineReplaySourceOptions {
  expectedRunId?: string;
  recordingUrl?: string;
  loadRecording?: (url: string) => Promise<unknown>;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

interface TimedEvent {
  offsetMs: number;
  event: StorylineStreamEvent;
}

/**
 * A read-only playback source over the exact events persisted by a live run.
 * Seeking resets the runtime and deterministically reapplies a prefix, so a
 * backward seek can never be rejected by the renderer's monotonic reducer.
 */
export class RecordedStorylineReplaySource implements StorylineSource {
  readonly #url: string;
  readonly #expectedRunId?: string;
  readonly #loadRecording: (url: string) => Promise<unknown>;
  readonly #now: () => number;
  readonly #setTimer: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly #clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  readonly #messageListeners = new Set<(message: StorylineSourceMessage) => void>();
  readonly #stateListeners = new Set<(state: StorylineReplayState) => void>();
  #state: StorylineReplayState = createInitialReplayState();
  #recording?: StorylineRecording;
  #events: TimedEvent[] = [];
  #nextIndex = 0;
  #timer?: ReturnType<typeof setTimeout>;
  #anchorWallMs = 0;
  #anchorPositionMs = 0;
  #loading?: Promise<void>;
  #disposed = false;

  constructor(
    eventsUrl: string,
    options: RecordedStorylineReplaySourceOptions = {},
  ) {
    this.#url = options.recordingUrl ?? recordingUrlForEvents(eventsUrl);
    this.#expectedRunId = options.expectedRunId;
    this.#loadRecording = options.loadRecording ?? loadBrowserRecording;
    this.#now = options.now ?? Date.now;
    this.#setTimer = options.setTimer ?? ((callback, delayMs) =>
      setTimeout(callback, delayMs));
    this.#clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  get state(): StorylineReplayState {
    return { ...this.#state };
  }

  subscribe(listener: (message: StorylineSourceMessage) => void): () => void {
    this.#messageListeners.add(listener);
    if (!this.#loading && !this.#recording && !this.#disposed) {
      this.#loading = this.#load();
    } else if (this.#recording) {
      this.#emitPrefix(this.#state.positionMs);
    }
    return () => {
      this.#messageListeners.delete(listener);
    };
  }

  subscribeState(listener: (state: StorylineReplayState) => void): () => void {
    this.#stateListeners.add(listener);
    listener(this.state);
    return () => {
      this.#stateListeners.delete(listener);
    };
  }

  play(): void {
    if (
      this.#disposed
      || this.#state.phase !== "ready"
      || this.#state.playing
      || this.#events.length === 0
    ) return;
    if (this.#nextIndex >= this.#events.length) this.seek(0);
    this.#anchorWallMs = this.#now();
    this.#anchorPositionMs = this.#state.positionMs;
    this.#updateState({ playing: true });
    this.#scheduleNext();
  }

  pause(): void {
    if (!this.#state.playing) return;
    this.#capturePosition();
    this.#cancelTimer();
    this.#updateState({ playing: false });
  }

  setRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0 || rate > 64) {
      throw new Error("Replay rate must be greater than zero and at most 64.");
    }
    const wasPlaying = this.#state.playing;
    if (wasPlaying) this.#capturePosition();
    this.#cancelTimer();
    this.#updateState({ rate });
    if (wasPlaying) {
      this.#anchorWallMs = this.#now();
      this.#anchorPositionMs = this.#state.positionMs;
      this.#scheduleNext();
    }
  }

  seek(positionMs: number): void {
    if (!this.#recording || this.#state.phase !== "ready") return;
    const wasPlaying = this.#state.playing;
    this.#cancelTimer();
    const bounded = Math.min(
      this.#state.durationMs,
      Math.max(0, Number.isFinite(positionMs) ? positionMs : 0),
    );
    this.#emitPrefix(bounded);
    if (wasPlaying && this.#nextIndex < this.#events.length) {
      this.#anchorWallMs = this.#now();
      this.#anchorPositionMs = bounded;
      this.#scheduleNext();
    } else if (this.#nextIndex >= this.#events.length) {
      this.#updateState({ playing: false });
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#cancelTimer();
    this.#messageListeners.clear();
    this.#stateListeners.clear();
  }

  async #load(): Promise<void> {
    this.#updateState({ phase: "loading", error: undefined });
    this.#emit({
      kind: "connection",
      connection: { state: "connecting", message: "Loading recorded storyline." },
    });
    try {
      const recording = parseStorylineRecording(
        await this.#loadRecording(this.#url),
        this.#expectedRunId,
      );
      if (this.#disposed) return;
      this.#recording = recording;
      this.#events = timeRecordedEvents(recording.events);
      const durationMs = this.#events.at(-1)?.offsetMs ?? 0;
      this.#updateState({
        phase: "ready",
        playing: false,
        positionMs: 0,
        durationMs,
        eventIndex: 0,
        eventCount: this.#events.length,
        error: undefined,
      });
      this.#emitPrefix(0);
    } catch (error) {
      if (this.#disposed) return;
      const message = errorMessage(error);
      this.#updateState({ phase: "error", playing: false, error: message });
      this.#emit({
        kind: "connection",
        connection: { state: "error", message },
      });
    }
  }

  #emitPrefix(positionMs: number): void {
    if (!this.#recording) return;
    this.#emit({ kind: "reset", runId: this.#recording.runId });
    this.#emit({
      kind: "connection",
      connection: { state: "connected", message: "Recorded storyline ready." },
    });
    this.#emit({ kind: "context", context: this.#recording.context });
    if (this.#recording.inspection) {
      this.#emit({ kind: "inspection", inspection: this.#recording.inspection });
    }
    let index = 0;
    while (
      index < this.#events.length
      && this.#events[index].offsetMs <= positionMs
    ) {
      this.#emit({ kind: "event", event: this.#events[index].event });
      index += 1;
    }
    this.#nextIndex = index;
    this.#anchorPositionMs = positionMs;
    this.#anchorWallMs = this.#now();
    this.#updateState({
      positionMs,
      eventIndex: index,
      playing: this.#state.playing && index < this.#events.length,
    });
  }

  #scheduleNext(): void {
    if (!this.#state.playing || this.#nextIndex >= this.#events.length) {
      if (this.#nextIndex >= this.#events.length) {
        this.#updateState({
          playing: false,
          positionMs: this.#state.durationMs,
          eventIndex: this.#events.length,
        });
      }
      return;
    }
    const nextOffset = this.#events[this.#nextIndex].offsetMs;
    const elapsedPosition = this.#currentPosition();
    const delayMs = Math.max(0, (nextOffset - elapsedPosition) / this.#state.rate);
    this.#timer = this.#setTimer(() => {
      this.#timer = undefined;
      if (!this.#state.playing || this.#disposed) return;
      const dueOffset = this.#events[this.#nextIndex]?.offsetMs;
      if (dueOffset === undefined) return;
      while (
        this.#nextIndex < this.#events.length
        && this.#events[this.#nextIndex].offsetMs === dueOffset
      ) {
        this.#emit({
          kind: "event",
          event: this.#events[this.#nextIndex].event,
        });
        this.#nextIndex += 1;
      }
      this.#anchorPositionMs = dueOffset;
      this.#anchorWallMs = this.#now();
      this.#updateState({
        positionMs: dueOffset,
        eventIndex: this.#nextIndex,
      });
      this.#scheduleNext();
    }, delayMs);
  }

  #capturePosition(): void {
    const positionMs = this.#currentPosition();
    this.#anchorPositionMs = positionMs;
    this.#anchorWallMs = this.#now();
    this.#updateState({ positionMs });
  }

  #currentPosition(): number {
    if (!this.#state.playing) return this.#state.positionMs;
    return Math.min(
      this.#state.durationMs,
      this.#anchorPositionMs
        + ((this.#now() - this.#anchorWallMs) * this.#state.rate),
    );
  }

  #cancelTimer(): void {
    if (this.#timer === undefined) return;
    this.#clearTimer(this.#timer);
    this.#timer = undefined;
  }

  #emit(message: StorylineSourceMessage): void {
    for (const listener of this.#messageListeners) listener(message);
  }

  #updateState(patch: Partial<StorylineReplayState>): void {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#stateListeners) listener(this.state);
  }
}

export function createInitialReplayState(rate = 1): StorylineReplayState {
  return {
    phase: "idle",
    playing: false,
    rate,
    positionMs: 0,
    durationMs: 0,
    eventIndex: 0,
    eventCount: 0,
  };
}

export function parseStorylineRecording(
  value: unknown,
  expectedRunId?: string,
): StorylineRecording {
  const recording = requireRecord(value, "Storyline recording");
  if (recording.schemaVersion !== 1) {
    throw new Error(
      `Unsupported storyline recording schema version: ${String(recording.schemaVersion)}.`,
    );
  }
  const runId = requireString(recording.runId, "Storyline recording runId");
  if (expectedRunId && runId !== expectedRunId) {
    throw new Error(`Storyline recording belongs to run ${runId}, not ${expectedRunId}.`);
  }
  const recordedAt = requireString(recording.recordedAt, "Storyline recording recordedAt");
  if (!Number.isFinite(Date.parse(recordedAt))) {
    throw new Error("Storyline recording recordedAt must be an ISO timestamp.");
  }
  const context = parseStorylineHostContext(recording.context, runId);
  const inspection = recording.inspection === undefined
    ? undefined
    : parseStorylineInspection(recording.inspection, runId);
  if (!Array.isArray(recording.events)) {
    throw new Error("Storyline recording events must be an array.");
  }
  if (recording.events.length > MAX_RECORDED_EVENTS) {
    throw new Error(`Storyline recording exceeds ${MAX_RECORDED_EVENTS} events.`);
  }
  const events: StorylineStreamEvent[] = [];
  let priorRevision = 0;
  for (const candidate of recording.events) {
    const event = parseStorylineStreamEvent(candidate, {
      expectedRunId: runId,
      afterTransportRevision: priorRevision || undefined,
    });
    if (!Number.isFinite(Date.parse(event.deliveredAt))) {
      throw new Error(
        `Storyline event ${event.deliveryRevision} deliveredAt must be an ISO timestamp.`,
      );
    }
    events.push(event);
    priorRevision = event.deliveryRevision;
  }
  const completeThroughDeliveryRevision = requireNonNegativeInteger(
    recording.completeThroughDeliveryRevision,
    "Storyline recording completeThroughDeliveryRevision",
  );
  const eventCount = requireNonNegativeInteger(
    recording.eventCount,
    "Storyline recording eventCount",
  );
  if (eventCount !== events.length) {
    throw new Error("Storyline recording eventCount does not match its events.");
  }
  if (completeThroughDeliveryRevision !== (events.at(-1)?.deliveryRevision ?? 0)) {
    throw new Error(
      "Storyline recording completeThroughDeliveryRevision does not match its events.",
    );
  }
  return {
    schemaVersion: 1,
    runId,
    recordedAt,
    completeThroughDeliveryRevision,
    eventCount,
    context,
    ...(inspection ? { inspection } : {}),
    events,
  };
}

export function recordingUrlForEvents(eventsUrl: string): string {
  const url = new URL(eventsUrl);
  url.pathname = "/recording";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function timeRecordedEvents(events: readonly StorylineStreamEvent[]): TimedEvent[] {
  const startedAt = events.length ? Date.parse(events[0].deliveredAt) : 0;
  let priorOffset = 0;
  return events.map((event) => {
    const candidate = Math.max(0, Date.parse(event.deliveredAt) - startedAt);
    const offsetMs = Math.max(priorOffset, candidate);
    priorOffset = offsetMs;
    return { offsetMs, event };
  });
}

async function loadBrowserRecording(url: string): Promise<unknown> {
  if (!("fetch" in globalThis)) throw new Error("fetch is not available.");
  const response = await fetch(url, {
    method: "GET",
    cache: "no-store",
    credentials: "omit",
  });
  if (!response.ok) {
    throw new Error(`Storyline recording request failed with HTTP ${response.status}.`);
  }
  return await response.json();
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
}

function requireNonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return value as number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
