import type { OutcomePresentationRevision } from "./outcome-presentation";
import type { OutcomeWorker } from "./outcome-worker";
import type { RationaleWorker } from "./rationale-worker";
import type {
  ProvenanceCandidateQueueItem,
  ProvenanceHint,
  ProvenanceReconciler,
  ProvenanceRelationDebt,
} from "./provenance-reconciler";
import type { ResourceCatalogSnapshot } from "./resource-lineage";
import type { SemanticBatchPlannerState, SemanticWorkerRole } from "./semantic-batch-planner";
import type { SemanticWorkerCoordinatorState } from "./semantic-worker-coordinator";
import type { IntervalPolicy, WotStorySegment } from "./interval-window";

/** JSON-compatible data retained from a runner or semantic worker. */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | JsonValue[]
  | { [key: string]: JsonValue };

export type RunStatus = "active" | "completed";
export type ObservationChannel = "trace" | "skeleton";
export type ObservationAuthority =
  | "user_request"
  | "agent_expression"
  | "workspace_observation"
  | "execution_result"
  | "runtime_diagnostic";
export type FormationState =
  | "claimed"
  | "forming"
  | "materialized"
  | "superseded";
export type ConditionState =
  | "unknown"
  | "healthy"
  | "disturbed"
  | "blocked"
  | "partial";
export type AssuranceState =
  | "agent_reported"
  | "observed"
  | "verified"
  | "contradicted"
  | "mixed";

export type EvidenceRelation =
  | "supports"
  | "verifies"
  | "contradicts"
  | "contextualizes";

export type EvidenceAtomKind =
  | "file_change"
  | "file_diff"
  | "file_snapshot"
  | "symbol"
  | "command_result"
  | "test_result"
  | "build_result"
  | "emit_claim"
  | "agent_message"
  | "runtime_observation"
  | "other";

export interface EvidenceLocator {
  path?: string;
  symbol?: string;
  startLine?: number;
  endLine?: number;
  command?: string;
  sha256?: string;
  mediaType?: string;
}

/**
 * An immutable, bounded piece of causal evidence. Evidence atoms are inputs to
 * semantic aggregation; they are deliberately not rationales themselves.
 */
export interface EvidenceAtom {
  id: string;
  observationId: string;
  cursor: number;
  kind: EvidenceAtomKind;
  channel: ObservationChannel;
  authority: ObservationAuthority;
  summary: string;
  locator?: EvidenceLocator;
  content?: string;
  redacted?: boolean;
  truncated?: boolean;
  metadata?: Record<string, JsonValue>;
}

export type ObservationKind =
  | "user_message"
  | "skeleton_op"
  | "file_change"
  | "command"
  | "test_result"
  | "build_result"
  | "agent_message"
  | "plan_update"
  | "tool_call"
  | "run_state"
  | "error"
  | "other";

export type ObservationStatus =
  | "started"
  | "completed"
  | "progressed"
  | "failed"
  | "blocked"
  | "abandoned"
  | "unknown";

export type ObservationSource =
  | "native"
  | "emitter"
  | "runner"
  | "user"
  | "derived";

/** The normalized, append-only input accepted by the Curator. */
export interface ObservationEnvelope {
  id: string;
  runId: string;
  cursor: number;
  receivedAt: string;
  kind: ObservationKind;
  source: ObservationSource;
  channel: ObservationChannel;
  authority: ObservationAuthority;
  summary?: string;
  agentId?: string;
  status?: ObservationStatus;
  native?: boolean;
  routine?: boolean;
  payload?: JsonValue;
  evidenceAtoms?: EvidenceAtom[];
}

export type SkeletonSlotStatus =
  | "planned"
  | "in_progress"
  | "claimed_done"
  | "blocked"
  | "abandoned";

export interface SkeletonSlotStub {
  slotId: string;
  label: string;
  purpose: string;
}

export type SkeletonOp =
  | { op: "initialize_skeleton"; slots: SkeletonSlotStub[]; reason: string }
  | ({ op: "declare_slot"; after?: string; reason: string } & SkeletonSlotStub)
  | { op: "rename_slot"; slotId: string; label?: string; purpose?: string; reason: string }
  | { op: "split_slot"; slotId: string; into: SkeletonSlotStub[]; reason: string }
  | { op: "merge_slots"; slotIds: string[]; into: SkeletonSlotStub; reason: string }
  | { op: "reorder_slots"; order: string[]; reason: string }
  | { op: "retire_slot"; slotId: string; reason: string }
  | { op: "mark_slot"; slotId: string; status: SkeletonSlotStatus; note?: string };

export interface SkeletonSlot extends SkeletonSlotStub {
  status: SkeletonSlotStatus;
  declaredAtCursor: number;
  updatedAtCursor: number;
  note?: string;
}

export interface SkeletonRevision {
  revision: number;
  discoveredAtCursor: number;
  reason: string;
  operation: SkeletonOp;
  slots: SkeletonSlot[];
}

export type SlotAttachmentRole = "outcome" | "rationale";

export interface SkeletonAttachment {
  id: string;
  slotId: string;
  role: SlotAttachmentRole;
  entityId: string;
  revisionId: string;
  evidenceAtomIds: string[];
  discoveredAtCursor: number;
}

export type SlotEntityChange = "added" | "revised" | "moved_in" | "moved_out" | "removed";

/**
 * Explicit, append-only semantic history for one entity within a delivery
 * Slot. Absence from a later worker response never creates one of these
 * events.
 */
export interface SlotEntityEvent {
  id: string;
  slotId: string;
  entityKind: OutcomeEntityKind;
  entityId: string;
  change: SlotEntityChange;
  discoveredAtCursor: number;
  reason: string;
  revisionId?: string;
  otherSlotId?: string;
}

/** One semantic-worker-written, Curator-validated account item for a delivery slot. */
export interface SlotAccountItem {
  /** Stable within one slot so revisions expose local additions/removals. */
  itemId: string;
  /** A concise account of established work in the context of this slot. */
  text: string;
  /** Every visible statement resolves to one attached canonical revision. */
  revision: SemanticRevisionRef;
  /** Why this entity was added or revised in this account. */
  changeReason?: string;
}

/** A full evidence-backed account snapshot for one delivery slot. */
export interface SlotAccountRevision {
  id: string;
  slotId: string;
  ordinal: number;
  discoveredAtCursor: number;
  reason: string;
  items: SlotAccountItem[];
  /** Explicit changes in this revision. Legacy snapshots may omit this. */
  changes?: SlotEntityEvent[];
}

export type ReconciliationClass =
  | "corroborate"
  | "contradict"
  | "unattributed"
  | "unsupported";

export interface SkeletonReconciliation {
  id: string;
  class: ReconciliationClass;
  slotId?: string;
  evidenceAtomIds: string[];
  note: string;
  discoveredAtCursor: number;
  status: "open" | "resolved";
  resolvedAtCursor?: number;
}

export type SlotEvidenceState =
  | "empty"
  | "claimed_unevidenced"
  | "evidenced"
  | "contested";

export interface WorkingAnswerSlot {
  slotId: string;
  label: string;
  purpose: string;
  agentStatus: SkeletonSlotStatus;
  evidenceState: SlotEvidenceState;
  intentIds: string[];
  outcomes: SemanticRevisionRef[];
  rationales: SemanticRevisionRef[];
  /** Empty for legacy runs that predate curated slot accounts. */
  accountRevisions?: SlotAccountRevision[];
  /** Preferred schema-v7 history; account snapshots are legacy-compatible. */
  entityEvents?: SlotEntityEvent[];
}

export interface WorkingAnswer {
  skeletonRevision: number;
  slots: WorkingAnswerSlot[];
  unattributed: Array<{ evidenceAtomId: string; summary: string }>;
  coverage: Array<{ intentId: string; covered: boolean }>;
}

export type IntentRevisionKind = "established" | "revised" | "retired";

export interface IntentRevision {
  id: string;
  ordinal: number;
  kind: IntentRevisionKind;
  summary: string;
  discoveredAtCursor: number;
  sourceObservationIds: string[];
}

export interface IntentThread {
  id: string;
  createdAtCursor: number;
  revisions: IntentRevision[];
}

export interface EvidenceLink {
  atomId: string;
  relation: EvidenceRelation;
  reason: string;
}

export interface SemanticIntentLink {
  intentId: string;
  discoveredAtCursor: number;
  reason: string;
}

export type OutcomeRepresentationRole = "primary" | "supporting";

interface OutcomeRepresentationBase {
  id: string;
  outcomeId: string;
  /** The Outcome revision whose appearance owns this representation. */
  targetRevisionId: string;
  discoveredAtCursor: number;
  role: OutcomeRepresentationRole;
  title: string;
  evidenceAtomIds: string[];
  /** Stable semantic slot within one Outcome; versions replace in place. */
  slotId: string;
  version: number;
  supersedesId?: string;
}

export type RationaleEvolutionStage =
  | "outlined"
  | "structured"
  | "inspectable"
  | "presentable";

export interface RationaleEvolutionMilestone {
  revisionId: string;
  cursor: number;
  stage: RationaleEvolutionStage;
  summary: string;
}

export interface RationaleEvolution {
  stage: RationaleEvolutionStage;
  latestChange: string;
  milestones: RationaleEvolutionMilestone[];
}

export interface OutcomePlotEncoding {
  field: string;
  type: "nominal" | "ordinal" | "quantitative" | "temporal";
  label?: string;
}

export type OutcomePlotValue = string | number | null;

export type OutcomeRepresentation =
  | (OutcomeRepresentationBase & {
      kind: "image";
      resourceId: string;
      mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml";
      contentClass: "image" | "plot";
      sourcePath: string;
    })
  | (OutcomeRepresentationBase & {
      kind: "plot";
      chartType: "bar" | "line" | "scatter";
      rows: Array<Record<string, OutcomePlotValue>>;
      x: OutcomePlotEncoding;
      y: OutcomePlotEncoding;
      color?: OutcomePlotEncoding;
      sourcePath: string;
      sourceChartId?: string;
      totalRows: number;
      truncated: boolean;
    })
  | (OutcomeRepresentationBase & {
      kind: "table";
      sourcePath: string;
      columns: string[];
      rows: string[][];
      truncated: boolean;
      totalRows: number;
      totalColumns: number;
      omittedRows: number;
      omittedColumns: number;
      sampleStrategy: "bounded_semantic_columns";
    })
  | (OutcomeRepresentationBase & {
      kind: "file_set";
      files: Array<{
        path: string;
        changeWeight: number;
        resourceId?: string;
      }>;
    })
  | (OutcomeRepresentationBase & {
      kind: "pipeline";
      steps: Array<{ label: string }>;
    })
  | (OutcomeRepresentationBase & {
      kind: "ui_surface";
      surfaceKind: "page" | "component" | "dashboard" | "report";
      layout: "stack" | "grid" | "sidebar" | "dashboard";
      regions: Array<{
        label: string;
        kind: "text" | "chart" | "table" | "control" | "navigation";
      }>;
      interactions: string[];
    })
  | (OutcomeRepresentationBase & {
      kind: "web_preview";
      /** Opaque ID resolved only by the run-scoped Preview Broker. */
      previewId: string;
      entryPath: string;
      entryResourceId: string;
      assets: Array<{
        path: string;
        resourceId: string;
        mediaType: string;
        sha256: string;
        sizeBytes: number;
      }>;
    });

export interface RationaleRevision {
  id: string;
  rationaleId: string;
  ordinal: number;
  discoveredAtCursor: number;
  /**
   * One bounded sentence: the judgment learned from evidence and how it
   * changes, constrains, validates, or advances the task.
   */
  contribution: string;
  formation: FormationState;
  condition: ConditionState;
  assurance: AssuranceState;
  evidenceLinks: EvidenceLink[];
  intentLinks: SemanticIntentLink[];
  /** Present on schema-v6 worker-authored revisions; absent on legacy replay. */
  category?: "motivation" | "insight" | "decision" | "constraint" | "uncertainty";
  attribution?: "agent_declared" | "curator_inferred" | "corroborated";
  taskEffect?: string;
  /** Concise worker-authored explanation of this semantic revision. */
  changeReason?: string;
}

export interface RationaleEvidenceAttachment {
  id: string;
  targetRevisionId: string;
  discoveredAtCursor: number;
  summary: string;
  evidenceLinks: EvidenceLink[];
}

export interface Rationale {
  id: string;
  initialName: string;
  name: string;
  definition: string;
  purpose: string;
  discoveredAtCursor: number;
  revisions: RationaleRevision[];
  evidenceAttachments: RationaleEvidenceAttachment[];
  intentLinks: SemanticIntentLink[];
  aliases: string[];
  supersededBy: string[];
}

export type OutcomeKind =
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

export interface OutcomeRationaleLink {
  rationaleId: string;
  role: "insight" | "constraint" | "validation";
  discoveredAtCursor: number;
  reason: string;
  evidenceLinks: EvidenceLink[];
}

export interface OutcomeRevision {
  id: string;
  outcomeId: string;
  ordinal: number;
  discoveredAtCursor: number;
  /** One bounded sentence describing the user-useful result at this revision. */
  result: string;
  formation: FormationState;
  condition: ConditionState;
  assurance: AssuranceState;
  evidenceLinks: EvidenceLink[];
  intentLinks: SemanticIntentLink[];
  representationIds: string[];
  /** Concise worker-authored explanation of this semantic revision. */
  changeReason?: string;
}

/** A durable semantic result. Files and previews are representations of it. */
export interface Outcome {
  id: string;
  initialName: string;
  name: string;
  purpose: string;
  kind: OutcomeKind;
  discoveredAtCursor: number;
  revisions: OutcomeRevision[];
  representations: OutcomeRepresentation[];
  intentLinks: SemanticIntentLink[];
  rationaleLinks: OutcomeRationaleLink[];
  aliases: string[];
  supersededBy: string[];
}

export type OutcomeEntityKind = "rationale" | "outcome";

export interface SemanticRevisionRef {
  entityKind: OutcomeEntityKind;
  entityId: string;
  revisionId: string;
}

/**
 * Evidence-backed causal relation between concrete revisions. Temporal
 * adjacency, shared Intent, or co-occurrence never imply this relation.
 */
export type CausalRelation =
  | {
      id: string;
      kind: "rationale_shapes_outcome";
      from: SemanticRevisionRef & { entityKind: "rationale" };
      to: SemanticRevisionRef & { entityKind: "outcome" };
      role: "insight" | "constraint" | "validation";
      summary: string;
      discoveredAtCursor: number;
      evidenceLinks: EvidenceLink[];
    }
  | {
      id: string;
      kind: "outcome_supports_outcome";
      from: SemanticRevisionRef & { entityKind: "outcome" };
      to: SemanticRevisionRef & { entityKind: "outcome" };
      role: "enables" | "produces" | "composes" | "validates";
      summary: string;
      discoveredAtCursor: number;
      evidenceLinks: EvidenceLink[];
    }
  | {
      id: string;
      kind: "outcome_informs_rationale";
      from: SemanticRevisionRef & { entityKind: "outcome" };
      to: SemanticRevisionRef & { entityKind: "rationale" };
      role: "informs" | "qualifies" | "contradicts";
      summary: string;
      discoveredAtCursor: number;
      evidenceLinks: EvidenceLink[];
    }
  | {
      id: string;
      kind: "rationale_informs_rationale";
      from: SemanticRevisionRef & { entityKind: "rationale" };
      to: SemanticRevisionRef & { entityKind: "rationale" };
      role: "informs" | "qualifies" | "contradicts";
      summary: string;
      discoveredAtCursor: number;
      evidenceLinks: EvidenceLink[];
    };

export type RationaleRelationKind =
  | "depends_on"
  | "contains"
  | "complements"
  | "produces"
  | "informs"
  | "related_to";

export interface RationaleRelation {
  id: string;
  fromRationaleId: string;
  toRationaleId: string;
  kind: RationaleRelationKind;
  summary: string;
  discoveredAtCursor: number;
  evidenceLinks: EvidenceLink[];
}

export interface SupportingWork {
  id: string;
  discoveredAtCursor: number;
  summary: string;
  evidenceLinks: EvidenceLink[];
}

export interface UnresolvedEvidence {
  id: string;
  discoveredAtCursor: number;
  summary: string;
  reason: string;
  evidenceAtomIds: string[];
  resolutions: Array<{
    evidenceAtomId: string;
    discoveredAtCursor: number;
  }>;
  status: "open" | "resolved";
  resolvedAtCursor?: number;
}

export type RationaleIdentityCorrection =
  | {
      id: string;
      kind: "rename";
      discoveredAtCursor: number;
      rationaleId: string;
      previousName: string;
      newName: string;
      reason: string;
      evidenceLinks: EvidenceLink[];
    }
  | {
      id: string;
      kind: "merge";
      discoveredAtCursor: number;
      sourceRationaleIds: string[];
      targetRationaleId: string;
      reason: string;
      evidenceLinks: EvidenceLink[];
    }
  | {
      id: string;
      kind: "split";
      discoveredAtCursor: number;
      sourceRationaleId: string;
      targetRationaleIds: string[];
      reason: string;
      evidenceLinks: EvidenceLink[];
    }
  | {
      id: string;
      kind: "supersede";
      discoveredAtCursor: number;
      rationaleId: string;
      successorRationaleIds: string[];
      reason: string;
      evidenceLinks: EvidenceLink[];
    };

/** Latest observed activity; it is never advanced by a timer or heartbeat. */
export interface StorylineNow {
  observationId: string;
  cursor: number;
  observedAt: string;
  summary: string;
  kind: ObservationKind;
  agentId?: string;
}

export type CuratorTrigger =
  | "intent_bootstrap"
  | "semantic_cycle"
  | "user_message"
  | "finish_run";

export interface CuratorDiagnostic {
  id: string;
  code:
    | "invalid_worker_delta"
    | "semantic_worker_error"
    | "unresolved_pending_evidence"
    | "skeleton_protocol_violation"
    | "intent_protocol_violation"
    | "invalid_outcome_representation"
    | "invalid_relation_hint"
    | "unresolved_relation_drain";
  severity: "info" | "warning" | "error";
  summary: string;
  discoveredAtCursor: number;
  observationIds: string[];
  details?: JsonValue;
}

export interface JudgeIntentView {
  id: string;
  summary: string;
  status: "active" | "retired";
  revision: number;
}

export interface JudgeSlotDigest {
  id: string;
  label: string;
  purpose: string;
  status: SkeletonSlotStatus;
  /** Existing coverage retained when a delta updates only part of a slot. */
  intentIds: string[];
  attachedCount: number;
  accountRevision: number;
  accountItems: SlotAccountItem[];
}

export interface JudgeIdentityCandidate {
  entityKind: OutcomeEntityKind;
  entityId: string;
  revisionId: string;
  title: string;
  statement: string;
  locatorPaths: string[];
}

export interface JudgeRequest {
  protocol: "storyline-semantic-judge/v3";
  mode: "intent_bootstrap" | "semantic_cycle";
  runId: string;
  trigger: CuratorTrigger;
  attempt: 1 | 2;
  throughCursor: number;
  /**
   * Where in the trace the work being recorded actually happened, when that
   * differs from the prefix the proposal is validated against. Interval
   * scheduling drains a closed window after later observations have already
   * been ingested, so stamping revisions with `throughCursor` would file them
   * one period after the window whose story describes them. Defaults to
   * `throughCursor`, and must never exceed it.
   */
  discoveryCursor?: number;
  intents: JudgeIntentView[];
  skeleton: {
    revision: number;
    slots: JudgeSlotDigest[];
    recentStructuralChanges: Array<{
      revision: number;
      cursor: number;
      reason: string;
      op: SkeletonOp["op"];
    }>;
  };
  testimony: ObservationEnvelope[];
  artifact: EvidenceAtom[];
  identityCandidates: JudgeIdentityCandidate[];
  openItems: { unattributed: string[]; unsupported: string[] };
}

export interface ProposedEvidenceLink {
  atomId: string;
  relation: EvidenceRelation;
  reason: string;
}

export interface ProposedRationaleRevision {
  contribution: string;
  formation?: FormationState;
  condition?: ConditionState;
  assurance?: AssuranceState;
  evidenceLinks: ProposedEvidenceLink[];
  intentRefs?: string[];
}

export interface ProposedOutcomeRevision {
  result: string;
  formation?: FormationState;
  condition?: ConditionState;
  assurance?: AssuranceState;
  evidenceLinks: ProposedEvidenceLink[];
  intentRefs?: string[];
  /** Invalid candidates are discarded without rejecting the Outcome revision. */
  representations?: ProposedOutcomeRepresentation[];
}

export type ProposedOutcomeRepresentation =
  | {
      kind: "pipeline";
      role: OutcomeRepresentationRole;
      title: string;
      evidenceAtomIds: string[];
      steps: Array<{ label: string }>;
    }
  | {
      kind: "ui_surface";
      role: OutcomeRepresentationRole;
      title: string;
      evidenceAtomIds: string[];
      surfaceKind: "page" | "component" | "dashboard" | "report";
      layout: "stack" | "grid" | "sidebar" | "dashboard";
      regions: Array<{
        label: string;
        kind: "text" | "chart" | "table" | "control" | "navigation";
      }>;
      interactions: string[];
    };

export interface ProposedRationaleSeed {
  ref: string;
  name: string;
  definition: string;
  purpose: string;
  revision: ProposedRationaleRevision;
}

export interface ProposedOutcomeSeed {
  ref: string;
  name: string;
  purpose: string;
  kind: OutcomeKind;
  revision: ProposedOutcomeRevision;
}

export interface ProposedOutcomeRef {
  entityKind: OutcomeEntityKind;
  entityRef: string;
  /** Omit to use the latest visible/proposed revision of the entity. */
  revisionRef?: string;
}

export interface ProposedSlotAccountItem {
  itemId: string;
  text: string;
  revision: ProposedOutcomeRef;
  changeReason?: string;
}

export interface ProposedSlotEntityChange {
  itemId: string;
  change: SlotEntityChange;
  reason: string;
  revision: ProposedOutcomeRef;
  otherSlotId?: string;
}

export type JudgeOperation =
  | {
      kind: "establish_intents";
      intents: Array<{ ref: string; summary: string }>;
    }
  | {
      kind: "add_intent";
      intent: { ref: string; summary: string };
      sourceObservationIds: string[];
    }
  | {
      kind: "revise_intent";
      intentId: string;
      summary: string;
      sourceObservationIds: string[];
    }
  | {
      kind: "retire_intent";
      intentId: string;
      summary: string;
      sourceObservationIds: string[];
    }
  | { kind: "create_rationale"; rationale: ProposedRationaleSeed }
  | {
      kind: "append_rationale_revision";
      rationaleRef: string;
      revision: ProposedRationaleRevision;
    }
  | {
      kind: "attach_rationale_evidence";
      rationaleRef: string;
      summary: string;
      evidenceLinks: ProposedEvidenceLink[];
    }
  | {
      kind: "create_outcome";
      outcome: ProposedOutcomeSeed;
    }
  | {
      kind: "append_outcome_revision";
      outcomeRef: string;
      revision: ProposedOutcomeRevision;
      /**
       * Restates the Outcome's name when the revision changed what the thing
       * is. A check named "Failed Comparison Check" at v1 kept that title after
       * v2 recorded it passing, so the card's heading contradicted its own
       * statement. Unlike `rename_rationale` this is not an identity
       * correction — nothing was misnamed — so it carries no reason or
       * evidence of its own: the revision's changeReason already says why.
       * Omitted when the name is unchanged.
       */
      name?: string;
    }
  | {
      kind: "attach_outcome_representation";
      outcomeRef: string;
      targetRevisionRef?: string;
      representations: ProposedOutcomeRepresentation[];
      evidenceLinks: ProposedEvidenceLink[];
    }
  | {
      kind: "link_outcome_intent";
      outcome: ProposedOutcomeRef;
      intentRefs: string[];
      reason: string;
    }
  | {
      kind: "link_rationale_outcome";
      outcomeRef: string;
      rationaleRef: string;
      rationaleRevisionRef?: string;
      outcomeRevisionRef?: string;
      role: OutcomeRationaleLink["role"];
      summary: string;
      evidenceLinks: ProposedEvidenceLink[];
    }
  | {
      kind: "link_outcome_outcome";
      fromOutcomeRef: string;
      toOutcomeRef: string;
      fromRevisionRef?: string;
      toRevisionRef?: string;
      role: "enables" | "produces" | "composes" | "validates";
      summary: string;
      evidenceLinks: ProposedEvidenceLink[];
    }
  | {
      kind: "link_outcome_rationale";
      outcomeRef: string;
      rationaleRef: string;
      outcomeRevisionRef?: string;
      rationaleRevisionRef?: string;
      role: "informs" | "qualifies" | "contradicts";
      summary: string;
      evidenceLinks: ProposedEvidenceLink[];
    }
  | {
      kind: "link_rationale_rationale";
      fromRationaleRef: string;
      toRationaleRef: string;
      fromRevisionRef?: string;
      toRevisionRef?: string;
      role: "informs" | "qualifies" | "contradicts";
      summary: string;
      evidenceLinks: ProposedEvidenceLink[];
    }
  | {
      kind: "add_relation";
      fromRationaleRef: string;
      toRationaleRef: string;
      relation: RationaleRelationKind;
      summary: string;
      evidenceLinks?: ProposedEvidenceLink[];
    }
  | {
      kind: "record_supporting_work";
      summary: string;
      evidenceLinks: ProposedEvidenceLink[];
    }
  | {
      kind: "record_unresolved_evidence";
      summary: string;
      reason: string;
      evidenceAtomIds: string[];
    }
  | {
      kind: "rename_rationale";
      rationaleRef: string;
      newName: string;
      reason: string;
      evidenceLinks?: ProposedEvidenceLink[];
    }
  | {
      kind: "merge_rationales";
      sourceRationaleRefs: string[];
      targetRationaleRef: string;
      reason: string;
      evidenceLinks?: ProposedEvidenceLink[];
    }
  | {
      kind: "split_rationale";
      sourceRationaleRef: string;
      targets: ProposedRationaleSeed[];
      reason: string;
      evidenceLinks?: ProposedEvidenceLink[];
    }
  | {
      kind: "supersede_rationale";
      rationaleRef: string;
      successorRationaleRefs: string[];
      reason: string;
      evidenceLinks?: ProposedEvidenceLink[];
    }
  | {
      kind: "attach";
      revision: ProposedOutcomeRef;
      slotId: string;
      role: SlotAttachmentRole;
    }
  | {
      kind: "detach";
      revisionId: string;
      slotId: string;
      reason: string;
    }
  | {
      kind: "reconcile";
      slotId: string;
      class: "corroborate" | "contradict";
      evidenceIds: string[];
      note: string;
    }
  | {
      kind: "unattributed";
      evidenceIds: string[];
      note: string;
    }
  | {
      kind: "map_slot_intent";
      slotId: string;
      intentIds: string[];
    }
  | {
      kind: "revise_slot_account";
      slotId: string;
      reason: string;
      /** Full current account, not a patch. */
      items: ProposedSlotAccountItem[];
      /** Explicit semantic changes; omission is supported only for legacy adapters. */
      changes?: ProposedSlotEntityChange[];
    };

export interface JudgeProposal {
  protocol: "storyline-semantic-judge/v3";
  summary?: string;
  operations: JudgeOperation[];
}

export interface JudgeAuditCall {
  id: string;
  trigger: CuratorTrigger;
  attempt: 1 | 2;
  throughCursor: number;
  inputHash: string;
  rulesVersion: string;
  judgeName: string;
  judgeVersion: string;
  startedAt: string;
  completedAt: string;
  cached: boolean;
  verdict: "accepted" | "rejected" | "error";
  validationErrors: string[];
  corrections?: string[];
  request: JudgeRequest;
  proposal?: JudgeProposal;
  error?: string;
}

/** Audit record for one role-specific semantic worker invocation. */
export interface SemanticWorkerAuditCall {
  id: string;
  role: SemanticWorkerRole | "relation";
  trigger: string;
  throughCursor: number;
  inputHash: string;
  workerName: string;
  workerVersion: string;
  startedAt: string;
  completedAt: string;
  verdict: "accepted" | "error" | "skipped";
  facetIds: string[];
  /** Planner receipts make the canonical call joinable to its exact batch. */
  receiptKeys?: string[];
  /** Concrete child transport join, when the adapter reached a child result. */
  childCallId?: string;
  childRequestHash?: string;
  request?: JsonValue;
  delta?: JsonValue;
  error?: string;
}

export interface CuratorCounters {
  intent: number;
  rationale: number;
  outcome: number;
  revision: number;
  attachment: number;
  relation: number;
  supporting: number;
  unresolved: number;
  correction: number;
  causalRelation: number;
  diagnostic: number;
  audit: number;
  skeletonAttachment: number;
  reconciliation: number;
  slotAccountRevision: number;
  slotEntityEvent: number;
}

/** Persisted state used by adapters. Callers should treat it as opaque. */
export interface CuratorRunState {
  schemaVersion: 6;
  runId: string;
  userPrompt: string;
  status: RunStatus;
  version: number;
  lastCursor: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  intents: IntentThread[];
  rationales: Rationale[];
  outcomes: Outcome[];
  causalRelations: CausalRelation[];
  rationaleRelations: RationaleRelation[];
  identityCorrections: RationaleIdentityCorrection[];
  supportingWork: SupportingWork[];
  unresolvedEvidence: UnresolvedEvidence[];
  observations: ObservationEnvelope[];
  evidenceAtoms: EvidenceAtom[];
  skeletonRevisions: SkeletonRevision[];
  skeletonAttachments: SkeletonAttachment[];
  slotAccountRevisions: SlotAccountRevision[];
  /** Explicit entity-level Slot history; optional only for legacy state. */
  slotEntityEvents?: SlotEntityEvent[];
  slotIntentMap: Record<string, string[]>;
  reconciliations: SkeletonReconciliation[];
  now?: StorylineNow;
  pendingObservationIds: string[];
  diagnostics: CuratorDiagnostic[];
  judgeCalls: JudgeAuditCall[];
  /** Schema-v6 role-specific worker state. Optional only for legacy replay. */
  semanticPlanner?: SemanticBatchPlannerState;
  semanticWorkerHealth?: SemanticWorkerCoordinatorState;
  semanticWorkerCalls?: SemanticWorkerAuditCall[];
  /** Bounded unresolved semantic-relation candidates retained across cycles. */
  provenanceRelationDebt?: ProvenanceRelationDebt[];
  /** Persistent exact-revision candidates; request budgeting never discards this queue. */
  provenanceCandidateQueue?: ProvenanceCandidateQueueItem[];
  /** Non-authoritative entity-worker leads awaiting central reconciliation. */
  provenanceHints?: Array<ProvenanceHint & { id: string }>;
  /** Exact candidate dispositions, including no-link, which prevent repeated judgment. */
  provenanceRelationReceipts?: string[];
  /** Fixed-interval mode: one narrated account per closed trace window. */
  intervalStories?: IntervalStoryRecord[];
  resourceCatalog?: ResourceCatalogSnapshot;
  outcomePresentations?: Record<string, OutcomePresentationRevision[]>;
  /** Host-owned exact semantic keys; prevents cross-batch duplicate entities. */
  semanticIdentityRegistry?: {
    outcomeByProductKey: Record<string, string>;
    rationaleByClaimKey: Record<string, string>;
  };
  observationInputHashes: Record<string, string>;
  counters: CuratorCounters;
}

export interface StorylineSnapshot {
  schemaVersion: 6;
  runId: string;
  userPrompt: string;
  status: RunStatus;
  version: number;
  throughCursor: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  intents: IntentThread[];
  rationales: Rationale[];
  outcomes: Outcome[];
  causalRelations: CausalRelation[];
  rationaleRelations: RationaleRelation[];
  identityCorrections: RationaleIdentityCorrection[];
  supportingWork: SupportingWork[];
  unresolvedEvidence: UnresolvedEvidence[];
  evidenceAtoms: EvidenceAtom[];
  skeletonRevisions: SkeletonRevision[];
  skeletonAttachments: SkeletonAttachment[];
  slotAccountRevisions: SlotAccountRevision[];
  slotEntityEvents?: SlotEntityEvent[];
  slotIntentMap: Record<string, string[]>;
  reconciliations: SkeletonReconciliation[];
  workingAnswer: WorkingAnswer;
  now?: StorylineNow;
  pendingObservationCount: number;
  diagnostics: CuratorDiagnostic[];
  judgeCalls: JudgeAuditCall[];
  semanticWorkerCalls?: SemanticWorkerAuditCall[];
  /** Relation candidates retained independently from accepted entity revisions. */
  provenanceRelationDebt?: ProvenanceRelationDebt[];
  /** Fixed-interval mode: one narrated account per closed trace window. */
  intervalStories?: IntervalStoryRecord[];
  outcomePresentations?: Record<string, OutcomePresentationRevision[]>;
}

/**
 * The relation worker's per-window narrative, keyed to the shared interval
 * windows the baseline summarizer also cuts. The live session grafts it onto
 * the matching BaselineSummaryCard.wotStory for the WOT board.
 */
export interface IntervalStoryRecord {
  ordinal: number;
  fromCursor: number;
  toCursor: number;
  open?: boolean;
  story: WotStorySegment[];
  origin: "worker" | "fallback";
  createdAt: string;
}

export interface StartRun {
  type: "start_run";
  runId: string;
  userPrompt: string;
  startedAt?: string;
}

export interface IngestObservations {
  type: "ingest_observations";
  runId: string;
  observations: ObservationEnvelope[];
}

export interface FinishRun {
  type: "finish_run";
  runId: string;
  finishedAt?: string;
}

export type CuratorCommand = StartRun | IngestObservations | FinishRun;

export interface CuratorResult {
  changed: boolean;
  triggerCalls: CuratorTrigger[];
  acceptedObservationIds: string[];
  ignoredObservationIds: string[];
  addedDiagnosticIds: string[];
  /** Earliest wall-clock instant when an empty poll may consume aged pending evidence. */
  nextWakeAt?: string;
  snapshot: StorylineSnapshot;
}

/**
 * Persistence seam. `save` must atomically reject a stale `expectedVersion`;
 * `null` means that the run must not already exist.
 */
export interface CuratorStore {
  load(runId: string): Promise<CuratorRunState | undefined>;
  save(state: CuratorRunState, expectedVersion: number | null): Promise<void>;
}

export interface CuratorClock {
  now(): string;
}

export interface StorylineCuratorOptions {
  store: CuratorStore;
  outcomeWorker: OutcomeWorker;
  rationaleWorker: RationaleWorker;
  provenanceReconciler?: ProvenanceReconciler;
  /**
   * Fixed-interval scheduling: semantic cycles fire at shared window
   * boundaries (the same policy must drive the baseline summarizer) and the
   * relation worker narrates each closed window. Absent, the legacy debounce
   * triggering is used unchanged.
   */
  intervalPolicy?: IntervalPolicy;
  clock?: CuratorClock;
}

export interface StorylineCurator {
  process(command: CuratorCommand, context?: CuratorProcessContext): Promise<CuratorResult>;
  read(runId: string, throughCursor?: number): Promise<StorylineSnapshot>;
}

export interface CuratorProcessContext {
  signal?: AbortSignal;
}
