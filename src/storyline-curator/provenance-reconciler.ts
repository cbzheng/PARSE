import {
  type SemanticWorkerContext,
  type SemanticWorkerInvocationMetadata,
} from "./semantic-worker-coordinator";
import { WorkspaceResourceCatalog, type ResourceVersion } from "./resource-lineage";
import type { IntervalWindowRef, WotStorySegment } from "./interval-window";
import { applyJudgeProposal, currentIntentView, validateJudgeProposal } from "./rules";
import type {
  CuratorRunState,
  EvidenceAtom,
  EvidenceLocator,
  EvidenceLink,
  JudgeOperation,
  JudgeProposal,
  JudgeRequest,
  ObservationEnvelope,
  SemanticRevisionRef,
} from "./types";
import { NARRATIVE_AND_RELATIONSHIPS_PROMPT } from "../prompts/narrative-and-relationships";

export const PROVENANCE_RECONCILER_PROTOCOL = "storyline-provenance-reconciler/v3" as const;
export const PROVENANCE_DELTA_PROTOCOL = "storyline-provenance-delta/v3" as const;
export const PROVENANCE_REQUEST_MAX_BYTES = 64 * 1024;
export const PROVENANCE_REQUEST_MAX_CANDIDATES = 36;
export const PROVENANCE_STORY_MAX_SEGMENTS = 24;
export const PROVENANCE_STORY_MAX_SEGMENT_CHARS = 280;

const MAX_EVIDENCE_PER_REVISION = 3;
const MAX_RESOURCES_PER_REVISION = 2;
const MAX_EXCERPT_CHARS = 600;
const MAX_PRIOR_STORIES = 3;
const MAX_PRIOR_STORY_CHARS = 220;
const MAX_REQUEST_USER_PROMPT_CHARS = 2_000;
/**
 * Events carried for a window that produced no Outcome and no Rationale, so
 * the narration has something to read. Bounded because such a request has no
 * candidates, and `fitProvenanceRequest` cannot shed candidates to make room.
 */
const MAX_NARRATION_OBSERVATIONS = 30;

export type ProvenanceRole =
  | "insight" | "constraint" | "validation"
  | "enables" | "produces" | "composes" | "validates"
  | "informs" | "qualifies" | "contradicts";

export interface ProvenanceEntityDigest extends SemanticRevisionRef {
  title: string;
  summary: string;
  ordinal: number;
  changeSummary?: string;
  changed?: boolean;
  evidenceIds: string[];
  evidenceCursor?: number;
  resourceIds: string[];
  observationIds: string[];
}

export interface ProvenanceEvidenceContext {
  id: string;
  observationId: string;
  cursor: number;
  kind: string;
  authority: string;
  summary: string;
  locator?: EvidenceLocator;
  excerpt?: string;
  truncated?: boolean;
}

export interface ProvenanceResourceContext {
  id: string;
  logicalResourceId: string;
  ordinal: number;
  cursor: number;
  path: string;
  change: string;
  availability: string;
  sha256?: string;
  mediaType?: string;
  excerpt?: string;
}

export interface ProvenanceObservationContext {
  id: string;
  cursor: number;
  kind: string;
  status?: string;
  summary?: string;
  command?: string;
}

/** A worker-observed lead. The authoritative reconciler still decides it. */
export interface ProvenanceHint {
  from: SemanticRevisionRef;
  to: SemanticRevisionRef;
  role: ProvenanceRole;
  summary: string;
  evidenceIds: string[];
  source: "outcome_worker" | "rationale_worker";
}

export interface ProvenanceCandidateQueueItem {
  id: string;
  revisionIds: [string, string];
  signals: string[];
  hintIds: string[];
  enqueuedAtCursor: number;
  inputHash: string;
}

export interface ProvenanceCandidate {
  id: string;
  leftRevisionId: string;
  rightRevisionId: string;
  allowedRoles: ProvenanceRole[];
  evidenceIds: string[];
  signals: string[];
  hintIds: string[];
  candidateReason: string;
}

/** One entity newly created or revised inside the narrated window. */
export interface ProvenanceWindowEntity {
  entityId: string;
  revisionId: string;
  entityKind: "outcome" | "rationale";
  title: string;
  summary: string;
  changeSummary?: string;
}

/** Interval context for the narrative-first duty of the relation worker. */
export interface ProvenanceWindowContext {
  ordinal: number;
  fromCursor: number;
  toCursor: number;
  eventCount: number;
  open?: boolean;
  slots: Array<{ id: string; label: string; status: string }>;
  entities: ProvenanceWindowEntity[];
  priorStories: Array<{ ordinal: number; text: string }>;
}

export interface ProvenanceReconcileRequest {
  protocol: typeof PROVENANCE_RECONCILER_PROTOCOL;
  run: {
    id: string;
    trigger: "semantic_cycle" | "interval_boundary" | "terminal_drain";
    attempt: 1;
    throughCursor: number;
  };
  /** Present only with a window; bounded task framing for the narrative. */
  userPrompt?: string;
  /** Present in fixed-interval mode: the window this call must narrate. */
  window?: ProvenanceWindowContext;
  revisions: ProvenanceEntityDigest[];
  evidence: ProvenanceEvidenceContext[];
  resources: ProvenanceResourceContext[];
  observations: ProvenanceObservationContext[];
  hints: Array<ProvenanceHint & { id: string }>;
  candidates: ProvenanceCandidate[];
}

export interface ProvenanceDecision {
  candidateId: string;
  decision: "link" | "no_link" | "defer";
  fromRevisionId: string;
  toRevisionId: string;
  role: ProvenanceRole | "";
  summary: string;
  evidenceIds: string[];
}

/** Raw model story segment; the host resolves entity validity and revisions. */
export interface ProvenanceStorySegment {
  text: string;
  entityId?: string;
}

export interface ProvenanceDelta {
  protocol: typeof PROVENANCE_DELTA_PROTOCOL;
  story: ProvenanceStorySegment[];
  summary: string;
  decisions: ProvenanceDecision[];
  /**
   * What validation dropped on the way in: one line per unusable decision,
   * plus a line when candidates were left undecided. Present only when
   * something was salvaged, so a clean delta carries no field.
   */
  decisionDiagnostics?: string[];
  invocation?: SemanticWorkerInvocationMetadata;
}

export interface ProvenanceRelationDebt {
  candidateId: string;
  revisionIds: [string, string];
  reason: string;
  evidenceIds: string[];
  lastAttemptCursor: number;
  inputHash: string;
}

export interface ProvenanceReconciler {
  readonly name: string;
  readonly version: string;
  propose(request: ProvenanceReconcileRequest, context?: SemanticWorkerContext): Promise<ProvenanceDelta>;
}

export interface FrozenProvenanceChildRequest {
  readonly protocol: typeof PROVENANCE_RECONCILER_PROTOCOL;
  readonly forkTurns: "none";
  readonly instructions: string;
  readonly request: Readonly<ProvenanceReconcileRequest>;
  readonly responseSchema: Record<string, unknown>;
}

export interface ProvenanceChildResult {
  output: string | Record<string, unknown>;
  trace: readonly unknown[];
  metadata: {
    forkTurns: "none";
    childId?: string;
    model?: string;
    invocation?: SemanticWorkerInvocationMetadata;
  };
}

export type RunProvenanceChild = (
  request: FrozenProvenanceChildRequest,
  context?: SemanticWorkerContext,
) => Promise<ProvenanceChildResult>;

const NON_EMPTY = { type: "string", minLength: 1 } as const;
export const PROVENANCE_RECONCILER_SCHEMA: Record<string, unknown> = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  required: ["protocol", "story", "summary", "decisions"],
  properties: {
    protocol: { type: "string", const: PROVENANCE_DELTA_PROTOCOL },
    story: {
      type: "array",
      maxItems: PROVENANCE_STORY_MAX_SEGMENTS,
      items: {
        type: "object",
        additionalProperties: false,
        // Structured-output strict mode requires every property to be
        // required; an empty entityId is how a plain prose segment is spelled.
        required: ["text", "entityId"],
        properties: {
          text: { type: "string", minLength: 1, maxLength: PROVENANCE_STORY_MAX_SEGMENT_CHARS },
          entityId: { type: "string" },
        },
      },
    },
    summary: NON_EMPTY,
    decisions: {
      type: "array",
      maxItems: PROVENANCE_REQUEST_MAX_CANDIDATES,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["candidateId", "decision", "fromRevisionId", "toRevisionId", "role", "summary", "evidenceIds"],
        properties: {
          candidateId: NON_EMPTY,
          decision: { type: "string", enum: ["link", "no_link", "defer"] },
          fromRevisionId: { type: "string" },
          toRevisionId: { type: "string" },
          role: { type: "string", enum: ["", "insight", "constraint", "validation", "enables", "produces", "composes", "validates", "informs", "qualifies", "contradicts"] },
          summary: NON_EMPTY,
          evidenceIds: { type: "array", items: NON_EMPTY },
        },
      },
    },
  },
};

export class StatelessProvenanceReconciler implements ProvenanceReconciler {
  readonly name: string;
  readonly version: string;

  constructor(private readonly runChild: RunProvenanceChild, options: { name?: string; version?: string } = {}) {
    this.name = options.name ?? "stateless-provenance-reconciler";
    this.version = options.version ?? "2";
  }

  async propose(request: ProvenanceReconcileRequest, context: SemanticWorkerContext = {}): Promise<ProvenanceDelta> {
    validateProvenanceRequest(request);
    const result = await this.runChild({
      protocol: PROVENANCE_RECONCILER_PROTOCOL,
      forkTurns: "none",
      instructions: NARRATIVE_AND_RELATIONSHIPS_PROMPT,
      request: structuredClone(request),
      responseSchema: PROVENANCE_RECONCILER_SCHEMA,
    }, context);
    if (result.metadata.forkTurns !== "none") throw new Error("Provenance child must use forkTurns=none.");
    const parsed = typeof result.output === "string" ? JSON.parse(result.output) : result.output;
    const delta = validateProvenanceDelta(parsed, request);
    return result.metadata.invocation ? { ...delta, invocation: result.metadata.invocation } : delta;
  }
}

export function enqueueProvenanceHints(state: CuratorRunState, hints: readonly ProvenanceHint[]): void {
  state.provenanceHints ??= [];
  for (const hint of hints) {
    const id = hintId(hint);
    if (!state.provenanceHints.some((item) => item.id === id)) {
      state.provenanceHints.push({ id, ...structuredClone(hint) });
    }
  }
}

/**
 * Refresh the persistent candidate queue, then materialize one bounded request.
 * Items are removed only when applyProvenanceDelta records a disposition.
 */
export function buildProvenanceRequest(options: {
  state: CuratorRunState;
  changedRevisionIds: readonly string[];
  finish?: boolean;
  /** Fixed-interval mode: the closed window this call must also narrate. */
  window?: IntervalWindowRef;
}): ProvenanceReconcileRequest | undefined {
  const { state } = options;
  const allRevisions = semanticRevisionDigests(state, new Set(options.changedRevisionIds));
  const revisionById = new Map(allRevisions.map((item) => [item.revisionId, item]));
  state.provenanceCandidateQueue = (state.provenanceCandidateQueue ?? [])
    .filter((item) => item.revisionIds.every((id) => revisionById.has(id)));
  state.provenanceRelationDebt = (state.provenanceRelationDebt ?? [])
    .filter((item) => item.revisionIds.every((id) => revisionById.has(id)));
  state.provenanceHints = (state.provenanceHints ?? [])
    .filter((item) => revisionById.has(item.from.revisionId) && revisionById.has(item.to.revisionId));
  refreshCandidateQueue(state, allRevisions, options.changedRevisionIds);
  const queue = [...(state.provenanceCandidateQueue ?? [])]
    .sort((left, right) => queueScore(right) - queueScore(left)
      || left.enqueuedAtCursor - right.enqueuedAtCursor
      || left.id.localeCompare(right.id));
  const window = options.window
    ? windowContext(state, options.window, options.changedRevisionIds, revisionById)
    : undefined;
  // A closed window is always narrated, even when it produced no Outcome and
  // no Rationale. Skipping those windows left the board opening at "Summary
  // 03" with the run's first minutes — setup, searches, reading — missing
  // entirely, which reads as a gap rather than as quiet work. With no
  // entities there is nothing to link, so the call narrates only, from the
  // window's own observations (see materializeRequest).
  if (queue.length === 0 && !window) return undefined;

  const selected = queue.slice(0, PROVENANCE_REQUEST_MAX_CANDIDATES);
  const request = materializeRequest(state, allRevisions, selected, Boolean(options.finish), window);
  const fitted = fitProvenanceRequest(request);
  if (!fitted) return undefined;
  validateProvenanceRequest(fitted);
  return fitted;
}

function windowContext(
  state: CuratorRunState,
  window: IntervalWindowRef,
  changedRevisionIds: readonly string[],
  revisionById: ReadonlyMap<string, ProvenanceEntityDigest>,
): ProvenanceWindowContext {
  const entities = new Map<string, ProvenanceWindowEntity>();
  for (const revisionId of changedRevisionIds) {
    const digest = revisionById.get(revisionId);
    if (!digest) continue;
    entities.set(digest.entityId, {
      entityId: digest.entityId,
      revisionId: digest.revisionId,
      entityKind: digest.entityKind,
      title: digest.title,
      summary: digest.summary,
      ...(digest.changeSummary ? { changeSummary: digest.changeSummary } : {}),
    });
  }
  const slots = state.skeletonRevisions.at(-1)?.slots ?? [];
  return {
    ordinal: window.ordinal,
    fromCursor: window.fromCursor,
    toCursor: window.toCursor,
    eventCount: window.eventCount,
    ...(window.open ? { open: true } : {}),
    slots: slots.map((slot) => ({
      id: slot.slotId,
      label: slot.label,
      status: slot.status,
    })),
    entities: [...entities.values()],
    priorStories: (state.intervalStories ?? [])
      .slice(-MAX_PRIOR_STORIES)
      .map((story) => ({
        ordinal: story.ordinal,
        text: story.story.map((segment) => segment.text).join("").replace(/\s+/gu, " ").trim()
          .slice(0, MAX_PRIOR_STORY_CHARS),
      })),
  };
}

function refreshCandidateQueue(
  state: CuratorRunState,
  revisions: readonly ProvenanceEntityDigest[],
  changedRevisionIds: readonly string[],
): void {
  state.provenanceCandidateQueue ??= [];
  state.provenanceRelationReceipts ??= [];
  const queued = new Set(state.provenanceCandidateQueue.map((item) => item.id));
  const receipts = new Set(state.provenanceRelationReceipts);
  const existing = relationEndpointKeys(state);
  const changed = new Set(changedRevisionIds);
  const latest = new Map(revisions.map((item) => [item.revisionId, item]));
  const hints = state.provenanceHints ?? [];
  const hintByPair = new Map<string, typeof hints>();
  for (const hint of hints) {
    const key = pairKey(hint.from.revisionId, hint.to.revisionId);
    hintByPair.set(key, [...(hintByPair.get(key) ?? []), hint]);
  }

  const proposedPairs = new Set<string>();
  for (const left of revisions) {
    if (!changed.has(left.revisionId)) continue;
    for (const right of revisions) {
      if (left.revisionId === right.revisionId) continue;
      proposedPairs.add(pairKey(left.revisionId, right.revisionId));
    }
  }
  for (const key of hintByPair.keys()) proposedPairs.add(key);
  for (const item of state.provenanceRelationDebt ?? []) proposedPairs.add(pairKey(...item.revisionIds));

  for (const key of proposedPairs) {
    const [leftId, rightId] = key.split("::");
    const left = latest.get(leftId);
    const right = latest.get(rightId);
    if (!left || !right || left.entityId === right.entityId || existing.has(key)) continue;
    const signals = candidateSignals(state, left, right, hintByPair.get(key) ?? []);
    if (signals.length === 0) continue;
    const id = `relation-candidate-${simpleHash(key)}`;
    if (queued.has(id) || receipts.has(id)) continue;
    const hintIds = (hintByPair.get(key) ?? []).map((hint) => hint.id);
    state.provenanceCandidateQueue.push({
      id,
      revisionIds: [leftId, rightId],
      signals,
      hintIds,
      enqueuedAtCursor: state.lastCursor,
      inputHash: simpleHash(JSON.stringify({ key, signals, hintIds })),
    });
    queued.add(id);
  }
}

function materializeRequest(
  state: CuratorRunState,
  allRevisions: readonly ProvenanceEntityDigest[],
  queue: readonly ProvenanceCandidateQueueItem[],
  finish: boolean,
  window?: ProvenanceWindowContext,
): ProvenanceReconcileRequest {
  const selectedRevisionIds = new Set([
    ...queue.flatMap((item) => item.revisionIds),
    ...(window?.entities ?? []).map((entity) => entity.revisionId),
  ]);
  const revisions = allRevisions.filter((item) => selectedRevisionIds.has(item.revisionId));
  const revisionById = new Map(revisions.map((item) => [item.revisionId, item]));
  const hints = (state.provenanceHints ?? []).filter((hint) => queue.some((item) => item.hintIds.includes(hint.id)));
  const evidenceIds = new Set([
    ...revisions.flatMap((item) => item.evidenceIds),
    ...hints.flatMap((item) => item.evidenceIds),
  ]);
  const resourceIds = new Set(revisions.flatMap((item) => item.resourceIds));
  const observationIds = new Set(revisions.flatMap((item) => item.observationIds));
  // A window with entities is narrated from those entities; the observations
  // it carries are the ones its revisions cite. A window with none has
  // nothing else to go on, so it carries its own events instead — otherwise
  // the worker is asked to narrate an empty request and can only invent.
  const windowObservations = window && window.entities.length === 0
    ? narrationObservations(state, window)
    : [];
  return {
    protocol: PROVENANCE_RECONCILER_PROTOCOL,
    run: {
      id: state.runId,
      trigger: finish ? "terminal_drain" : window ? "interval_boundary" : "semantic_cycle",
      attempt: 1,
      throughCursor: state.lastCursor,
    },
    ...(window ? {
      userPrompt: state.userPrompt.replace(/\s+/gu, " ").trim().slice(0, MAX_REQUEST_USER_PROMPT_CHARS),
      window,
    } : {}),
    revisions,
    evidence: state.evidenceAtoms.filter((atom) => evidenceIds.has(atom.id)).map(evidenceContext),
    resources: resourceContexts(state).filter((item) => resourceIds.has(item.id)),
    observations: [
      ...state.observations.filter((item) => observationIds.has(item.id)).map(observationContext),
      ...windowObservations,
    ],
    hints: hints.map((item) => structuredClone(item)),
    candidates: queue.map((item) => {
      const left = revisionById.get(item.revisionIds[0])!;
      const right = revisionById.get(item.revisionIds[1])!;
      return {
        id: item.id,
        leftRevisionId: left.revisionId,
        rightRevisionId: right.revisionId,
        allowedRoles: allowedRoles(left.entityKind, right.entityKind),
        evidenceIds: [...new Set([
          ...left.evidenceIds,
          ...right.evidenceIds,
          ...hints.filter((hint) => item.hintIds.includes(hint.id)).flatMap((hint) => hint.evidenceIds),
        ])],
        signals: [...item.signals],
        hintIds: [...item.hintIds],
        candidateReason: candidateReason(item.signals),
      };
    }),
  };
}

function fitProvenanceRequest(request: ProvenanceReconcileRequest): ProvenanceReconcileRequest | undefined {
  let current = structuredClone(request);
  const size = (): number => Buffer.byteLength(JSON.stringify(current), "utf8");
  while (size() > PROVENANCE_REQUEST_MAX_BYTES) {
    const evidenceIndex = current.evidence.findIndex((item) => item.excerpt);
    if (evidenceIndex >= 0) {
      delete current.evidence[evidenceIndex].excerpt;
      current.evidence[evidenceIndex].truncated = true;
      continue;
    }
    const resourceIndex = current.resources.findIndex((item) => item.excerpt);
    if (resourceIndex >= 0) {
      delete current.resources[resourceIndex].excerpt;
      continue;
    }
    if (current.window && current.window.priorStories.length > 0) {
      current.window.priorStories = [];
      continue;
    }
    // With one candidate or none there is nothing left to shed but the
    // events, and a narrate-only request has no candidates at all: halving
    // them keeps the window narratable instead of dropping its story.
    if (current.candidates.length <= 1 && current.observations.length > 4) {
      current.observations = current.observations.slice(
        0,
        Math.max(4, Math.floor(current.observations.length / 2)),
      );
      continue;
    }
    if (current.candidates.length <= 1) return undefined;
    current.candidates.pop();
    current = pruneRequestContext(current);
  }
  return current;
}

function pruneRequestContext(request: ProvenanceReconcileRequest): ProvenanceReconcileRequest {
  const revisionIds = new Set([
    ...request.candidates.flatMap((item) => [item.leftRevisionId, item.rightRevisionId]),
    ...(request.window?.entities ?? []).map((entity) => entity.revisionId),
  ]);
  const revisions = request.revisions.filter((item) => revisionIds.has(item.revisionId));
  const evidenceIds = new Set(revisions.flatMap((item) => item.evidenceIds));
  const resourceIds = new Set(revisions.flatMap((item) => item.resourceIds));
  const observationIds = new Set(revisions.flatMap((item) => item.observationIds));
  const hintIds = new Set(request.candidates.flatMap((item) => item.hintIds));
  return {
    ...request,
    revisions,
    evidence: request.evidence.filter((item) => evidenceIds.has(item.id)),
    resources: request.resources.filter((item) => resourceIds.has(item.id)),
    observations: request.observations.filter((item) => observationIds.has(item.id)),
    hints: request.hints.filter((item) => hintIds.has(item.id)),
  };
}

export function applyProvenanceDelta(
  state: CuratorRunState,
  request: ProvenanceReconcileRequest,
  delta: ProvenanceDelta,
  options: {
    /**
     * Interval-narrative constraint: entity ids named by the accepted story.
     * A link whose endpoints are not both named is demoted to relation debt
     * (retryable) instead of being accepted, keeping the narrated board and
     * the relation graph consistent.
     */
    storyEntityIds?: ReadonlySet<string>;
  } = {},
): { accepted: number; deferred: number; rejected: number; undecided: number; diagnostics: string[] } {
  const normalized = validateProvenanceDelta(delta, request);
  const candidateById = new Map(request.candidates.map((candidate) => [candidate.id, candidate]));
  state.provenanceRelationDebt ??= [];
  state.provenanceCandidateQueue ??= [];
  state.provenanceRelationReceipts ??= [];
  let accepted = 0;
  let deferred = 0;
  let rejected = 0;
  for (const decision of normalized.decisions) {
    const candidate = candidateById.get(decision.candidateId)!;
    state.provenanceRelationDebt = state.provenanceRelationDebt.filter((item) => item.candidateId !== candidate.id);
    if (decision.decision === "no_link") {
      disposeCandidate(state, candidate);
      continue;
    }
    if (decision.decision === "defer") {
      state.provenanceRelationDebt.push(debt(candidate, decision.summary, request.run.throughCursor));
      deferred += 1;
      continue;
    }
    if (options.storyEntityIds) {
      const [from, to] = decisionEndpoints(request, candidate, decision);
      if (!options.storyEntityIds.has(from.entityId) || !options.storyEntityIds.has(to.entityId)) {
        state.provenanceRelationDebt.push(debt(
          candidate,
          "Both link endpoints must be named in the interval story.",
          request.run.throughCursor,
        ));
        rejected += 1;
        continue;
      }
    }
    const semanticError = relationSemanticError(request, candidate, decision);
    if (semanticError) {
      state.provenanceRelationDebt.push(debt(candidate, semanticError, request.run.throughCursor));
      rejected += 1;
      continue;
    }
    const operation = relationOperation(request, candidate, decision);
    const evidenceIds = new Set(decision.evidenceIds);
    const proposal: JudgeProposal = {
      protocol: "storyline-semantic-judge/v3",
      summary: decision.summary,
      operations: [operation],
    };
    const validation = validateJudgeProposal(state, relationJudgeRequest(state, request, evidenceIds), proposal);
    if (!validation.valid) {
      state.provenanceRelationDebt.push(debt(candidate, validation.errors.join(" "), request.run.throughCursor));
      rejected += 1;
      continue;
    }
    applyJudgeProposal(state, relationJudgeRequest(state, request, evidenceIds), proposal);
    disposeCandidate(state, candidate);
    accepted += 1;
  }
  // A candidate whose decision was dropped, or that the worker never answered,
  // is recorded as debt so the board can say why nothing was decided about it.
  // It stays in the candidate queue either way and is offered again.
  const decided = new Set(normalized.decisions.map((item) => item.candidateId));
  let undecided = 0;
  for (const candidate of request.candidates) {
    if (decided.has(candidate.id)) continue;
    state.provenanceRelationDebt = state.provenanceRelationDebt.filter(
      (item) => item.candidateId !== candidate.id,
    );
    state.provenanceRelationDebt.push(debt(
      candidate,
      "No usable decision was returned for this candidate.",
      request.run.throughCursor,
    ));
    undecided += 1;
  }
  return { accepted, deferred, rejected, undecided, diagnostics: normalized.decisionDiagnostics ?? [] };
}

function disposeCandidate(state: CuratorRunState, candidate: ProvenanceCandidate): void {
  state.provenanceCandidateQueue = (state.provenanceCandidateQueue ?? []).filter((item) => item.id !== candidate.id);
  state.provenanceHints = (state.provenanceHints ?? []).filter((item) => !candidate.hintIds.includes(item.id));
  if (!(state.provenanceRelationReceipts ?? []).includes(candidate.id)) state.provenanceRelationReceipts!.push(candidate.id);
}

function relationSemanticError(
  request: ProvenanceReconcileRequest,
  candidate: ProvenanceCandidate,
  decision: ProvenanceDecision,
): string | undefined {
  const [from, to] = decisionEndpoints(request, candidate, decision);
  const role = decision.role;
  const directionAllowed = from.entityKind === "outcome" && to.entityKind === "outcome"
    ? ["enables", "produces", "composes", "validates"].includes(role)
    : from.entityKind === "rationale" && to.entityKind === "outcome"
      ? ["insight", "constraint", "validation"].includes(role)
      : ["informs", "qualifies", "contradicts"].includes(role);
  if (!directionAllowed) return `Role ${role} is incompatible with ${from.entityKind} → ${to.entityKind}.`;
  const prospective: ProvenanceRole[] = ["insight", "constraint", "enables", "produces", "composes", "informs"];
  if (prospective.includes(role as ProvenanceRole)
    && from.evidenceCursor !== undefined && to.evidenceCursor !== undefined
    && from.evidenceCursor > to.evidenceCursor) {
    return `Role ${role} requires source evidence no later than its target; discovery order was ignored.`;
  }
  return undefined;
}

export function validateProvenanceDelta(value: unknown, request: ProvenanceReconcileRequest): ProvenanceDelta {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Provenance delta must be an object.");
  const root = value as Record<string, unknown>;
  if (root.protocol !== PROVENANCE_DELTA_PROTOCOL) throw new Error("Provenance delta protocol is invalid.");
  if (typeof root.summary !== "string" || !root.summary.trim()) throw new Error("Provenance delta summary is required.");
  if (!Array.isArray(root.decisions)) throw new Error("Provenance delta decisions must be an array.");
  // Story segments are structurally salvaged rather than rejected: a bad
  // narrative must never cost the run its relation decisions.
  const rawStory = Array.isArray(root.story) ? root.story : [];
  const story = rawStory.flatMap((raw): ProvenanceStorySegment[] => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const segment = raw as Record<string, unknown>;
    if (typeof segment.text !== "string") return [];
    const text = segment.text.replace(/\s+/gu, " ").slice(0, PROVENANCE_STORY_MAX_SEGMENT_CHARS);
    if (!text.trim()) return [];
    const entityId = typeof segment.entityId === "string" && segment.entityId.trim()
      ? segment.entityId.trim()
      : undefined;
    return [{ text, ...(entityId ? { entityId } : {}) }];
  }).slice(0, PROVENANCE_STORY_MAX_SEGMENTS);
  const candidates = new Map(request.candidates.map((item) => [item.id, item]));
  const seen = new Set<string>();
  // Decisions are salvaged one at a time, for the same reason the story above
  // is: each decision stands on its own candidate, so a slip in one of them —
  // a mistyped candidate id, a role the candidate does not allow — says
  // nothing about the others. Rejecting the batch used to cost the window its
  // whole narrative and every good link in it, and about one relation batch in
  // ten arrives with exactly one such slip. A dropped decision leaves its
  // candidate undecided, which is already a state the run knows how to carry:
  // it stays queued and comes back in the next window.
  const decisionDiagnostics: string[] = [];
  const drop = (index: number, reason: string): ProvenanceDecision[] => {
    decisionDiagnostics.push(`Dropped decisions[${index}]: ${reason}`);
    return [];
  };
  const decisions = root.decisions.flatMap((raw, index): ProvenanceDecision[] => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return drop(index, "not an object.");
    const item = raw as Record<string, unknown>;
    const candidateId = String(item.candidateId ?? "");
    const candidate = candidates.get(candidateId);
    if (!candidate || seen.has(candidateId)) return drop(index, "unknown or duplicate candidate.");
    const decision = item.decision;
    if (decision !== "link" && decision !== "no_link" && decision !== "defer") return drop(index, "decision is invalid.");
    const fromRevisionId = String(item.fromRevisionId ?? "");
    const toRevisionId = String(item.toRevisionId ?? "");
    const endpointIds = new Set([candidate.leftRevisionId, candidate.rightRevisionId]);
    const role = String(item.role ?? "") as ProvenanceDecision["role"];
    const summary = String(item.summary ?? "").trim();
    const evidenceIds = Array.isArray(item.evidenceIds) ? item.evidenceIds.map(String) : [];
    if (!summary || summary.length > 240) return drop(index, "summary is invalid.");
    if (decision === "link") {
      if (!endpointIds.has(fromRevisionId) || !endpointIds.has(toRevisionId) || fromRevisionId === toRevisionId) {
        return drop(index, "link does not use both candidate endpoints.");
      }
      if (!candidate.allowedRoles.includes(role as ProvenanceRole)) return drop(index, "role is incompatible.");
      if (evidenceIds.length === 0 || evidenceIds.some((id) => !candidate.evidenceIds.includes(id))) {
        return drop(index, "evidenceIds are invalid.");
      }
      seen.add(candidateId);
      return [{ candidateId, decision, fromRevisionId, toRevisionId, role, summary, evidenceIds }];
    }
    seen.add(candidateId);
    return [{ candidateId, decision, fromRevisionId: "", toRevisionId: "", role: "", summary, evidenceIds: [] }];
  });
  // Coverage is reported rather than enforced: an undecided candidate is
  // carried as relation debt, not a reason to discard the decisions that did
  // arrive.
  if (seen.size !== candidates.size) {
    decisionDiagnostics.push(`${candidates.size - seen.size} of ${candidates.size} candidates were left undecided.`);
  }
  return {
    protocol: PROVENANCE_DELTA_PROTOCOL,
    story,
    summary: root.summary,
    decisions,
    ...(decisionDiagnostics.length ? { decisionDiagnostics } : {}),
  };
}

/**
 * Resolve the accepted interval narrative for a window: salvage the worker's
 * story, or fall back to a deterministic account of the window's entities so
 * the board still gets a period narrative when the model's story is unusable.
 */
export function extractIntervalStory(
  window: ProvenanceWindowContext,
  delta: ProvenanceDelta | undefined,
  validEntityIds: ReadonlySet<string>,
  /**
   * Revision id → entity id. The request carries both kinds of identifier and
   * the decisions below the story are addressed by revision, so a worker that
   * tags a story segment with the revision id is making an addressing slip,
   * not naming something else; resolving it keeps a good narrative (and the
   * links it authorizes) instead of dropping the run to the fallback.
   */
  entityByRevision: ReadonlyMap<string, string> = new Map(),
): { story: WotStorySegment[]; origin: "worker" | "fallback" } | undefined {
  const revisionByEntity = new Map(window.entities.map((entity) => [entity.entityId, entity.revisionId]));
  const salvaged = (delta?.story ?? []).flatMap((segment): WotStorySegment[] => {
    if (!segment.text.trim()) return [];
    const tagged = segment.entityId?.trim();
    const resolved = tagged && validEntityIds.has(tagged)
      ? { entityId: tagged, revisionId: revisionByEntity.get(tagged) }
      : tagged && entityByRevision.has(tagged)
        ? { entityId: entityByRevision.get(tagged) as string, revisionId: tagged }
        : undefined;
    return [{
      text: segment.text,
      ...(resolved?.entityId ? { entityId: resolved.entityId } : {}),
      ...(resolved?.revisionId ? { revisionId: resolved.revisionId } : {}),
    }];
  });
  if (salvaged.length > 0) return { story: salvaged, origin: "worker" };
  if (window.entities.length === 0) return undefined;
  const fallback: WotStorySegment[] = [
    { text: "In this period the assistant worked on " },
  ];
  window.entities.forEach((entity, index) => {
    if (index > 0) {
      fallback.push({ text: index === window.entities.length - 1 ? " and " : ", " });
    }
    fallback.push({ text: entity.title, entityId: entity.entityId, revisionId: entity.revisionId });
  });
  fallback.push({ text: "." });
  return { story: fallback, origin: "fallback" };
}

function validateProvenanceRequest(request: ProvenanceReconcileRequest): void {
  if (request.protocol !== PROVENANCE_RECONCILER_PROTOCOL) throw new Error("Provenance request protocol is invalid.");
  const minimumCandidates = request.window ? 0 : 1;
  if (request.candidates.length < minimumCandidates || request.candidates.length > PROVENANCE_REQUEST_MAX_CANDIDATES) {
    throw new Error(`Provenance request requires ${minimumCandidates}-${PROVENANCE_REQUEST_MAX_CANDIDATES} candidates.`);
  }
  if (Buffer.byteLength(JSON.stringify(request), "utf8") > PROVENANCE_REQUEST_MAX_BYTES) {
    throw new Error("Provenance request exceeds 64 KiB.");
  }
}

function semanticRevisionDigests(state: CuratorRunState, changed: ReadonlySet<string>): ProvenanceEntityDigest[] {
  const evidenceById = new Map(state.evidenceAtoms.map((atom) => [atom.id, atom]));
  const resourcesByOutcome = resourcesForOutcomes(state);
  return [
    ...state.outcomes.flatMap((entity) => entity.revisions.slice(-1).map((revision) => digest(
      "outcome", entity.id, revision.id, entity.name, revision.result, revision.ordinal,
      revision.changeReason, revision.evidenceLinks, evidenceById,
      resourcesByOutcome.get(entity.id) ?? [], changed.has(revision.id),
    ))),
    ...state.rationales.flatMap((entity) => entity.revisions.slice(-1).map((revision) => digest(
      "rationale", entity.id, revision.id, entity.name, revision.contribution, revision.ordinal,
      revision.changeReason, revision.evidenceLinks, evidenceById, [], changed.has(revision.id),
    ))),
  ];
}

function digest(
  entityKind: "outcome" | "rationale", entityId: string, revisionId: string,
  title: string, summary: string, ordinal: number, changeReason: string | undefined,
  links: readonly EvidenceLink[], evidenceById: Map<string, EvidenceAtom>,
  resources: readonly ResourceVersion[], changed: boolean,
): ProvenanceEntityDigest {
  const atoms = links.flatMap((link) => evidenceById.get(link.atomId) ?? []).slice(0, MAX_EVIDENCE_PER_REVISION);
  const cursors = atoms.map((atom) => atom.cursor);
  const changeSummary = ordinal > 1 && changeReason?.trim() ? changeReason.trim().slice(0, 160) : undefined;
  return {
    entityKind, entityId, revisionId, title: title.slice(0, 96), summary: summary.slice(0, 260), ordinal,
    ...(changed ? { changed: true } : {}),
    ...(changed && changeSummary ? { changeSummary } : {}),
    evidenceIds: atoms.map((atom) => atom.id),
    ...(cursors.length ? { evidenceCursor: Math.min(...cursors) } : {}),
    resourceIds: resources.slice(0, MAX_RESOURCES_PER_REVISION).map((item) => item.id),
    observationIds: [...new Set(atoms.map((atom) => atom.observationId))],
  };
}

function resourcesForOutcomes(state: CuratorRunState): Map<string, ResourceVersion[]> {
  const catalog = new WorkspaceResourceCatalog(state.resourceCatalog);
  const result = new Map<string, ResourceVersion[]>();
  for (const [outcomeId, presentations] of Object.entries(state.outcomePresentations ?? {})) {
    const latest = presentations.at(-1);
    const versions = (latest?.resources ?? []).flatMap((resource) => {
      const version = resource.logicalResourceId ? catalog.resolve(resource.logicalResourceId, state.lastCursor) : undefined;
      return version ? [version] : [];
    });
    result.set(outcomeId, versions);
  }
  return result;
}

function resourceContexts(state: CuratorRunState): ProvenanceResourceContext[] {
  const versions = (state.resourceCatalog?.threads ?? []).flatMap((thread) => thread.versions.slice(-1));
  const evidenceByPath = new Map<string, EvidenceAtom>();
  for (const atom of state.evidenceAtoms) if (atom.locator?.path) evidenceByPath.set(atom.locator.path, atom);
  return versions.map((version) => {
    const atom = evidenceByPath.get(version.path);
    const excerpt = safeExcerpt(atom);
    return {
      id: version.id,
      logicalResourceId: version.logicalResourceId,
      ordinal: version.ordinal,
      cursor: version.cursor,
      path: version.path,
      change: version.change,
      availability: version.availability,
      ...(version.sha256 ? { sha256: version.sha256 } : {}),
      ...(version.mediaType ? { mediaType: version.mediaType } : {}),
      ...(excerpt ? { excerpt } : {}),
    };
  });
}

function evidenceContext(atom: EvidenceAtom): ProvenanceEvidenceContext {
  const excerpt = safeExcerpt(atom);
  return {
    id: atom.id,
    observationId: atom.observationId,
    cursor: atom.cursor,
    kind: atom.kind,
    authority: atom.authority,
    summary: atom.summary.slice(0, 300),
    ...(atom.locator ? { locator: structuredClone(atom.locator) } : {}),
    ...(excerpt ? { excerpt } : {}),
    ...(atom.truncated || (atom.content?.length ?? 0) > MAX_EXCERPT_CHARS ? { truncated: true } : {}),
  };
}

function observationContext(observation: ObservationEnvelope): ProvenanceObservationContext {
  const command = observation.evidenceAtoms
    ?.filter((atom) => !atom.redacted)
    .map((atom) => atom.locator?.command)
    .find(Boolean);
  return {
    id: observation.id,
    cursor: observation.cursor,
    kind: observation.kind,
    ...(observation.status ? { status: observation.status } : {}),
    ...(observation.summary ? { summary: observation.summary.slice(0, 300) } : {}),
    ...(command ? { command: command.slice(0, 600) } : {}),
  };
}

/**
 * The events of a window that produced nothing durable, as the narration's
 * only material. Events with no summary and no command say nothing a reader
 * could use, and the adapter reports a command twice (once on issue, once on
 * completion), so consecutive repeats collapse. The head of the window is
 * kept rather than a sample: these windows are short, and a reader wants the
 * order the work happened in.
 */
function narrationObservations(
  state: CuratorRunState,
  window: ProvenanceWindowContext,
): ProvenanceObservationContext[] {
  const kept: ProvenanceObservationContext[] = [];
  for (const observation of state.observations) {
    if (observation.cursor < window.fromCursor || observation.cursor > window.toCursor) continue;
    const context = observationContext(observation);
    if (!context.summary && !context.command) continue;
    const previous = kept.at(-1);
    if (
      previous
      && previous.kind === context.kind
      && previous.summary === context.summary
      && previous.command === context.command
    ) continue;
    kept.push(context);
    if (kept.length >= MAX_NARRATION_OBSERVATIONS) break;
  }
  return kept;
}

function safeExcerpt(atom: EvidenceAtom | undefined): string | undefined {
  if (!atom || atom.redacted || !atom.content?.trim()) return undefined;
  const mediaType = atom.locator?.mediaType?.toLowerCase();
  if (mediaType && !(
    mediaType.startsWith("text/")
    && mediaType !== "text/html"
    || mediaType === "application/json"
    || mediaType === "application/javascript"
    || mediaType === "application/xml"
  )) return undefined;
  if (atom.content.includes("\u0000")) return undefined;
  return atom.content.trim().slice(0, MAX_EXCERPT_CHARS);
}

function candidateSignals(
  state: CuratorRunState,
  left: ProvenanceEntityDigest,
  right: ProvenanceEntityDigest,
  hints: ReadonlyArray<ProvenanceHint & { id: string }>,
): string[] {
  const signals: string[] = [];
  if (hints.length) signals.push("entity_worker_hint");
  if (left.evidenceIds.some((id) => right.evidenceIds.includes(id))) signals.push("shared_evidence");
  if (left.observationIds.some((id) => right.observationIds.includes(id))) signals.push("shared_observation");
  if (sharesResourceLineage(state, left, right)) signals.push("logical_resource_lineage");
  if (matchingReference(state, left, right)) signals.push("matching_reference");
  return signals;
}

function sharesResourceLineage(
  state: CuratorRunState,
  left: ProvenanceEntityDigest,
  right: ProvenanceEntityDigest,
): boolean {
  const logicalByVersion = new Map((state.resourceCatalog?.threads ?? []).flatMap((thread) =>
    thread.versions.map((version) => [version.id, version.logicalResourceId] as const)
  ));
  const leftIds = new Set(left.resourceIds.map((id) => logicalByVersion.get(id)).filter(Boolean));
  return right.resourceIds.some((id) => leftIds.has(logicalByVersion.get(id)));
}

function matchingReference(state: CuratorRunState, left: ProvenanceEntityDigest, right: ProvenanceEntityDigest): boolean {
  const evidence = new Map(state.evidenceAtoms.map((atom) => [atom.id, atom]));
  const refs = (revision: ProvenanceEntityDigest): Set<string> => new Set(revision.evidenceIds.flatMap((id) => {
    const atom = evidence.get(id);
    return [
      atom?.locator?.path,
      atom?.locator?.command,
      ...extractReferences(atom?.locator?.command),
      ...extractReferences(atom?.summary),
      ...extractReferences(atom?.content),
    ]
      .filter((item): item is string => Boolean(item))
      .map(normalizeReference);
  }));
  const leftRefs = refs(left);
  return [...refs(right)].some((item) => leftRefs.has(item));
}

function extractReferences(value: string | undefined): string[] {
  return value?.match(/https?:\/\/[^\s)'"<>]+|(?:[\w.-]+\/)+[\w.-]+/g)?.slice(0, 8) ?? [];
}

function normalizeReference(value: string): string {
  return value.trim().replace(/[),.;]+$/, "").toLowerCase();
}

function candidateReason(signals: readonly string[]): string {
  if (signals.includes("entity_worker_hint")) return "An entity worker identified a provisional delivery-to-delivery connection; verify it against evidence.";
  if (signals.includes("shared_observation")) return "Both revisions are grounded in the same observable event.";
  if (signals.includes("logical_resource_lineage")) return "Both revisions bind the same logical resource lineage.";
  if (signals.includes("matching_reference")) return "The revisions contain a matching canonical path, URL, or command reference.";
  if (signals.includes("shared_evidence")) return "The revisions cite shared evidence.";
  return "The revisions share explicit observable lineage that may establish a one-hop relation.";
}

function queueScore(item: ProvenanceCandidateQueueItem): number {
  const weights: Record<string, number> = {
    entity_worker_hint: 100,
    shared_observation: 80,
    shared_evidence: 75,
    logical_resource_lineage: 70,
    matching_reference: 60,
  };
  return item.signals.reduce((sum, signal) => sum + (weights[signal] ?? 0), 0);
}

function allowedRoles(left: "outcome" | "rationale", right: "outcome" | "rationale"): ProvenanceRole[] {
  if (left === "outcome" && right === "outcome") return ["enables", "produces", "composes", "validates"];
  if (left === "rationale" && right === "rationale") return ["informs", "qualifies", "contradicts"];
  return ["insight", "constraint", "validation", "informs", "qualifies", "contradicts"];
}

function relationEndpointKeys(state: CuratorRunState): Set<string> {
  return new Set([
    ...state.causalRelations.map((relation) => pairKey(relation.from.revisionId, relation.to.revisionId)),
    ...state.rationaleRelations.flatMap((relation) => {
      const from = state.rationales.find((item) => item.id === relation.fromRationaleId)?.revisions.at(-1)?.id;
      const to = state.rationales.find((item) => item.id === relation.toRationaleId)?.revisions.at(-1)?.id;
      return from && to ? [pairKey(from, to)] : [];
    }),
  ]);
}

function revisionById(request: ProvenanceReconcileRequest, id: string): ProvenanceEntityDigest {
  const revision = request.revisions.find((item) => item.revisionId === id);
  if (!revision) throw new Error(`Unknown provenance revision ${id}.`);
  return revision;
}

function decisionEndpoints(
  request: ProvenanceReconcileRequest,
  candidate: ProvenanceCandidate,
  decision: ProvenanceDecision,
): [ProvenanceEntityDigest, ProvenanceEntityDigest] {
  return [revisionById(request, decision.fromRevisionId), revisionById(request, decision.toRevisionId)];
}

function relationOperation(request: ProvenanceReconcileRequest, candidate: ProvenanceCandidate, decision: ProvenanceDecision): JudgeOperation {
  const [from, to] = decisionEndpoints(request, candidate, decision);
  const evidenceLinks = decision.evidenceIds.map((atomId) => ({ atomId, relation: "supports" as const, reason: decision.summary }));
  if (from.entityKind === "outcome" && to.entityKind === "outcome") return {
    kind: "link_outcome_outcome", fromOutcomeRef: from.entityId, toOutcomeRef: to.entityId,
    fromRevisionRef: from.revisionId, toRevisionRef: to.revisionId,
    role: decision.role as "enables" | "produces" | "composes" | "validates", summary: decision.summary, evidenceLinks,
  };
  if (from.entityKind === "rationale" && to.entityKind === "outcome") return {
    kind: "link_rationale_outcome", rationaleRef: from.entityId, outcomeRef: to.entityId,
    rationaleRevisionRef: from.revisionId, outcomeRevisionRef: to.revisionId,
    role: decision.role as "insight" | "constraint" | "validation", summary: decision.summary, evidenceLinks,
  };
  if (from.entityKind === "outcome" && to.entityKind === "rationale") return {
    kind: "link_outcome_rationale", outcomeRef: from.entityId, rationaleRef: to.entityId,
    outcomeRevisionRef: from.revisionId, rationaleRevisionRef: to.revisionId,
    role: decision.role as "informs" | "qualifies" | "contradicts", summary: decision.summary, evidenceLinks,
  };
  return {
    kind: "link_rationale_rationale", fromRationaleRef: from.entityId, toRationaleRef: to.entityId,
    fromRevisionRef: from.revisionId, toRevisionRef: to.revisionId,
    role: decision.role as "informs" | "qualifies" | "contradicts", summary: decision.summary, evidenceLinks,
  };
}

function relationJudgeRequest(state: CuratorRunState, request: ProvenanceReconcileRequest, evidenceIds: Set<string>): JudgeRequest {
  return {
    protocol: "storyline-semantic-judge/v3", mode: "semantic_cycle", runId: state.runId,
    trigger: "semantic_cycle", attempt: 1, throughCursor: Math.max(request.run.throughCursor, state.lastCursor),
    // A link belongs to the window it was reconciled for, so a connection
    // appears with the period whose story asserted it. See discoveryCursor.
    discoveryCursor: request.window?.toCursor ?? request.run.throughCursor,
    intents: state.intents.map(currentIntentView),
    skeleton: {
      revision: 0,
      slots: [],
      recentStructuralChanges: [],
    },
    testimony: [], artifact: state.evidenceAtoms.filter((atom) => evidenceIds.has(atom.id)),
    identityCandidates: [], openItems: { unattributed: [], unsupported: [] },
  };
}

function debt(candidate: ProvenanceCandidate, reason: string, cursor: number): ProvenanceRelationDebt {
  return {
    candidateId: candidate.id,
    revisionIds: [candidate.leftRevisionId, candidate.rightRevisionId],
    reason: reason.slice(0, 500), evidenceIds: candidate.evidenceIds,
    lastAttemptCursor: cursor, inputHash: simpleHash(JSON.stringify(candidate)),
  };
}

function hintId(hint: ProvenanceHint): string {
  return `relation-hint-${simpleHash(JSON.stringify(hint))}`;
}

function pairKey(left: string, right: string): string {
  return [left, right].sort().join("::");
}

function simpleHash(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
