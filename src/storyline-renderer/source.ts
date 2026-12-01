import type {
  LiveRunState,
  StorylineStreamEvent,
} from "../storyline-live/types";
import type { RendererStorylineInput } from "../storyline-curator/renderer-input";
import {
  parseStorylineInspection,
  type RendererInspectionSnapshot,
} from "./inspection";

export type StorylineConnectionPhase =
  | "idle"
  | "connecting"
  | "connected"
  | "disconnected"
  | "error";

export interface StorylineConnection {
  state: StorylineConnectionPhase;
  message?: string;
}

export interface StorylineHostContext {
  schemaVersion: 1;
  runId: string;
  userPrompt: string;
}

export type StorylineSourceMessage =
  | { kind: "event"; event: StorylineStreamEvent }
  | { kind: "connection"; connection: StorylineConnection }
  | { kind: "context"; context: StorylineHostContext }
  | { kind: "inspection"; inspection: RendererInspectionSnapshot }
  | { kind: "reset"; runId?: string };

/** The single source seam used by both static review builds and live runs. */
export interface StorylineSource {
  subscribe(listener: (message: StorylineSourceMessage) => void): () => void;
}

export interface StorylineStreamValidationOptions {
  expectedRunId?: string;
  afterTransportRevision?: number;
}

/**
 * Validate untrusted JSON at the renderer edge. The semantic snapshot remains
 * curator-owned; this guard checks the transport invariants needed to apply it
 * safely without attempting to reinterpret its contents.
 */
export function parseStorylineStreamEvent(
  value: unknown,
  options: StorylineStreamValidationOptions = {},
): StorylineStreamEvent {
  const event = requireRecord(value, "Storyline event");
  if (event.schemaVersion !== 1) {
    throw new Error(`Unsupported storyline schema version: ${String(event.schemaVersion)}.`);
  }
  const runId = requireNonEmptyString(event.runId, "runId");
  if (options.expectedRunId && runId !== options.expectedRunId) {
    throw new Error(`Storyline event belongs to run ${runId}, not ${options.expectedRunId}.`);
  }
  const deliveryRevision = requirePositiveInteger(
    event.deliveryRevision,
    "deliveryRevision",
  );
  if (
    options.afterTransportRevision !== undefined
    && deliveryRevision <= options.afterTransportRevision
  ) {
    throw new Error(
      `Stream revision ${deliveryRevision} is not newer than ${options.afterTransportRevision}.`,
    );
  }
  requireNonEmptyString(event.deliveredAt, "deliveredAt");

  switch (event.type) {
    case "activity":
      validateActivityEvent(event);
      break;
    case "snapshot":
      validateSnapshotEvent(event, runId, deliveryRevision);
      break;
    case "baseline_snapshot":
      validateBaselineSnapshotEvent(event, runId);
      break;
    case "status":
      validateStatusEvent(event);
      break;
    default:
      throw new Error(`Unsupported storyline event type: ${String(event.type)}.`);
  }
  return value as StorylineStreamEvent;
}

function validateBaselineSnapshotEvent(
  event: Record<string, unknown>,
  runId: string,
): void {
  const baseline = requireRecord(event.baseline, "baseline");
  if (baseline.schemaVersion !== 1 || baseline.runId !== runId) {
    throw new Error("Baseline snapshot does not match its stream run.");
  }
  if (!Number.isSafeInteger(baseline.throughCursor) || (baseline.throughCursor as number) < 0) {
    throw new Error("Baseline snapshot throughCursor must be a non-negative integer.");
  }
  if (
    !Array.isArray(baseline.todos)
    || !baseline.todos.every(isBaselineTodo)
    || !Array.isArray(baseline.summaries)
    || !baseline.summaries.every(isBaselineSummary)
  ) {
    throw new Error("Baseline snapshot must include Todo and summary arrays.");
  }
  if (
    !Number.isSafeInteger(baseline.windowEventCount)
    || (baseline.windowEventCount as number) < 1
    || !Number.isSafeInteger(baseline.pendingTraceEventCount)
    || (baseline.pendingTraceEventCount as number) < 0
    || !baseline.evidenceIndex
    || typeof baseline.evidenceIndex !== "object"
    || Array.isArray(baseline.evidenceIndex)
  ) throw new Error("Baseline snapshot has invalid window or evidence metadata.");
}

function isBaselineTodo(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const todo = value as Record<string, unknown>;
  return typeof todo.slotId === "string" && todo.slotId.length > 0
    && typeof todo.label === "string" && todo.label.length > 0
    && typeof todo.purpose === "string" && todo.purpose.length > 0
    && typeof todo.status === "string" && todo.status.length > 0;
}

function isBaselineSummary(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const card = value as Record<string, unknown>;
  if (
    typeof card.id !== "string" || card.id.length === 0
    || !Number.isSafeInteger(card.ordinal) || (card.ordinal as number) < 1
    || !Number.isSafeInteger(card.fromCursor) || (card.fromCursor as number) < 0
    || !Number.isSafeInteger(card.toCursor) || (card.toCursor as number) < 0
    || !Number.isSafeInteger(card.eventCount) || (card.eventCount as number) < 1
    || typeof card.title !== "string"
    || (card.status !== "ready" && card.status !== "unavailable")
    || !Array.isArray(card.items)
  ) return false;
  return card.items.every((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const item = value as Record<string, unknown>;
    return typeof item.text === "string"
      && Array.isArray(item.evidenceAtomIds)
      && item.evidenceAtomIds.every((id) => typeof id === "string" && id.length > 0);
  });
}

export interface FixtureStorylineSourceOptions {
  deliveredAt?: string;
  cause?: string;
  userPrompt?: string;
}

/** Adapts a bare, completed semantic fixture to the same stream as live data. */
export class FixtureStorylineSource implements StorylineSource {
  readonly #storyline: RendererStorylineInput;
  readonly #options: FixtureStorylineSourceOptions;

  constructor(
    storyline: RendererStorylineInput,
    options: FixtureStorylineSourceOptions = {},
  ) {
    this.#storyline = storyline;
    this.#options = options;
  }

  subscribe(listener: (message: StorylineSourceMessage) => void): () => void {
    let active = true;
    const emit = (message: StorylineSourceMessage) => {
      if (active) listener(message);
    };
    const deliveredAt = this.#options.deliveredAt
      ?? this.#storyline.run.finishedAt
      ?? this.#storyline.run.updatedAt;
    const snapshot = parseStorylineStreamEvent({
      schemaVersion: 1,
      type: "snapshot",
      runId: this.#storyline.run.id,
      deliveryRevision: this.#storyline.run.deliveryRevision,
      deliveredAt,
      cause: this.#options.cause ?? "fixture",
      storyline: this.#storyline,
    });
    const completed = parseStorylineStreamEvent({
      schemaVersion: 1,
      type: "status",
      runId: this.#storyline.run.id,
      deliveryRevision: this.#storyline.run.deliveryRevision + 1,
      deliveredAt,
      state: "completed",
      summary: "Fixture loaded.",
    });

    emit({ kind: "connection", connection: { state: "connected" } });
    emit({
      kind: "context",
      context: {
        schemaVersion: 1,
        runId: this.#storyline.run.id,
        userPrompt: this.#options.userPrompt ?? "Fixture storyline",
      },
    });
    emit({ kind: "event", event: snapshot });
    emit({ kind: "event", event: completed });

    return () => {
      active = false;
    };
  }
}

interface EventSourceMessageLike {
  data: string;
  lastEventId?: string;
}

interface EventSourceLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: EventSourceMessageLike) => void) | null;
  onerror: ((event: unknown) => void) | null;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export interface EventSourceStorylineSourceOptions {
  expectedRunId?: string;
  eventSourceFactory?: EventSourceFactory;
  contextUrl?: string;
  loadContext?: (url: string) => Promise<unknown>;
  inspectionUrl?: string;
  loadInspection?: (url: string) => Promise<unknown>;
}

/** Browser SSE adapter. Invalid records become source errors, never events. */
export class EventSourceStorylineSource implements StorylineSource {
  readonly #url: string;
  readonly #expectedRunId?: string;
  readonly #factory?: EventSourceFactory;
  readonly #contextUrl: string;
  readonly #loadContext?: (url: string) => Promise<unknown>;
  readonly #inspectionUrl: string;
  readonly #loadInspection?: (url: string) => Promise<unknown>;

  constructor(url: string, options: EventSourceStorylineSourceOptions = {}) {
    this.#url = url;
    this.#expectedRunId = options.expectedRunId;
    this.#factory = options.eventSourceFactory;
    this.#contextUrl = options.contextUrl ?? contextUrlForEvents(url);
    this.#loadContext = options.loadContext;
    this.#inspectionUrl = options.inspectionUrl ?? inspectionUrlForEvents(url);
    this.#loadInspection = options.loadInspection;
  }

  subscribe(listener: (message: StorylineSourceMessage) => void): () => void {
    listener({ kind: "connection", connection: { state: "connecting" } });
    let source: EventSourceLike;
    try {
      source = (this.#factory ?? browserEventSourceFactory)(this.#url);
    } catch (error) {
      listener({
        kind: "connection",
        connection: { state: "error", message: errorMessage(error) },
      });
      return () => undefined;
    }
    let active = true;
    let inspectionTimer: ReturnType<typeof setTimeout> | undefined;
    let latestInspectionCursor = -1;
    const loadInspection = () => {
      void (this.#loadInspection ?? loadBrowserInspection)(this.#inspectionUrl)
        .then((value) => {
          if (!active) return;
          const inspection = parseStorylineInspection(value, this.#expectedRunId);
          if (inspection.throughCursor < latestInspectionCursor) return;
          latestInspectionCursor = inspection.throughCursor;
          listener({ kind: "inspection", inspection });
        })
        .catch(() => {
          // Legacy runs may not have inspection journals; semantic streaming remains usable.
        });
    };
    const scheduleInspection = () => {
      if (inspectionTimer !== undefined) clearTimeout(inspectionTimer);
      inspectionTimer = setTimeout(() => {
        inspectionTimer = undefined;
        loadInspection();
      }, 120);
    };
    loadInspection();
    void (this.#loadContext ?? loadBrowserContext)(this.#contextUrl)
      .then((value) => {
        if (!active) return;
        listener({
          kind: "context",
          context: parseStorylineHostContext(value, this.#expectedRunId),
        });
      })
      .catch((error) => {
        if (!active) return;
        listener({
          kind: "connection",
          connection: { state: "error", message: errorMessage(error) },
        });
      });
    source.onopen = () => {
      if (active) {
        listener({ kind: "connection", connection: { state: "connected" } });
      }
    };
    source.onmessage = (message) => {
      if (!active) return;
      try {
        const event = parseStorylineStreamEvent(JSON.parse(message.data), {
          expectedRunId: this.#expectedRunId,
        });
        if (message.lastEventId && Number(message.lastEventId) !== event.deliveryRevision) {
          throw new Error(
            `SSE event ID ${message.lastEventId} does not match stream revision ${event.deliveryRevision}.`,
          );
        }
        listener({ kind: "event", event });
        scheduleInspection();
      } catch (error) {
        listener({
          kind: "connection",
          connection: { state: "error", message: errorMessage(error) },
        });
      }
    };
    source.onerror = () => {
      if (active) {
        listener({
          kind: "connection",
          connection: {
            state: "error",
            message: "The live storyline stream was interrupted.",
          },
        });
      }
    };

    return () => {
      active = false;
      if (inspectionTimer !== undefined) clearTimeout(inspectionTimer);
      source.close();
    };
  }
}

export function parseStorylineHostContext(
  value: unknown,
  expectedRunId?: string,
): StorylineHostContext {
  const context = requireRecord(value, "HostContext");
  if (context.schemaVersion !== 1) {
    throw new Error(`Unsupported HostContext schema version: ${String(context.schemaVersion)}.`);
  }
  const runId = requireNonEmptyString(context.runId, "HostContext.runId");
  if (expectedRunId && runId !== expectedRunId) {
    throw new Error(`HostContext belongs to run ${runId}, not ${expectedRunId}.`);
  }
  const userPrompt = requireNonEmptyString(context.userPrompt, "HostContext.userPrompt");
  if (new TextEncoder().encode(userPrompt).byteLength > 64 * 1024) {
    throw new Error("HostContext.userPrompt exceeds 64 KiB.");
  }
  return { schemaVersion: 1, runId, userPrompt };
}

function contextUrlForEvents(eventsUrl: string): string {
  const url = new URL(eventsUrl);
  url.pathname = "/context";
  return url.toString();
}

export function inspectionUrlForEvents(eventsUrl: string): string {
  const url = new URL(eventsUrl);
  url.pathname = "/inspection";
  url.search = "";
  url.hash = "";
  return url.toString();
}

async function loadBrowserContext(url: string): Promise<unknown> {
  if (!("fetch" in globalThis)) throw new Error("fetch is not available.");
  const response = await fetch(url, {
    method: "GET",
    cache: "no-store",
    credentials: "omit",
  });
  if (!response.ok) {
    throw new Error(`HostContext request failed with HTTP ${response.status}.`);
  }
  return await response.json();
}

async function loadBrowserInspection(url: string): Promise<unknown> {
  if (!("fetch" in globalThis)) throw new Error("fetch is not available.");
  const response = await fetch(url, {
    method: "GET",
    cache: "no-store",
    credentials: "omit",
  });
  if (!response.ok) throw new Error(`Inspection request failed with HTTP ${response.status}.`);
  return await response.json();
}

function browserEventSourceFactory(url: string): EventSourceLike {
  if (!("EventSource" in globalThis)) {
    throw new Error("EventSource is not available in this environment.");
  }
  return new EventSource(url) as unknown as EventSourceLike;
}

function validateActivityEvent(event: Record<string, unknown>): void {
  requireNonNegativeInteger(event.cursor, "activity.cursor");
  requireNonNegativeInteger(
    event.queuedObservationCount,
    "activity.queuedObservationCount",
  );
  requireStringArray(event.activeSlotIds, "activity.activeSlotIds");
  const now = requireRecord(event.now, "activity.now");
  requireNonNegativeInteger(now.cursor, "activity.now.cursor");
  if (now.cursor !== event.cursor) {
    throw new Error("activity.cursor must match activity.now.cursor.");
  }
  requireNonEmptyString(now.observationId, "activity.now.observationId");
  requireNonEmptyString(now.observedAt, "activity.now.observedAt");
  requireNonEmptyString(now.summary, "activity.now.summary");
  requireNonEmptyString(now.kind, "activity.now.kind");
  optionalString(now.agentId, "activity.now.agentId");
  if (event.operational !== undefined) {
    validateOperational(event.operational, "activity.operational");
  }
}

function validateSnapshotEvent(
  event: Record<string, unknown>,
  runId: string,
  deliveryRevision: number,
): void {
  requireNonEmptyString(event.cause, "snapshot.cause");
  const storyline = requireRecord(event.storyline, "snapshot.storyline");
  if (storyline.schemaVersion !== 6) {
    throw new Error(
      `Unsupported renderer snapshot schema version: ${String(storyline.schemaVersion)}.`,
    );
  }
  if (storyline.designIterationId !== "SLI-010") {
    throw new Error(
      `Unsupported storyline design iteration: ${String(storyline.designIterationId)}.`,
    );
  }
  const run = requireRecord(storyline.run, "snapshot.storyline.run");
  if (run.id !== runId) {
    throw new Error(`Snapshot belongs to run ${String(run.id)}, not ${runId}.`);
  }
  if (run.deliveryRevision !== deliveryRevision) {
    throw new Error(
      `Snapshot transport revision ${String(run.deliveryRevision)} does not match event revision ${deliveryRevision}.`,
    );
  }
  requireOneOf(run.status, ["active", "completed"], "snapshot.storyline.run.status");
  requireNonNegativeInteger(run.throughCursor, "snapshot.storyline.run.throughCursor");
  requireNonEmptyString(run.snapshotHash, "snapshot.storyline.run.snapshotHash");
  requireNonEmptyString(run.startedAt, "snapshot.storyline.run.startedAt");
  requireNonEmptyString(run.updatedAt, "snapshot.storyline.run.updatedAt");
  optionalString(run.finishedAt, "snapshot.storyline.run.finishedAt");
  const curation = requireRecord(run.curation, "snapshot.storyline.run.curation");
  requireOneOf(curation.mode, ["full", "degraded"], "snapshot.storyline.run.curation.mode");
  requireOneOf(
    curation.state,
    ["pending", "ready", "degraded", "failed"],
    "snapshot.storyline.run.curation.state",
  );
  requireOneOf(
    curation.acceptance,
    ["unrun", "passed", "failed"],
    "snapshot.storyline.run.curation.acceptance",
  );
  const intents = requireArray(storyline.intents, "snapshot.storyline.intents");
  const rationales = requireArray(storyline.rationales, "snapshot.storyline.rationales");
  const outcomes = requireArray(storyline.outcomes, "snapshot.storyline.outcomes");
  const moments = requireArray(storyline.moments, "snapshot.storyline.moments");
  const relations = requireArray(storyline.relations, "snapshot.storyline.relations");
  const causalRelations = requireArray(
    storyline.causalRelations,
    "snapshot.storyline.causalRelations",
  );
  const lineage = requireArray(storyline.lineage, "snapshot.storyline.lineage");
  const diagnostics = requireArray(
    storyline.diagnostics,
    "snapshot.storyline.diagnostics",
  );
  validateSkeleton(storyline.skeleton, "snapshot.storyline.skeleton");
  validateWorkingAnswer(storyline.workingAnswer, "snapshot.storyline.workingAnswer");
  if (storyline.now !== undefined) {
    validateNow(storyline.now, "snapshot.storyline.now");
  }
  intents.forEach((intent, index) =>
    validateIntent(intent, `snapshot.storyline.intents[${index}]`)
  );
  rationales.forEach((rationale, index) =>
    validateRationale(rationale, `snapshot.storyline.rationales[${index}]`)
  );
  outcomes.forEach((outcome, index) =>
    validateOutcome(outcome, `snapshot.storyline.outcomes[${index}]`)
  );
  const outcomeRevisionIds = new Map<string, Set<string>>();
  for (const [index, candidate] of outcomes.entries()) {
    const outcome = requireRecord(candidate, `snapshot.storyline.outcomes[${index}]`);
    const outcomeId = requireNonEmptyString(
      outcome.id,
      `snapshot.storyline.outcomes[${index}].id`,
    );
    const revisions = requireArray(
      outcome.revisions,
      `snapshot.storyline.outcomes[${index}].revisions`,
    );
    outcomeRevisionIds.set(outcomeId, new Set(revisions.map((revision, revisionIndex) =>
      requireNonEmptyString(
        requireRecord(
          revision,
          `snapshot.storyline.outcomes[${index}].revisions[${revisionIndex}]`,
        ).id,
        `snapshot.storyline.outcomes[${index}].revisions[${revisionIndex}].id`,
      )
    )));
  }
  moments.forEach((moment, index) =>
    validateMoment(moment, `snapshot.storyline.moments[${index}]`)
  );
  relations.forEach((relation, index) =>
    validateRelation(relation, `snapshot.storyline.relations[${index}]`)
  );
  causalRelations.forEach((relation, index) =>
    validateCausalRelation(relation, `snapshot.storyline.causalRelations[${index}]`)
  );
  lineage.forEach((entry, index) =>
    validateLineage(entry, `snapshot.storyline.lineage[${index}]`)
  );
  const evidenceIndex = requireRecord(
    storyline.evidenceIndex,
    "snapshot.storyline.evidenceIndex",
  );
  for (const [id, evidence] of Object.entries(evidenceIndex)) {
    validateEvidence(evidence, `snapshot.storyline.evidenceIndex[${JSON.stringify(id)}]`);
  }
  if (storyline.provenanceIndex !== undefined) {
    const provenanceIndex = requireRecord(
      storyline.provenanceIndex,
      "snapshot.storyline.provenanceIndex",
    );
    for (const [revisionId, provenance] of Object.entries(provenanceIndex)) {
      validateRevisionProvenance(
        provenance,
        `snapshot.storyline.provenanceIndex[${JSON.stringify(revisionId)}]`,
      );
    }
  }
  if (storyline.resourceIndex !== undefined) {
    const resourceIndex = requireRecord(
      storyline.resourceIndex,
      "snapshot.storyline.resourceIndex",
    );
    for (const [id, resource] of Object.entries(resourceIndex)) {
      validateResource(resource, `snapshot.storyline.resourceIndex[${JSON.stringify(id)}]`);
    }
  }
  if (storyline.representationIndex !== undefined) {
    const representationIndex = requireRecord(
      storyline.representationIndex,
      "snapshot.storyline.representationIndex",
    );
    for (const [id, representation] of Object.entries(representationIndex)) {
      validateOutcomeRepresentation(
        representation,
        `snapshot.storyline.representationIndex[${JSON.stringify(id)}]`,
      );
    }
  }
  if (storyline.outcomePresentations !== undefined) {
    const presentationIndex = requireRecord(
      storyline.outcomePresentations,
      "snapshot.storyline.outcomePresentations",
    );
    for (const [outcomeId, revisions] of Object.entries(presentationIndex)) {
      const expectedRevisionIds = outcomeRevisionIds.get(outcomeId);
      if (!expectedRevisionIds) {
        throw new Error(
          `snapshot.storyline.outcomePresentations[${JSON.stringify(outcomeId)}] has no owning Outcome.`,
        );
      }
      const entries = requireArray(
        revisions,
        `snapshot.storyline.outcomePresentations[${JSON.stringify(outcomeId)}]`,
      );
      let previousId: string | undefined;
      const seenIds = new Set<string>();
      entries.forEach((revision, index) => {
        const id = validateOutcomePresentation(
          revision,
          `snapshot.storyline.outcomePresentations[${JSON.stringify(outcomeId)}][${index}]`,
          outcomeId,
          expectedRevisionIds,
          run.throughCursor as number,
          index + 1,
          previousId,
        );
        if (seenIds.has(id)) {
          throw new Error(`Outcome presentation revision id ${id} is duplicated.`);
        }
        seenIds.add(id);
        previousId = id;
      });
    }
  }
  diagnostics.forEach((diagnostic, index) =>
    validateDiagnostic(diagnostic, `snapshot.storyline.diagnostics[${index}]`)
  );
  validateOperational(
    storyline.operational,
    "snapshot.storyline.operational",
  );
}

function validateSkeleton(value: unknown, label: string): void {
  const skeleton = requireRecord(value, label);
  requireNonNegativeInteger(skeleton.currentRevision, `${label}.currentRevision`);
  const revisions = requireArray(skeleton.revisions, `${label}.revisions`);
  revisions.forEach((value, index) => {
    const revisionLabel = `${label}.revisions[${index}]`;
    const revision = requireRecord(value, revisionLabel);
    requirePositiveInteger(revision.revision, `${revisionLabel}.revision`);
    requireNonNegativeInteger(
      revision.discoveredAtCursor,
      `${revisionLabel}.discoveredAtCursor`,
    );
    requireNonEmptyString(revision.reason, `${revisionLabel}.reason`);
    const operation = requireRecord(revision.operation, `${revisionLabel}.operation`);
    requireOneOf(
      operation.op,
      [
        "initialize_skeleton",
        "declare_slot",
        "rename_slot",
        "split_slot",
        "merge_slots",
        "reorder_slots",
        "retire_slot",
        "mark_slot",
      ],
      `${revisionLabel}.operation.op`,
    );
    requireArray(revision.slots, `${revisionLabel}.slots`).forEach((value, slotIndex) => {
      const slotLabel = `${revisionLabel}.slots[${slotIndex}]`;
      const slot = requireRecord(value, slotLabel);
      for (const field of ["slotId", "label", "purpose"] as const) {
        requireNonEmptyString(slot[field], `${slotLabel}.${field}`);
      }
      requireOneOf(
        slot.status,
        ["planned", "in_progress", "claimed_done", "blocked", "abandoned"],
        `${slotLabel}.status`,
      );
      requireNonNegativeInteger(slot.declaredAtCursor, `${slotLabel}.declaredAtCursor`);
      requireNonNegativeInteger(slot.updatedAtCursor, `${slotLabel}.updatedAtCursor`);
      optionalString(slot.note, `${slotLabel}.note`);
    });
  });
  if (revisions.length && skeleton.currentRevision !== revisions.length) {
    throw new Error(`${label}.currentRevision must match the retained revision count.`);
  }
}

function validateWorkingAnswer(
  value: unknown,
  label: string,
): void {
  const answer = requireRecord(value, label);
  requireNonNegativeInteger(answer.skeletonRevision, `${label}.skeletonRevision`);
  requireArray(answer.slots, `${label}.slots`).forEach((value, index) => {
    const slotLabel = `${label}.slots[${index}]`;
    const slot = requireRecord(value, slotLabel);
    for (const field of ["slotId", "label", "purpose"] as const) {
      requireNonEmptyString(slot[field], `${slotLabel}.${field}`);
    }
    requireOneOf(
      slot.agentStatus,
      ["planned", "in_progress", "claimed_done", "blocked", "abandoned"],
      `${slotLabel}.agentStatus`,
    );
    requireOneOf(
      slot.evidenceState,
      ["empty", "claimed_unevidenced", "evidenced", "contested"],
      `${slotLabel}.evidenceState`,
    );
    requireStringArray(slot.intentIds, `${slotLabel}.intentIds`);
    for (const field of ["outcomes", "rationales"] as const) {
      requireArray(slot[field], `${slotLabel}.${field}`).forEach((item, itemIndex) => {
        validateSemanticRevisionRef(item, `${slotLabel}.${field}[${itemIndex}]`);
      });
    }
    if (slot.accountRevisions !== undefined) {
      requireArray(slot.accountRevisions, `${slotLabel}.accountRevisions`).forEach(
        (value, revisionIndex) => {
          const revisionLabel = `${slotLabel}.accountRevisions[${revisionIndex}]`;
          const revision = requireRecord(value, revisionLabel);
          requireNonEmptyString(revision.id, `${revisionLabel}.id`);
          requireNonEmptyString(revision.slotId, `${revisionLabel}.slotId`);
          requirePositiveInteger(revision.ordinal, `${revisionLabel}.ordinal`);
          requireNonNegativeInteger(
            revision.discoveredAtCursor,
            `${revisionLabel}.discoveredAtCursor`,
          );
          requireNonEmptyString(revision.reason, `${revisionLabel}.reason`);
          requireArray(revision.items, `${revisionLabel}.items`).forEach(
            (value, itemIndex) => {
              const itemLabel = `${revisionLabel}.items[${itemIndex}]`;
              const item = requireRecord(value, itemLabel);
              requireNonEmptyString(item.itemId, `${itemLabel}.itemId`);
              requireNonEmptyString(item.text, `${itemLabel}.text`);
              validateSemanticRevisionRef(item.revision, `${itemLabel}.revision`);
            },
          );
        },
      );
    }
  });
  requireArray(answer.unattributed, `${label}.unattributed`).forEach((value, index) => {
    const item = requireRecord(value, `${label}.unattributed[${index}]`);
    requireNonEmptyString(item.evidenceAtomId, `${label}.unattributed[${index}].evidenceAtomId`);
    requireNonEmptyString(item.summary, `${label}.unattributed[${index}].summary`);
  });
  requireArray(answer.coverage, `${label}.coverage`).forEach((value, index) => {
    const item = requireRecord(value, `${label}.coverage[${index}]`);
    requireNonEmptyString(item.intentId, `${label}.coverage[${index}].intentId`);
    if (typeof item.covered !== "boolean") {
      throw new Error(`${label}.coverage[${index}].covered must be boolean.`);
    }
  });
}

function validateIntent(value: unknown, label: string): void {
  const intent = requireRecord(value, label);
  requireNonEmptyString(intent.id, `${label}.id`);
  requireNonEmptyString(intent.summary, `${label}.summary`);
  requireOneOf(intent.status, ["active", "retired"], `${label}.status`);
  requireNonNegativeInteger(intent.createdAtCursor, `${label}.createdAtCursor`);
  if (!Array.isArray(intent.revisions)) throw new Error(`${label}.revisions must be an array.`);
  intent.revisions.forEach((value, index) => {
    const revision = requireRecord(value, `${label}.revisions[${index}]`);
    requireNonEmptyString(revision.id, `${label}.revisions[${index}].id`);
    requirePositiveInteger(revision.ordinal, `${label}.revisions[${index}].ordinal`);
    requireOneOf(
      revision.kind,
      ["established", "revised", "retired"],
      `${label}.revisions[${index}].kind`,
    );
    requireNonEmptyString(revision.summary, `${label}.revisions[${index}].summary`);
    requireNonNegativeInteger(
      revision.discoveredAtCursor,
      `${label}.revisions[${index}].discoveredAtCursor`,
    );
    requireStringArray(
      revision.sourceObservationIds,
      `${label}.revisions[${index}].sourceObservationIds`,
    );
  });
}

function validateRationale(value: unknown, label: string): void {
  const rationale = requireRecord(value, label);
  for (const field of ["id", "title", "question", "scope", "currentRevisionId"] as const) {
    requireNonEmptyString(rationale[field], `${label}.${field}`);
  }
  optionalString(rationale.criterion, `${label}.criterion`);
  optionalRationaleCategory(rationale.category, `${label}.category`);
  optionalRationaleAttribution(rationale.attribution, `${label}.attribution`);
  optionalString(rationale.taskEffect, `${label}.taskEffect`);
  requireNonNegativeInteger(rationale.discoveredAtCursor, `${label}.discoveredAtCursor`);
  for (
    const field of [
      "aliases",
      "supersededBy",
      "currentIntentIds",
      "revisionIds",
      "attachmentIds",
      "outcomeIds",
    ] as const
  ) {
    requireStringArray(rationale[field], `${label}.${field}`);
  }
  const state = requireRecord(rationale.currentState, `${label}.currentState`);
  requireOneOf(
    state.status,
    ["framed", "evidenced", "validated", "contradicted", "superseded"],
    `${label}.currentState.status`,
  );
  requireNonEmptyString(state.contribution, `${label}.currentState.contribution`);
  optionalRationaleCategory(state.category, `${label}.currentState.category`);
  optionalRationaleAttribution(state.attribution, `${label}.currentState.attribution`);
  optionalString(state.summary, `${label}.currentState.summary`);
  optionalString(state.taskEffect, `${label}.currentState.taskEffect`);
  const revisions = requireArray(rationale.revisions, `${label}.revisions`);
  revisions.forEach((candidate, index) => {
    const revisionLabel = `${label}.revisions[${index}]`;
    const revision = requireRecord(candidate, revisionLabel);
    for (
      const field of [
        "id",
        "rationaleId",
        "contribution",
      ] as const
    ) {
      requireNonEmptyString(revision[field], `${revisionLabel}.${field}`);
    }
    requirePositiveInteger(revision.ordinal, `${revisionLabel}.ordinal`);
    requireNonNegativeInteger(
      revision.discoveredAtCursor,
      `${revisionLabel}.discoveredAtCursor`,
    );
    requireOneOf(
      revision.status,
      ["framed", "evidenced", "validated", "contradicted", "superseded"],
      `${revisionLabel}.status`,
    );
    optionalRationaleCategory(revision.category, `${revisionLabel}.category`);
    optionalRationaleAttribution(revision.attribution, `${revisionLabel}.attribution`);
    optionalString(revision.summary, `${revisionLabel}.summary`);
    optionalString(revision.taskEffect, `${revisionLabel}.taskEffect`);
    validateEvidenceLinks(revision.evidenceLinks, `${revisionLabel}.evidenceLinks`);
    requireStringArray(revision.intentIds, `${revisionLabel}.intentIds`);
  });
}

function validateOutcome(value: unknown, label: string): void {
  const outcome = requireRecord(value, label);
  for (const field of ["id", "title", "purpose", "currentRevisionId"] as const) {
    requireNonEmptyString(outcome[field], `${label}.${field}`);
  }
  requireOneOf(
    outcome.kind,
    [
      "dataset", "table", "plot", "image", "code", "model", "webpage",
      "report", "package", "pipeline", "ui_surface", "file", "evaluation",
      "validation", "software", "deck", "research_synthesis", "media", "other",
    ],
    `${label}.kind`,
  );
  requireOneOf(
    outcome.status,
    ["forming", "claimed", "materialized", "verified", "failed", "superseded"],
    `${label}.status`,
  );
  requireNonNegativeInteger(outcome.discoveredAtCursor, `${label}.discoveredAtCursor`);
  requireStringArray(outcome.resourceIds, `${label}.resourceIds`);
  requireStringArray(outcome.representationIds, `${label}.representationIds`);
  requireStringArray(outcome.currentIntentIds, `${label}.currentIntentIds`);
  requireStringArray(outcome.rationaleIds, `${label}.rationaleIds`);
  const revisions = requireArray(outcome.revisions, `${label}.revisions`);
  revisions.forEach((candidate, index) => {
    const revisionLabel = `${label}.revisions[${index}]`;
    const revision = requireRecord(candidate, revisionLabel);
    for (const field of ["id", "outcomeId", "result"] as const) {
      requireNonEmptyString(revision[field], `${revisionLabel}.${field}`);
    }
    requirePositiveInteger(revision.ordinal, `${revisionLabel}.ordinal`);
    requireNonNegativeInteger(
      revision.discoveredAtCursor,
      `${revisionLabel}.discoveredAtCursor`,
    );
    requireOneOf(
      revision.status,
      ["forming", "claimed", "materialized", "verified", "failed", "superseded"],
      `${revisionLabel}.status`,
    );
    requireStringArray(
      revision.representationIds,
      `${revisionLabel}.representationIds`,
    );
    requireStringArray(revision.resourceIds, `${revisionLabel}.resourceIds`);
    validateEvidenceLinks(revision.evidenceLinks, `${revisionLabel}.evidenceLinks`);
    requireStringArray(revision.intentIds, `${revisionLabel}.intentIds`);
    if (revision.locator !== undefined) {
      validateLocator(revision.locator, `${revisionLabel}.locator`);
    }
  });
}

function validateMoment(value: unknown, label: string): void {
  const moment = requireRecord(value, label);
  requireNonEmptyString(moment.id, `${label}.id`);
  requireOneOf(
    moment.kind,
    ["rationale_revision", "outcome_revision", "intent_link", "relation", "supporting_work", "unresolved_evidence", "identity_correction"],
    `${label}.kind`,
  );
  requireNonNegativeInteger(moment.discoveredAtCursor, `${label}.discoveredAtCursor`);
  requireNonEmptyString(moment.summary, `${label}.summary`);
  for (const field of ["rationaleIds", "outcomeIds", "intentIds"] as const) {
    requireStringArray(moment[field], `${label}.${field}`);
  }
  validateEvidenceLinks(moment.evidenceLinks, `${label}.evidenceLinks`);
  if (moment.resourceIds !== undefined) {
    requireStringArray(moment.resourceIds, `${label}.resourceIds`);
  }
  if (moment.representationIds !== undefined) {
    requireStringArray(moment.representationIds, `${label}.representationIds`);
  }
  if (moment.rationaleState !== undefined) {
    const state = requireRecord(moment.rationaleState, `${label}.rationaleState`);
    requireOneOf(
      state.status,
      ["framed", "evidenced", "validated", "contradicted", "superseded"],
      `${label}.rationaleState.status`,
    );
    requireNonEmptyString(
      state.contribution,
      `${label}.rationaleState.contribution`,
    );
    optionalRationaleCategory(state.category, `${label}.rationaleState.category`);
    optionalRationaleAttribution(state.attribution, `${label}.rationaleState.attribution`);
    optionalString(state.summary, `${label}.rationaleState.summary`);
    optionalString(state.taskEffect, `${label}.rationaleState.taskEffect`);
  }
  if (moment.outcomeState !== undefined) {
    const state = requireRecord(moment.outcomeState, `${label}.outcomeState`);
    requireOneOf(
      state.status,
      ["forming", "claimed", "materialized", "verified", "failed", "superseded"],
      `${label}.outcomeState.status`,
    );
    requireNonEmptyString(state.result, `${label}.outcomeState.result`);
  }
  optionalString(moment.causalRelationId, `${label}.causalRelationId`);
  if (moment.unresolved !== undefined) {
    const unresolved = requireRecord(moment.unresolved, `${label}.unresolved`);
    requireOneOf(unresolved.status, ["open", "resolved"], `${label}.unresolved.status`);
    requireNonEmptyString(unresolved.reason, `${label}.unresolved.reason`);
  }
}

function validateCausalRelation(value: unknown, label: string): void {
  const relation = requireRecord(value, label);
  requireNonEmptyString(relation.id, `${label}.id`);
  const kind = requireOneOf(
    relation.kind,
    [
      "rationale_shapes_outcome",
      "outcome_supports_outcome",
      "outcome_informs_rationale",
      "rationale_informs_rationale",
    ],
    `${label}.kind`,
  );
  validateSemanticRevisionRef(relation.from, `${label}.from`);
  validateSemanticRevisionRef(relation.to, `${label}.to`);
  requireOneOf(
    relation.role,
    kind === "rationale_shapes_outcome"
      ? ["insight", "constraint", "validation"]
      : kind === "outcome_supports_outcome"
        ? ["enables", "produces", "composes", "validates"]
        : ["informs", "qualifies", "contradicts"],
    `${label}.role`,
  );
  requireNonEmptyString(relation.summary, `${label}.summary`);
  requireNonNegativeInteger(
    relation.discoveredAtCursor,
    `${label}.discoveredAtCursor`,
  );
  validateEvidenceLinks(relation.evidenceLinks, `${label}.evidenceLinks`);
}

function validateRevisionProvenance(value: unknown, label: string): void {
  const provenance = requireRecord(value, label);
  requireArray(provenance.evidenceGroups, `${label}.evidenceGroups`).forEach((candidate, index) => {
    const group = requireRecord(candidate, `${label}.evidenceGroups[${index}]`);
    requireOneOf(group.kind, ["research", "workspace", "execution", "testimony"], `${label}.evidenceGroups[${index}].kind`);
    requireNonNegativeInteger(group.count, `${label}.evidenceGroups[${index}].count`);
    requireStringArray(group.evidenceAtomIds, `${label}.evidenceGroups[${index}].evidenceAtomIds`);
  });
  if (provenance.sources !== undefined) {
    requireArray(provenance.sources, `${label}.sources`).forEach((candidate, index) => {
      const source = requireRecord(candidate, `${label}.sources[${index}]`);
      requireNonEmptyString(source.evidenceAtomId, `${label}.sources[${index}].evidenceAtomId`);
      requireOneOf(source.kind, ["research", "workspace", "execution", "testimony"], `${label}.sources[${index}].kind`);
      requireNonEmptyString(source.label, `${label}.sources[${index}].label`);
      if (typeof source.direct !== "boolean") throw new Error(`${label}.sources[${index}].direct must be boolean.`);
      requireStringArray(source.viaRevisionIds, `${label}.sources[${index}].viaRevisionIds`);
    });
  }
  for (const direction of ["upstream", "downstream"] as const) {
    requireArray(provenance[direction], `${label}.${direction}`).forEach((candidate, index) => {
      const neighbor = requireRecord(candidate, `${label}.${direction}[${index}]`);
      for (const field of ["relationId", "entityId", "revisionId", "title", "relationKind", "role", "summary"] as const) {
        requireNonEmptyString(neighbor[field], `${label}.${direction}[${index}].${field}`);
      }
      requireOneOf(neighbor.entityKind, ["rationale", "outcome"], `${label}.${direction}[${index}].entityKind`);
    });
  }
}

function validateSemanticRevisionRef(value: unknown, label: string): void {
  const ref = requireRecord(value, label);
  requireOneOf(ref.entityKind, ["rationale", "outcome"], `${label}.entityKind`);
  requireNonEmptyString(ref.entityId, `${label}.entityId`);
  requireNonEmptyString(ref.revisionId, `${label}.revisionId`);
}

function validateResource(value: unknown, label: string): void {
  const resource = requireRecord(value, label);
  requireNonEmptyString(resource.id, `${label}.id`);
  requireNonEmptyString(resource.evidenceAtomId, `${label}.evidenceAtomId`);
  requireOneOf(resource.kind, ["image", "diff", "file"], `${label}.kind`);
  requireNonEmptyString(resource.label, `${label}.label`);
  optionalString(resource.mediaType, `${label}.mediaType`);
  optionalString(resource.sha256, `${label}.sha256`);
  requireOneOf(
    resource.availability,
    ["fetchable", "metadata_only", "redacted"],
    `${label}.availability`,
  );
}

function validateOutcomeRepresentation(value: unknown, label: string): void {
  const representation = requireRecord(value, label);
  const kind = requireOneOf(
    representation.kind,
    ["image", "plot", "table", "file_set", "pipeline", "ui_surface", "web_preview"],
    `${label}.kind`,
  );
  for (const field of ["id", "outcomeId", "targetRevisionId", "title"] as const) {
    requireNonEmptyString(representation[field], `${label}.${field}`);
  }
  requireNonNegativeInteger(representation.discoveredAtCursor, `${label}.discoveredAtCursor`);
  requireOneOf(
    representation.role,
    ["primary", "supporting"],
    `${label}.role`,
  );
  requireStringArray(representation.evidenceAtomIds, `${label}.evidenceAtomIds`);
  requireNonEmptyString(representation.slotId, `${label}.slotId`);
  requirePositiveInteger(representation.version, `${label}.version`);
  optionalString(representation.supersedesId, `${label}.supersedesId`);
  if (kind === "image") {
    requireNonEmptyString(representation.resourceId, `${label}.resourceId`);
    requireOneOf(
      representation.mediaType,
      ["image/png", "image/jpeg", "image/webp", "image/svg+xml"],
      `${label}.mediaType`,
    );
    if (representation.contentClass !== undefined) {
      requireOneOf(representation.contentClass, ["image", "plot"], `${label}.contentClass`);
    }
    requireNonEmptyString(representation.sourcePath, `${label}.sourcePath`);
  }
  if (kind === "plot") {
    requireOneOf(representation.chartType, ["bar", "line", "scatter"], `${label}.chartType`);
    requireNonEmptyString(representation.sourcePath, `${label}.sourcePath`);
    optionalString(representation.sourceChartId, `${label}.sourceChartId`);
    const rows = requireArray(representation.rows, `${label}.rows`);
    if (rows.length < 1 || rows.length > 120) {
      throw new Error(`${label}.rows must contain between 1 and 120 entries.`);
    }
    for (const [index, row] of rows.entries()) {
      const record = requireRecord(row, `${label}.rows[${index}]`);
      for (const [field, value] of Object.entries(record)) {
        requireNonEmptyString(field, `${label}.rows[${index}] field`);
        if (value !== null && typeof value !== "string" && typeof value !== "number") {
          throw new Error(`${label}.rows[${index}].${field} must be string, number, or null.`);
        }
      }
    }
    validatePlotEncoding(representation.x, `${label}.x`);
    validatePlotEncoding(representation.y, `${label}.y`);
    if (representation.color !== undefined) {
      validatePlotEncoding(representation.color, `${label}.color`);
    }
    requireNonNegativeInteger(representation.totalRows, `${label}.totalRows`);
    requireBoolean(representation.truncated, `${label}.truncated`);
  }
  if (kind === "table") {
    const columns = requireArray(representation.columns, `${label}.columns`);
    if (columns.length < 2 || columns.length > 8) {
      throw new Error(`${label}.columns must contain between 2 and 8 entries.`);
    }
    requireStringArray(columns, `${label}.columns`);
    const rows = requireArray(representation.rows, `${label}.rows`);
    if (rows.length < 1 || rows.length > 12) {
      throw new Error(`${label}.rows must contain between 1 and 12 entries.`);
    }
    rows.forEach((row, index) => {
      requireStringArray(row, `${label}.rows[${index}]`);
      if ((row as string[]).length !== columns.length) {
        throw new Error(`${label}.rows[${index}] must match the column count.`);
      }
    });
    requireBoolean(representation.truncated, `${label}.truncated`);
    requireNonEmptyString(representation.sourcePath, `${label}.sourcePath`);
    for (const field of ["totalRows", "totalColumns", "omittedRows", "omittedColumns"] as const) {
      requireNonNegativeInteger(representation[field], `${label}.${field}`);
    }
    requireOneOf(
      representation.sampleStrategy,
      ["bounded_semantic_columns"],
      `${label}.sampleStrategy`,
    );
  }
  if (kind === "file_set") {
    const files = requireArray(representation.files, `${label}.files`);
    if (files.length < 1 || files.length > 12) throw new Error(`${label}.files must contain 1 to 12 entries.`);
    files.forEach((candidate, index) => {
      const file = requireRecord(candidate, `${label}.files[${index}]`);
      requireNonEmptyString(file.path, `${label}.files[${index}].path`);
      requirePositiveInteger(file.changeWeight, `${label}.files[${index}].changeWeight`);
      optionalString(file.resourceId, `${label}.files[${index}].resourceId`);
    });
  }
  if (kind === "pipeline") {
    const steps = requireArray(representation.steps, `${label}.steps`);
    if (steps.length < 2 || steps.length > 6) throw new Error(`${label}.steps must contain 2 to 6 entries.`);
    steps.forEach((candidate, index) => {
      const step = requireRecord(candidate, `${label}.steps[${index}]`);
      requireNonEmptyString(step.label, `${label}.steps[${index}].label`);
    });
  }
  if (kind === "ui_surface") {
    requireOneOf(representation.surfaceKind, ["page", "component", "dashboard", "report"], `${label}.surfaceKind`);
    requireOneOf(representation.layout, ["stack", "grid", "sidebar", "dashboard"], `${label}.layout`);
    const regions = requireArray(representation.regions, `${label}.regions`);
    if (regions.length < 1 || regions.length > 5) throw new Error(`${label}.regions must contain 1 to 5 entries.`);
    regions.forEach((candidate, index) => {
      const region = requireRecord(candidate, `${label}.regions[${index}]`);
      requireNonEmptyString(region.label, `${label}.regions[${index}].label`);
      requireOneOf(region.kind, ["text", "chart", "table", "control", "navigation"], `${label}.regions[${index}].kind`);
    });
    const interactions = requireArray(representation.interactions, `${label}.interactions`);
    if (interactions.length > 4) throw new Error(`${label}.interactions must contain at most 4 entries.`);
    requireStringArray(interactions, `${label}.interactions`);
  }
  if (kind === "web_preview") {
    for (const field of ["previewId", "entryPath", "entryResourceId"] as const) {
      requireNonEmptyString(representation[field], `${label}.${field}`);
    }
    const assets = requireArray(representation.assets, `${label}.assets`);
    if (assets.length < 1 || assets.length > 32) throw new Error(`${label}.assets must contain 1 to 32 entries.`);
    assets.forEach((candidate, index) => {
      const asset = requireRecord(candidate, `${label}.assets[${index}]`);
      for (const field of ["path", "resourceId", "mediaType", "sha256"] as const) {
        requireNonEmptyString(asset[field], `${label}.assets[${index}].${field}`);
      }
      requireNonNegativeInteger(asset.sizeBytes, `${label}.assets[${index}].sizeBytes`);
    });
  }
}

function validateOutcomePresentation(
  value: unknown,
  label: string,
  expectedOutcomeId: string,
  expectedRevisionIds: ReadonlySet<string>,
  throughCursor: number,
  expectedOrdinal: number,
  previousId?: string,
): string {
  const presentation = requireRecord(value, label);
  for (const field of ["id", "outcomeId", "targetRevisionId", "title"] as const) {
    requireNonEmptyString(presentation[field], `${label}.${field}`);
  }
  if (presentation.outcomeId !== expectedOutcomeId) {
    throw new Error(`${label}.outcomeId must match its outcomePresentations key.`);
  }
  requirePositiveInteger(presentation.ordinal, `${label}.ordinal`);
  if (presentation.ordinal !== expectedOrdinal) {
    throw new Error(`${label}.ordinal must be ${expectedOrdinal}.`);
  }
  requireNonNegativeInteger(presentation.cursor, `${label}.cursor`);
  if ((presentation.cursor as number) > throughCursor) {
    throw new Error(`${label}.cursor cannot exceed the snapshot cursor.`);
  }
  if (!expectedRevisionIds.has(presentation.targetRevisionId as string)) {
    throw new Error(`${label}.targetRevisionId must belong to its owning Outcome.`);
  }
  requireOneOf(
    presentation.state,
    ["available", "partial", "unavailable"],
    `${label}.state`,
  );
  optionalString(presentation.supersedesId, `${label}.supersedesId`);
  if (previousId === undefined && presentation.supersedesId !== undefined) {
    throw new Error(`${label}.supersedesId must be absent on the first revision.`);
  }
  if (previousId !== undefined && presentation.supersedesId !== previousId) {
    throw new Error(`${label}.supersedesId must reference the preceding revision.`);
  }
  optionalString(presentation.fallbackReason, `${label}.fallbackReason`);
  requireStringArray(presentation.evidenceIds, `${label}.evidenceIds`);
  const resources = requireArray(presentation.resources, `${label}.resources`);
  if (resources.length > 24) {
    throw new Error(`${label}.resources must contain at most 24 entries.`);
  }
  resources.forEach((candidate, index) => {
    const resourceLabel = `${label}.resources[${index}]`;
    const resource = requireRecord(candidate, resourceLabel);
    for (const field of ["label", "logicalResourceId"] as const) {
      requireNonEmptyString(resource[field], `${resourceLabel}.${field}`);
    }
    requireOneOf(
      resource.role,
      ["primary", "supporting"],
      `${resourceLabel}.role`,
    );
    for (const field of [
      "resourceVersionId", "resourceId", "path", "sha256", "mediaType",
    ] as const) optionalString(resource[field], `${resourceLabel}.${field}`);
    const availability = requireOneOf(
      resource.availability,
      ["available", "unavailable"],
      `${resourceLabel}.availability`,
    );
    const previewMode = requireOneOf(
      resource.previewMode,
      ["direct", "metadata_only", "unavailable"],
      `${resourceLabel}.previewMode`,
    );
    const contentHint = requireOneOf(
      resource.contentHint,
      ["image", "pdf", "web", "table", "text", "file"],
      `${resourceLabel}.contentHint`,
    );
    if (previewMode === "direct") {
      if (availability !== "available") {
        throw new Error(`${resourceLabel}.previewMode direct requires an available resource.`);
      }
      requireNonEmptyString(resource.resourceId, `${resourceLabel}.resourceId`);
      if (contentHint !== "image") {
        throw new Error(
          `${resourceLabel}.previewMode direct is supported only for loopback image resources.`,
        );
      }
      requireOneOf(
        resource.mediaType,
        ["image/png", "image/jpeg", "image/webp", "image/svg+xml"],
        `${resourceLabel}.mediaType`,
      );
    }
    if (availability === "unavailable" && previewMode !== "unavailable") {
      throw new Error(
        `${resourceLabel}.previewMode must be unavailable when the resource is unavailable.`,
      );
    }
  });
  return presentation.id as string;
}

function optionalRationaleCategory(value: unknown, label: string): void {
  if (value !== undefined) {
    requireOneOf(
      value,
      ["motivation", "insight", "decision", "constraint", "uncertainty"],
      label,
    );
  }
}

function optionalRationaleAttribution(value: unknown, label: string): void {
  if (value !== undefined) {
    requireOneOf(
      value,
      ["agent_declared", "curator_inferred", "corroborated"],
      label,
    );
  }
}

function validatePlotEncoding(value: unknown, label: string): void {
  const encoding = requireRecord(value, label);
  requireNonEmptyString(encoding.field, `${label}.field`);
  requireOneOf(
    encoding.type,
    ["nominal", "ordinal", "quantitative", "temporal"],
    `${label}.type`,
  );
  optionalString(encoding.label, `${label}.label`);
}

function validateRelation(value: unknown, label: string): void {
  const relation = requireRecord(value, label);
  requireNonEmptyString(relation.id, `${label}.id`);
  const kind = requireOneOf(
    relation.kind,
    ["addresses", "fulfills"],
    `${label}.kind`,
  );
  requireNonNegativeInteger(relation.discoveredAtCursor, `${label}.discoveredAtCursor`);
  requireNonEmptyString(relation.reason, `${label}.reason`);
  if (kind === "addresses") {
    requireNonEmptyString(relation.rationaleId, `${label}.rationaleId`);
    requireNonEmptyString(relation.intentId, `${label}.intentId`);
  } else {
    requireNonEmptyString(relation.outcomeId, `${label}.outcomeId`);
    requireNonEmptyString(relation.intentId, `${label}.intentId`);
  }
}

function validateLineage(value: unknown, label: string): void {
  const lineage = requireRecord(value, label);
  for (const field of ["id", "entityId", "fromMomentId", "toMomentId"] as const) {
    requireNonEmptyString(lineage[field], `${label}.${field}`);
  }
  requireOneOf(lineage.entityKind, ["rationale", "outcome"], `${label}.entityKind`);
}

function validateEvidence(value: unknown, label: string): void {
  const evidence = requireRecord(value, label);
  requireNonEmptyString(evidence.kind, `${label}.kind`);
  requireNonNegativeInteger(evidence.cursor, `${label}.cursor`);
  requireNonEmptyString(evidence.summary, `${label}.summary`);
  requireBoolean(evidence.redacted, `${label}.redacted`);
  requireBoolean(evidence.truncated, `${label}.truncated`);
  if (evidence.locator !== undefined) {
    validateLocator(evidence.locator, `${label}.locator`);
  }
}

function validateLocator(value: unknown, label: string): void {
  const locator = requireRecord(value, label);
  for (const field of ["path", "symbol", "command", "sha256", "mediaType"] as const) {
    optionalString(locator[field], `${label}.${field}`);
  }
  for (const field of ["startLine", "endLine"] as const) {
    if (locator[field] !== undefined) {
      requireNonNegativeInteger(locator[field], `${label}.${field}`);
    }
  }
}

function validateDiagnostic(value: unknown, label: string): void {
  const diagnostic = requireRecord(value, label);
  for (const field of ["id", "code", "severity", "summary"] as const) {
    requireNonEmptyString(diagnostic[field], `${label}.${field}`);
  }
  requireNonNegativeInteger(diagnostic.discoveredAtCursor, `${label}.discoveredAtCursor`);
  requireNonNegativeInteger(diagnostic.observationCount, `${label}.observationCount`);
}

function validateEvidenceLinks(value: unknown, label: string): void {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  value.forEach((entry, index) => {
    const link = requireRecord(entry, `${label}[${index}]`);
    requireNonEmptyString(link.atomId, `${label}[${index}].atomId`);
    requireOneOf(
      link.relation,
      ["supports", "verifies", "contradicts", "contextualizes"],
      `${label}[${index}].relation`,
    );
    requireNonEmptyString(link.reason, `${label}[${index}].reason`);
  });
}

function validateNow(value: unknown, label: string): void {
  const now = requireRecord(value, label);
  requireNonEmptyString(now.observationId, `${label}.observationId`);
  requireNonNegativeInteger(now.cursor, `${label}.cursor`);
  requireNonEmptyString(now.observedAt, `${label}.observedAt`);
  requireNonEmptyString(now.summary, `${label}.summary`);
  requireNonEmptyString(now.kind, `${label}.kind`);
  optionalString(now.agentId, `${label}.agentId`);
}

const LIVE_RUN_STATES = new Set<LiveRunState>([
  "starting",
  "running",
  "draining",
  "completed",
  "degraded",
  "failed",
]);

function validateStatusEvent(event: Record<string, unknown>): void {
  if (!LIVE_RUN_STATES.has(event.state as LiveRunState)) {
    throw new Error(`Unsupported storyline status: ${String(event.state)}.`);
  }
  optionalString(event.summary, "status.summary");
  if (event.operational !== undefined) {
    validateOperational(event.operational, "status.operational");
  }
}

function validateOperational(value: unknown, label: string): void {
  const operational = requireRecord(value, label);
  requireNonNegativeInteger(
    operational.pendingObservationCount,
    `${label}.pendingObservationCount`,
  );
  requireStringArray(operational.activeSlotIds, `${label}.activeSlotIds`);
  optionalString(operational.lastEventAt, `${label}.lastEventAt`);
  optionalNonNegativeInteger(
    operational.observedThroughCursor,
    `${label}.observedThroughCursor`,
  );
  optionalNonNegativeInteger(
    operational.queuedObservationCount,
    `${label}.queuedObservationCount`,
  );
  optionalNonNegativeInteger(
    operational.activityCount,
    `${label}.activityCount`,
  );
  if (operational.phase !== undefined) {
    requireOneOf(
      operational.phase,
      ["initializing", "processing", "caught_up", "draining"],
      `${label}.phase`,
    );
  }
  optionalString(operational.phaseStartedAt, `${label}.phaseStartedAt`);
  optionalString(
    operational.lastSemanticUpdateAt,
    `${label}.lastSemanticUpdateAt`,
  );
  if (operational.sourceState !== undefined) {
    requireOneOf(
      operational.sourceState,
      ["open", "closed"],
      `${label}.sourceState`,
    );
  }
  if (operational.recentActivity !== undefined) {
    const activity = requireArray(
      operational.recentActivity,
      `${label}.recentActivity`,
    );
    if (activity.length > 50) {
      throw new Error(`${label}.recentActivity must contain at most 50 entries.`);
    }
    activity.forEach((value, index) => {
      const item = requireRecord(value, `${label}.recentActivity[${index}]`);
      requireNonEmptyString(item.id, `${label}.recentActivity[${index}].id`);
      requireNonNegativeInteger(
        item.cursor,
        `${label}.recentActivity[${index}].cursor`,
      );
      requireNonEmptyString(
        item.observedAt,
        `${label}.recentActivity[${index}].observedAt`,
      );
      requireNonEmptyString(item.kind, `${label}.recentActivity[${index}].kind`);
      optionalString(item.status, `${label}.recentActivity[${index}].status`);
      requireNonEmptyString(
        item.summary,
        `${label}.recentActivity[${index}].summary`,
      );
      optionalString(item.agentId, `${label}.recentActivity[${index}].agentId`);
    });
  }
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
}

function optionalString(value: unknown, label: string): void {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`${label} must be a string when present.`);
  }
}

function requirePositiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value as number;
}

function requireNonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return value as number;
}

function optionalNonNegativeInteger(value: unknown, label: string): void {
  if (value !== undefined) requireNonNegativeInteger(value, label);
}

function requireStringArray(value: unknown, label: string): void {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be an array of strings.`);
  }
}

function requireArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  return value;
}

function requireBoolean(value: unknown, label: string): void {
  if (typeof value !== "boolean") {
    throw new Error(`${label} must be a boolean.`);
  }
}

function requireOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new Error(`${label} must be one of: ${allowed.join(", ")}.`);
  }
  return value as T;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
