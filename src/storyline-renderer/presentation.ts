import type {
  RendererActivitySummary,
  RendererRationaleRevision,
  RendererRationaleStatus,
  RendererCausalRelation,
  RendererOutcomeKind,
  RendererOutcomeRepresentation,
  RendererOutcomeRevision,
  RendererOutcomeStatus,
  RendererOutcomeThread,
  RendererRevisionProvenance,
  RendererStorylineInput,
} from "../storyline-curator/renderer-input";
import {
  compileSlotTimeline,
  type SlotTimeline,
} from "./slot-timeline";
import {
  compileStorylineHistoryGraph,
  type StorylineHistoryGraph,
} from "./history-graph";

export type StorylineEntityKind = "rationale" | "outcome";
export type StorylineCardStatus =
  | "in_progress"
  | "complete"
  | "needs_attention"
  | "superseded";

export interface StorylineSceneInput {
  storyline: RendererStorylineInput;
  now?: {
    cursor: number;
    observedAt: string;
    summary: string;
  };
  activity?: RendererActivitySummary[];
  /** When each observation was seen, in cursor order. See `runtime-state`. */
  observedAtByCursor?: ReadonlyArray<{ cursor: number; observedAt: string }>;
}

export interface StorylineSceneRequest {
  reducedMotion?: boolean;
}

export interface StorylineSceneResource {
  id: string;
  kind: "image" | "diff" | "file";
  label: string;
  mediaType?: string;
  availability: "fetchable" | "metadata_only" | "redacted";
  representation?: RendererOutcomeRepresentation;
  /** Latest cursor-safe presentation compiled by the Outcome Worker path. */
  outcomePresentation?: StorylineOutcomePresentationResource;
  resourceId?: string;
}

export interface StorylineOutcomePresentationResource {
  presentationId: string;
  targetRevisionId: string;
  ordinal: number;
  cursor: number;
  title: string;
  state: "available" | "partial" | "unavailable";
  role?: string;
  previewMode?: "direct" | "metadata_only" | "unavailable";
  contentHint?: "image" | "pdf" | "web" | "table" | "text" | "file";
  logicalResourceId?: string;
  resourceVersionId?: string;
  path?: string;
  sha256?: string;
  fallbackReason?: string;
}

export interface StorylineRevisionSummary {
  id: string;
  ordinal: number;
  cursor: number;
  statement: string;
  status: StorylineCardStatus;
}

export interface StorylineRevisionCard {
  id: string;
  entityKind: StorylineEntityKind;
  entityId: string;
  revisionId: string;
  revision: number;
  revisionCount: number;
  code: string;
  title: string;
  cursor: number;
  statement: string;
  changeReason?: string;
  status: StorylineCardStatus;
  /**
   * The Agent stated this result rather than producing something observable:
   * there is nothing to open, and the reader is taking its word. Kept beside
   * status because the four card states describe progress, not evidence.
   */
  claimed?: boolean;
  outcomeKind?: RendererOutcomeKind;
  primaryRepresentation?: StorylineSceneResource;
  resources: StorylineSceneResource[];
  evidence: StorylineEntry["evidence"];
  causalRelations: RendererCausalRelation[];
  provenance: RendererRevisionProvenance;
  semanticKey: string;
}

export interface StorylineEntry {
  id: string;
  entityKind: StorylineEntityKind;
  entityId: string;
  code: string;
  title: string;
  firstCursor: number;
  latestCursor: number;
  latestRevisionId: string;
  revisionCount: number;
  statement: string;
  status: StorylineCardStatus;
  outcomeKind?: RendererOutcomeKind;
  intentIds: string[];
  revisions: StorylineRevisionSummary[];
  primaryRepresentation?: StorylineSceneResource;
  resources: StorylineSceneResource[];
  evidence: Array<{
    atomId: string;
    relation: string;
    reason: string;
    summary?: string;
  }>;
  causalRelations: RendererCausalRelation[];
  provenance: RendererRevisionProvenance;
  semanticKey: string;
}

export interface StorylineSkeletonRevisionRef {
  entityKind: StorylineEntityKind;
  entityId: string;
  revisionId: string;
  code: string;
  revision: number;
}

export interface StorylineSkeletonSlot {
  id: string;
  label: string;
  purpose: string;
  agentStatus: "planned" | "in_progress" | "claimed_done" | "blocked" | "abandoned";
  evidenceState: "empty" | "claimed_unevidenced" | "evidenced" | "contested";
  intentIds: string[];
  outcomes: StorylineSkeletonRevisionRef[];
  rationales: StorylineSkeletonRevisionRef[];
  timeline: SlotTimeline;
  semanticKey: string;
}

export interface StorylineSceneTransition {
  id: string;
  targetId: string;
  kind: "entry" | "representation" | "skeleton";
  change: "enter" | "update";
  entityId?: string;
  outcomeId?: string;
  slotId?: string;
}

/**
 * One semantic revision, placed in the order it arrived rather than at a
 * position proportional to its observation cursor.
 */
export interface StorylineTimelineTick {
  id: string;
  entityKind: StorylineEntityKind;
  entityId: string;
  revisionId: string;
  latestRevisionId: string;
  code: string;
  title: string;
  statement: string;
  cursor: number;
  ordinal: number;
  revisionCount: number;
  change: "added" | "revised";
  isLatest: boolean;
  /** Revisions sharing one cursor arrived together and share a batch number. */
  batch: number;
  /** Milliseconds from the start of the run, when a wall clock is recoverable. */
  elapsedMs?: number;
  /** Quiet time since the previous arrival, in milliseconds. */
  sincePreviousMs?: number;
  slotId?: string;
}

export interface StorylineSceneIssue {
  id: string;
  summary: string;
  reason: string;
  rationaleIds: string[];
  outcomeIds: string[];
  evidenceAtomIds: string[];
  cursor: number;
}

export interface StorylineScene {
  runId: string;
  designIterationId: RendererStorylineInput["designIterationId"];
  deliveryRevision: number;
  nowCursor: number;
  entries: StorylineEntry[];
  revisionCards: Record<string, StorylineRevisionCard>;
  timeline: StorylineTimelineTick[];
  /** How long the run has been going, when a wall clock is recoverable. */
  nowElapsedMs?: number;
  historyGraph: StorylineHistoryGraph;
  unassignedEntityIds: string[];
  skeleton: {
    revision: number;
    slots: StorylineSkeletonSlot[];
    unattributed: Array<{ evidenceAtomId: string; summary: string }>;
    uncoveredIntentIds: string[];
  };
  activeSlot?: {
    id: string;
    summary: string;
  };
  transitions: StorylineSceneTransition[];
  issues: StorylineSceneIssue[];
  diagnostics: string[];
}

interface SemanticEntity {
  id: string;
  kind: StorylineEntityKind;
  title: string;
  firstCursor: number;
  intentIds: string[];
  revisions: Array<RendererRationaleRevision | RendererOutcomeRevision>;
  status: StorylineCardStatus;
  outcomeKind?: RendererOutcomeKind;
}

interface OutcomePresentationResourceLike {
  role: string;
  label: string;
  logicalResourceId: string;
  resourceVersionId?: string;
  resourceId?: string;
  path?: string;
  sha256?: string;
  mediaType?: string;
  availability: "available" | "unavailable";
  previewMode: "direct" | "metadata_only" | "unavailable";
  contentHint: "image" | "pdf" | "web" | "table" | "text" | "file";
}

interface OutcomePresentationRevisionLike {
  id: string;
  outcomeId: string;
  targetRevisionId: string;
  ordinal: number;
  cursor: number;
  title: string;
  state: "available" | "partial" | "unavailable";
  bindings?: Array<{
    role: string;
    logicalResourceId?: string;
    evidenceId?: string;
    label?: string;
  }>;
  resources: OutcomePresentationResourceLike[];
  fallbackReason?: string;
}

/**
 * Deep SLI-011 presentation seam. It converts one renderer-safe semantic
 * snapshot into slot timelines and revision-specific cards. React paints the
 * result without reinterpreting account history or semantic identity.
 */
export function compileVerticalStoryScene(
  input: StorylineSceneInput,
  request: StorylineSceneRequest = {},
  previous?: StorylineScene,
): StorylineScene {
  const storyline = input.storyline;
  const sameRun = previous?.runId === storyline.run.id ? previous : undefined;
  const entities = semanticEntities(storyline);
  const codes = stableEntityCodes(entities, sameRun);
  const orderedEntities = stableEntityOrder(entities, sameRun);
  const validIntentIds = new Set(storyline.intents.map((intent) => intent.id));
  const diagnostics: string[] = [];

  const revisionCards: Record<string, StorylineRevisionCard> = {};
  const entries = orderedEntities.map((entity): StorylineEntry => {
    const cards = entity.revisions.map((revision) => {
      const card = revisionCardFor(storyline, entity, revision, codes[entity.id]);
      revisionCards[revision.id] = card;
      return card;
    });
    const card = cards.at(-1);
    if (!card) throw new Error(`Semantic entity ${entity.id} has no visible revision.`);
    const revision = entity.revisions.at(-1)!;
    const intentIds = uniqueStrings(
      (revision.intentIds.length ? revision.intentIds : entity.intentIds)
        .filter((intentId) => {
          if (validIntentIds.has(intentId)) return true;
          diagnostics.push(`${entity.id} references unknown Intent ${intentId}.`);
          return false;
        }),
    );
    return {
      id: `entry:${entity.id}`,
      entityKind: entity.kind,
      entityId: entity.id,
      code: card.code,
      title: card.title,
      firstCursor: entity.firstCursor,
      latestCursor: card.cursor,
      latestRevisionId: card.revisionId,
      revisionCount: cards.length,
      statement: card.statement,
      status: card.status,
      outcomeKind: card.outcomeKind,
      intentIds,
      revisions: cards.map((item): StorylineRevisionSummary => ({
        id: item.revisionId,
        ordinal: item.revision,
        cursor: item.cursor,
        statement: item.statement,
        status: item.status,
      })),
      primaryRepresentation: card.primaryRepresentation,
      resources: card.resources,
      evidence: card.evidence,
      causalRelations: card.causalRelations,
      // Collapsed/entity view shows the union of connections across all versions;
      // the per-revision cards in `revisionCards` stay strictly per-version.
      provenance: mergeRevisionProvenance(cards.map((item) => item.provenance)),
      semanticKey: card.semanticKey,
    };
  });

  const entriesByEntity = new Map(entries.map((entry) => [entry.entityId, entry]));
  const revisionRef = (
    ref: { entityKind: "rationale" | "outcome"; entityId: string; revisionId: string },
  ): StorylineSkeletonRevisionRef | undefined => {
    const entry = entriesByEntity.get(ref.entityId);
    const revision = entry?.revisions.find((item) => item.id === ref.revisionId);
    if (!entry || !revision || entry.entityKind !== ref.entityKind) return undefined;
    return {
      entityKind: ref.entityKind,
      entityId: ref.entityId,
      revisionId: ref.revisionId,
      code: entry.code,
      revision: revision.ordinal,
    };
  };
  const availableRevisions = Object.values(revisionCards).map((card) => ({
    entityKind: card.entityKind,
    entityId: card.entityId,
    revisionId: card.revisionId,
    ordinal: card.revision,
    cursor: card.cursor,
  }));
  const skeletonSlots = storyline.workingAnswer.slots.map((slot): StorylineSkeletonSlot => {
    const outcomes = slot.outcomes.flatMap((ref) => {
      const resolved = revisionRef(ref);
      return resolved ? [resolved] : [];
    });
    const rationales = slot.rationales.flatMap((ref) => {
      const resolved = revisionRef(ref);
      return resolved ? [resolved] : [];
    });
    return {
      id: slot.slotId,
      label: slot.label,
      purpose: slot.purpose,
      agentStatus: slot.agentStatus,
      evidenceState: slot.evidenceState,
      intentIds: [...slot.intentIds],
      outcomes,
      rationales,
      timeline: compileSlotTimeline({
        slotId: slot.slotId,
        references: [...slot.outcomes, ...slot.rationales],
        accountRevisions: slot.accountRevisions?.map((revision) => ({
          id: revision.id,
          ordinal: revision.ordinal,
          cursor: revision.discoveredAtCursor,
          items: revision.items,
        })),
        entityEvents: slot.entityEvents?.map((event) => ({
          id: event.id,
          slotId: event.slotId,
          entityKind: event.entityKind,
          entityId: event.entityId,
          change: event.change,
          cursor: event.discoveredAtCursor,
          reason: event.reason,
          ...(event.revisionId ? { revisionId: event.revisionId } : {}),
          ...(event.otherSlotId ? { otherSlotId: event.otherSlotId } : {}),
        })),
        availableRevisions,
      }),
      semanticKey: semanticMomentKey({ id: JSON.stringify(slot) }),
    };
  });
  const slotByEntityId = new Map<string, string>();
  for (const slot of skeletonSlots) {
    for (const reference of [...slot.outcomes, ...slot.rationales]) {
      if (!slotByEntityId.has(reference.entityId)) {
        slotByEntityId.set(reference.entityId, slot.id);
      }
    }
  }
  const historyGraph = compileStorylineHistoryGraph({
    slots: skeletonSlots.map((slot) => ({
      id: slot.id,
      label: slot.label,
      timeline: slot.timeline,
    })),
    revisions: Object.values(revisionCards).map((card) => ({
      entityKind: card.entityKind,
      entityId: card.entityId,
      revisionId: card.revisionId,
      revision: card.revision,
      cursor: card.cursor,
      code: card.code,
      title: card.title,
    })),
    relations: storyline.causalRelations,
    previous: sameRun?.historyGraph,
  });
  diagnostics.push(...historyGraph.diagnostics);
  const activeSlot = skeletonSlots.find((slot) => slot.agentStatus === "in_progress");
  const scene: StorylineScene = {
    runId: storyline.run.id,
    designIterationId: storyline.designIterationId,
    deliveryRevision: storyline.run.deliveryRevision,
    nowCursor: Math.max(input.now?.cursor ?? 0, storyline.run.throughCursor),
    entries,
    revisionCards,
    timeline: compileDeliveryTimeline(
      entries,
      slotByEntityId,
      storyline.run.startedAt,
      input.observedAtByCursor ?? [],
    ),
    ...runElapsedMs(storyline.run.startedAt, input.now?.observedAt
      ?? input.observedAtByCursor?.at(-1)?.observedAt),
    historyGraph,
    unassignedEntityIds: entries
      .filter((entry) => !skeletonSlots.some((slot) =>
        [...slot.outcomes, ...slot.rationales].some((reference) =>
          reference.entityId === entry.entityId
        )
      ))
      .map((entry) => entry.entityId),
    skeleton: {
      revision: storyline.workingAnswer.skeletonRevision,
      slots: skeletonSlots,
      unattributed: [...storyline.workingAnswer.unattributed],
      uncoveredIntentIds: storyline.workingAnswer.coverage
        .filter((item) => !item.covered)
        .map((item) => item.intentId),
    },
    activeSlot: activeSlot
      ? { id: activeSlot.id, summary: `${activeSlot.label}: ${activeSlot.purpose}` }
      : undefined,
    transitions: [],
    issues: storyline.moments
      .filter((moment) =>
        moment.kind === "unresolved_evidence" && moment.unresolved?.status === "open"
      )
      .map((moment) => ({
        id: moment.id,
        summary: moment.summary,
        reason: moment.unresolved?.reason ?? "Awaiting semantic evidence.",
        rationaleIds: [...moment.rationaleIds],
        outcomeIds: [...moment.outcomeIds],
        evidenceAtomIds: moment.evidenceLinks.map((link) => link.atomId),
        cursor: moment.discoveredAtCursor,
      })),
    diagnostics,
  };
  scene.transitions = request.reducedMotion
    ? []
    : sceneTransitions(sameRun, scene);
  return scene;
}

export const compileStorylineScene = compileVerticalStoryScene;

/**
 * Every semantic revision of the run as one sequence, oldest first.
 *
 * The board arranges the delivery by structure, which leaves recency nowhere to
 * live: a reader coming back to a run cannot see what arrived while they were
 * away, because a revised result simply reads differently in the same place.
 * This is the axis that carries that order.
 *
 * Position is ordinal, never proportional to the cursor. Curated revisions land
 * in batches — six results can share one observation — so a proportional scale
 * would stack them at one point and lose all but the last. Equal spacing keeps
 * each revision separately addressable, and `batch` records which ones did
 * arrive together so the strip can still show that.
 */
function compileDeliveryTimeline(
  entries: readonly StorylineEntry[],
  slotByEntityId: ReadonlyMap<string, string>,
  startedAt: string,
  observedAtByCursor: ReadonlyArray<{ cursor: number; observedAt: string }>,
): StorylineTimelineTick[] {
  const ticks = entries.flatMap((entry) =>
    entry.revisions.map((revision): StorylineTimelineTick => {
      const slotId = slotByEntityId.get(entry.entityId);
      return {
        id: `tick:${revision.id}`,
        entityKind: entry.entityKind,
        entityId: entry.entityId,
        revisionId: revision.id,
        latestRevisionId: entry.latestRevisionId,
        code: entry.code,
        title: entry.title,
        statement: revision.statement,
        cursor: revision.cursor,
        ordinal: revision.ordinal,
        revisionCount: entry.revisionCount,
        change: revision.ordinal === 1 ? "added" : "revised",
        isLatest: revision.id === entry.latestRevisionId,
        batch: 0,
        ...(slotId ? { slotId } : {}),
      };
    })
  ).sort((left, right) =>
    left.cursor - right.cursor
    || left.code.localeCompare(right.code)
    || left.ordinal - right.ordinal
    || left.revisionId.localeCompare(right.revisionId)
  );
  const elapsedAt = elapsedClock(startedAt, observedAtByCursor);
  let batch = 0;
  let previousCursor: number | undefined;
  let previousElapsed: number | undefined;
  for (const tick of ticks) {
    if (previousCursor === undefined || tick.cursor !== previousCursor) batch += 1;
    tick.batch = batch;
    const elapsed = elapsedAt(tick.cursor);
    if (elapsed !== undefined) {
      tick.elapsedMs = elapsed;
      tick.sincePreviousMs = Math.max(0, elapsed - (previousElapsed ?? 0));
      previousElapsed = elapsed;
    }
    previousCursor = tick.cursor;
  }
  return ticks;
}

/** The run's own age, when both ends of it are known. */
function runElapsedMs(
  startedAt: string,
  latestObservedAt?: string,
): { nowElapsedMs?: number } {
  const start = Date.parse(startedAt);
  const latest = latestObservedAt ? Date.parse(latestObservedAt) : Number.NaN;
  if (!Number.isFinite(start) || !Number.isFinite(latest)) return {};
  return { nowElapsedMs: Math.max(0, latest - start) };
}

/**
 * Time since the run began, at any cursor.
 *
 * Only some observations reach the renderer with a wall clock attached, so a
 * cursor between two of them is placed proportionally between their times.
 * That is an estimate, which is why it is reported in whole minutes and never
 * as a precise stamp: the question it answers is "how long was the Agent quiet
 * here", not "at what instant did this land".
 */
function elapsedClock(
  startedAt: string,
  marks: ReadonlyArray<{ cursor: number; observedAt: string }>,
): (cursor: number) => number | undefined {
  const start = Date.parse(startedAt);
  const points = marks
    .map((mark) => ({ cursor: mark.cursor, at: Date.parse(mark.observedAt) }))
    .filter((point) => Number.isFinite(point.at))
    .sort((left, right) => left.cursor - right.cursor);
  // One observation cannot date anything but itself: interpolating from it
  // would return the same instant for every cursor, turning the whole run into
  // one false gap. A bridge resuming a finished run delivers exactly that, so
  // report no times at all rather than invented ones.
  if (!Number.isFinite(start) || points.length < 2) return () => undefined;
  return (cursor) => {
    let before: { cursor: number; at: number } | undefined;
    let after: { cursor: number; at: number } | undefined;
    for (const point of points) {
      if (point.cursor <= cursor) before = point;
      if (point.cursor >= cursor) { after = point; break; }
    }
    const at = before && after && before.cursor !== after.cursor
      ? before.at + (after.at - before.at)
        * ((cursor - before.cursor) / (after.cursor - before.cursor))
      : (before ?? after)?.at;
    return at === undefined ? undefined : Math.max(0, at - start);
  };
}

/**
 * Union an entity's per-revision provenance into one aggregate for the collapsed
 * card. Relations are revision-scoped, so a connection formed at an earlier
 * version would otherwise vanish from the latest card. Expanded history keeps its
 * per-revision cards untouched; only this collapsed/entity view is a union.
 *
 * `perRevision` is ordered oldest -> newest, so later revisions win on dedup.
 */
function mergeRevisionProvenance(
  perRevision: readonly RendererRevisionProvenance[],
): RendererRevisionProvenance {
  type Neighbor = RendererRevisionProvenance["upstream"][number];
  type Source = RendererRevisionProvenance["sources"][number];
  type GroupKind = RendererRevisionProvenance["evidenceGroups"][number]["kind"];
  const upstream = new Map<string, Neighbor>();
  const downstream = new Map<string, Neighbor>();
  const sources = new Map<string, Source>();
  const groups = new Map<GroupKind, Set<string>>();
  // Collapse repeated links to the same neighbor + role + kind (e.g. a relation
  // re-affirmed across versions) into one, keeping the most recent summary.
  const neighborKey = (neighbor: Neighbor): string =>
    `${neighbor.entityId} ${neighbor.relationKind} ${neighbor.role}`;
  for (const provenance of perRevision) {
    // Guard each array: a card built from a partial provenanceIndex entry (e.g.
    // legacy/hand-built input) may omit sources; the renderer tolerates that.
    for (const neighbor of provenance.upstream ?? []) upstream.set(neighborKey(neighbor), neighbor);
    for (const neighbor of provenance.downstream ?? []) downstream.set(neighborKey(neighbor), neighbor);
    for (const source of provenance.sources ?? []) {
      const existing = sources.get(source.evidenceAtomId);
      if (!existing || (!existing.direct && source.direct)) {
        sources.set(source.evidenceAtomId, source);
      }
    }
    for (const group of provenance.evidenceGroups ?? []) {
      const ids = groups.get(group.kind) ?? new Set<string>();
      for (const id of group.evidenceAtomIds) ids.add(id);
      groups.set(group.kind, ids);
    }
  }
  return {
    upstream: [...upstream.values()],
    downstream: [...downstream.values()],
    sources: [...sources.values()].slice(0, 12),
    evidenceGroups: [...groups.entries()].map(([kind, ids]) => ({
      kind,
      count: ids.size,
      evidenceAtomIds: [...ids],
    })),
  };
}

function revisionCardFor(
  storyline: RendererStorylineInput,
  entity: SemanticEntity,
  revision: RendererRationaleRevision | RendererOutcomeRevision,
  code: string,
): StorylineRevisionCard {
  const outcome = entity.kind === "outcome"
    ? storyline.outcomes.find((item) => item.id === entity.id)
    : undefined;
  const outcomeRevision = entity.kind === "outcome"
    ? revision as RendererOutcomeRevision
    : undefined;
  const resources = outcome && outcomeRevision
    ? resourcesForOutcomeRevision(storyline, outcome, outcomeRevision)
    : [];
  const statement = entity.kind === "rationale"
    ? (revision as RendererRationaleRevision).contribution
    : outcomeRevision?.result ?? "";
  const status = entity.kind === "rationale"
    ? rationaleStatus((revision as RendererRationaleRevision).status)
    : outcomeStatus((revision as RendererOutcomeRevision).status);
  return {
    id: `revision-card:${revision.id}`,
    entityKind: entity.kind,
    entityId: entity.id,
    revisionId: revision.id,
    revision: revision.ordinal,
    revisionCount: entity.revisions.length,
    code,
    title: entity.title,
    cursor: revision.discoveredAtCursor,
    statement,
    ...(revision.changeReason ? { changeReason: revision.changeReason } : {}),
    status,
    ...(outcomeRevision?.status === "claimed" ? { claimed: true } : {}),
    outcomeKind: entity.outcomeKind,
    primaryRepresentation: primaryResourceForOutcome(outcome, resources),
    resources,
    evidence: revision.evidenceLinks.map((link) => ({
      ...link,
      summary: storyline.evidenceIndex[link.atomId]?.summary,
    })),
    causalRelations: storyline.causalRelations.filter((relation) =>
      relation.from.revisionId === revision.id || relation.to.revisionId === revision.id
    ),
    provenance: storyline.provenanceIndex?.[revision.id] ?? {
      evidenceGroups: [],
      sources: [],
      upstream: [],
      downstream: [],
    },
    semanticKey: semanticMomentKey({
      id: `${revision.id}:${JSON.stringify(revision)}:${JSON.stringify(resources)}`,
    }),
  };
}

function semanticEntities(storyline: RendererStorylineInput): SemanticEntity[] {
  return [
    ...storyline.rationales.map((rationale): SemanticEntity => ({
      id: rationale.id,
      kind: "rationale",
      title: rationale.title,
      firstCursor: rationale.discoveredAtCursor,
      intentIds: [...rationale.currentIntentIds],
      revisions: [...rationale.revisions],
      status: rationaleStatus(rationale.currentState.status),
    })),
    ...storyline.outcomes.map((outcome): SemanticEntity => ({
      id: outcome.id,
      kind: "outcome",
      title: outcome.title,
      firstCursor: outcome.discoveredAtCursor,
      intentIds: [...outcome.currentIntentIds],
      revisions: [...outcome.revisions],
      status: outcomeStatus(outcome.status),
      outcomeKind: outcome.kind,
    })),
  ];
}

function stableEntityCodes(
  entities: readonly SemanticEntity[],
  previous?: StorylineScene,
): Record<string, string> {
  const result = Object.fromEntries(
    previous?.entries.map((entry) => [entry.entityId, entry.code]) ?? [],
  );
  let rationaleIndex = Math.max(
    0,
    ...Object.values(result)
      .filter((code) => code.startsWith("R"))
      .map((code) => Number(code.slice(1)) || 0),
  ) + 1;
  let outcomeIndex = Math.max(
    0,
    ...Object.values(result)
      .filter((code) => code.startsWith("O"))
      .map((code) => Number(code.slice(1)) || 0),
  ) + 1;
  for (const entity of [...entities].sort(entityOrder)) {
    if (result[entity.id]) continue;
    result[entity.id] = entity.kind === "rationale"
      ? `R${String(rationaleIndex++).padStart(2, "0")}`
      : `O${String(outcomeIndex++).padStart(2, "0")}`;
  }
  return result;
}

function stableEntityOrder(
  entities: readonly SemanticEntity[],
  previous?: StorylineScene,
): SemanticEntity[] {
  const byId = new Map(entities.map((entity) => [entity.id, entity]));
  const stable = previous?.entries.flatMap((entry) => {
    const entity = byId.get(entry.entityId);
    if (!entity) return [];
    byId.delete(entry.entityId);
    return [entity];
  }) ?? [];
  return [...stable, ...[...byId.values()].sort(entityOrder)];
}

function entityOrder(left: SemanticEntity, right: SemanticEntity): number {
  return left.firstCursor - right.firstCursor
    || (left.kind === right.kind ? 0 : left.kind === "rationale" ? -1 : 1)
    || left.id.localeCompare(right.id);
}

function sceneTransitions(
  previous: StorylineScene | undefined,
  next: StorylineScene,
): StorylineSceneTransition[] {
  if (!previous) return [];
  const priorEntries = new Map(previous.entries.map((entry) => [entry.id, entry]));
  const priorSlots = new Map(previous.skeleton.slots.map((slot) => [slot.id, slot]));
  const transitions: StorylineSceneTransition[] = [];
  for (const entry of next.entries) {
    const old = priorEntries.get(entry.id);
    if (!old) {
      transitions.push({
        id: `transition:entry:${entry.id}`,
        targetId: entry.id,
        kind: "entry",
        change: "enter",
        entityId: entry.entityId,
      });
      if (entry.primaryRepresentation) {
        transitions.push({
          id: `transition:representation:${entry.id}`,
          targetId: `${entry.id}:representation`,
          kind: "representation",
          change: "enter",
          entityId: entry.entityId,
        });
      }
    } else if (old.semanticKey !== entry.semanticKey) {
      transitions.push({
        id: `transition:entry:${entry.id}:${entry.latestRevisionId}`,
        targetId: entry.id,
        kind: "entry",
        change: "update",
        entityId: entry.entityId,
      });
    }
  }
  for (const slot of next.skeleton.slots) {
    const old = priorSlots.get(slot.id);
    if (!old || old.semanticKey !== slot.semanticKey) {
      transitions.push({
        id: `transition:skeleton:${slot.id}:${next.skeleton.revision}`,
        targetId: slot.id,
        kind: "skeleton",
        change: old ? "update" : "enter",
        slotId: slot.id,
        entityId: slot.outcomes.at(-1)?.entityId ?? slot.rationales.at(-1)?.entityId,
        outcomeId: slot.outcomes.at(-1)?.entityId,
      });
    }
  }
  return transitions;
}

function resourcesForOutcomeRevision(
  storyline: RendererStorylineInput,
  outcome: RendererOutcomeThread,
  revision: RendererOutcomeRevision,
): StorylineSceneResource[] {
  const presentation = outcomePresentationForRevision(storyline, outcome, revision.id);
  const presentationResources = presentation
    ? resourcesForOutcomePresentation(presentation)
    : [];
  const latestBySlot = new Map<string, RendererOutcomeRepresentation>();
  for (const visibleRevision of outcome.revisions.filter((item) =>
    item.ordinal <= revision.ordinal && item.discoveredAtCursor <= revision.discoveredAtCursor
  )) {
    for (const id of visibleRevision.representationIds) {
      const representation = storyline.representationIndex?.[id];
      if (!representation || representation.outcomeId !== outcome.id) continue;
      const prior = latestBySlot.get(representation.slotId);
      if (!prior || representation.version > prior.version || (
        representation.version === prior.version
        && representation.discoveredAtCursor > prior.discoveredAtCursor
      )) latestBySlot.set(representation.slotId, representation);
    }
  }
  const activeRepresentations = [...latestBySlot.values()].sort((left, right) =>
    Number(right.role === "primary") - Number(left.role === "primary")
    || right.discoveredAtCursor - left.discoveredAtCursor
    || right.version - left.version
    || left.slotId.localeCompare(right.slotId)
  );
  const representationResources = activeRepresentations.map(
    resourceForRepresentation,
  );
  const representedResourceIds = new Set(
    representationResources.flatMap((resource) =>
      resource.resourceId ? [resource.resourceId] : []
    ),
  );
  const evidenceResources = revision.resourceIds.flatMap((id) => {
    if (representedResourceIds.has(id)) return [];
    const resource = storyline.resourceIndex?.[id];
    return resource ? [{
      id,
      kind: resource.kind,
      label: resource.label,
      mediaType: resource.mediaType,
      availability: resource.availability,
      resourceId: id,
    } satisfies StorylineSceneResource] : [];
  });
  // A new semantic presentation must not erase an already-inspectable plot,
  // table, or web-preview merely because its current bindings are metadata
  // only. Direct presentation resources lead; legacy rich representations
  // remain as a safe fallback and supporting evidence.
  return uniqueByFile(uniqueById([
    ...presentationResources.filter((resource) => resource.availability === "fetchable"),
    ...representationResources,
    ...presentationResources.filter((resource) => resource.availability !== "fetchable"),
    ...evidenceResources,
  ]));
}

/**
 * One entry per file, however many places named it.
 *
 * A single artifact reaches this list three ways — as the outcome's
 * presentation, as a representation of it, and again in the revision's own
 * resource list, sometimes twice there as both a diff and a file. Every one of
 * those carries a different synthetic id, so `uniqueById` cannot see that they
 * are the same thing, and a card ended up offering the reader `Webpage
 * report.html`, `File report.html`, `File report.html` and `File report.html`
 * side by side.
 *
 * The richest record of each file wins, at the position the file first
 * appeared: a representation can be drawn, a fetchable resource can be
 * fetched, and a bare evidence entry can only be named.
 */
function uniqueByFile(resources: readonly StorylineSceneResource[]): StorylineSceneResource[] {
  // The same file is written both as a bare name and under its folder. Two
  // genuinely different files may share a basename, so a bare name only joins
  // a fuller path when exactly one path in this list ends with it.
  const pathsByBasename = new Map<string, Set<string>>();
  for (const resource of resources) {
    const label = resourceFileLabel(resource);
    if (!label.includes("/")) continue;
    const basename = label.slice(label.lastIndexOf("/") + 1);
    const paths = pathsByBasename.get(basename) ?? new Set<string>();
    paths.add(label);
    pathsByBasename.set(basename, paths);
  }
  const keyOf = (resource: StorylineSceneResource): string => {
    const label = resourceFileLabel(resource);
    if (label.includes("/")) return label;
    const paths = pathsByBasename.get(label);
    return paths?.size === 1 ? [...paths][0] : label;
  };
  const chosen = new Map<string, StorylineSceneResource>();
  const order: string[] = [];
  for (const resource of resources) {
    const key = keyOf(resource);
    const held = chosen.get(key);
    if (!held) {
      chosen.set(key, resource);
      order.push(key);
      continue;
    }
    if (fileResourceRank(resource) > fileResourceRank(held)) chosen.set(key, resource);
  }
  return order.map((key) => chosen.get(key)!);
}

/** What a reader would call this resource: its path, else its label. */
function resourceFileLabel(resource: StorylineSceneResource): string {
  return (resource.outcomePresentation?.path ?? resource.label ?? resource.id).trim();
}

function fileResourceRank(resource: StorylineSceneResource): number {
  if (resource.representation) return 3;
  if (resource.availability === "fetchable") return 2;
  if (resource.outcomePresentation) return 1;
  return 0;
}


function outcomePresentationForRevision(
  storyline: RendererStorylineInput,
  outcome: RendererOutcomeThread,
  revisionId: string,
): OutcomePresentationRevisionLike | undefined {
  const targetOrdinal = outcome.revisions.find((item) => item.id === revisionId)?.ordinal;
  if (!targetOrdinal) return undefined;
  const ordinalByRevision = new Map(outcome.revisions.map((item) => [item.id, item.ordinal]));
  const presentations = storyline.outcomePresentations?.[outcome.id] ?? [];
  return presentations
    .filter((item) =>
      item.outcomeId === outcome.id
      && (ordinalByRevision.get(item.targetRevisionId) ?? Number.POSITIVE_INFINITY) <= targetOrdinal
      && item.cursor <= storyline.run.throughCursor
    )
    .sort((left, right) =>
      (ordinalByRevision.get(right.targetRevisionId) ?? 0)
        - (ordinalByRevision.get(left.targetRevisionId) ?? 0)
      ||
      right.cursor - left.cursor
      || right.ordinal - left.ordinal
      || right.id.localeCompare(left.id)
    )[0];
}

function resourcesForOutcomePresentation(
  presentation: OutcomePresentationRevisionLike,
): StorylineSceneResource[] {
  const metadata = (resource?: OutcomePresentationResourceLike): StorylineOutcomePresentationResource => ({
    presentationId: presentation.id,
    targetRevisionId: presentation.targetRevisionId,
    ordinal: presentation.ordinal,
    cursor: presentation.cursor,
    title: presentation.title,
    state: presentation.state,
    ...(resource ? {
      role: resource.role,
      previewMode: resource.previewMode,
      contentHint: resource.contentHint,
      logicalResourceId: resource.logicalResourceId,
      ...(resource.resourceVersionId ? { resourceVersionId: resource.resourceVersionId } : {}),
      ...(resource.path ? { path: resource.path } : {}),
      ...(resource.sha256 ? { sha256: resource.sha256 } : {}),
    } : {}),
    ...(presentation.fallbackReason ? { fallbackReason: presentation.fallbackReason } : {}),
  });
  if (!presentation.resources.length) {
    return [{
      id: `${presentation.id}:summary`,
      kind: "file",
      label: presentation.title,
      availability: "metadata_only",
      outcomePresentation: metadata(),
    }];
  }
  return presentation.resources.map((resource, index): StorylineSceneResource => ({
    id: `${presentation.id}:${resource.resourceVersionId ?? resource.logicalResourceId}:${index}`,
    kind: resource.contentHint === "image"
      ? "image"
      : resource.contentHint === "text" || resource.contentHint === "table"
        ? "diff"
        : "file",
    label: resource.path ?? resource.label,
    ...(resource.mediaType ? { mediaType: resource.mediaType } : {}),
    availability: resource.availability === "available" && resource.resourceId
      ? resource.previewMode === "direct" ? "fetchable" : "metadata_only"
      : resource.availability === "unavailable" ? "redacted" : "metadata_only",
    ...(resource.resourceId ? { resourceId: resource.resourceId } : {}),
    outcomePresentation: metadata(resource),
  }));
}

function primaryResourceForOutcome(
  outcome: RendererOutcomeThread | undefined,
  resources: StorylineSceneResource[],
): StorylineSceneResource | undefined {
  const directPresentation = resources.filter((resource) =>
    resource.outcomePresentation && resource.availability === "fetchable"
  );
  const represented = resources.filter((resource) => resource.representation);
  const chooseDirect = () => [...directPresentation].sort((left, right) =>
    presentationResourceRank(left) - presentationResourceRank(right)
    || Number(right.outcomePresentation?.previewMode === "direct")
      - Number(left.outcomePresentation?.previewMode === "direct")
    || left.id.localeCompare(right.id)
  )[0];
  if (directPresentation.length && !represented.length) return chooseDirect();
  if (!outcome) {
    return represented[0] ?? resources.find((resource) => resource.outcomePresentation);
  }
  const outcomeKind = outcome.kind as string;
  const preferredKinds = outcomeKind === "webpage"
      || outcomeKind === "ui_surface"
      || outcomeKind === "report"
    ? ["web_preview", "ui_surface"]
    : outcomeKind === "deck"
      ? ["image", "web_preview", "ui_surface"]
    : outcomeKind === "research_synthesis"
      ? ["table", "image", "web_preview", "ui_surface"]
    : outcomeKind === "media"
      ? ["image", "web_preview"]
    : outcomeKind === "dataset" || outcomeKind === "evaluation"
      ? ["table", "plot", "pipeline"]
    : outcomeKind === "validation"
      ? ["table", "pipeline", "file_set"]
    : outcomeKind === "software"
      ? ["ui_surface", "file_set", "pipeline"]
    : outcomeKind === "plot"
      ? ["plot", "image"]
      : outcomeKind === "table"
        ? ["table"]
        : outcomeKind === "image"
          ? ["image"]
          : [];
  // A structural representation of the kind this outcome calls for is drawn
  // from data the recording already carries — a table's rows, a pipeline's
  // steps, a chart's captured file. A direct presentation is a pointer, and a
  // frozen recording has no service behind it to follow the pointer to, which
  // is how chart, pipeline and web-page cards ended up showing nothing at all.
  for (const kind of preferredKinds) {
    const preferred = represented.find((resource) =>
      resource.representation?.kind === kind
    );
    if (preferred) return preferred;
  }
  if (directPresentation.length) return chooseDirect();
  // Nothing can be drawn for this result. Naming the artifact is still better
  // than showing none of it: a captured run's resources carry a workspace path
  // even when they carry no representation, and the reader can open that file.
  // Returning undefined here left whole runs with cards that mention a report
  // and then offer no way to reach it.
  return represented[0]
    ?? resources.find((resource) => resource.outcomePresentation)
    ?? resources.find((resource) => resource.kind === "file")
    ?? resources[0];
}

function presentationResourceRank(resource: StorylineSceneResource): number {
  const role = resource.outcomePresentation?.role;
  if (role === "primary") return 0;
  if (role === "supporting") return 1;
  return 99;
}

function resourceForRepresentation(
  representation: RendererOutcomeRepresentation,
): StorylineSceneResource {
  if (representation.kind === "image") {
    return {
      id: representation.id,
      kind: "image",
      label: representation.sourcePath,
      mediaType: representation.mediaType,
      availability: "fetchable",
      resourceId: representation.resourceId,
      representation,
    };
  }
  if (representation.kind === "web_preview") {
    return {
      id: representation.id,
      kind: "file",
      label: representation.entryPath,
      mediaType: "text/html",
      availability: "fetchable",
      representation,
    };
  }
  if (representation.kind === "file_set") {
    return {
      id: representation.id,
      kind: "diff",
      label: representation.files[0]?.path ?? representation.title,
      availability: representation.files.some((file) => file.resourceId)
        ? "fetchable"
        : "metadata_only",
      resourceId: representation.files.find((file) => file.resourceId)?.resourceId,
      representation,
    };
  }
  return {
    id: representation.id,
    kind: representation.kind === "plot" ? "image" : "file",
    label: "sourcePath" in representation
      ? representation.sourcePath
      : representation.title,
    availability: "metadata_only",
    representation,
  };
}

function rationaleStatus(status: RendererRationaleStatus): StorylineCardStatus {
  if (status === "superseded") return "superseded";
  if (status === "contradicted") return "needs_attention";
  if (status === "validated" || status === "evidenced") return "complete";
  return "in_progress";
}

function outcomeStatus(status: RendererOutcomeStatus): StorylineCardStatus {
  if (status === "superseded") return "superseded";
  if (status === "failed") return "needs_attention";
  if (status === "verified" || status === "materialized") return "complete";
  // A stated answer is delivered, not half-built: it reads as complete, and
  // the card's own claimed marker carries what the reader cannot check.
  if (status === "claimed") return "complete";
  return "in_progress";
}

function uniqueById<T extends { id: string }>(values: readonly T[]): T[] {
  return [...new Map(values.map((value) => [value.id, value])).values()];
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

export function semanticMomentKey(moment: string | { id: string }): string {
  return hash(typeof moment === "string" ? moment : moment.id);
}

function hash(value: string): string {
  let result = 2166136261;
  for (const character of value) {
    result ^= character.codePointAt(0) ?? 0;
    result = Math.imul(result, 16777619);
  }
  return (result >>> 0).toString(16).padStart(8, "0");
}
