import { createHash } from "node:crypto";

import type {
  RationaleIdentityCorrection,
  RationaleRevision,
  OutcomeRepresentation,
  OutcomeRevision,
  EvidenceLink,
  EvidenceLocator,
  EvidenceRelation,
  IntentRevision,
  ObservationKind,
  ObservationStatus,
  CausalRelation,
  StorylineNow,
  StorylineSnapshot,
  SkeletonRevision,
  WorkingAnswer,
} from "./types";
import type { OutcomePresentationRevision } from "./outcome-presentation";

export interface RendererActivitySummary {
  id: string;
  cursor: number;
  observedAt: string;
  kind: ObservationKind;
  status?: ObservationStatus;
  summary: string;
  agentId?: string;
}

export type RendererCurationPhase =
  | "initializing"
  | "processing"
  | "caught_up"
  | "draining";

export interface RendererOperationalState {
  pendingObservationCount: number;
  lastEventAt?: string;
  activeSlotIds: string[];
  observedThroughCursor?: number;
  queuedObservationCount?: number;
  activityCount?: number;
  phase?: RendererCurationPhase;
  phaseStartedAt?: string;
  sourceState?: "open" | "closed";
  lastSemanticUpdateAt?: string;
  recentActivity?: RendererActivitySummary[];
}

export interface RendererProjectionOptions {
  curationMode: "full" | "degraded";
  curationState: "pending" | "ready" | "degraded" | "failed";
  acceptance?: "unrun" | "passed" | "failed";
  deliveryRevision: number;
  now?: StorylineNow;
  operational?: Partial<RendererOperationalState>;
}

export interface RendererIntentLane {
  id: string;
  summary: string;
  status: "active" | "retired";
  createdAtCursor: number;
  revisions: IntentRevision[];
}

export type RendererRationaleStatus =
  | "framed"
  | "evidenced"
  | "validated"
  | "contradicted"
  | "superseded";

export interface RendererRationaleRevision {
  id: string;
  rationaleId: string;
  ordinal: number;
  discoveredAtCursor: number;
  contribution: string;
  status: RendererRationaleStatus;
  evidenceLinks: EvidenceLink[];
  intentIds: string[];
  category?: RationaleRevision["category"];
  attribution?: RationaleRevision["attribution"];
  taskEffect?: string;
  /** What changed at this revision; optional only for legacy replay. */
  changeReason?: string;
}

export interface RendererRationaleThread {
  id: string;
  title: string;
  question: string;
  scope: string;
  discoveredAtCursor: number;
  aliases: string[];
  supersededBy: string[];
  currentRevisionId: string;
  currentIntentIds: string[];
  currentState: {
    status: RendererRationaleStatus;
    contribution: string;
  };
  revisions: RendererRationaleRevision[];
  revisionIds: string[];
  attachmentIds: string[];
  outcomeIds: string[];
}

export type RendererOutcomeKind =
  | "dataset"
  | "table"
  | "plot"
  | "image"
  | "code"
  | "model"
  | "webpage"
  | "report"
  | "package"
  | "pipeline"
  | "ui_surface"
  | "file"
  | "evaluation"
  | "validation"
  | "software"
  | "deck"
  | "research_synthesis"
  | "media"
  | "other";

export type RendererOutcomeStatus =
  | "forming"
  /** Stated by the Agent, with nothing observed to open or check. */
  | "claimed"
  | "materialized"
  | "verified"
  | "failed"
  | "superseded";

export interface RendererOutcomeRevision {
  id: string;
  outcomeId: string;
  ordinal: number;
  discoveredAtCursor: number;
  result: string;
  status: RendererOutcomeStatus;
  representationIds: string[];
  resourceIds: string[];
  locator?: EvidenceLocator;
  evidenceLinks: EvidenceLink[];
  intentIds: string[];
  /** What changed at this revision; optional only for legacy replay. */
  changeReason?: string;
}

export interface RendererOutcomeThread {
  id: string;
  title: string;
  purpose: string;
  kind: RendererOutcomeKind;
  discoveredAtCursor: number;
  currentRevisionId: string;
  status: RendererOutcomeStatus;
  revisions: RendererOutcomeRevision[];
  resourceIds: string[];
  representationIds: string[];
  currentIntentIds: string[];
  rationaleIds: string[];
}

export type RendererStoryRelation =
  | {
      id: string;
      kind: "addresses";
      rationaleId: string;
      intentId: string;
      discoveredAtCursor: number;
      reason: string;
    }
  | {
      id: string;
      kind: "fulfills";
      outcomeId: string;
      intentId: string;
      discoveredAtCursor: number;
      reason: string;
    }
  ;

export interface RendererCausalRelation {
  id: string;
  kind: CausalRelation["kind"];
  from: CausalRelation["from"];
  to: CausalRelation["to"];
  role: CausalRelation["role"];
  summary: string;
  discoveredAtCursor: number;
  evidenceLinks: EvidenceLink[];
}

export type RendererEvidenceGroupKind =
  | "research"
  | "workspace"
  | "execution"
  | "testimony";

export interface RendererProvenanceNeighbor {
  relationId: string;
  entityKind: "rationale" | "outcome";
  entityId: string;
  revisionId: string;
  title: string;
  relationKind: CausalRelation["kind"];
  role: CausalRelation["role"];
  summary: string;
}

export interface RendererRevisionProvenance {
  evidenceGroups: Array<{
    kind: RendererEvidenceGroupKind;
    count: number;
    evidenceAtomIds: string[];
  }>;
  sources: Array<{
    evidenceAtomId: string;
    kind: RendererEvidenceGroupKind;
    label: string;
    direct: boolean;
    viaRevisionIds: string[];
    path?: string;
    command?: string;
  }>;
  upstream: RendererProvenanceNeighbor[];
  downstream: RendererProvenanceNeighbor[];
}

export interface RendererOutcomeResource {
  id: string;
  evidenceAtomId: string;
  kind: "image" | "diff" | "file";
  label: string;
  mediaType?: string;
  sha256?: string;
  availability: "fetchable" | "metadata_only" | "redacted";
}

export type RendererOutcomeRepresentation = OutcomeRepresentation;

export interface RendererMoment {
  id: string;
  kind:
    | "rationale_revision"
    | "outcome_revision"
    | "intent_link"
    | "relation"
    | "supporting_work"
    | "unresolved_evidence"
    | "identity_correction";
  discoveredAtCursor: number;
  summary: string;
  rationaleIds: string[];
  outcomeIds: string[];
  intentIds: string[];
  evidenceLinks: Array<{
    atomId: string;
    relation: EvidenceRelation;
    reason: string;
  }>;
  rationaleState?: {
    status: RendererRationaleStatus;
    contribution: string;
  };
  outcomeState?: {
    status: RendererOutcomeStatus;
    result: string;
  };
  causalRelationId?: string;
  unresolved?: { status: "open" | "resolved"; reason: string };
  resourceIds?: string[];
  representationIds?: string[];
}

export interface RendererStorylineInput {
  schemaVersion: 6;
  designIterationId: "SLI-010";
  run: {
    id: string;
    status: StorylineSnapshot["status"];
    throughCursor: number;
    deliveryRevision: number;
    snapshotHash: string;
    startedAt: string;
    updatedAt: string;
    finishedAt?: string;
    curation: {
      mode: RendererProjectionOptions["curationMode"];
      state: RendererProjectionOptions["curationState"];
      acceptance: "unrun" | "passed" | "failed";
    };
  };
  now?: StorylineNow;
  intents: RendererIntentLane[];
  rationales: RendererRationaleThread[];
  outcomes: RendererOutcomeThread[];
  moments: RendererMoment[];
  relations: RendererStoryRelation[];
  causalRelations: RendererCausalRelation[];
  /** One-hop, renderer-safe semantic provenance keyed by canonical revision. */
  provenanceIndex?: Record<string, RendererRevisionProvenance>;
  lineage: Array<{
    id: string;
    entityKind: "rationale" | "outcome";
    entityId: string;
    fromMomentId: string;
    toMomentId: string;
  }>;
  skeleton: {
    revisions: SkeletonRevision[];
    currentRevision: number;
  };
  evidenceIndex: Record<string, {
    kind: string;
    cursor: number;
    summary: string;
    locator?: EvidenceLocator;
    redacted: boolean;
    truncated: boolean;
  }>;
  resourceIndex?: Record<string, RendererOutcomeResource>;
  representationIndex?: Record<string, RendererOutcomeRepresentation>;
  outcomePresentations?: Record<string, OutcomePresentationRevision[]>;
  diagnostics: Array<{
    id: string;
    code: string;
    severity: string;
    summary: string;
    discoveredAtCursor: number;
    observationCount: number;
  }>;
  operational: RendererOperationalState;
  workingAnswer: WorkingAnswer;
}

/**
 * Deep semantic projection seam. It converts canonical, prefix-safe Curator
 * state into one bounded renderer snapshot. Identity, representation ownership,
 * relation projection, resource safety and stable hashing stay local here.
 */
export function projectRendererStorylineInput(
  snapshot: StorylineSnapshot,
  options: RendererProjectionOptions,
): RendererStorylineInput {
  if (!Number.isSafeInteger(options.deliveryRevision) || options.deliveryRevision < 1) {
    throw new Error("deliveryRevision must be a positive integer.");
  }

  // Frozen pre-SLI-010 replays can still reach this projection seam. Keep the
  // renderer boundary prefix-safe by projecting an explicitly empty Skeleton
  // instead of crashing or inventing Agent-declared structure.
  const skeletonRevisions = snapshot.skeletonRevisions ?? [];
  const workingAnswer = snapshot.workingAnswer ?? {
    skeletonRevision: 0,
    slots: [],
    unattributed: [],
    coverage: snapshot.intents.map((intent) => ({ intentId: intent.id, covered: false })),
  };
  const { resourceIndex, resourceIdsByEvidence } = projectResources(snapshot);
  const linkedResourceIds = (links: readonly { atomId: string }[]): string[] => unique(
    links.flatMap((link) => resourceIdsByEvidence.get(link.atomId) ?? []),
  );
  const intents = snapshot.intents.map((intent): RendererIntentLane => {
    const latest = intent.revisions.at(-1);
    if (!latest) throw new Error(`Intent ${intent.id} has no visible revision.`);
    return {
      id: intent.id,
      summary: latest.summary,
      status: latest.kind === "retired" ? "retired" : "active",
      createdAtCursor: intent.createdAtCursor,
      revisions: structuredClone(intent.revisions),
    };
  });

  const representationIndex = boundedRepresentationIndex(
    Object.fromEntries(snapshot.outcomes.flatMap((outcome) =>
      outcome.representations.map((representation) => [
        representation.id,
        structuredClone(representation),
      ])
    )),
  );
  const relations = projectRelations(snapshot);
  const outcomeIdsByRationale = new Map<string, string[]>();
  for (const relation of snapshot.causalRelations) {
    if (relation.kind !== "rationale_shapes_outcome") continue;
    outcomeIdsByRationale.set(relation.from.entityId, unique([
      ...(outcomeIdsByRationale.get(relation.from.entityId) ?? []),
      relation.to.entityId,
    ]));
  }

  const moments: RendererMoment[] = [];
  const rationales = snapshot.rationales.map((rationale): RendererRationaleThread => {
    const revisions = rationale.revisions.map((revision): RendererRationaleRevision => {
      const status = rationaleStatus(revision);
      moments.push({
        id: revision.id,
        kind: "rationale_revision",
        discoveredAtCursor: revision.discoveredAtCursor,
        summary: revision.contribution,
        rationaleIds: [rationale.id],
        outcomeIds: outcomeIdsByRationale.get(rationale.id) ?? [],
        intentIds: unique(revision.intentLinks.map((link) => link.intentId)),
        evidenceLinks: structuredClone(revision.evidenceLinks),
        rationaleState: {
          status,
          contribution: revision.contribution,
        },
        resourceIds: linkedResourceIds(revision.evidenceLinks),
      });
      return {
        id: revision.id,
        rationaleId: rationale.id,
        ordinal: revision.ordinal,
        discoveredAtCursor: revision.discoveredAtCursor,
        contribution: revision.contribution,
        status,
        evidenceLinks: structuredClone(revision.evidenceLinks),
        intentIds: unique(revision.intentLinks.map((link) => link.intentId)),
        category: revision.category,
        attribution: revision.attribution,
        taskEffect: revision.taskEffect,
        ...(revision.changeReason ? { changeReason: revision.changeReason } : {}),
      };
    });
    const current = revisions.at(-1);
    if (!current) throw new Error(`Rationale ${rationale.id} has no visible revision.`);
    return {
      id: rationale.id,
      title: rationale.name,
      question: rationale.definition,
      scope: rationale.purpose,
      discoveredAtCursor: rationale.discoveredAtCursor,
      aliases: [...rationale.aliases],
      supersededBy: [...rationale.supersededBy],
      currentRevisionId: current.id,
      currentIntentIds: unique(rationale.intentLinks.map((link) => link.intentId)),
      currentState: {
        status: current.status,
        contribution: current.contribution,
      },
      revisions,
      revisionIds: revisions.map((revision) => revision.id),
      attachmentIds: rationale.evidenceAttachments.map((attachment) => attachment.id),
      outcomeIds: outcomeIdsByRationale.get(rationale.id) ?? [],
    };
  });

  const outcomes = snapshot.outcomes.map((outcome): RendererOutcomeThread => {
    const revisions = outcome.revisions.map((revision): RendererOutcomeRevision => {
      const status = outcomeStatus(revision);
      const representations = revision.representationIds.flatMap((id) => {
        const representation = representationIndex[id];
        return representation ? [representation] : [];
      });
      const resourceIds = unique([
        ...linkedResourceIds(revision.evidenceLinks),
        ...representations.flatMap(representationResourceIds),
      ]);
      moments.push({
        id: revision.id,
        kind: "outcome_revision",
        discoveredAtCursor: revision.discoveredAtCursor,
        summary: revision.result,
        rationaleIds: outcome.rationaleLinks.map((link) => link.rationaleId),
        outcomeIds: [outcome.id],
        intentIds: unique(revision.intentLinks.map((link) => link.intentId)),
        evidenceLinks: structuredClone(revision.evidenceLinks),
        outcomeState: { status, result: revision.result },
        resourceIds,
        representationIds: [...revision.representationIds],
      });
      return {
        id: revision.id,
        outcomeId: outcome.id,
        ordinal: revision.ordinal,
        discoveredAtCursor: revision.discoveredAtCursor,
        result: revision.result,
        status,
        representationIds: [...revision.representationIds],
        resourceIds,
        locator: primaryLocator(representations),
        evidenceLinks: structuredClone(revision.evidenceLinks),
        intentIds: unique(revision.intentLinks.map((link) => link.intentId)),
        ...(revision.changeReason ? { changeReason: revision.changeReason } : {}),
      };
    });
    const current = revisions.at(-1);
    if (!current) throw new Error(`Outcome ${outcome.id} has no visible revision.`);
    return {
      id: outcome.id,
      title: outcome.name,
      purpose: outcome.purpose,
      kind: outcome.kind,
      discoveredAtCursor: outcome.discoveredAtCursor,
      currentRevisionId: current.id,
      status: current.status,
      revisions,
      resourceIds: unique(revisions.flatMap((revision) => revision.resourceIds)),
      representationIds: unique(
        revisions.flatMap((revision) => revision.representationIds),
      ),
      currentIntentIds: unique(outcome.intentLinks.map((link) => link.intentId)),
      rationaleIds: unique(outcome.rationaleLinks.map((link) => link.rationaleId)),
    };
  });

  for (const work of snapshot.supportingWork) {
    moments.push({
      id: work.id,
      kind: "supporting_work",
      discoveredAtCursor: work.discoveredAtCursor,
      summary: work.summary,
      rationaleIds: [],
      outcomeIds: [],
      intentIds: [],
      evidenceLinks: structuredClone(work.evidenceLinks),
      resourceIds: linkedResourceIds(work.evidenceLinks),
    });
  }
  for (const unresolved of snapshot.unresolvedEvidence) {
    moments.push({
      id: unresolved.id,
      kind: "unresolved_evidence",
      discoveredAtCursor: unresolved.discoveredAtCursor,
      summary: unresolved.summary,
      rationaleIds: [],
      outcomeIds: [],
      intentIds: [],
      evidenceLinks: unresolved.evidenceAtomIds.map((atomId) => ({
        atomId,
        relation: "contextualizes",
        reason: unresolved.reason,
      })),
      unresolved: { status: unresolved.status, reason: unresolved.reason },
      resourceIds: unique(unresolved.evidenceAtomIds.flatMap((atomId) =>
        resourceIdsByEvidence.get(atomId) ?? []
      )),
    });
  }
  for (const correction of snapshot.identityCorrections) {
    moments.push({
      id: correction.id,
      kind: "identity_correction",
      discoveredAtCursor: correction.discoveredAtCursor,
      summary: correction.reason,
      rationaleIds: correctionRationaleIds(correction),
      outcomeIds: [],
      intentIds: [],
      evidenceLinks: structuredClone(correction.evidenceLinks),
      resourceIds: linkedResourceIds(correction.evidenceLinks),
    });
  }

  const causalRelations: RendererCausalRelation[] = snapshot.causalRelations.map((relation) => {
    moments.push({
      id: `moment:${relation.id}`,
      kind: "relation",
      discoveredAtCursor: relation.discoveredAtCursor,
      summary: relation.summary,
      rationaleIds: unique([
        ...(relation.from.entityKind === "rationale" ? [relation.from.entityId] : []),
      ]),
      outcomeIds: unique([
        ...(relation.from.entityKind === "outcome" ? [relation.from.entityId] : []),
        ...(relation.to.entityKind === "outcome" ? [relation.to.entityId] : []),
      ]),
      intentIds: [],
      evidenceLinks: structuredClone(relation.evidenceLinks),
      causalRelationId: relation.id,
      resourceIds: linkedResourceIds(relation.evidenceLinks),
    });
    return structuredClone(relation);
  });
  const provenanceIndex = projectProvenanceIndex(snapshot, causalRelations);
  moments.sort(compareMoments);

  const lineage = [
    ...rationales.flatMap((rationale) =>
      rationale.revisions.slice(1).map((revision, index) => ({
        id: `lineage:${rationale.id}:${rationale.revisions[index].id}:${revision.id}`,
        entityKind: "rationale" as const,
        entityId: rationale.id,
        fromMomentId: rationale.revisions[index].id,
        toMomentId: revision.id,
      }))
    ),
    ...outcomes.flatMap((outcome) =>
      outcome.revisions.slice(1).map((revision, index) => ({
        id: `lineage:${outcome.id}:${outcome.revisions[index].id}:${revision.id}`,
        entityKind: "outcome" as const,
        entityId: outcome.id,
        fromMomentId: outcome.revisions[index].id,
        toMomentId: revision.id,
      }))
    ),
  ];
  const evidenceIndex = Object.fromEntries(snapshot.evidenceAtoms.map((atom) => [
    atom.id,
    {
      kind: atom.kind,
      cursor: atom.cursor,
      summary: atom.summary,
      locator: atom.locator ? structuredClone(atom.locator) : undefined,
      redacted: Boolean(atom.redacted),
      truncated: Boolean(atom.truncated),
    },
  ]));

  const observedNow = laterNow(snapshot.now, options.now);
  const semanticOperational: RendererOperationalState = {
    pendingObservationCount: snapshot.pendingObservationCount,
    lastEventAt: observedNow?.observedAt,
    activeSlotIds: skeletonRevisions.at(-1)?.slots
      .filter((slot) => slot.status === "in_progress")
      .map((slot) => slot.slotId) ?? [],
  };
  const operational: RendererOperationalState = {
    ...semanticOperational,
    ...structuredClone(options.operational ?? {}),
    pendingObservationCount:
      options.operational?.pendingObservationCount ?? semanticOperational.pendingObservationCount,
    activeSlotIds: options.operational?.activeSlotIds
      ? [...options.operational.activeSlotIds]
      : semanticOperational.activeSlotIds,
    recentActivity: options.operational?.recentActivity
      ? structuredClone(options.operational.recentActivity)
      : undefined,
  };

  const body = {
    schemaVersion: 6 as const,
    designIterationId: "SLI-010" as const,
    run: {
      id: snapshot.runId,
      status: snapshot.status,
      throughCursor: snapshot.throughCursor,
      deliveryRevision: options.deliveryRevision,
      startedAt: snapshot.startedAt,
      updatedAt: snapshot.updatedAt,
      finishedAt: snapshot.finishedAt,
      curation: {
        mode: options.curationMode,
        state: options.curationState,
        acceptance: options.acceptance ?? "unrun",
      },
    },
    now: observedNow ? structuredClone(observedNow) : undefined,
    intents,
    rationales,
    outcomes,
    moments,
    relations,
    causalRelations,
    provenanceIndex,
    lineage,
    skeleton: {
      revisions: structuredClone(skeletonRevisions),
      currentRevision: skeletonRevisions.at(-1)?.revision ?? 0,
    },
    evidenceIndex,
    ...(Object.keys(resourceIndex).length > 0 ? { resourceIndex } : {}),
    ...(Object.keys(representationIndex).length > 0
      ? { representationIndex }
      : {}),
    ...(snapshot.outcomePresentations && Object.keys(snapshot.outcomePresentations).length > 0
      ? { outcomePresentations: structuredClone(snapshot.outcomePresentations) }
      : {}),
    diagnostics: snapshot.diagnostics.map((diagnostic) => ({
      id: diagnostic.id,
      code: diagnostic.code,
      severity: diagnostic.severity,
      summary: diagnostic.summary,
      discoveredAtCursor: diagnostic.discoveredAtCursor,
      observationCount: diagnostic.observationIds.length,
    })),
    operational,
    workingAnswer: structuredClone(workingAnswer),
  };
  return {
    ...body,
    run: {
      ...body.run,
      snapshotHash: `sha256:${sha256(stableJson(body))}`,
    },
  };
}

function projectRelations(snapshot: StorylineSnapshot): RendererStoryRelation[] {
  const relations: RendererStoryRelation[] = [];
  for (const rationale of snapshot.rationales) {
    for (const link of rationale.intentLinks) {
      relations.push({
        id: semanticId("relation", `addresses:${rationale.id}:${link.intentId}`),
        kind: "addresses",
        rationaleId: rationale.id,
        intentId: link.intentId,
        discoveredAtCursor: link.discoveredAtCursor,
        reason: link.reason,
      });
    }
  }
  for (const outcome of snapshot.outcomes) {
    for (const link of outcome.intentLinks) {
      relations.push({
        id: semanticId("relation", `fulfills:${outcome.id}:${link.intentId}`),
        kind: "fulfills",
        outcomeId: outcome.id,
        intentId: link.intentId,
        discoveredAtCursor: link.discoveredAtCursor,
        reason: link.reason,
      });
    }
  }
  return uniqueRelations(relations);
}

function rationaleStatus(revision: RationaleRevision): RendererRationaleStatus {
  if (revision.formation === "superseded") return "superseded";
  if (
    revision.assurance === "contradicted"
    || revision.assurance === "mixed"
    || revision.condition === "disturbed"
  ) return "contradicted";
  if (revision.assurance === "verified") return "validated";
  if (revision.formation === "materialized") return "evidenced";
  return "framed";
}

function outcomeStatus(revision: OutcomeRevision): RendererOutcomeStatus {
  if (revision.formation === "superseded") return "superseded";
  if (
    revision.assurance === "contradicted"
    || revision.condition === "blocked"
    || revision.condition === "disturbed"
  ) return "failed";
  if (revision.assurance === "verified") return "verified";
  if (revision.formation === "materialized") return "materialized";
  // Distinguished from "forming": nothing is on its way to existing here —
  // the delivery is the Agent's statement, and that is all there is to see.
  if (revision.formation === "claimed") return "claimed";
  return "forming";
}

function primaryLocator(
  representations: readonly RendererOutcomeRepresentation[],
): EvidenceLocator | undefined {
  const representation = representations[0];
  if (!representation) return undefined;
  switch (representation.kind) {
    case "image":
    case "plot":
    case "table":
      return { path: representation.sourcePath };
    case "web_preview":
      return { path: representation.entryPath, mediaType: "text/html" };
    case "file_set":
      return representation.files[0]
        ? { path: representation.files[0].path }
        : undefined;
    case "pipeline":
    case "ui_surface":
      return undefined;
  }
}

function representationResourceIds(
  representation: RendererOutcomeRepresentation,
): string[] {
  if (representation.kind === "image") return [representation.resourceId];
  if (representation.kind === "web_preview") {
    return representation.assets.map((asset) => asset.resourceId);
  }
  if (representation.kind === "file_set") {
    return representation.files.flatMap((file) =>
      file.resourceId ? [file.resourceId] : []
    );
  }
  return [];
}

function projectResources(snapshot: StorylineSnapshot): {
  resourceIndex: Record<string, RendererOutcomeResource>;
  resourceIdsByEvidence: Map<string, string[]>;
} {
  const resourceIndex: Record<string, RendererOutcomeResource> = {};
  const resourceIdsByEvidence = new Map<string, string[]>();
  for (const atom of snapshot.evidenceAtoms) {
    const label = atom.locator?.path?.trim();
    if (!label || label.startsWith("/") || label.includes("..")) continue;
    const mediaType = atom.locator?.mediaType;
    const candidates = [
      {
        id: atom.metadata?.rendererResourceId,
        sha256: atom.metadata?.rendererResourceSha256,
        stored: atom.metadata?.rendererResourceStored,
        kind: atom.metadata?.rendererResourceContentKind === "image"
          ? "image" as const
          : "diff" as const,
      },
      {
        id: atom.metadata?.rendererSnapshotResourceId,
        sha256: atom.metadata?.rendererSnapshotResourceSha256,
        stored: atom.metadata?.rendererSnapshotResourceStored,
        kind: mediaType?.startsWith("image/") ? "image" as const : "file" as const,
      },
    ];
    for (const candidate of candidates) {
      if (
        typeof candidate.id !== "string"
        || !/^resource-[a-f0-9]{24,64}$/.test(candidate.id)
      ) continue;
      resourceIndex[candidate.id] = {
        id: candidate.id,
        evidenceAtomId: atom.id,
        kind: candidate.kind,
        label,
        mediaType,
        sha256: typeof candidate.sha256 === "string"
          ? candidate.sha256
          : atom.locator?.sha256,
        availability: atom.redacted
          ? "redacted"
          : candidate.stored === true
            ? "fetchable"
            : "metadata_only",
      };
      resourceIdsByEvidence.set(atom.id, unique([
        ...(resourceIdsByEvidence.get(atom.id) ?? []),
        candidate.id,
      ]));
    }
  }
  return { resourceIndex, resourceIdsByEvidence };
}

function projectProvenanceIndex(
  snapshot: StorylineSnapshot,
  relations: readonly RendererCausalRelation[],
): Record<string, RendererRevisionProvenance> {
  const atomById = new Map(snapshot.evidenceAtoms.map((atom) => [atom.id, atom]));
  const titleByEntity = new Map([
    ...snapshot.rationales.map((item) => [item.id, item.name] as const),
    ...snapshot.outcomes.map((item) => [item.id, item.name] as const),
  ]);
  const index: Record<string, RendererRevisionProvenance> = {};
  const registerRevision = (
    revisionId: string,
    evidenceLinks: readonly EvidenceLink[],
  ): void => {
    const grouped = new Map<RendererEvidenceGroupKind, string[]>();
    for (const link of evidenceLinks) {
      const atom = atomById.get(link.atomId);
      const kind = provenanceEvidenceKind(atom?.kind, atom?.authority, atom?.locator);
      grouped.set(kind, unique([...(grouped.get(kind) ?? []), link.atomId]));
    }
    index[revisionId] = {
      evidenceGroups: [...grouped.entries()].map(([kind, evidenceAtomIds]) => ({
        kind,
        count: evidenceAtomIds.length,
        evidenceAtomIds,
      })),
      sources: evidenceLinks.flatMap((link) => {
        const atom = atomById.get(link.atomId);
        if (!atom) return [];
        const path = atom.locator?.path;
        const command = atom.locator?.command;
        return [{
          evidenceAtomId: atom.id,
          kind: provenanceEvidenceKind(atom.kind, atom.authority, atom.locator),
          label: boundedSourceLabel(path ?? command ?? atom.summary),
          direct: true,
          viaRevisionIds: [],
          ...(path ? { path } : {}),
          ...(command ? { command: boundedSourceLabel(command) } : {}),
        }];
      }).slice(0, 6),
      upstream: [],
      downstream: [],
    };
  };
  snapshot.rationales.forEach((entity) => entity.revisions.forEach((revision) =>
    registerRevision(revision.id, revision.evidenceLinks)
  ));
  snapshot.outcomes.forEach((entity) => entity.revisions.forEach((revision) =>
    registerRevision(revision.id, revision.evidenceLinks)
  ));
  for (const relation of relations) {
    const upstream = index[relation.to.revisionId];
    const downstream = index[relation.from.revisionId];
    if (!upstream || !downstream) continue;
    upstream.upstream.push({
      relationId: relation.id,
      entityKind: relation.from.entityKind,
      entityId: relation.from.entityId,
      revisionId: relation.from.revisionId,
      title: titleByEntity.get(relation.from.entityId) ?? relation.from.entityId,
      relationKind: relation.kind,
      role: relation.role,
      summary: relation.summary,
    });
    downstream.downstream.push({
      relationId: relation.id,
      entityKind: relation.to.entityKind,
      entityId: relation.to.entityId,
      revisionId: relation.to.revisionId,
      title: titleByEntity.get(relation.to.entityId) ?? relation.to.entityId,
      relationKind: relation.kind,
      role: relation.role,
      summary: relation.summary,
    });
  }
  // Frozen schema-v6 runs can carry the older rationaleRelations collection.
  // Normalize it at the projection seam so replay gains the same one-hop UI.
  for (const relation of snapshot.rationaleRelations ?? []) {
    const fromEntity = snapshot.rationales.find((item) => item.id === relation.fromRationaleId);
    const toEntity = snapshot.rationales.find((item) => item.id === relation.toRationaleId);
    const from = fromEntity?.revisions.at(-1);
    const to = toEntity?.revisions.at(-1);
    if (!from || !to || !index[from.id] || !index[to.id]) continue;
    const alreadyProjected = relations.some((candidate) =>
      candidate.kind === "rationale_informs_rationale"
      && candidate.from.revisionId === from.id
      && candidate.to.revisionId === to.id
    );
    if (alreadyProjected) continue;
    const role = relation.kind === "depends_on" || relation.kind === "informs"
      ? "informs" as const
      : "qualifies" as const;
    index[to.id].upstream.push({
      relationId: relation.id,
      entityKind: "rationale",
      entityId: fromEntity!.id,
      revisionId: from.id,
      title: fromEntity!.name,
      relationKind: "rationale_informs_rationale",
      role,
      summary: relation.summary,
    });
    index[from.id].downstream.push({
      relationId: relation.id,
      entityKind: "rationale",
      entityId: toEntity!.id,
      revisionId: to.id,
      title: toEntity!.name,
      relationKind: "rationale_informs_rationale",
      role,
      summary: relation.summary,
    });
  }
  return index;
}

function boundedSourceLabel(value: string): string {
  const compact = value.replace(/\s+/gu, " ").trim();
  return compact.length > 92 ? `${compact.slice(0, 89)}...` : compact;
}

function provenanceEvidenceKind(
  kind: string | undefined,
  authority: string | undefined,
  locator: EvidenceLocator | undefined,
): RendererEvidenceGroupKind {
  if (authority === "agent_expression") return "testimony";
  if (kind === "test_result" || kind === "build_result" || kind === "command_result") {
    return "execution";
  }
  if (
    /(?:search|research|citation|url)/iu.test(`${kind ?? ""} ${locator?.path ?? ""}`)
    || locator?.mediaType === "text/html"
  ) return "research";
  return "workspace";
}

const MAX_REPRESENTATION_INDEX_BYTES = 256 * 1024;

function boundedRepresentationIndex(
  candidates: Record<string, RendererOutcomeRepresentation>,
): Record<string, RendererOutcomeRepresentation> {
  const selected: Record<string, RendererOutcomeRepresentation> = {};
  for (const representation of Object.values(candidates).sort((left, right) =>
    left.discoveredAtCursor - right.discoveredAtCursor
    || left.id.localeCompare(right.id)
  )) {
    const next = { ...selected, [representation.id]: representation };
    if (Buffer.byteLength(JSON.stringify(next), "utf8") > MAX_REPRESENTATION_INDEX_BYTES) {
      if (representation.role === "primary") {
        throw new Error("Primary Outcome representations exceed the 256 KiB snapshot budget.");
      }
      continue;
    }
    selected[representation.id] = representation;
  }
  return selected;
}

function correctionRationaleIds(correction: RationaleIdentityCorrection): string[] {
  switch (correction.kind) {
    case "rename":
      return [correction.rationaleId];
    case "merge":
      return unique([...correction.sourceRationaleIds, correction.targetRationaleId]);
    case "split":
      return unique([correction.sourceRationaleId, ...correction.targetRationaleIds]);
    case "supersede":
      return unique([correction.rationaleId, ...correction.successorRationaleIds]);
  }
}

function compareMoments(left: RendererMoment, right: RendererMoment): number {
  return left.discoveredAtCursor - right.discoveredAtCursor
    || left.kind.localeCompare(right.kind)
    || left.id.localeCompare(right.id);
}

function semanticId(prefix: string, value: string): string {
  return `${prefix}-${sha256(value).slice(0, 24)}`;
}

function uniqueRelations(
  relations: readonly RendererStoryRelation[],
): RendererStoryRelation[] {
  return [...new Map(relations.map((relation) => [relation.id, relation])).values()]
    .sort((left, right) =>
      left.discoveredAtCursor - right.discoveredAtCursor
      || left.id.localeCompare(right.id)
    );
}

function laterNow(
  semantic: StorylineNow | undefined,
  observed: StorylineNow | undefined,
): StorylineNow | undefined {
  if (!observed) return semantic;
  if (!semantic || observed.cursor >= semantic.cursor) return observed;
  return semantic;
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
