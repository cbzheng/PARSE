import { deriveObservationAtoms } from "../storyline-curator/rules";
import {
  applySkeletonOp,
  skeletonOpFromPayload,
  validateSkeletonOp,
} from "../storyline-curator/skeleton";
import type { EvidenceAtom, ObservationEnvelope } from "../storyline-curator/types";
import {
  IntervalWindowCounter,
  isTraceWindowEvent,
  validateIntervalPolicy,
  type IntervalCounterState,
  type IntervalPolicy,
  type IntervalWindowRef,
} from "../storyline-curator/interval-window";
import {
  BASELINE_DELTA_PROTOCOL,
  BASELINE_REQUEST_MAX_BYTES,
  BASELINE_PROTOCOL,
  DEFAULT_BASELINE_WINDOW_EVENTS,
  type BaselineAuditRecord,
  type BaselineCommand,
  type BaselineProcessResult,
  type BaselineProgressProcessor,
  type BaselineProgressSnapshot,
  type BaselineRunState,
  type BaselineSummaryCard,
  type BaselineSummaryDelta,
  type BaselineSummaryRequest,
  type BaselineSummarizerOptions,
  type BaselineWindow,
} from "./types";

const MAX_EVIDENCE_EXCERPT = 512;
const MAX_TOTAL_EXCERPT = 16 * 1024;
const MAX_ITEM_TEXT = 280;
const MAX_TITLE_TEXT = 100;

/**
 * Deep baseline module. Fixed-window scheduling, Todo projection, prompt
 * budgeting, exact evidence validation, immutable cards and failure retention
 * stay behind the same command interface used by live and replay callers.
 */
export class FixedWindowBaselineSummarizer implements BaselineProgressProcessor {
  readonly #options: BaselineSummarizerOptions;
  readonly #windowEventCount: number;
  readonly #policy: IntervalPolicy;
  readonly #queues = new Map<string, Promise<void>>();

  constructor(options: BaselineSummarizerOptions) {
    this.#options = options;
    this.#windowEventCount = positiveInteger(
      options.windowEventCount ?? DEFAULT_BASELINE_WINDOW_EVENTS,
      "windowEventCount",
    );
    this.#policy = validateIntervalPolicy(
      options.windowPolicy ?? { mode: "events", size: this.#windowEventCount },
    );
  }

  async process(
    command: BaselineCommand,
    context: { signal?: AbortSignal } = {},
  ): Promise<BaselineProcessResult> {
    return this.#serialized(command.runId, async () => {
      throwIfAborted(context.signal);
      if (command.type === "start_run") return this.#start(command);
      if (command.type === "ingest_observations") {
        return this.#ingest(command, context.signal);
      }
      return this.#finish(command, context.signal);
    });
  }

  async read(runId: string): Promise<BaselineProgressSnapshot> {
    return this.#serialized(runId, async () => {
      const state = await this.#options.store.load(runId);
      if (!state) throw new Error(`Unknown baseline run: ${runId}.`);
      return snapshot(state);
    });
  }

  async #start(command: Extract<BaselineCommand, { type: "start_run" }>): Promise<BaselineProcessResult> {
    const runId = command.runId.trim();
    const userPrompt = command.userPrompt.trim();
    if (!runId || !userPrompt) throw new Error("Baseline runId and userPrompt must not be empty.");
    const existing = await this.#options.store.load(runId);
    if (existing) {
      if (existing.userPrompt !== userPrompt) throw new Error(`Baseline run ${runId} has a different prompt.`);
      return { changed: false, snapshot: snapshot(existing) };
    }
    const startedAt = command.startedAt ?? this.#now();
    const state: BaselineRunState = {
      schemaVersion: 1,
      runId,
      userPrompt,
      status: "active",
      version: 0,
      throughCursor: 0,
      startedAt,
      updatedAt: startedAt,
      windowEventCount: this.#windowEventCount,
      todos: [],
      summaries: [],
      evidenceIndex: {},
      pendingTraceEventCount: 0,
      diagnostics: [],
      pendingTrace: [],
      skeletonRevisions: [],
      skeletonObservations: [],
      summaryCounter: 0,
      diagnosticCounter: 0,
    };
    await this.#options.store.save(clone(state), null);
    return { changed: true, snapshot: snapshot(state) };
  }

  async #ingest(
    command: Extract<BaselineCommand, { type: "ingest_observations" }>,
    signal?: AbortSignal,
  ): Promise<BaselineProcessResult> {
    const stored = await this.#requireActive(command.runId);
    const state = clone(stored);
    let changed = false;
    const counter = this.#counter(state);
    const closedWindows: IntervalWindowRef[] = [];
    for (const observation of command.observations) {
      throwIfAborted(signal);
      if (observation.runId !== state.runId) throw new Error("Baseline observation runId mismatch.");
      if (!Number.isSafeInteger(observation.cursor) || observation.cursor <= state.throughCursor) {
        throw new Error(`Baseline observation cursor ${observation.cursor} is not monotonic.`);
      }
      state.throughCursor = observation.cursor;
      state.lastObservationId = observation.id;
      changed = true;
      if (observation.channel === "skeleton" && observation.kind === "skeleton_op") {
        applyTodoObservation(state, observation);
      } else if (isTraceWindowEvent(observation)) {
        state.pendingTrace.push(normalizedObservation(observation));
        closedWindows.push(...counter.ingest(observation));
      }
    }
    for (const window of closedWindows) {
      const observations = state.pendingTrace.splice(0, window.eventCount);
      state.summaries.push(await this.#summarizeWindow(state, windowFrom(observations), signal));
    }
    state.pendingTraceEventCount = state.pendingTrace.length;
    if (!changed) return { changed: false, snapshot: snapshot(stored) };
    state.updatedAt = this.#now();
    state.version += 1;
    await this.#options.store.save(clone(state), stored.version);
    return { changed: true, snapshot: snapshot(state) };
  }

  async #finish(
    command: Extract<BaselineCommand, { type: "finish_run" }>,
    signal?: AbortSignal,
  ): Promise<BaselineProcessResult> {
    const stored = await this.#options.store.load(command.runId);
    if (!stored) throw new Error(`Unknown baseline run: ${command.runId}.`);
    if (stored.status === "completed") return { changed: false, snapshot: snapshot(stored) };
    const state = clone(stored);
    const trailing = this.#counter(state).flush();
    if (trailing) {
      const observations = state.pendingTrace.splice(0, trailing.eventCount);
      state.summaries.push(await this.#summarizeWindow(state, windowFrom(observations), signal));
    }
    state.pendingTraceEventCount = 0;
    state.status = "completed";
    state.finishedAt = command.finishedAt ?? this.#now();
    state.updatedAt = state.finishedAt;
    state.version += 1;
    await this.#options.store.save(clone(state), stored.version);
    return { changed: true, snapshot: snapshot(state) };
  }

  async #summarizeWindow(
    state: BaselineRunState,
    window: BaselineWindow,
    signal?: AbortSignal,
  ): Promise<BaselineSummaryCard> {
    state.summaryCounter += 1;
    const cardId = `baseline-summary-${String(state.summaryCounter).padStart(4, "0")}`;
    const fromCursor = window.observations[0]?.cursor ?? state.throughCursor;
    const toCursor = window.observations.at(-1)?.cursor ?? fromCursor;
    const knownEvidence = new Set(window.atoms.map((atom) => atom.id));
    let lastError = "No evidence-backed summary was returned.";

    if (knownEvidence.size > 0) {
      for (const attempt of [1, 2] as const) {
        throwIfAborted(signal);
        const request = buildRequest(state, window, attempt, attempt === 2 ? [lastError] : []);
        const startedAt = this.#now();
        let delta: BaselineSummaryDelta | undefined;
        let verdict: BaselineAuditRecord["verdict"] = "error";
        let errors: string[] = [];
        try {
          delta = await this.#options.author.summarize(request, { signal });
          errors = validateDelta(delta, knownEvidence);
          const acceptedDelta = errors.length === 0
            ? delta
            : salvageDelta(delta, knownEvidence);
          if (acceptedDelta) {
            verdict = "accepted";
            retainCitedEvidence(state, window.atoms, acceptedDelta);
            await this.#audit({
              state,
              cardId,
              attempt,
              request,
              delta: acceptedDelta,
              verdict,
              errors,
              startedAt,
            });
            return {
              id: cardId,
              ordinal: state.summaryCounter,
              fromCursor,
              toCursor,
              eventCount: window.observations.length,
              title: oneLine(acceptedDelta.title).slice(0, MAX_TITLE_TEXT),
              items: acceptedDelta.items.map((item) => ({
                text: oneLine(item.text).slice(0, MAX_ITEM_TEXT),
                evidenceAtomIds: unique(item.evidenceAtomIds),
              })),
              status: "ready",
              createdAt: this.#now(),
            };
          }
          verdict = "rejected";
          lastError = errors.join(" ");
        } catch (error) {
          if (isAbortError(error)) throw error;
          lastError = errorMessage(error);
          errors = [lastError];
        }
        await this.#audit({ state, cardId, attempt, request, delta, verdict, errors, startedAt });
      }

      const fallback = fallbackDelta(window);
      retainCitedEvidence(state, window.atoms, fallback);
      return {
        id: cardId,
        ordinal: state.summaryCounter,
        fromCursor,
        toCursor,
        eventCount: window.observations.length,
        title: fallback.title,
        items: fallback.items,
        status: "ready",
        createdAt: this.#now(),
      };
    } else {
      lastError = "This window contained no evidence atoms that a summary could cite.";
    }

    state.diagnosticCounter += 1;
    state.diagnostics.push({
      id: `baseline-diagnostic-${String(state.diagnosticCounter).padStart(4, "0")}`,
      code: "summary_unavailable",
      summary: lastError,
      fromCursor,
      toCursor,
    });
    return {
      id: cardId,
      ordinal: state.summaryCounter,
      fromCursor,
      toCursor,
      eventCount: window.observations.length,
      title: "Summary unavailable",
      items: [],
      status: "unavailable",
      diagnostic: lastError,
      createdAt: this.#now(),
    };
  }

  async #audit(input: {
    state: BaselineRunState;
    cardId: string;
    attempt: 1 | 2;
    request: BaselineSummaryRequest;
    delta?: BaselineSummaryDelta;
    verdict: BaselineAuditRecord["verdict"];
    errors: string[];
    startedAt: string;
  }): Promise<void> {
    await this.#options.auditSink.append({
      runId: input.state.runId,
      cardId: input.cardId,
      attempt: input.attempt,
      request: clone(input.request),
      ...(input.delta ? { delta: clone(input.delta) } : {}),
      verdict: input.verdict,
      errors: [...input.errors],
      startedAt: input.startedAt,
      completedAt: this.#now(),
    });
  }

  /**
   * The counter is reconstructed from persisted state so window boundaries
   * stay a pure function of the observation stream. The closed count mirrors
   * the summary counter (every closed window produces exactly one card) and
   * the pending window is anchored at its first buffered trace event.
   */
  #counter(state: BaselineRunState): IntervalWindowCounter {
    const first = state.pendingTrace[0];
    const last = state.pendingTrace.at(-1);
    const counterState: IntervalCounterState = {
      policy: this.#policy,
      closedCount: state.summaryCounter,
      pendingCount: state.pendingTrace.length,
      ...(first ? { pendingFromCursor: first.cursor, pendingStartedAt: first.receivedAt } : {}),
      ...(last ? { pendingLastCursor: last.cursor } : {}),
    };
    return new IntervalWindowCounter({ state: counterState });
  }

  async #requireActive(runId: string): Promise<BaselineRunState> {
    const state = await this.#options.store.load(runId);
    if (!state) throw new Error(`Unknown baseline run: ${runId}.`);
    if (state.status !== "active") throw new Error(`Baseline run ${runId} is completed.`);
    return state;
  }

  #now(): string {
    return (this.#options.now ?? (() => new Date().toISOString()))();
  }

  #serialized<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(runId) ?? Promise.resolve();
    const current = previous.then(operation, operation);
    this.#queues.set(runId, current.then(() => undefined, () => undefined));
    return current;
  }
}

export function createBaselineProgressSummarizer(
  options: BaselineSummarizerOptions,
): BaselineProgressProcessor {
  return new FixedWindowBaselineSummarizer(options);
}

function applyTodoObservation(state: BaselineRunState, observation: ObservationEnvelope): void {
  const op = skeletonOpFromPayload(observation.payload);
  if (!op) {
    recordSkeletonDiagnostic(state, observation, "Emitter payload did not contain a valid Todo operation.");
    return;
  }
  const validationState = {
    skeletonRevisions: state.skeletonRevisions,
    observations: state.skeletonObservations,
  };
  const error = validateSkeletonOp(validationState, op, observation.receivedAt);
  if (error) {
    recordSkeletonDiagnostic(state, observation, error);
    return;
  }
  state.todos = applySkeletonOp(clone(state.todos), op, observation.cursor);
  state.skeletonRevisions.push({
    revision: state.skeletonRevisions.length + 1,
    discoveredAtCursor: observation.cursor,
    reason: skeletonReason(op),
    operation: clone(op),
    slots: clone(state.todos),
  });
  state.skeletonObservations.push(clone(observation));
}

function recordSkeletonDiagnostic(
  state: BaselineRunState,
  observation: ObservationEnvelope,
  summary: string,
): void {
  state.diagnosticCounter += 1;
  state.diagnostics.push({
    id: `baseline-diagnostic-${String(state.diagnosticCounter).padStart(4, "0")}`,
    code: "invalid_skeleton",
    summary,
    fromCursor: observation.cursor,
    toCursor: observation.cursor,
  });
}

function normalizedObservation(observation: ObservationEnvelope): ObservationEnvelope {
  const normalized = clone(observation);
  if (!normalized.evidenceAtoms?.length) {
    normalized.evidenceAtoms = deriveObservationAtoms(normalized);
  }
  if (!normalized.evidenceAtoms?.length) {
    normalized.evidenceAtoms = [{
      id: `${normalized.id}:baseline-trace`,
      observationId: normalized.id,
      cursor: normalized.cursor,
      kind: "runtime_observation",
      channel: "trace",
      authority: normalized.authority,
      summary: oneLine(normalized.summary ?? normalized.kind).slice(0, 500),
      metadata: { baselineSyntheticHandle: true },
    }];
  }
  return normalized;
}

function windowFrom(observations: ObservationEnvelope[]): BaselineWindow {
  const atoms = observations.flatMap((observation) => observation.evidenceAtoms ?? []);
  return { observations, atoms: deduplicateAtoms(atoms) };
}

function buildRequest(
  state: BaselineRunState,
  window: BaselineWindow,
  attempt: 1 | 2,
  priorValidationErrors: string[],
): BaselineSummaryRequest {
  let remainingExcerptBytes = attempt === 1 ? MAX_TOTAL_EXCERPT : 0;
  const evidence = window.atoms.map((atom) => {
    const content = atom.redacted ? undefined : atom.content?.trim();
    let excerpt: string | undefined;
    if (content && remainingExcerptBytes > 0) {
      const candidate = content.slice(0, Math.min(MAX_EVIDENCE_EXCERPT, remainingExcerptBytes));
      excerpt = minimizeLocalPathDisclosure(candidate);
      remainingExcerptBytes -= Buffer.byteLength(candidate, "utf8");
    }
    return {
      id: atom.id,
      cursor: atom.cursor,
      kind: atom.kind,
      authority: atom.authority,
      summary: minimizeLocalPathDisclosure(oneLine(atom.summary)).slice(0, 500),
      ...(atom.locator?.path ? { path: minimizeLocalPathDisclosure(atom.locator.path) } : {}),
      ...(atom.locator?.command ? { command: minimizeLocalPathDisclosure(atom.locator.command).slice(0, 500) } : {}),
      ...(excerpt ? { excerpt } : {}),
    };
  });
  const request: BaselineSummaryRequest = {
    protocol: BASELINE_PROTOCOL,
    run: {
      id: state.runId,
      attempt,
      fromCursor: window.observations[0]?.cursor ?? 0,
      toCursor: window.observations.at(-1)?.cursor ?? 0,
      eventCount: window.observations.length,
    },
    userPrompt: minimizeLocalPathDisclosure(state.userPrompt).slice(0, 8_000),
    events: window.observations.map((observation) => ({
      cursor: observation.cursor,
      kind: observation.kind,
      status: observation.status ?? "unknown",
      summary: minimizeLocalPathDisclosure(oneLine(observation.summary ?? observation.kind)).slice(0, 500),
      evidenceAtomIds: (observation.evidenceAtoms ?? []).map((atom) => atom.id),
    })),
    evidence,
    priorValidationErrors,
  };
  if (Buffer.byteLength(JSON.stringify(request), "utf8") > BASELINE_REQUEST_MAX_BYTES) {
    for (const item of request.evidence) delete item.excerpt;
  }
  if (Buffer.byteLength(JSON.stringify(request), "utf8") > BASELINE_REQUEST_MAX_BYTES) {
    request.userPrompt = request.userPrompt.slice(0, 2_000);
    request.events = request.events.map((event) => ({ ...event, summary: event.summary.slice(0, 180) }));
    request.evidence = request.evidence.map((atom) => ({ ...atom, summary: atom.summary.slice(0, 180) }));
  }
  if (Buffer.byteLength(JSON.stringify(request), "utf8") > BASELINE_REQUEST_MAX_BYTES) {
    // Last resort before failing the window: keep every event listed — the
    // summary must still cover the whole window — but cut the prose to a
    // headline and drop the evidence catalogue's own summaries.
    request.userPrompt = request.userPrompt.slice(0, 1_000);
    request.events = request.events.map((event) => ({ ...event, summary: event.summary.slice(0, 90) }));
    request.evidence = request.evidence.map((atom) => ({ ...atom, summary: atom.summary.slice(0, 90) }));
  }
  if (Buffer.byteLength(JSON.stringify(request), "utf8") > BASELINE_REQUEST_MAX_BYTES) {
    throw new Error("Baseline summary request exceeds 64 KiB after bounded compaction.");
  }
  return request;
}

function minimizeLocalPathDisclosure(value: string): string {
  return value
    .replace(/(?:\/Users|\/home)\/[^/\s"'`<>()[\]{}]+/gu, "$HOME")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`<>()[\]{}]+/gu, "$HOME");
}

function validateDelta(delta: BaselineSummaryDelta, knownEvidence: Set<string>): string[] {
  const errors: string[] = [];
  if (delta.protocol !== BASELINE_DELTA_PROTOCOL) errors.push(`protocol must be ${BASELINE_DELTA_PROTOCOL}.`);
  if (!oneLine(delta.title) || oneLine(delta.title).length > MAX_TITLE_TEXT) errors.push("title must contain 1-100 characters.");
  if (!Array.isArray(delta.items) || delta.items.length < 1 || delta.items.length > 3) {
    errors.push("items must contain 1-3 ordered summary sentences.");
    return errors;
  }
  for (const [index, item] of delta.items.entries()) {
    if (!oneLine(item.text) || oneLine(item.text).length > MAX_ITEM_TEXT) {
      errors.push(`items[${index}].text must contain 1-${MAX_ITEM_TEXT} characters.`);
    }
    if (!Array.isArray(item.evidenceAtomIds) || item.evidenceAtomIds.length === 0) {
      errors.push(`items[${index}] must cite evidence.`);
    } else if (item.evidenceAtomIds.some((id) => !knownEvidence.has(id))) {
      errors.push(`items[${index}] cites evidence outside the frozen window.`);
    }
  }
  return errors;
}

function salvageDelta(
  delta: BaselineSummaryDelta,
  knownEvidence: Set<string>,
): BaselineSummaryDelta | undefined {
  if (
    delta.protocol !== BASELINE_DELTA_PROTOCOL
    || !oneLine(delta.title)
    || oneLine(delta.title).length > MAX_TITLE_TEXT
    || !Array.isArray(delta.items)
    || delta.items.length < 1
    || delta.items.length > 3
  ) return undefined;
  const items = delta.items.filter((item) => (
    Boolean(oneLine(item.text))
    && oneLine(item.text).length <= MAX_ITEM_TEXT
    && Array.isArray(item.evidenceAtomIds)
    && item.evidenceAtomIds.length > 0
    && item.evidenceAtomIds.every((id) => knownEvidence.has(id))
  ));
  return items.length >= 1 ? { ...delta, items } : undefined;
}

function fallbackDelta(window: BaselineWindow): BaselineSummaryDelta {
  const items: BaselineSummaryDelta["items"] = [];
  const seen = new Set<string>();
  for (const observation of window.observations) {
    const text = oneLine(observation.summary ?? observation.kind).slice(0, MAX_ITEM_TEXT);
    const evidenceAtomIds = unique((observation.evidenceAtoms ?? []).map((atom) => atom.id));
    if (!text || !evidenceAtomIds.length || seen.has(text)) continue;
    seen.add(text);
    items.push({ text, evidenceAtomIds });
    if (items.length === 3) break;
  }
  if (!items.length) {
    const atom = window.atoms[0];
    items.push({ text: oneLine(atom.summary).slice(0, MAX_ITEM_TEXT), evidenceAtomIds: [atom.id] });
  }
  return {
    protocol: BASELINE_DELTA_PROTOCOL,
    title: "Activity summary",
    items,
  };
}

function retainCitedEvidence(
  state: BaselineRunState,
  atoms: EvidenceAtom[],
  delta: BaselineSummaryDelta,
): void {
  const cited = new Set(delta.items.flatMap((item) => item.evidenceAtomIds));
  for (const atom of atoms) {
    if (!cited.has(atom.id)) continue;
    state.evidenceIndex[atom.id] = {
      kind: atom.kind,
      cursor: atom.cursor,
      summary: atom.summary,
      ...(atom.locator ? {
        locator: {
          ...(atom.locator.path ? { path: atom.locator.path } : {}),
          ...(atom.locator.command ? { command: atom.locator.command } : {}),
        },
      } : {}),
      redacted: Boolean(atom.redacted),
      truncated: Boolean(atom.truncated),
    };
  }
}

function snapshot(state: BaselineRunState): BaselineProgressSnapshot {
  return clone({
    schemaVersion: state.schemaVersion,
    runId: state.runId,
    userPrompt: state.userPrompt,
    status: state.status,
    version: state.version,
    throughCursor: state.throughCursor,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    ...(state.finishedAt ? { finishedAt: state.finishedAt } : {}),
    windowEventCount: state.windowEventCount,
    todos: state.todos,
    summaries: state.summaries,
    evidenceIndex: state.evidenceIndex,
    pendingTraceEventCount: state.pendingTraceEventCount,
    diagnostics: state.diagnostics,
  });
}

function skeletonReason(op: ReturnType<typeof skeletonOpFromPayload> & {}): string {
  if ("reason" in op && typeof op.reason === "string") return oneLine(op.reason);
  if (op.op === "mark_slot" && typeof op.note === "string") return oneLine(op.note);
  return op.op;
}

function deduplicateAtoms(atoms: EvidenceAtom[]): EvidenceAtom[] {
  return [...new Map(atoms.map((atom) => [atom.id, atom])).values()].map(clone);
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive integer.`);
  return value;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error(signal.reason ? String(signal.reason) : "Baseline processing aborted.");
  error.name = "AbortError";
  throw error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
