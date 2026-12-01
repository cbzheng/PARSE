import type {
  Rationale,
  RationaleIdentityCorrection,
  SemanticIntentLink,
  RationaleRevision,
  AssuranceState,
  CuratorRunState,
  CuratorTrigger,
  EvidenceAtom,
  EvidenceLink,
  FormationState,
  IntentThread,
  JudgeIntentView,
  JudgeOperation,
  JudgeProposal,
  JudgeRequest,
  ObservationEnvelope,
  ProposedRationaleSeed,
  ProposedRationaleRevision,
  ProposedOutcomeSeed,
  ProposedOutcomeRevision,
  ProposedEvidenceLink,
  ProposedOutcomeRef,
  Outcome,
  OutcomeRevision,
  SemanticRevisionRef,
  StorylineNow,
  StorylineSnapshot,
} from "./types";
import { isManagedRuntimeGuidanceCommand } from "./command-classification";
import { buildOutcomeRepresentations } from "./outcome-representation";
import { projectWorkingAnswer, refreshDeterministicReconciliation } from "./skeleton";
import { SemanticBatchPlanner } from "./semantic-batch-planner";
import { WorkspaceResourceCatalog } from "./resource-lineage";

export const MAX_EVIDENCE_ATOM_CONTENT_BYTES = 16 * 1024;
export const MAX_INITIAL_INTENTS = 10;
export const MAX_INTENT_SUMMARY_GRAPHEMES = 48;
export const MAX_INTENT_SUMMARY_ENGLISH_WORDS = 7;
export const MAX_ENTITY_TITLE_GRAPHEMES = 56;
export const MAX_ENTITY_TITLE_ENGLISH_WORDS = 8;
export const MAX_STATEMENT_GRAPHEMES = 160;
export const MAX_STATEMENT_ENGLISH_WORDS = 28;
const MAX_RELATION_SUMMARY_GRAPHEMES = 160;

const EMPTY_COUNTERS: CuratorRunState["counters"] = {
  intent: 0,
  rationale: 0,
  outcome: 0,
  revision: 0,
  attachment: 0,
  relation: 0,
  supporting: 0,
  unresolved: 0,
  correction: 0,
  causalRelation: 0,
  diagnostic: 0,
  audit: 0,
  skeletonAttachment: 0,
  reconciliation: 0,
  slotAccountRevision: 0,
  slotEntityEvent: 0,
};

export function createEmptyRunState(
  runId: string,
  userPrompt: string,
  startedAt: string,
): CuratorRunState {
  return {
    schemaVersion: 6,
    runId,
    userPrompt,
    status: "active",
    version: 0,
    lastCursor: 0,
    startedAt,
    updatedAt: startedAt,
    intents: [],
    rationales: [],
    outcomes: [],
    causalRelations: [],
    rationaleRelations: [],
    identityCorrections: [],
    supportingWork: [],
    unresolvedEvidence: [],
    observations: [],
    evidenceAtoms: [],
    skeletonRevisions: [],
    skeletonAttachments: [],
    slotAccountRevisions: [],
    slotEntityEvents: [],
    slotIntentMap: {},
    reconciliations: [],
    pendingObservationIds: [],
    diagnostics: [],
    judgeCalls: [],
    semanticPlanner: new SemanticBatchPlanner().snapshot(),
    semanticWorkerHealth: {
      roles: {
        outcome: { status: "healthy", consecutiveFailures: 0 },
        rationale: { status: "healthy", consecutiveFailures: 0 },
      },
    },
    semanticWorkerCalls: [],
    provenanceRelationDebt: [],
    provenanceCandidateQueue: [],
    provenanceHints: [],
    provenanceRelationReceipts: [],
    resourceCatalog: new WorkspaceResourceCatalog().snapshot(),
    outcomePresentations: {},
    semanticIdentityRegistry: {
      outcomeByProductKey: {},
      rationaleByClaimKey: {},
    },
    observationInputHashes: {},
    counters: { ...EMPTY_COUNTERS },
  };
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}

function stableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableJsonValue);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stableJsonValue(item)]),
    );
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(stableJsonValue(value));
}

/** Stable SHA-256 for replay identity and cached adjudication. */
export async function stableHash(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(stableStringify(value));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `sha256-${hex}`;
}

export function currentIntentView(thread: IntentThread): JudgeIntentView {
  const revision = thread.revisions.at(-1);
  if (!revision) {
    throw new Error(`Intent ${thread.id} has no revisions.`);
  }
  return {
    id: thread.id,
    summary: revision.summary,
    status: revision.kind === "retired" ? "retired" : "active",
    revision: revision.ordinal,
  };
}

export function observationSummary(observation: ObservationEnvelope): string {
  const summary = observation.summary?.trim();
  if (summary) return summary;
  if (observation.kind === "skeleton_op") return "Agent revised its delivery structure.";
  if (observation.kind === "file_change") return "A file change was observed.";
  if (observation.kind === "test_result") return "A test result was observed.";
  if (observation.kind === "build_result") return "A build result was observed.";
  return `Observed ${observation.kind.replaceAll("_", " ")}.`;
}

export function isNowEligible(observation: ObservationEnvelope): boolean {
  if (observation.routine) return false;
  return (
    observation.source === "native" ||
    observation.source === "user" ||
    observation.kind === "skeleton_op"
  );
}

export function nowFromObservation(
  observation: ObservationEnvelope,
): StorylineNow {
  return {
    observationId: observation.id,
    cursor: observation.cursor,
    observedAt: observation.receivedAt,
    summary: observationSummary(observation),
    kind: observation.kind,
    agentId: observation.agentId,
  };
}

export function isRoutineObservation(observation: ObservationEnvelope): boolean {
  if (observation.routine) return true;
  if (
    observation.status === "started"
    && (
      observation.kind === "command"
      || observation.kind === "test_result"
      || observation.kind === "build_result"
      || observation.kind === "tool_call"
    )
  ) {
    return true;
  }
  if (observation.kind !== "command") return false;
  const item = observationPayloadItem(observation);
  const command = typeof item?.command === "string" ? item.command : "";
  if (isManagedRuntimeGuidanceCommand(command)) return true;
  const serialized = stableStringify(observation.payload ?? "").toLowerCase();
  return (
    serialized.includes("storyline-emitter") ||
    serialized.includes("storyline-emits.jsonl")
  );
}

/**
 * Runtime setup notices stay visible in the activity trace, but they do not
 * describe the task or workspace and must never consume semantic-worker budget.
 */
export function isOperationalOnlyObservation(
  observation: ObservationEnvelope,
): boolean {
  const summary = observationSummary(observation).toLowerCase();
  return (
    (
      summary.includes("--dangerously-bypass-hook-trust")
      && summary.includes("enabled hooks may run without review")
    )
    || (
      summary.includes("--full-auto")
      && summary.includes("deprecated")
    )
    || (
      summary.includes("codex_models_manager::manager")
      && (
        summary.includes("failed to renew cache ttl")
        || summary.includes("supports_reasoning_summaries")
      )
    )
  );
}

export function countsTowardPendingThreshold(
  observation: ObservationEnvelope,
): boolean {
  return !isRoutineObservation(observation)
    && !isOperationalOnlyObservation(observation)
    && observation.channel === "trace";
}

export function highSignalTrigger(
  observation: ObservationEnvelope,
): CuratorTrigger | undefined {
  if (isRoutineObservation(observation)) return undefined;
  if (observation.kind === "user_message") return "user_message";
  if (
    observation.kind === "test_result" ||
    observation.kind === "build_result"
  ) {
    return observation.status === "started" ? undefined : "semantic_cycle";
  }
  return undefined;
}

/**
 * Preserve observable facts even when an upstream enricher had no causal diff
 * to attach. These atoms intentionally remain coarse: rules prohibit a bare
 * path atom from birthing a Rationale, while a worker can still use it as
 * context, supporting work, contradiction, or unresolved evidence.
 */
export function deriveObservationAtoms(
  observation: ObservationEnvelope,
): EvidenceAtom[] {
  if (
    isRoutineObservation(observation)
    || isOperationalOnlyObservation(observation)
    || observation.channel === "skeleton"
  ) {
    return [];
  }

  const base = {
    observationId: observation.id,
    cursor: observation.cursor,
    channel: observation.channel,
    authority: observation.authority,
  };
  const summary = boundedRedacted(observationSummary(observation), 500);
  const metadata: Record<string, import("./types").JsonValue> = {
    status: observation.status ?? "unknown",
  };

  if (
    observation.kind === "test_result" &&
    observation.status !== "started"
  ) {
    return [{
      ...base,
      id: `${observation.id}:test-result`,
      kind: "test_result",
      summary,
      locator: commandLocator(observation),
      metadata: { ...metadata, ...resultMetadata(observation) },
    }];
  }
  if (
    observation.kind === "build_result" &&
    observation.status !== "started"
  ) {
    return [{
      ...base,
      id: `${observation.id}:build-result`,
      kind: "build_result",
      summary,
      locator: commandLocator(observation),
      metadata: { ...metadata, ...resultMetadata(observation) },
    }];
  }
  if (
    observation.kind === "command" &&
    observation.status !== "started" &&
    observation.status !== "unknown"
  ) {
    return [{
      ...base,
      id: `${observation.id}:command-result`,
      kind: "command_result",
      summary,
      locator: commandLocator(observation),
      metadata: { ...metadata, ...resultMetadata(observation) },
    }];
  }
  if (
    observation.kind === "file_change" &&
    observation.status === "completed"
  ) {
    const changes = fileChanges(observation);
    if (changes.length === 0) {
      return [{
        ...base,
        id: `${observation.id}:file-change`,
        kind: "file_change",
        summary,
        metadata,
      }];
    }
    return changes.map((change, index) => ({
      ...base,
      id: `${observation.id}:file-change-${String(index + 1).padStart(3, "0")}`,
      kind: "file_change" as const,
      summary: boundedRedacted(
        `Observed a completed file change for ${change.path}.`,
        500,
      ),
      locator: { path: change.path },
      metadata: {
        ...metadata,
        changeKind: change.kind ?? "unknown",
      },
    }));
  }
  if (observation.kind === "agent_message") {
    return [{
      ...base,
      id: `${observation.id}:agent-message`,
      kind: "agent_message",
      summary,
      metadata,
    }];
  }
  if (observation.kind === "error") {
    return [{
      ...base,
      id: `${observation.id}:runtime-error`,
      kind: "runtime_observation",
      summary,
      metadata: { ...metadata, severity: "error" },
    }];
  }
  if (
    observation.kind === "tool_call" &&
    observation.status !== "started"
  ) {
    return [{
      ...base,
      id: `${observation.id}:tool-result`,
      kind: "runtime_observation",
      summary,
      metadata,
    }];
  }
  return [];
}

export function validateEvidenceAtomProvenance(
  observation: ObservationEnvelope,
  atom: EvidenceAtom,
): string[] {
  const allowedKinds: Partial<
    Record<ObservationEnvelope["kind"], EvidenceAtom["kind"][]>
  > = {
    file_change: ["file_change", "file_diff", "file_snapshot", "symbol"],
    command: ["command_result"],
    test_result: ["test_result"],
    build_result: ["build_result"],
    agent_message: ["agent_message"],
    tool_call: ["runtime_observation"],
    run_state: ["runtime_observation"],
    error: ["runtime_observation"],
    plan_update: ["other"],
    other: ["other", "runtime_observation"],
  };
  const allowed = allowedKinds[observation.kind] ?? [];
  const errors: string[] = [];
  if (!allowed.includes(atom.kind)) {
    errors.push(
      `${atom.kind} evidence is incompatible with ${observation.kind} observation ${observation.id}.`,
    );
  }
  if (atom.channel !== observation.channel) {
    errors.push(`Evidence atom ${atom.id} channel must match observation ${observation.id}.`);
  }
  if (atom.kind === "emit_claim") {
    errors.push("The Skeleton emitter cannot create evidence claims.");
  }
  if (atom.content !== undefined) {
    const byteLength = new TextEncoder().encode(atom.content).byteLength;
    if (byteLength > MAX_EVIDENCE_ATOM_CONTENT_BYTES) {
      errors.push(
        `Evidence atom ${atom.id} content is ${byteLength} bytes; maximum is ${MAX_EVIDENCE_ATOM_CONTENT_BYTES}.`,
      );
    }
  }
  if (
    atom.locator?.startLine !== undefined &&
    (!Number.isSafeInteger(atom.locator.startLine) || atom.locator.startLine < 1)
  ) {
    errors.push(`Evidence atom ${atom.id} has an invalid startLine.`);
  }
  if (
    atom.locator?.endLine !== undefined &&
    (!Number.isSafeInteger(atom.locator.endLine) ||
      atom.locator.endLine < (atom.locator.startLine ?? 1))
  ) {
    errors.push(`Evidence atom ${atom.id} has an invalid endLine.`);
  }
  return errors;
}

function observationPayloadItem(
  observation: ObservationEnvelope,
): Record<string, unknown> | undefined {
  const payload = asRecord(observation.payload);
  const event = asRecord(payload?.event) ?? payload;
  return asRecord(event?.item) ?? event;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function commandLocator(
  observation: ObservationEnvelope,
): EvidenceAtom["locator"] | undefined {
  const item = observationPayloadItem(observation);
  const command = typeof item?.command === "string"
    ? boundedRedacted(item.command, 2_000)
    : undefined;
  return command ? { command } : undefined;
}

function resultMetadata(
  observation: ObservationEnvelope,
): Record<string, import("./types").JsonValue> {
  const item = observationPayloadItem(observation);
  const exitCode = item?.exit_code ?? item?.exitCode;
  return typeof exitCode === "number" && Number.isFinite(exitCode)
    ? { exitCode }
    : {};
}

function fileChanges(
  observation: ObservationEnvelope,
): Array<{ path: string; kind?: string }> {
  const item = observationPayloadItem(observation);
  if (!Array.isArray(item?.changes)) return [];
  return item.changes.flatMap((candidate) => {
    const change = asRecord(candidate);
    const path = typeof change?.path === "string" ? change.path.trim() : "";
    if (!path) return [];
    return [{
      path: boundedRedacted(path, 1_000),
      kind: typeof change?.kind === "string" ? change.kind : undefined,
    }];
  });
}

function boundedRedacted(value: string, limit: number): string {
  const redacted = value
    .replace(
      /\b(api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|secret)\b\s*[:=]\s*([^\s,;]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(/\b(?:sk|ghp|github_pat)_[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]");
  return redacted.length <= limit
    ? redacted
    : `${redacted.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function newestVisibleName(
  rationale: Rationale,
  corrections: RationaleIdentityCorrection[],
): { name: string; aliases: string[] } {
  let name = rationale.initialName;
  const aliases: string[] = [];
  for (const correction of corrections) {
    if (correction.kind !== "rename" || correction.rationaleId !== rationale.id) {
      continue;
    }
    aliases.push(name);
    name = correction.newName;
  }
  return { name, aliases: unique(aliases) };
}

function visibleSuccessors(
  rationaleId: string,
  corrections: RationaleIdentityCorrection[],
): string[] {
  const successors: string[] = [];
  for (const correction of corrections) {
    if (correction.kind === "merge") {
      if (
        correction.sourceRationaleIds.includes(rationaleId) &&
        correction.targetRationaleId !== rationaleId
      ) {
        successors.push(correction.targetRationaleId);
      }
    } else if (
      correction.kind === "split" &&
      correction.sourceRationaleId === rationaleId
    ) {
      successors.push(...correction.targetRationaleIds);
    } else if (
      correction.kind === "supersede" &&
      correction.rationaleId === rationaleId
    ) {
      successors.push(...correction.successorRationaleIds);
    }
  }
  return unique(successors);
}

export function snapshotAt(
  state: CuratorRunState,
  throughCursor?: number,
): StorylineSnapshot {
  const requestedCursor = throughCursor ?? state.lastCursor;
  const isExplicitPrefix = throughCursor !== undefined;
  if (!Number.isInteger(requestedCursor) || requestedCursor < 0) {
    throw new Error("throughCursor must be a non-negative integer.");
  }
  if (requestedCursor > state.lastCursor) {
    throw new Error(
      `throughCursor ${requestedCursor} is beyond run cursor ${state.lastCursor}.`,
    );
  }

  const visibleAtomIds = new Set(
    state.evidenceAtoms
      .filter((atom) => atom.cursor <= requestedCursor)
      .map((atom) => atom.id),
  );
  const evidenceLinks = <T extends EvidenceLink>(links: T[]): T[] =>
    links.filter((link) => visibleAtomIds.has(link.atomId));
  const corrections = state.identityCorrections
    .filter((item) => item.discoveredAtCursor <= requestedCursor)
    .map((item) => ({ ...clone(item), evidenceLinks: evidenceLinks(item.evidenceLinks) }));

  const intents = state.intents
    .map((thread) => ({
      ...clone(thread),
      revisions: thread.revisions.filter(
        (revision) => revision.discoveredAtCursor <= requestedCursor,
      ),
    }))
    .filter((thread) => thread.revisions.length > 0);
  const visibleIntentIds = new Set(intents.map((intent) => intent.id));

  const rationales = state.rationales
    .filter((rationale) => rationale.discoveredAtCursor <= requestedCursor)
    .map((rationale) => {
      const visibleName = newestVisibleName(rationale, corrections);
      return {
        ...clone(rationale),
        name: visibleName.name,
        aliases: visibleName.aliases,
        supersededBy: visibleSuccessors(rationale.id, corrections),
        revisions: rationale.revisions
          .filter(
            (revision) => revision.discoveredAtCursor <= requestedCursor,
          )
          .map((revision) => ({
            ...clone(revision),
            evidenceLinks: evidenceLinks(revision.evidenceLinks),
            intentLinks: revision.intentLinks.filter(
              (link) =>
                link.discoveredAtCursor <= requestedCursor &&
                visibleIntentIds.has(link.intentId),
            ),
          })),
        evidenceAttachments: rationale.evidenceAttachments
          .filter(
            (attachment) =>
              attachment.discoveredAtCursor <= requestedCursor,
          )
          .map((attachment) => ({
            ...clone(attachment),
            evidenceLinks: evidenceLinks(attachment.evidenceLinks),
          })),
        intentLinks: rationale.intentLinks.filter(
          (link) =>
            link.discoveredAtCursor <= requestedCursor &&
            visibleIntentIds.has(link.intentId),
        ),
      };
    });
  const visibleRationaleIds = new Set(rationales.map((rationale) => rationale.id));
  const outcomes = state.outcomes
    .filter((outcome) => outcome.discoveredAtCursor <= requestedCursor)
    .map((outcome) => ({
      ...clone(outcome),
      revisions: outcome.revisions
        .filter((revision) => revision.discoveredAtCursor <= requestedCursor)
        .map((revision) => ({
          ...clone(revision),
          evidenceLinks: evidenceLinks(revision.evidenceLinks),
          intentLinks: revision.intentLinks.filter(
            (link) =>
              link.discoveredAtCursor <= requestedCursor
              && visibleIntentIds.has(link.intentId),
          ),
        })),
      representations: outcome.representations
        .filter(
          (representation) =>
            representation.discoveredAtCursor <= requestedCursor
            && representation.evidenceAtomIds.every((atomId) =>
              visibleAtomIds.has(atomId)
            ),
        )
        .map(clone),
      intentLinks: outcome.intentLinks.filter(
        (link) =>
          link.discoveredAtCursor <= requestedCursor
          && visibleIntentIds.has(link.intentId),
      ),
      rationaleLinks: outcome.rationaleLinks
        .filter(
          (link) =>
            link.discoveredAtCursor <= requestedCursor
            && visibleRationaleIds.has(link.rationaleId),
        )
        .map((link) => ({
          ...clone(link),
          evidenceLinks: evidenceLinks(link.evidenceLinks),
        })),
    }));
  const visibleOutcomeIds = new Set(outcomes.map((outcome) => outcome.id));
  const visibleRevisionIds = new Set([
    ...rationales.flatMap((rationale) => rationale.revisions.map((revision) => revision.id)),
    ...outcomes.flatMap((outcome) => outcome.revisions.map((revision) => revision.id)),
  ]);

  const skeletonRevisions = state.skeletonRevisions
    .filter((revision) => revision.discoveredAtCursor <= requestedCursor)
    .map(clone);
  const skeletonAttachments = state.skeletonAttachments
    .filter((attachment) =>
      attachment.discoveredAtCursor <= requestedCursor
      && visibleRevisionIds.has(attachment.revisionId)
      && attachment.evidenceAtomIds.every((id) => visibleAtomIds.has(id))
    )
    .map(clone);
  const slotAccountRevisions = (state.slotAccountRevisions ?? [])
    .filter((revision) =>
      revision.discoveredAtCursor <= requestedCursor
      && revision.items.every((item) => visibleRevisionIds.has(item.revision.revisionId))
    )
    .map(clone);
  const slotEntityEvents = (state.slotEntityEvents ?? [])
    .filter((event) =>
      event.discoveredAtCursor <= requestedCursor
      && (!event.revisionId || visibleRevisionIds.has(event.revisionId))
    )
    .map(clone);
  const visibleSlotIds = new Set(
    skeletonRevisions.at(-1)?.slots.map((slot) => slot.slotId) ?? [],
  );
  const slotIntentMap = Object.fromEntries(Object.entries(state.slotIntentMap)
    .filter(([slotId]) => visibleSlotIds.has(slotId))
    .map(([slotId, intentIds]) => [
      slotId,
      intentIds.filter((intentId) => visibleIntentIds.has(intentId)),
    ]));
  const reconciliations = state.reconciliations
    .filter((item) => item.discoveredAtCursor <= requestedCursor)
    .map((item) => {
      const visible = clone(item);
      if (visible.resolvedAtCursor !== undefined && visible.resolvedAtCursor > requestedCursor) {
        visible.status = "open";
        delete visible.resolvedAtCursor;
      }
      visible.evidenceAtomIds = visible.evidenceAtomIds.filter((id) => visibleAtomIds.has(id));
      return visible;
    });

  const visibleObservations = state.observations.filter(
    (observation) => observation.cursor <= requestedCursor,
  );
  const lastNowObservation = visibleObservations
    .filter(isNowEligible)
    .at(-1);
  const visibleJudgeCalls = state.judgeCalls.filter(
    (call) => call.throughCursor <= requestedCursor,
  );
  const visibleWorkerCalls = (state.semanticWorkerCalls ?? []).filter(
    (call) => call.throughCursor <= requestedCursor,
  );
  const consumedThroughCursor = [
    ...visibleJudgeCalls.filter((call) => call.verdict === "accepted"),
    ...visibleWorkerCalls.filter((call) => call.verdict === "accepted"),
  ].reduce((latest, call) => Math.max(latest, call.throughCursor), 0);
  const latestVisibleAt = visibleObservations.reduce(
    (latest, observation) =>
      Date.parse(observation.receivedAt) > Date.parse(latest)
        ? observation.receivedAt
        : latest,
    state.startedAt,
  );
  const projectedUpdatedAt =
    state.status === "completed"
    && !isExplicitPrefix
    && state.finishedAt
    && Date.parse(state.finishedAt) > Date.parse(latestVisibleAt)
      ? state.finishedAt
      : latestVisibleAt;

  return {
    schemaVersion: 6,
    runId: state.runId,
    userPrompt: state.userPrompt,
    status: state.status === "completed" && !isExplicitPrefix
      ? "completed"
      : "active",
    // Store versions are affected by a suffix and therefore are not part of a
    // prefix projection. Cursor is the stable semantic snapshot version.
    version: requestedCursor,
    throughCursor: requestedCursor,
    startedAt: state.startedAt,
    updatedAt: projectedUpdatedAt,
    finishedAt:
      state.status === "completed" && !isExplicitPrefix
        ? state.finishedAt
        : undefined,
    intents,
    rationales,
    outcomes,
    causalRelations: state.causalRelations
      .filter(
        (relation) =>
          relation.discoveredAtCursor <= requestedCursor
          && visibleRevisionIds.has(relation.from.revisionId)
          && visibleRevisionIds.has(relation.to.revisionId)
          && (
            relation.from.entityKind === "rationale"
              ? visibleRationaleIds.has(relation.from.entityId)
              : visibleOutcomeIds.has(relation.from.entityId)
          )
          && (
            relation.to.entityKind === "rationale"
              ? visibleRationaleIds.has(relation.to.entityId)
              : visibleOutcomeIds.has(relation.to.entityId)
          ),
      )
      .map((relation) => ({
        ...clone(relation),
        evidenceLinks: evidenceLinks(relation.evidenceLinks),
      })),
    rationaleRelations: state.rationaleRelations
      .filter(
        (relation) =>
          relation.discoveredAtCursor <= requestedCursor &&
          visibleRationaleIds.has(relation.fromRationaleId) &&
          visibleRationaleIds.has(relation.toRationaleId),
      )
      .map((relation) => ({
        ...clone(relation),
        evidenceLinks: evidenceLinks(relation.evidenceLinks),
      })),
    identityCorrections: corrections,
    supportingWork: state.supportingWork
      .filter((item) => item.discoveredAtCursor <= requestedCursor)
      .map((item) => ({
        ...clone(item),
        evidenceLinks: evidenceLinks(item.evidenceLinks),
      })),
    unresolvedEvidence: state.unresolvedEvidence
      .filter((item) => item.discoveredAtCursor <= requestedCursor)
      .map((item) => {
        const visible = clone(item);
        visible.evidenceAtomIds = visible.evidenceAtomIds.filter((id) =>
          visibleAtomIds.has(id),
        );
        visible.resolutions = visible.resolutions.filter(
          (resolution) =>
            resolution.discoveredAtCursor <= requestedCursor &&
            visibleAtomIds.has(resolution.evidenceAtomId),
        );
        const resolvedIds = new Set(
          visible.resolutions.map((resolution) => resolution.evidenceAtomId),
        );
        const fullyResolved =
          visible.evidenceAtomIds.length > 0 &&
          visible.evidenceAtomIds.every((id) => resolvedIds.has(id));
        visible.status = fullyResolved ? "resolved" : "open";
        visible.resolvedAtCursor = fullyResolved
          ? Math.max(
              ...visible.resolutions.map(
                (resolution) => resolution.discoveredAtCursor,
              ),
            )
          : undefined;
        return visible;
      }),
    evidenceAtoms: state.evidenceAtoms.filter(
      (atom) => atom.cursor <= requestedCursor,
    ),
    skeletonRevisions,
    skeletonAttachments,
    slotAccountRevisions,
    slotEntityEvents,
    slotIntentMap,
    reconciliations,
    workingAnswer: projectWorkingAnswer({
      intents,
      evidenceAtoms: state.evidenceAtoms.filter((atom) => atom.cursor <= requestedCursor),
      skeletonRevisions,
      skeletonAttachments,
      slotAccountRevisions,
      slotEntityEvents,
      slotIntentMap,
      reconciliations,
    }),
    now: lastNowObservation
      ? nowFromObservation(lastNowObservation)
      : undefined,
    pendingObservationCount: !isExplicitPrefix
      ? state.pendingObservationIds.length
      : visibleObservations.filter(
          (observation) =>
            observation.cursor > consumedThroughCursor &&
            countsTowardPendingThreshold(observation),
        ).length,
    diagnostics: state.diagnostics.filter(
      (diagnostic) => diagnostic.discoveredAtCursor <= requestedCursor,
    ),
    judgeCalls: visibleJudgeCalls,
    semanticWorkerCalls: visibleWorkerCalls,
    provenanceRelationDebt: (state.provenanceRelationDebt ?? [])
      .filter((item) => item.lastAttemptCursor <= requestedCursor)
      .map(clone),
    ...(state.intervalStories
      ? {
        intervalStories: state.intervalStories
          .filter((story) => story.toCursor <= requestedCursor)
          .map(clone),
      }
      : {}),
    outcomePresentations: Object.fromEntries(
      Object.entries(state.outcomePresentations ?? {}).flatMap(([outcomeId, revisions]) => {
        if (!visibleOutcomeIds.has(outcomeId)) return [];
        const visible = revisions.filter((item) => item.cursor <= requestedCursor);
        return visible.length > 0 ? [[outcomeId, clone(visible)]] : [];
      }),
    ),
  };
}

function nonEmpty(value: unknown, label: string, errors: string[]): void {
  if (typeof value !== "string" || !value.trim()) {
    errors.push(`${label} must be a non-empty string.`);
  }
}

function englishWordCount(value: string): number {
  return value.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/gu)?.length ?? 0;
}

function validateBoundedText(
  value: string,
  label: string,
  limits: { graphemes: number; englishWords: number },
  errors: string[],
): void {
  nonEmpty(value, label, errors);
  const text = typeof value === "string" ? value.trim() : "";
  if ([...text].length > limits.graphemes) {
    errors.push(`${label} must contain at most ${limits.graphemes} graphemes.`);
  }
  if (englishWordCount(text) > limits.englishWords) {
    errors.push(`${label} must contain at most ${limits.englishWords} English words.`);
  }
  if (/\r|\n/u.test(text)) {
    errors.push(`${label} must be a single line.`);
  }
}

function normalizedIntentSummary(value: string): string {
  return value
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/[.!?。！？]+$/u, "")
    .toLocaleLowerCase();
}

function validateIntentSummary(
  value: string,
  label: string,
  errors: string[],
): void {
  const summary = value.trim();
  validateBoundedText(value, label, {
    graphemes: MAX_INTENT_SUMMARY_GRAPHEMES,
    englishWords: MAX_INTENT_SUMMARY_ENGLISH_WORDS,
  }, errors);
  if (
    /`|https?:\/\/|www\./iu.test(summary) ||
    /(?:^|\s)(?:#{1,6}|[-*]\s|\d+[.)]\s)/u.test(summary) ||
    /(?:^|\s)(?:\.{0,2}\/|~\/)[^\s]+/u.test(summary) ||
    /\b[\w.-]+\.(?:py|js|mjs|cjs|ts|tsx|json|jsonl|md|csv|svg|sh)\b/iu.test(summary) ||
    /(?:&&|\|\||<<|>>)/u.test(summary) ||
    /^(?:python\d*|node|npm|npx|bun|bash|sh|zsh|git|curl|wget)\s+/iu.test(summary)
  ) {
    errors.push(
      `${label} must name a user outcome, not contain Markdown, a URL, a path, or command syntax.`,
    );
  }
}

function atomObservation(
  state: CuratorRunState,
  request: JudgeRequest,
  atomId: string,
): ObservationEnvelope | undefined {
  const atom = [...state.evidenceAtoms, ...request.artifact].find(
    (candidate) => candidate.id === atomId,
  );
  if (!atom) return undefined;
  return [...state.observations, ...request.testimony].find(
    (observation) => observation.id === atom.observationId,
  );
}

function isPathOnlyAtom(atom: EvidenceAtom): boolean {
  if (atom.kind !== "file_change" && atom.kind !== "file_snapshot") {
    return false;
  }
  if (atom.content?.trim()) return false;
  if (atom.locator?.symbol) return false;
  return true;
}

function isReportedAtom(atom: EvidenceAtom): boolean {
  return atom.kind === "emit_claim" || atom.kind === "agent_message";
}

function validateEvidenceLinks(
  links: ProposedEvidenceLink[],
  label: string,
  state: CuratorRunState,
  request: JudgeRequest,
  errors: string[],
): void {
  const atoms = new Map(
    request.artifact.map((atom) => [atom.id, atom]),
  );
  const seen = new Set<string>();
  for (const [index, link] of links.entries()) {
    const key = `${link.atomId}:${link.relation}`;
    if (seen.has(key)) {
      errors.push(`${label}[${index}] duplicates ${key}.`);
    }
    seen.add(key);
    nonEmpty(link.reason, `${label}[${index}].reason`, errors);
    const atom = atoms.get(link.atomId);
    if (!atom) {
      errors.push(
        `${label}[${index}] references atom ${link.atomId}, which was not visible in this Judge request.`,
      );
    } else if (atom.cursor > request.throughCursor) {
      errors.push(
        `${label}[${index}] references future atom ${link.atomId} at cursor ${atom.cursor}.`,
      );
    } else if (link.relation === "verifies") {
      const observation = atomObservation(state, request, atom.id);
      if (
        (atom.kind !== "test_result" && atom.kind !== "build_result") ||
        observation?.status !== "completed"
      ) {
        errors.push(
          `${label}[${index}] uses verifies without a successful completed test/build result.`,
        );
      }
    }
  }
}

function validateRevisionEvidence(
  revision: Pick<
    ProposedRationaleRevision | ProposedOutcomeRevision,
    "evidenceLinks" | "assurance"
  >,
  label: string,
  state: CuratorRunState,
  request: JudgeRequest,
  errors: string[],
  options: { allowPathOnly?: boolean } = {},
): void {
  validateEvidenceLinks(
    revision.evidenceLinks,
    `${label}.evidenceLinks`,
    state,
    request,
    errors,
  );
  if (revision.evidenceLinks.length === 0) {
    errors.push(`${label} must cite at least one evidence atom.`);
    return;
  }
  if (!options.allowPathOnly) {
    validateSemanticEvidenceFloor(
      revision.evidenceLinks,
      label,
      state,
      request,
      errors,
    );
  }
  if (revision.assurance === "verified") {
    const atoms = new Map(
      request.artifact.map((atom) => [atom.id, atom]),
    );
    const verifies = revision.evidenceLinks.some((link) => {
      const atom = atoms.get(link.atomId);
      const observation = atom
        ? atomObservation(state, request, atom.id)
        : undefined;
      return (
        link.relation === "verifies" &&
        (atom?.kind === "test_result" || atom?.kind === "build_result") &&
        observation?.status === "completed"
      );
    });
    if (!verifies) {
      errors.push(
        `${label} cannot claim verified assurance without successful test/build evidence.`,
      );
    }
  }
}

function validateRationaleRevision(
  revision: ProposedRationaleRevision,
  label: string,
  state: CuratorRunState,
  request: JudgeRequest,
  errors: string[],
): void {
  validateBoundedText(revision.contribution, `${label}.contribution`, {
    graphemes: MAX_STATEMENT_GRAPHEMES,
    englishWords: MAX_STATEMENT_ENGLISH_WORDS,
  }, errors);
  validateRevisionEvidence(revision, label, state, request, errors);
}

function validateOutcomeRevision(
  revision: ProposedOutcomeRevision,
  label: string,
  state: CuratorRunState,
  request: JudgeRequest,
  errors: string[],
): void {
  validateBoundedText(revision.result, `${label}.result`, {
    graphemes: MAX_STATEMENT_GRAPHEMES,
    englishWords: MAX_STATEMENT_ENGLISH_WORDS,
  }, errors);
  // An inspectable file/resource is itself sufficient evidence that an
  // Outcome exists. Content-level evidence is required for claims *about*
  // that resource, which belong in a Rationale.
  validateRevisionEvidence(revision, label, state, request, errors, {
    allowPathOnly: true,
  });
}

function validateSemanticEvidenceFloor(
  links: ProposedEvidenceLink[],
  label: string,
  state: CuratorRunState,
  request: JudgeRequest,
  errors: string[],
): void {
  const atoms = new Map(
    request.artifact.map((atom) => [atom.id, atom]),
  );
  const cited = links
    .map((link) => atoms.get(link.atomId))
    .filter((atom): atom is EvidenceAtom => Boolean(atom));
  if (cited.length > 0 && cited.every((atom) => isPathOnlyAtom(atom))) {
    errors.push(`${label} cannot be supported only by path-level file evidence.`);
  }
  if (cited.some((atom) => atom.channel !== "trace")) {
    errors.push(`${label} semantic claims must cite trace-channel evidence.`);
  }
}

function validateRationaleSeed(
  seed: ProposedRationaleSeed,
  label: string,
  state: CuratorRunState,
  request: JudgeRequest,
  errors: string[],
): void {
  nonEmpty(seed.ref, `${label}.ref`, errors);
  validateBoundedText(seed.name, `${label}.name`, {
    graphemes: MAX_ENTITY_TITLE_GRAPHEMES,
    englishWords: MAX_ENTITY_TITLE_ENGLISH_WORDS,
  }, errors);
  nonEmpty(seed.definition, `${label}.definition`, errors);
  nonEmpty(seed.purpose, `${label}.purpose`, errors);
  if ((seed.revision.intentRefs ?? []).length === 0) {
    errors.push(`${label} must link the Rationale to at least one active intent.`);
  }
  validateRationaleRevision(seed.revision, `${label}.revision`, state, request, errors);
}

function validateOutcomeSeed(
  seed: ProposedOutcomeSeed,
  label: string,
  state: CuratorRunState,
  request: JudgeRequest,
  errors: string[],
): void {
  nonEmpty(seed.ref, `${label}.ref`, errors);
  validateBoundedText(seed.name, `${label}.name`, {
    graphemes: MAX_ENTITY_TITLE_GRAPHEMES,
    englishWords: MAX_ENTITY_TITLE_ENGLISH_WORDS,
  }, errors);
  nonEmpty(seed.purpose, `${label}.purpose`, errors);
  if ((seed.revision.intentRefs ?? []).length === 0) {
    errors.push(`${label} must link the Outcome to at least one active Goal.`);
  }
  validateOutcomeRevision(seed.revision, `${label}.revision`, state, request, errors);
}

function operationEvidenceLinks(operation: JudgeOperation): ProposedEvidenceLink[] {
  switch (operation.kind) {
    case "create_rationale":
      return operation.rationale.revision.evidenceLinks;
    case "append_rationale_revision":
      return operation.revision.evidenceLinks;
    case "attach_rationale_evidence":
    case "create_outcome":
      return operation.kind === "create_outcome"
        ? operation.outcome.revision.evidenceLinks
        : operation.evidenceLinks;
    case "append_outcome_revision":
      return operation.revision.evidenceLinks;
    case "attach_outcome_representation":
    case "link_rationale_outcome":
    case "link_outcome_outcome":
    case "link_outcome_rationale":
    case "link_rationale_rationale":
    case "record_supporting_work":
      return operation.evidenceLinks;
    case "add_relation":
    case "rename_rationale":
    case "merge_rationales":
    case "split_rationale":
    case "supersede_rationale":
      return operation.evidenceLinks ?? [];
    default:
      return [];
  }
}

export interface ProposalValidation {
  valid: boolean;
  errors: string[];
}

export function validateJudgeProposal(
  state: CuratorRunState,
  request: JudgeRequest,
  proposal: JudgeProposal,
): ProposalValidation {
  const errors: string[] = [];
  if (proposal.protocol !== "storyline-semantic-judge/v3") {
    errors.push("proposal.protocol must be storyline-semantic-judge/v3.");
  }
  if (!Array.isArray(proposal.operations)) {
    return { valid: false, errors: ["proposal.operations must be an array."] };
  }

  const rationaleRefs = new Set(state.rationales.map((rationale) => rationale.id));
  const outcomeRefs = new Set(state.outcomes.map((outcome) => outcome.id));
  const intentRefs = new Set(state.intents.map((intent) => intent.id));
  const newRationaleRefs = new Set<string>();
  const newOutcomeRefs = new Set<string>();
  const newIntentRefs = new Set<string>();
  const mutatedIntentRefs = new Set<string>();
  const intentLabelOwner = new Map(
    state.intents.map((intent) => [
      normalizedIntentSummary(currentIntentView(intent).summary),
      intent.id,
    ]),
  );
  const retiredInProposal = new Set(
    proposal.operations.flatMap((operation) =>
      operation.kind === "retire_intent" ? [operation.intentId] : [],
    ),
  );
  const intentStatusByRef = new Map(
    state.intents.map((intent) => [
      intent.id,
      currentIntentView(intent).status,
    ]),
  );
  const rationaleFormationByRef = new Map<string, FormationState>(
    state.rationales.map((rationale) => [
      rationale.id,
      rationale.revisions.at(-1)?.formation ?? "claimed",
    ]),
  );
  const rationaleNameByRef = new Map(
    state.rationales.map((rationale) => [rationale.id, rationale.name]),
  );
  const outcomeFormationByRef = new Map<string, FormationState>(
    state.outcomes.map((outcome) => [
      outcome.id,
      outcome.revisions.at(-1)?.formation ?? "claimed",
    ]),
  );
  const outcomeNameByRef = new Map(
    state.outcomes.map((outcome) => [outcome.id, outcome.name]),
  );
  type ValidationRevision = {
    token: string;
    discoveredAtCursor: number;
  };
  const outcomeValidationKey = (
    entityKind: ProposedOutcomeRef["entityKind"],
    entityRef: string,
  ): string => `${entityKind}:${entityRef}`;
  const activeSlotByEntity = new Map(
    state.skeletonAttachments.map((attachment) => [
      outcomeValidationKey(attachment.role, attachment.entityId),
      attachment.slotId,
    ]),
  );
  const knownOutcomeRevisions = new Map<string, Map<string, number>>();
  const latestOutcomeRevision = new Map<string, ValidationRevision>();
  for (const rationale of state.rationales) {
    const key = outcomeValidationKey("rationale", rationale.id);
    knownOutcomeRevisions.set(
      key,
      new Map(
        rationale.revisions.map((revision) => [
          revision.id,
          revision.discoveredAtCursor,
        ]),
      ),
    );
    const latest = rationale.revisions.at(-1);
    if (latest) {
      latestOutcomeRevision.set(key, {
        token: latest.id,
        discoveredAtCursor: latest.discoveredAtCursor,
      });
    }
  }
  for (const outcome of state.outcomes) {
    const key = outcomeValidationKey("outcome", outcome.id);
    knownOutcomeRevisions.set(
      key,
      new Map(
        outcome.revisions.map((revision) => [
          revision.id,
          revision.discoveredAtCursor,
        ]),
      ),
    );
    const latest = outcome.revisions.at(-1);
    if (latest) {
      latestOutcomeRevision.set(key, {
        token: latest.id,
        discoveredAtCursor: latest.discoveredAtCursor,
      });
    }
  }
  const relationKeys = new Set(
    state.causalRelations.map(
      (relation) =>
        `${relation.from.entityKind}:${relation.from.entityId}:${relation.from.revisionId}`
        + `>${relation.to.entityKind}:${relation.to.entityId}:${relation.to.revisionId}`
        + `:${relation.role}`,
    ),
  );
  const successorsByRef = new Map<string, Set<string>>(
    state.rationales.map((rationale) => [
      rationale.id,
      new Set(rationale.supersededBy),
    ]),
  );
  const observations = new Map(
    [...state.observations, ...request.testimony].map((observation) => [
      observation.id,
      observation,
    ]),
  );
  const evidenceBackedOutcomeRefs = new Set(
    proposal.operations.flatMap((operation) => {
      switch (operation.kind) {
        case "create_rationale":
          return [operation.rationale.ref];
        case "append_rationale_revision":
        case "attach_rationale_evidence":
          return [operation.rationaleRef];
        case "create_outcome":
          return [operation.outcome.ref];
        case "append_outcome_revision":
        case "attach_outcome_representation":
          return [operation.outcomeRef];
        default:
          return [];
      }
    }),
  );
  const alreadyUnresolvedAtomIds = new Set(
    state.unresolvedEvidence
      .filter((item) => item.status === "open")
      .flatMap((item) => item.evidenceAtomIds),
  );
  const latestRationaleEvidenceByRef = new Map(
    state.rationales.map((rationale) => [
      rationale.id,
      new Set(rationale.revisions.at(-1)?.evidenceLinks.map((link) => link.atomId) ?? []),
    ]),
  );
  const analysesLinkedToOutcomes = new Set(
    state.causalRelations.flatMap((relation) =>
      relation.kind === "rationale_shapes_outcome"
        ? [relation.from.entityId]
        : []
    ),
  );
  const analysesAttachedToSlots = new Set(
    state.rationales.flatMap((rationale) => {
      const latestRevisionId = rationale.revisions.at(-1)?.id;
      return latestRevisionId && state.skeletonAttachments.some((attachment) =>
          attachment.role === "rationale"
          && attachment.entityId === rationale.id
          && attachment.revisionId === latestRevisionId
        )
        ? [rationale.id]
        : [];
    }),
  );
  const outcomeSuccessors = new Map<string, Set<string>>();
  for (const relation of state.causalRelations) {
    if (relation.kind !== "outcome_supports_outcome") continue;
    const successors = outcomeSuccessors.get(relation.from.entityId) ?? new Set<string>();
    successors.add(relation.to.entityId);
    outcomeSuccessors.set(relation.from.entityId, successors);
  }
  const outcomePathExists = (start: string, target: string): boolean => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current || seen.has(current)) continue;
      if (current === target) return true;
      seen.add(current);
      stack.push(...(outcomeSuccessors.get(current) ?? []));
    }
    return false;
  };

  const validateIntentSources = (
    ids: string[],
    label: string,
  ): void => {
    if (ids.length === 0) {
      errors.push(`${label} must cite a user_message observation.`);
    }
    const currentRequestIds = new Set(
      request.testimony.map((observation) => observation.id),
    );
    for (const id of ids) {
      const observation = observations.get(id);
      if (
        !observation ||
        observation.kind !== "user_message" ||
        observation.source !== "user"
      ) {
        errors.push(`${label} references non-user observation ${id}.`);
      } else if (!currentRequestIds.has(id)) {
        errors.push(`${label} must reference a user message in this batch: ${id}.`);
      }
    }
  };

  const validateAndClaimIntentSummary = (
    summary: string,
    ref: string,
    label: string,
  ): void => {
    validateIntentSummary(summary, label, errors);
    const normalized = normalizedIntentSummary(summary);
    if (!normalized) return;
    const owner = intentLabelOwner.get(normalized);
    if (owner && owner !== ref) {
      errors.push(`${label} duplicates the Goal label owned by ${owner}.`);
      return;
    }
    intentLabelOwner.set(normalized, ref);
  };

  const requireRationaleRef = (ref: string, label: string): void => {
    if (!rationaleRefs.has(ref) && !newRationaleRefs.has(ref)) {
      errors.push(`${label} references unknown Rationale ${ref}.`);
    }
  };
  const requireOutcomeEntityRef = (ref: string, label: string): void => {
    if (!outcomeRefs.has(ref) && !newOutcomeRefs.has(ref)) {
      errors.push(`${label} references unknown outcome ${ref}.`);
    }
  };
  const requireSemanticRevisionRef = (ref: ProposedOutcomeRef, label: string): void => {
    if (ref.entityKind === "rationale") {
      requireRationaleRef(ref.entityRef, `${label}.entityRef`);
    } else {
      requireOutcomeEntityRef(ref.entityRef, `${label}.entityRef`);
    }
  };
  const registerProposedOutcomeRevision = (
    entityKind: ProposedOutcomeRef["entityKind"],
    entityRef: string,
    operationIndex: number,
  ): void => {
    latestOutcomeRevision.set(
      outcomeValidationKey(entityKind, entityRef),
      {
        token: `proposed:${entityKind}:${entityRef}:${operationIndex}`,
        discoveredAtCursor: request.throughCursor,
      },
    );
  };
  const resolveOutcomeRevisionForValidation = (
    ref: ProposedOutcomeRef,
    label: string,
  ): ValidationRevision | undefined => {
    requireSemanticRevisionRef(ref, label);
    const key = outcomeValidationKey(ref.entityKind, ref.entityRef);
    if (ref.revisionRef) {
      const discoveredAtCursor = knownOutcomeRevisions
        .get(key)
        ?.get(ref.revisionRef);
      if (discoveredAtCursor === undefined) {
        errors.push(
          `${label}.revisionRef references unknown or not-yet-visible revision ${ref.revisionRef}.`,
        );
        return undefined;
      }
      if (discoveredAtCursor > request.throughCursor) {
        errors.push(
          `${label}.revisionRef references revision ${ref.revisionRef} after the current cursor.`,
        );
        return undefined;
      }
      return {
        token: ref.revisionRef,
        discoveredAtCursor,
      };
    }
    const latest = latestOutcomeRevision.get(key);
    if (!latest) {
      errors.push(`${label} has no visible or previously proposed revision.`);
      return undefined;
    }
    if (latest.discoveredAtCursor > request.throughCursor) {
      errors.push(`${label} resolves to a revision after the current cursor.`);
      return undefined;
    }
    return latest;
  };
  const requireIntentRef = (ref: string, label: string): void => {
    if (!intentRefs.has(ref) && !newIntentRefs.has(ref)) {
      errors.push(`${label} references unknown intent ${ref}.`);
    }
  };
  const requireActiveIntentRef = (ref: string, label: string): void => {
    requireIntentRef(ref, label);
    if (
      intentStatusByRef.get(ref) === "retired" ||
      retiredInProposal.has(ref)
    ) {
      errors.push(`${label} references retired intent ${ref}.`);
    }
  };
  const rationaleIsTerminal = (ref: string): boolean =>
    rationaleFormationByRef.get(ref) === "superseded" ||
    (successorsByRef.get(ref)?.size ?? 0) > 0;
  const requireMutableRationale = (ref: string, label: string): void => {
    requireRationaleRef(ref, label);
    if (rationaleIsTerminal(ref)) {
      errors.push(
        `${label} references superseded Rationale ${ref}; only identity corrections are allowed.`,
      );
    }
  };
  const requireMutableOutcome = (ref: string, label: string): void => {
    requireOutcomeEntityRef(ref, label);
    if (outcomeFormationByRef.get(ref) === "superseded") {
      errors.push(`${label} references superseded outcome ${ref}.`);
    }
  };
  const pathExists = (start: string, target: string): boolean => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current || seen.has(current)) continue;
      if (current === target) return true;
      seen.add(current);
      stack.push(...(successorsByRef.get(current) ?? []));
    }
    return false;
  };
  const addIdentityEdge = (
    from: string,
    to: string,
    label: string,
  ): void => {
    if (from === to) {
      errors.push(`${label} cannot create a self-supersession edge.`);
      return;
    }
    const successors = successorsByRef.get(from) ?? new Set<string>();
    successorsByRef.set(from, successors);
    if (successors.has(to)) {
      errors.push(`${label} repeats identity edge ${from} -> ${to}.`);
      return;
    }
    if (pathExists(to, from)) {
      errors.push(`${label} would create an identity cycle ${from} -> ${to}.`);
      return;
    }
    successors.add(to);
    rationaleFormationByRef.set(from, "superseded");
  };
  const attachedRevisionTokensBySlot = new Map<string, Set<string>>();
  for (const slot of request.skeleton.slots) {
    attachedRevisionTokensBySlot.set(
      slot.id,
      new Set(state.skeletonAttachments
        .filter((attachment) => attachment.slotId === slot.id)
        .map((attachment) => attachment.revisionId)),
    );
  }
  const revisedAccountSlots = new Set<string>();
  const slotsWithNewAttachments = new Set<string>();

  for (const [index, operation] of proposal.operations.entries()) {
    const label = `operations[${index}] (${operation.kind})`;
    switch (operation.kind) {
      case "establish_intents": {
        if (request.mode !== "intent_bootstrap" || state.intents.length > 0) {
          errors.push(`${label} is only allowed when starting an empty run.`);
        }
        if (
          operation.intents.length === 0 ||
          operation.intents.length > MAX_INITIAL_INTENTS
        ) {
          errors.push(
            `${label} must establish between 1 and ${MAX_INITIAL_INTENTS} intents.`,
          );
        }
        for (const [intentIndex, intent] of operation.intents.entries()) {
          nonEmpty(intent.ref, `${label}.intents[${intentIndex}].ref`, errors);
          validateAndClaimIntentSummary(
            intent.summary,
            intent.ref,
            `${label}.intents[${intentIndex}].summary`,
          );
          if (newIntentRefs.has(intent.ref) || intentRefs.has(intent.ref)) {
            errors.push(`${label} repeats intent ref ${intent.ref}.`);
          }
          newIntentRefs.add(intent.ref);
          intentStatusByRef.set(intent.ref, "active");
        }
        break;
      }
      case "add_intent":
        validateIntentSources(operation.sourceObservationIds, label);
        nonEmpty(operation.intent.ref, `${label}.intent.ref`, errors);
        validateAndClaimIntentSummary(
          operation.intent.summary,
          operation.intent.ref,
          `${label}.intent.summary`,
        );
        if (
          intentRefs.has(operation.intent.ref) ||
          newIntentRefs.has(operation.intent.ref)
        ) {
          errors.push(`${label} repeats intent ref ${operation.intent.ref}.`);
        }
        newIntentRefs.add(operation.intent.ref);
        intentStatusByRef.set(operation.intent.ref, "active");
        break;
      case "revise_intent":
      case "retire_intent":
        requireIntentRef(operation.intentId, `${label}.intentId`);
        if (intentStatusByRef.get(operation.intentId) === "retired") {
          errors.push(
            `${label} cannot change retired intent ${operation.intentId}.`,
          );
        }
        if (mutatedIntentRefs.has(operation.intentId)) {
          errors.push(
            `${label} repeats an intent lifecycle change at the same checkpoint.`,
          );
        }
        mutatedIntentRefs.add(operation.intentId);
        validateAndClaimIntentSummary(
          operation.summary,
          operation.intentId,
          `${label}.summary`,
        );
        validateIntentSources(operation.sourceObservationIds, label);
        if (operation.kind === "retire_intent") {
          intentStatusByRef.set(operation.intentId, "retired");
        }
        break;
      case "create_rationale":
        if (request.mode === "intent_bootstrap") {
          errors.push(`${label} cannot create a Rationale from the prompt alone.`);
        }
        if (
          rationaleRefs.has(operation.rationale.ref) ||
          newRationaleRefs.has(operation.rationale.ref)
        ) {
          errors.push(`${label} repeats Rationale ref ${operation.rationale.ref}.`);
        }
        validateRationaleSeed(operation.rationale, label, state, request, errors);
        if (operation.rationale.revision.formation === "superseded") {
          errors.push(`${label} cannot create an already-superseded Rationale.`);
        }
        newRationaleRefs.add(operation.rationale.ref);
        latestRationaleEvidenceByRef.set(
          operation.rationale.ref,
          new Set(operation.rationale.revision.evidenceLinks.map((link) => link.atomId)),
        );
        rationaleFormationByRef.set(
          operation.rationale.ref,
          operation.rationale.revision.formation ?? "forming",
        );
        rationaleNameByRef.set(operation.rationale.ref, operation.rationale.name);
        successorsByRef.set(operation.rationale.ref, new Set());
        for (const ref of operation.rationale.revision.intentRefs ?? []) {
          requireActiveIntentRef(ref, `${label}.revision.intentRefs`);
        }
        registerProposedOutcomeRevision(
          "rationale",
          operation.rationale.ref,
          index,
        );
        break;
      case "append_rationale_revision":
        requireMutableRationale(operation.rationaleRef, `${label}.rationaleRef`);
        if (operation.revision.formation === "superseded") {
          errors.push(
            `${label} cannot declare superseded formation; use an identity correction.`,
          );
        }
        const priorFormation = rationaleFormationByRef.get(operation.rationaleRef);
        if (
          priorFormation === "materialized" &&
          (operation.revision.formation === "claimed" ||
            operation.revision.formation === "forming")
        ) {
          errors.push(
            `${label} cannot regress materialized Rationale ${operation.rationaleRef}.`,
          );
        }
        if (
          priorFormation === "forming" &&
          operation.revision.formation === "claimed"
        ) {
          errors.push(
            `${label} cannot regress forming Rationale ${operation.rationaleRef}.`,
          );
        }
        validateRationaleRevision(
          operation.revision,
          `${label}.revision`,
          state,
          request,
          errors,
        );
        if (operation.revision.formation) {
          rationaleFormationByRef.set(
            operation.rationaleRef,
            operation.revision.formation,
          );
        }
        for (const ref of operation.revision.intentRefs ?? []) {
          requireActiveIntentRef(ref, `${label}.revision.intentRefs`);
        }
        registerProposedOutcomeRevision(
          "rationale",
          operation.rationaleRef,
          index,
        );
        latestRationaleEvidenceByRef.set(
          operation.rationaleRef,
          new Set(operation.revision.evidenceLinks.map((link) => link.atomId)),
        );
        break;
      case "attach_rationale_evidence":
        requireMutableRationale(operation.rationaleRef, `${label}.rationaleRef`);
        nonEmpty(operation.summary, `${label}.summary`, errors);
        validateEvidenceLinks(
          operation.evidenceLinks,
          `${label}.evidenceLinks`,
          state,
          request,
          errors,
        );
        if (operation.evidenceLinks.length === 0) {
          errors.push(`${label} must cite evidence.`);
        }
        break;
      case "create_outcome":
        if (request.mode === "intent_bootstrap") {
          errors.push(`${label} cannot create an Outcome from the prompt alone.`);
        }
        if (
          outcomeRefs.has(operation.outcome.ref) ||
          newOutcomeRefs.has(operation.outcome.ref)
        ) {
          errors.push(`${label} repeats outcome ref ${operation.outcome.ref}.`);
        }
        validateOutcomeSeed(operation.outcome, label, state, request, errors);
        if (operation.outcome.revision.formation === "superseded") {
          errors.push(`${label} cannot create an already-superseded Outcome.`);
        }
        newOutcomeRefs.add(operation.outcome.ref);
        outcomeFormationByRef.set(
          operation.outcome.ref,
          operation.outcome.revision.formation ?? "forming",
        );
        for (const ref of operation.outcome.revision.intentRefs ?? []) {
          requireActiveIntentRef(ref, `${label}.revision.intentRefs`);
        }
        registerProposedOutcomeRevision(
          "outcome",
          operation.outcome.ref,
          index,
        );
        break;
      case "append_outcome_revision": {
        requireMutableOutcome(operation.outcomeRef, `${label}.outcomeRef`);
        if (operation.name !== undefined) {
          nonEmpty(operation.name, `${label}.name`, errors);
          // Present-and-identical means the emitter mistook an unchanged name
          // for a rename; the field exists only to carry a real change.
          if (outcomeNameByRef.get(operation.outcomeRef) === operation.name.trim()) {
            errors.push(`${label} repeats the current Outcome name.`);
          }
          outcomeNameByRef.set(operation.outcomeRef, operation.name.trim());
        }
        if (operation.revision.formation === "superseded") {
          errors.push(`${label} cannot directly supersede an Outcome.`);
        }
        const priorFormation = outcomeFormationByRef.get(operation.outcomeRef);
        if (
          priorFormation === "materialized" &&
          (operation.revision.formation === "claimed" ||
            operation.revision.formation === "forming")
        ) {
          errors.push(`${label} cannot regress a materialized Outcome.`);
        }
        validateOutcomeRevision(
          operation.revision,
          `${label}.revision`,
          state,
          request,
          errors,
        );
        if (operation.revision.formation) {
          outcomeFormationByRef.set(
            operation.outcomeRef,
            operation.revision.formation,
          );
        }
        for (const ref of operation.revision.intentRefs ?? []) {
          requireActiveIntentRef(ref, `${label}.revision.intentRefs`);
        }
        registerProposedOutcomeRevision(
          "outcome",
          operation.outcomeRef,
          index,
        );
        break;
      }
      case "attach_outcome_representation":
        requireMutableOutcome(operation.outcomeRef, `${label}.outcomeRef`);
        resolveOutcomeRevisionForValidation(
          {
            entityKind: "outcome",
            entityRef: operation.outcomeRef,
            revisionRef: operation.targetRevisionRef,
          },
          `${label}.targetRevision`,
        );
        if (operation.representations.length === 0) {
          errors.push(`${label} must contain at least one representation.`);
        }
        validateEvidenceLinks(
          operation.evidenceLinks,
          `${label}.evidenceLinks`,
          state,
          request,
          errors,
        );
        if (operation.evidenceLinks.length === 0) {
          errors.push(`${label} must cite evidence.`);
        }
        break;
      case "link_outcome_intent":
        requireSemanticRevisionRef(operation.outcome, `${label}.outcome`);
        if (!evidenceBackedOutcomeRefs.has(operation.outcome.entityRef)) {
          errors.push(
            `${label} requires an evidence-backed create, revision, or attachment for the same outcome in this proposal.`,
          );
        }
        nonEmpty(operation.reason, `${label}.reason`, errors);
        if (operation.intentRefs.length === 0) {
          errors.push(`${label} must reference at least one intent.`);
        }
        operation.intentRefs.forEach((ref) =>
          requireActiveIntentRef(ref, `${label}.intentRefs`),
        );
        break;
      case "link_rationale_outcome": {
        requireMutableOutcome(operation.outcomeRef, `${label}.outcomeRef`);
        requireMutableRationale(operation.rationaleRef, `${label}.rationaleRef`);
        const from = resolveOutcomeRevisionForValidation({
          entityKind: "rationale",
          entityRef: operation.rationaleRef,
          revisionRef: operation.rationaleRevisionRef,
        }, `${label}.rationale`);
        const to = resolveOutcomeRevisionForValidation({
          entityKind: "outcome",
          entityRef: operation.outcomeRef,
          revisionRef: operation.outcomeRevisionRef,
        }, `${label}.outcome`);
        const relationKey = from && to
          ? `rationale:${operation.rationaleRef}:${from.token}`
            + `>outcome:${operation.outcomeRef}:${to.token}:${operation.role}`
          : undefined;
        if (relationKey && relationKeys.has(relationKey)) {
          errors.push(`${label} repeats an existing causal relation.`);
        } else if (relationKey) {
          relationKeys.add(relationKey);
        }
        // Discovery order is not production time. A relation may be recognized
        // after both revisions already exist; evidence and role own direction.
        analysesLinkedToOutcomes.add(operation.rationaleRef);
        validateBoundedText(operation.summary, `${label}.summary`, {
          graphemes: MAX_RELATION_SUMMARY_GRAPHEMES,
          englishWords: MAX_STATEMENT_ENGLISH_WORDS,
        }, errors);
        validateEvidenceLinks(
          operation.evidenceLinks,
          `${label}.evidenceLinks`,
          state,
          request,
          errors,
        );
        if (operation.evidenceLinks.length === 0) {
          errors.push(`${label} must cite evidence.`);
        }
        break;
      }
      case "link_outcome_outcome": {
        const from = resolveOutcomeRevisionForValidation(
          {
            entityKind: "outcome",
            entityRef: operation.fromOutcomeRef,
            revisionRef: operation.fromRevisionRef,
          },
          `${label}.from`,
        );
        const to = resolveOutcomeRevisionForValidation(
          {
            entityKind: "outcome",
            entityRef: operation.toOutcomeRef,
            revisionRef: operation.toRevisionRef,
          },
          `${label}.to`,
        );
        if (operation.fromOutcomeRef === operation.toOutcomeRef) {
          errors.push(`${label} cannot record self-relation.`);
        }
        if (outcomePathExists(operation.toOutcomeRef, operation.fromOutcomeRef)) {
          errors.push(`${label} would create an Outcome causal cycle.`);
        } else {
          const successors = outcomeSuccessors.get(operation.fromOutcomeRef)
            ?? new Set<string>();
          successors.add(operation.toOutcomeRef);
          outcomeSuccessors.set(operation.fromOutcomeRef, successors);
        }
        if (from && to) {
          const relationKey =
            `outcome:${operation.fromOutcomeRef}:${from.token}`
            + `>outcome:${operation.toOutcomeRef}:${to.token}:${operation.role}`;
          if (relationKeys.has(relationKey)) {
            errors.push(`${label} repeats an existing relation.`);
          } else {
            relationKeys.add(relationKey);
          }
          // Do not infer causal order from canonical discovery order. In
          // particular, validation is naturally retrospective.
        }
        validateBoundedText(operation.summary, `${label}.summary`, {
          graphemes: MAX_RELATION_SUMMARY_GRAPHEMES,
          englishWords: MAX_STATEMENT_ENGLISH_WORDS,
        }, errors);
        validateEvidenceLinks(
          operation.evidenceLinks,
          `${label}.evidenceLinks`,
          state,
          request,
          errors,
        );
        validateSemanticEvidenceFloor(
          operation.evidenceLinks,
          label,
          state,
          request,
          errors,
        );
        if (operation.evidenceLinks.length === 0) {
          errors.push(`${label} must cite evidence.`);
        }
        break;
      }
      case "link_outcome_rationale": {
        const from = resolveOutcomeRevisionForValidation({
          entityKind: "outcome",
          entityRef: operation.outcomeRef,
          revisionRef: operation.outcomeRevisionRef,
        }, `${label}.outcome`);
        requireMutableRationale(operation.rationaleRef, `${label}.rationaleRef`);
        const to = resolveOutcomeRevisionForValidation({
          entityKind: "rationale",
          entityRef: operation.rationaleRef,
          revisionRef: operation.rationaleRevisionRef,
        }, `${label}.rationale`);
        // Qualification and contradiction may be retrospective; the relation
        // reconciler validates the evidence-backed role before this seam.
        validateBoundedText(operation.summary, `${label}.summary`, {
          graphemes: MAX_RELATION_SUMMARY_GRAPHEMES,
          englishWords: MAX_STATEMENT_ENGLISH_WORDS,
        }, errors);
        validateEvidenceLinks(operation.evidenceLinks, `${label}.evidenceLinks`, state, request, errors);
        validateSemanticEvidenceFloor(operation.evidenceLinks, label, state, request, errors);
        if (operation.evidenceLinks.length === 0) errors.push(`${label} must cite evidence.`);
        break;
      }
      case "link_rationale_rationale": {
        requireMutableRationale(operation.fromRationaleRef, `${label}.fromRationaleRef`);
        requireMutableRationale(operation.toRationaleRef, `${label}.toRationaleRef`);
        if (operation.fromRationaleRef === operation.toRationaleRef) {
          errors.push(`${label} cannot relate a Rationale to itself.`);
        }
        resolveOutcomeRevisionForValidation({
          entityKind: "rationale",
          entityRef: operation.fromRationaleRef,
          revisionRef: operation.fromRevisionRef,
        }, `${label}.from`);
        resolveOutcomeRevisionForValidation({
          entityKind: "rationale",
          entityRef: operation.toRationaleRef,
          revisionRef: operation.toRevisionRef,
        }, `${label}.to`);
        validateBoundedText(operation.summary, `${label}.summary`, {
          graphemes: MAX_RELATION_SUMMARY_GRAPHEMES,
          englishWords: MAX_STATEMENT_ENGLISH_WORDS,
        }, errors);
        validateEvidenceLinks(operation.evidenceLinks, `${label}.evidenceLinks`, state, request, errors);
        validateSemanticEvidenceFloor(operation.evidenceLinks, label, state, request, errors);
        if (operation.evidenceLinks.length === 0) errors.push(`${label} must cite evidence.`);
        break;
      }
      case "add_relation":
        requireMutableRationale(operation.fromRationaleRef, `${label}.fromRationaleRef`);
        requireMutableRationale(operation.toRationaleRef, `${label}.toRationaleRef`);
        if (operation.fromRationaleRef === operation.toRationaleRef) {
          errors.push(`${label} cannot relate a Rationale to itself.`);
        }
        nonEmpty(operation.summary, `${label}.summary`, errors);
        validateEvidenceLinks(
          operation.evidenceLinks ?? [],
          `${label}.evidenceLinks`,
          state,
          request,
          errors,
        );
        validateSemanticEvidenceFloor(
          operation.evidenceLinks ?? [],
          label,
          state,
          request,
          errors,
        );
        if ((operation.evidenceLinks ?? []).length === 0) {
          errors.push(`${label} must cite evidence.`);
        }
        break;
      case "record_supporting_work":
        nonEmpty(operation.summary, `${label}.summary`, errors);
        validateEvidenceLinks(
          operation.evidenceLinks,
          `${label}.evidenceLinks`,
          state,
          request,
          errors,
        );
        if (operation.evidenceLinks.length === 0) {
          errors.push(`${label} must cite evidence.`);
        }
        break;
      case "record_unresolved_evidence": {
        nonEmpty(operation.summary, `${label}.summary`, errors);
        nonEmpty(operation.reason, `${label}.reason`, errors);
        if (operation.evidenceAtomIds.length === 0) {
          errors.push(`${label} must reference evidence.`);
        }
        const atoms = new Map(
          request.artifact.map((atom) => [atom.id, atom]),
        );
        for (const atomId of operation.evidenceAtomIds) {
          const atom = atoms.get(atomId);
          if (!atom) {
            errors.push(`${label} references unknown atom ${atomId}.`);
          } else if (atom.cursor > request.throughCursor) {
            errors.push(`${label} references future atom ${atomId}.`);
          }
          if (alreadyUnresolvedAtomIds.has(atomId)) {
            errors.push(`${label} repeats already-unresolved atom ${atomId}.`);
          }
        }
        break;
      }
      case "rename_rationale":
        requireRationaleRef(operation.rationaleRef, `${label}.rationaleRef`);
        nonEmpty(operation.newName, `${label}.newName`, errors);
        if (rationaleNameByRef.get(operation.rationaleRef) === operation.newName.trim()) {
          errors.push(`${label} repeats the current Rationale name.`);
        }
        rationaleNameByRef.set(operation.rationaleRef, operation.newName.trim());
        nonEmpty(operation.reason, `${label}.reason`, errors);
        validateEvidenceLinks(
          operation.evidenceLinks ?? [],
          `${label}.evidenceLinks`,
          state,
          request,
          errors,
        );
        validateSemanticEvidenceFloor(
          operation.evidenceLinks ?? [],
          label,
          state,
          request,
          errors,
        );
        if ((operation.evidenceLinks ?? []).length === 0) {
          errors.push(`${label} must cite evidence.`);
        }
        break;
      case "merge_rationales":
        if (unique(operation.sourceRationaleRefs).length < 2) {
          errors.push(`${label} needs at least two distinct source rationales.`);
        }
        if (
          unique(operation.sourceRationaleRefs).length !==
          operation.sourceRationaleRefs.length
        ) {
          errors.push(`${label} contains duplicate source rationales.`);
        }
        operation.sourceRationaleRefs.forEach((ref) =>
          requireRationaleRef(ref, `${label}.sourceRationaleRefs`),
        );
        requireRationaleRef(operation.targetRationaleRef, `${label}.targetRationaleRef`);
        if (operation.sourceRationaleRefs.includes(operation.targetRationaleRef)) {
          errors.push(`${label} target must not also be a merge source.`);
        }
        if (rationaleIsTerminal(operation.targetRationaleRef)) {
          errors.push(`${label} cannot merge into a superseded target Rationale.`);
        }
        for (const sourceRef of unique(operation.sourceRationaleRefs)) {
          if (rationaleIsTerminal(sourceRef)) {
            errors.push(`${label} repeats correction of superseded source ${sourceRef}.`);
          }
          addIdentityEdge(
            sourceRef,
            operation.targetRationaleRef,
            label,
          );
        }
        nonEmpty(operation.reason, `${label}.reason`, errors);
        validateEvidenceLinks(
          operation.evidenceLinks ?? [],
          `${label}.evidenceLinks`,
          state,
          request,
          errors,
        );
        validateSemanticEvidenceFloor(
          operation.evidenceLinks ?? [],
          label,
          state,
          request,
          errors,
        );
        if ((operation.evidenceLinks ?? []).length === 0) {
          errors.push(`${label} must cite evidence.`);
        }
        break;
      case "split_rationale":
        requireRationaleRef(operation.sourceRationaleRef, `${label}.sourceRationaleRef`);
        if (rationaleIsTerminal(operation.sourceRationaleRef)) {
          errors.push(
            `${label} repeats correction of superseded source ${operation.sourceRationaleRef}.`,
          );
        }
        if (operation.targets.length < 2) {
          errors.push(`${label} needs at least two target rationales.`);
        }
        for (const [targetIndex, target] of operation.targets.entries()) {
          if (rationaleRefs.has(target.ref) || newRationaleRefs.has(target.ref)) {
            errors.push(`${label} repeats Rationale ref ${target.ref}.`);
          }
          validateRationaleSeed(
            target,
            `${label}.targets[${targetIndex}]`,
            state,
            request,
            errors,
          );
          if (target.revision.formation === "superseded") {
            errors.push(
              `${label}.targets[${targetIndex}] cannot start superseded.`,
            );
          }
          newRationaleRefs.add(target.ref);
          latestRationaleEvidenceByRef.set(
            target.ref,
            new Set(target.revision.evidenceLinks.map((link) => link.atomId)),
          );
          rationaleFormationByRef.set(
            target.ref,
            target.revision.formation ?? "forming",
          );
          rationaleNameByRef.set(target.ref, target.name);
          successorsByRef.set(target.ref, new Set());
          for (const ref of target.revision.intentRefs ?? []) {
            requireActiveIntentRef(ref, `${label}.targets[${targetIndex}].intentRefs`);
          }
        }
        nonEmpty(operation.reason, `${label}.reason`, errors);
        validateEvidenceLinks(
          operation.evidenceLinks ?? [],
          `${label}.evidenceLinks`,
          state,
          request,
          errors,
        );
        validateSemanticEvidenceFloor(
          operation.evidenceLinks ?? [],
          label,
          state,
          request,
          errors,
        );
        if ((operation.evidenceLinks ?? []).length === 0) {
          errors.push(`${label} must cite evidence.`);
        }
        for (const target of operation.targets) {
          addIdentityEdge(operation.sourceRationaleRef, target.ref, label);
        }
        break;
      case "supersede_rationale":
        requireRationaleRef(operation.rationaleRef, `${label}.rationaleRef`);
        if (rationaleIsTerminal(operation.rationaleRef)) {
          errors.push(
            `${label} repeats correction of superseded Rationale ${operation.rationaleRef}.`,
          );
        }
        if (operation.successorRationaleRefs.length === 0) {
          errors.push(`${label} needs at least one successor Rationale.`);
        }
        operation.successorRationaleRefs.forEach((ref) =>
          requireRationaleRef(ref, `${label}.successorRationaleRefs`),
        );
        if (
          unique(operation.successorRationaleRefs).length !==
          operation.successorRationaleRefs.length
        ) {
          errors.push(`${label} contains duplicate successor rationales.`);
        }
        for (const successorRef of unique(operation.successorRationaleRefs)) {
          if (rationaleIsTerminal(successorRef)) {
            errors.push(
              `${label} references superseded successor ${successorRef}.`,
            );
          }
        }
        if (operation.successorRationaleRefs.includes(operation.rationaleRef)) {
          errors.push(`${label} cannot supersede a Rationale with itself.`);
        }
        nonEmpty(operation.reason, `${label}.reason`, errors);
        validateEvidenceLinks(
          operation.evidenceLinks ?? [],
          `${label}.evidenceLinks`,
          state,
          request,
          errors,
        );
        validateSemanticEvidenceFloor(
          operation.evidenceLinks ?? [],
          label,
          state,
          request,
          errors,
        );
        if ((operation.evidenceLinks ?? []).length === 0) {
          errors.push(`${label} must cite evidence.`);
        }
        operation.successorRationaleRefs.forEach((ref) =>
          addIdentityEdge(operation.rationaleRef, ref, label),
        );
        break;
      case "attach": {
        const slots = request.skeleton.slots.map((slot) => slot.id);
        if (!slots.includes(operation.slotId)) {
          errors.push(`${label}.slotId references unknown live slot ${operation.slotId}.`);
        }
        if (operation.role !== operation.revision.entityKind) {
          errors.push(`${label}.role must match revision.entityKind.`);
        }
        const attached = resolveOutcomeRevisionForValidation(
          operation.revision,
          `${label}.revision`,
        );
        const assignmentKey = outcomeValidationKey(
          operation.revision.entityKind,
          operation.revision.entityRef,
        );
        const activeSlot = activeSlotByEntity.get(assignmentKey);
        if (activeSlot && activeSlot !== operation.slotId) {
          errors.push(
            `${label} would assign ${operation.revision.entityRef} to both ${activeSlot} and ${operation.slotId}; detach or split the entity first.`,
          );
        } else {
          activeSlotByEntity.set(assignmentKey, operation.slotId);
        }
        if (attached) {
          attachedRevisionTokensBySlot.get(operation.slotId)?.add(attached.token);
          slotsWithNewAttachments.add(operation.slotId);
        }
        if (operation.revision.entityKind === "rationale") {
          const latest = latestOutcomeRevision.get(
            outcomeValidationKey("rationale", operation.revision.entityRef),
          );
          if (attached && latest && attached.token === latest.token) {
            analysesAttachedToSlots.add(operation.revision.entityRef);
          }
        }
        break;
      }
      case "detach":
        {
          const attachment = state.skeletonAttachments.find((item) =>
            item.slotId === operation.slotId && item.revisionId === operation.revisionId
          );
          if (!attachment) errors.push(`${label} references no existing attachment.`);
          else activeSlotByEntity.delete(outcomeValidationKey(attachment.role, attachment.entityId));
        }
        attachedRevisionTokensBySlot.get(operation.slotId)?.delete(operation.revisionId);
        nonEmpty(operation.reason, `${label}.reason`, errors);
        break;
      case "reconcile":
        if (!request.skeleton.slots.some((slot) => slot.id === operation.slotId)) {
          errors.push(`${label}.slotId references unknown live slot ${operation.slotId}.`);
        }
        if (operation.class !== "corroborate" && operation.class !== "contradict") {
          errors.push(`${label}.class is invalid.`);
        }
        validateReconciliationEvidence(operation.evidenceIds, label, request, errors);
        nonEmpty(operation.note, `${label}.note`, errors);
        break;
      case "unattributed":
        validateReconciliationEvidence(operation.evidenceIds, label, request, errors);
        nonEmpty(operation.note, `${label}.note`, errors);
        break;
      case "map_slot_intent":
        if (!request.skeleton.slots.some((slot) => slot.id === operation.slotId)) {
          errors.push(`${label}.slotId references unknown live slot ${operation.slotId}.`);
        }
        operation.intentIds.forEach((intentId) =>
          requireActiveIntentRef(intentId, `${label}.intentIds`)
        );
        break;
      case "revise_slot_account": {
        if (!request.skeleton.slots.some((slot) => slot.id === operation.slotId)) {
          errors.push(`${label}.slotId references unknown live slot ${operation.slotId}.`);
        }
        if (revisedAccountSlots.has(operation.slotId)) {
          errors.push(`${label} repeats a slot account revision for ${operation.slotId}.`);
        }
        revisedAccountSlots.add(operation.slotId);
        nonEmpty(operation.reason, `${label}.reason`, errors);
        validateBoundedText(operation.reason, `${label}.reason`, {
          graphemes: MAX_RELATION_SUMMARY_GRAPHEMES,
          englishWords: MAX_STATEMENT_ENGLISH_WORDS,
        }, errors);
        const itemIds = new Set<string>();
        const citedTokens = new Set<string>();
        for (const [itemIndex, item] of operation.items.entries()) {
          const itemLabel = `${label}.items[${itemIndex}]`;
          nonEmpty(item.itemId, `${itemLabel}.itemId`, errors);
          if (itemIds.has(item.itemId)) {
            errors.push(`${itemLabel}.itemId duplicates ${item.itemId}.`);
          }
          itemIds.add(item.itemId);
          validateBoundedText(item.text, `${itemLabel}.text`, {
            graphemes: MAX_STATEMENT_GRAPHEMES,
            englishWords: MAX_STATEMENT_ENGLISH_WORDS,
          }, errors);
          if (item.changeReason) {
            validateBoundedText(item.changeReason, `${itemLabel}.changeReason`, {
              graphemes: MAX_RELATION_SUMMARY_GRAPHEMES,
              englishWords: MAX_STATEMENT_ENGLISH_WORDS,
            }, errors);
          }
          const revision = resolveOutcomeRevisionForValidation(
            item.revision,
            `${itemLabel}.revision`,
          );
          if (!revision) continue;
          if (citedTokens.has(revision.token)) {
            errors.push(`${itemLabel}.revision duplicates ${revision.token}.`);
          }
          citedTokens.add(revision.token);
          if (!attachedRevisionTokensBySlot.get(operation.slotId)?.has(revision.token)) {
            errors.push(
              `${itemLabel}.revision must be attached to slot ${operation.slotId} before its account is revised.`,
            );
          }
        }
        for (const [changeIndex, change] of (operation.changes ?? []).entries()) {
          const changeLabel = `${label}.changes[${changeIndex}]`;
          nonEmpty(change.itemId, `${changeLabel}.itemId`, errors);
          nonEmpty(change.reason, `${changeLabel}.reason`, errors);
          validateBoundedText(change.reason, `${changeLabel}.reason`, {
            graphemes: MAX_RELATION_SUMMARY_GRAPHEMES,
            englishWords: MAX_STATEMENT_ENGLISH_WORDS,
          }, errors);
          if (!["added", "revised", "moved_in", "moved_out", "removed"].includes(change.change)) {
            errors.push(`${changeLabel}.change is invalid.`);
          }
          resolveOutcomeRevisionForValidation(change.revision, `${changeLabel}.revision`);
          if (change.otherSlotId && !request.skeleton.slots.some((slot) => slot.id === change.otherSlotId)) {
            errors.push(`${changeLabel}.otherSlotId references unknown live slot ${change.otherSlotId}.`);
          }
        }
        break;
      }
    }
  }

  if (request.mode !== "intent_bootstrap") {
    for (const slotId of slotsWithNewAttachments) {
      if (!revisedAccountSlots.has(slotId)) {
        errors.push(
          `A proposal attaching semantic work to slot ${slotId} must also include revise_slot_account for that slot.`,
        );
      }
    }
  }

  if (request.mode === "intent_bootstrap") {
    const establishCount = proposal.operations.filter(
      (operation) => operation.kind === "establish_intents",
    ).length;
    if (establishCount !== 1 || proposal.operations.length !== 1) {
      errors.push(
        "An intent_bootstrap proposal must contain exactly one establish_intents operation.",
      );
    }
  }

  if (request.trigger === "finish_run") {
    const unresolvedAtFinish = new Set([
      ...state.unresolvedEvidence
        .filter((item) => item.status === "open")
        .flatMap((item) => item.evidenceAtomIds),
      ...proposal.operations.flatMap((operation) =>
        operation.kind === "record_unresolved_evidence"
          ? operation.evidenceAtomIds
          : []
      ),
    ]);
    for (const [rationaleRef, formation] of rationaleFormationByRef) {
      if (
        formation === "superseded"
        || (successorsByRef.get(rationaleRef)?.size ?? 0) > 0
        || analysesLinkedToOutcomes.has(rationaleRef)
        || analysesAttachedToSlots.has(rationaleRef)
      ) continue;
      const evidenceIds = latestRationaleEvidenceByRef.get(rationaleRef) ?? new Set<string>();
      if ([...evidenceIds].some((atomId) => unresolvedAtFinish.has(atomId))) continue;
      errors.push(
        `finish_run must attach Rationale ${rationaleRef} to a Skeleton slot, link it to an Outcome, or leave its latest evidence unresolved.`,
      );
    }
  }

  // Every new artifact atom must be deliberately placed or reported off-plan.
  const candidateAtoms = request.artifact;
  const disposed = new Set<string>();
  const semanticallyPlaced = new Set<string>();
  const explicitlyUnresolved = new Set<string>();
  for (const operation of proposal.operations) {
    for (const link of operationEvidenceLinks(operation)) {
      disposed.add(link.atomId);
      semanticallyPlaced.add(link.atomId);
    }
    if (operation.kind === "record_unresolved_evidence") {
      operation.evidenceAtomIds.forEach((atomId) => {
        disposed.add(atomId);
        if (explicitlyUnresolved.has(atomId)) {
          errors.push(
            `Evidence atom ${atomId} is recorded unresolved more than once.`,
          );
        }
        explicitlyUnresolved.add(atomId);
      });
    }
    if (operation.kind === "unattributed") {
      operation.evidenceIds.forEach((atomId) => disposed.add(atomId));
    }
    if (operation.kind === "reconcile") {
      operation.evidenceIds.forEach((atomId) => disposed.add(atomId));
    }
    if (operation.kind === "split_rationale") {
      for (const target of operation.targets) {
        target.revision.evidenceLinks.forEach((link) => {
          disposed.add(link.atomId);
          semanticallyPlaced.add(link.atomId);
        });
      }
    }
  }
  for (const atomId of explicitlyUnresolved) {
    if (semanticallyPlaced.has(atomId)) {
      errors.push(
        `Evidence atom ${atomId} cannot be both unresolved and semantically placed in one proposal.`,
      );
    }
  }
  for (const atom of candidateAtoms) {
    if (!disposed.has(atom.id)) {
      errors.push(
        `New artifact atom ${atom.id} must support a canonical revision or be reported unattributed.`,
      );
    }
  }

  return { valid: errors.length === 0, errors: unique(errors) };
}

function nextId(
  state: CuratorRunState,
  counter: keyof CuratorRunState["counters"],
  prefix: string,
): string {
  state.counters[counter] += 1;
  return `${prefix}-${String(state.counters[counter]).padStart(4, "0")}`;
}

function resolveRef(ref: string, refs: Map<string, string>): string {
  return refs.get(ref) ?? ref;
}

function canonicalLinks(links: ProposedEvidenceLink[]): EvidenceLink[] {
  return links.map((link) => ({ ...link }));
}

function evidenceFor(
  state: CuratorRunState,
  links: ProposedEvidenceLink[],
): EvidenceAtom[] {
  const atoms = new Map(state.evidenceAtoms.map((atom) => [atom.id, atom]));
  return links
    .map((link) => atoms.get(link.atomId))
    .filter((atom): atom is EvidenceAtom => Boolean(atom));
}

function inferredAssurance(
  state: CuratorRunState,
  revision: Pick<
    ProposedRationaleRevision | ProposedOutcomeRevision,
    "evidenceLinks" | "assurance"
  >,
): AssuranceState {
  const atoms = evidenceFor(state, revision.evidenceLinks);
  const hasContradiction = revision.evidenceLinks.some(
    (link) => link.relation === "contradicts",
  );
  const hasPositive = revision.evidenceLinks.some(
    (link) => link.relation === "supports" || link.relation === "verifies",
  );
  if (hasContradiction) return hasPositive ? "mixed" : "contradicted";
  const hasVerification = revision.evidenceLinks.some((link) => {
    const atom = atoms.find((candidate) => candidate.id === link.atomId);
    const observation = atom
      ? state.observations.find(
          (candidate) => candidate.id === atom.observationId,
        )
      : undefined;
    return (
      link.relation === "verifies" &&
      (atom?.kind === "test_result" || atom?.kind === "build_result") &&
      observation?.status === "completed"
    );
  });
  if (hasVerification) return "verified";
  if (atoms.some((atom) => !isReportedAtom(atom))) return "observed";
  return "agent_reported";
}

function inferredFormation(
  state: CuratorRunState,
  revision: Pick<
    ProposedRationaleRevision | ProposedOutcomeRevision,
    "evidenceLinks" | "formation"
  >,
  prior?: FormationState,
): FormationState {
  if (revision.formation === "superseded") return "superseded";
  const atoms = evidenceFor(state, revision.evidenceLinks);
  if (atoms.length > 0 && atoms.every(isReportedAtom)) {
    return prior ?? "claimed";
  }
  return revision.formation ?? prior ?? "forming";
}

function addIntentLink(
  outcome: Pick<Rationale | Outcome, "intentLinks">,
  intentId: string,
  cursor: number,
  reason: string,
): SemanticIntentLink {
  const link = { intentId, discoveredAtCursor: cursor, reason };
  if (!outcome.intentLinks.some((existing) => existing.intentId === intentId)) {
    outcome.intentLinks.push(link);
  }
  return link;
}

function createRationaleRevision(
  state: CuratorRunState,
  rationale: Rationale,
  proposal: ProposedRationaleRevision,
  cursor: number,
  intentRefs: Map<string, string>,
): RationaleRevision {
  const prior = rationale.revisions.at(-1);
  const assurance = inferredAssurance(state, proposal);
  const intentLinks = unique(proposal.intentRefs ?? []).map((ref) =>
    addIntentLink(
      rationale,
      resolveRef(ref, intentRefs),
      cursor,
      `Linked by Rationale revision: ${proposal.contribution}`,
    ),
  );
  const revision: RationaleRevision = {
    id: nextId(state, "revision", "revision"),
    rationaleId: rationale.id,
    ordinal: rationale.revisions.length + 1,
    discoveredAtCursor: cursor,
    contribution: proposal.contribution.trim(),
    formation: inferredFormation(state, proposal, prior?.formation),
    condition:
      assurance === "contradicted" || assurance === "mixed"
        ? proposal.condition === "blocked"
          ? "blocked"
          : "disturbed"
        : (proposal.condition ?? prior?.condition ?? "unknown"),
    assurance,
    evidenceLinks: canonicalLinks(proposal.evidenceLinks),
    intentLinks,
  };
  rationale.revisions.push(revision);
  return revision;
}

function createOutcomeRevision(
  state: CuratorRunState,
  outcome: Outcome,
  proposal: ProposedOutcomeRevision,
  cursor: number,
  intentRefs: Map<string, string>,
): OutcomeRevision {
  const prior = outcome.revisions.at(-1);
  const assurance = inferredAssurance(state, proposal);
  const intentLinks = unique(proposal.intentRefs ?? []).map((ref) =>
    addIntentLink(
      outcome,
      resolveRef(ref, intentRefs),
      cursor,
      `Linked by Outcome revision: ${proposal.result}`,
    ),
  );
  const revision: OutcomeRevision = {
    id: nextId(state, "revision", "revision"),
    outcomeId: outcome.id,
    ordinal: outcome.revisions.length + 1,
    discoveredAtCursor: cursor,
    result: proposal.result.trim(),
    formation: inferredFormation(state, proposal, prior?.formation),
    condition:
      assurance === "contradicted" || assurance === "mixed"
        ? proposal.condition === "blocked"
          ? "blocked"
          : "disturbed"
        : (proposal.condition ?? prior?.condition ?? "unknown"),
    assurance,
    evidenceLinks: canonicalLinks(proposal.evidenceLinks),
    intentLinks,
    representationIds: [],
  };
  outcome.revisions.push(revision);
  const compiled = buildOutcomeRepresentations({
    outcomeId: outcome.id,
    targetRevisionId: revision.id,
    discoveredAtCursor: cursor,
    evidenceLinks: proposal.evidenceLinks,
    evidenceAtoms: state.evidenceAtoms,
    existingRepresentations: outcome.representations,
    proposed: proposal.representations,
  });
  outcome.representations.push(...compiled.representations);
  revision.representationIds.push(...compiled.representations.map((item) => item.id));
  recordRepresentationWarnings(
    state,
    compiled.warnings,
    cursor,
    proposal.evidenceLinks,
  );
  return revision;
}

function recordRepresentationWarnings(
  state: CuratorRunState,
  warnings: readonly string[],
  cursor: number,
  links: readonly ProposedEvidenceLink[],
): void {
  if (warnings.length === 0) return;
  const observationByAtom = new Map(
    state.evidenceAtoms.map((atom) => [atom.id, atom.observationId]),
  );
  state.diagnostics.push({
    id: nextId(state, "diagnostic", "diagnostic"),
    code: "invalid_outcome_representation",
    severity: "warning",
    summary: `Discarded ${warnings.length} invalid Outcome representation candidate${warnings.length === 1 ? "" : "s"}.`,
    discoveredAtCursor: cursor,
    observationIds: unique(
      links.map((link) => observationByAtom.get(link.atomId))
        .filter((id): id is string => Boolean(id)),
    ),
    details: { warnings: [...warnings] },
  });
}

function createRationale(
  state: CuratorRunState,
  seed: ProposedRationaleSeed,
  cursor: number,
  rationaleRefs: Map<string, string>,
  intentRefs: Map<string, string>,
): Rationale {
  const id = rationaleRefs.get(seed.ref);
  if (!id) throw new Error(`Missing canonical Rationale ID for ${seed.ref}.`);
  const rationale: Rationale = {
    id,
    initialName: seed.name.trim(),
    name: seed.name.trim(),
    definition: seed.definition.trim(),
    purpose: seed.purpose.trim(),
    discoveredAtCursor: cursor,
    revisions: [],
    evidenceAttachments: [],
    intentLinks: [],
    aliases: [],
    supersededBy: [],
  };
  state.rationales.push(rationale);
  createRationaleRevision(state, rationale, seed.revision, cursor, intentRefs);
  return rationale;
}

function createOutcome(
  state: CuratorRunState,
  seed: ProposedOutcomeSeed,
  cursor: number,
  outcomeRefs: Map<string, string>,
  intentRefs: Map<string, string>,
): Outcome {
  const id = outcomeRefs.get(seed.ref);
  if (!id) throw new Error(`Missing canonical Outcome ID for ${seed.ref}.`);
  const outcome: Outcome = {
    id,
    initialName: seed.name.trim(),
    name: seed.name.trim(),
    purpose: seed.purpose.trim(),
    kind: seed.kind,
    discoveredAtCursor: cursor,
    revisions: [],
    representations: [],
    intentLinks: [],
    rationaleLinks: [],
    aliases: [],
    supersededBy: [],
  };
  state.outcomes.push(outcome);
  createOutcomeRevision(state, outcome, seed.revision, cursor, intentRefs);
  return outcome;
}

function appendSupersededRevision(
  state: CuratorRunState,
  rationale: Rationale,
  cursor: number,
  reason: string,
  links: ProposedEvidenceLink[],
): void {
  createRationaleRevision(
    state,
    rationale,
    {
      contribution: `Superseded: ${reason}`,
      formation: "superseded",
      condition: rationale.revisions.at(-1)?.condition ?? "unknown",
      evidenceLinks: links,
      intentRefs: [],
    },
    cursor,
    new Map(),
  );
}

function markResolvedEvidence(
  state: CuratorRunState,
  usedAtomIds: Set<string>,
  cursor: number,
): void {
  for (const unresolved of state.unresolvedEvidence) {
    for (const atomId of unresolved.evidenceAtomIds) {
      if (
        usedAtomIds.has(atomId) &&
        !unresolved.resolutions.some(
          (resolution) => resolution.evidenceAtomId === atomId,
        )
      ) {
        unresolved.resolutions.push({
          evidenceAtomId: atomId,
          discoveredAtCursor: cursor,
        });
      }
    }
    const resolvedIds = new Set(
      unresolved.resolutions.map((resolution) => resolution.evidenceAtomId),
    );
    if (unresolved.evidenceAtomIds.every((id) => resolvedIds.has(id))) {
      unresolved.status = "resolved";
      unresolved.resolvedAtCursor = cursor;
    }
  }

  const observationIdByAtomId = new Map(
    state.evidenceAtoms.map((atom) => [atom.id, atom.observationId]),
  );
  const openObservationIds = new Set(
    state.unresolvedEvidence
      .filter((item) => item.status === "open")
      .flatMap((item) => item.evidenceAtomIds)
      .map((atomId) => observationIdByAtomId.get(atomId))
      .filter((observationId): observationId is string => Boolean(observationId)),
  );
  const resolvedObservationIds = new Set(
    state.unresolvedEvidence
      .filter((item) => item.status === "resolved")
      .flatMap((item) => item.evidenceAtomIds)
      .map((atomId) => observationIdByAtomId.get(atomId))
      .filter((observationId): observationId is string => Boolean(observationId)),
  );

  // Audit calls retain the immutable failure record. Diagnostics represent
  // current actionability, so a later evidence-grounded proposal clears only
  // failures whose complete observation set is now resolved.
  state.diagnostics = state.diagnostics.filter((diagnostic) => {
    if (
      diagnostic.code !== "invalid_worker_delta" &&
      diagnostic.code !== "semantic_worker_error" &&
      diagnostic.code !== "unresolved_pending_evidence"
    ) return true;
    if (diagnostic.observationIds.length === 0) return true;
    const fullyResolved = diagnostic.observationIds.every(
      (observationId) =>
        resolvedObservationIds.has(observationId) &&
        !openObservationIds.has(observationId),
    );
    return !fullyResolved;
  });
}

/** Apply an already validated proposal. All discovery cursors are rule-owned. */
export function applyJudgeProposal(
  state: CuratorRunState,
  request: JudgeRequest,
  proposal: JudgeProposal,
): void {
  // Stamp the work where it happened, not where the run has got to. See
  // JudgeRequest.discoveryCursor.
  const cursor = Math.min(request.discoveryCursor ?? request.throughCursor, request.throughCursor);
  state.slotAccountRevisions ??= [];
  state.counters.slotAccountRevision ??= 0;
  state.slotEntityEvents ??= [];
  state.counters.slotEntityEvent ??= 0;
  const rationaleRefs = new Map(
    state.rationales.map((rationale) => [rationale.id, rationale.id]),
  );
  const outcomeRefs = new Map(
    state.outcomes.map((outcome) => [outcome.id, outcome.id]),
  );
  const intentRefs = new Map(state.intents.map((intent) => [intent.id, intent.id]));

  // Allocate canonical IDs before applying so references are order-independent.
  for (const operation of proposal.operations) {
    if (operation.kind === "establish_intents") {
      for (const intent of operation.intents) {
        intentRefs.set(intent.ref, nextId(state, "intent", "intent"));
      }
    } else if (operation.kind === "add_intent") {
      intentRefs.set(
        operation.intent.ref,
        nextId(state, "intent", "intent"),
      );
    } else if (operation.kind === "create_rationale") {
      rationaleRefs.set(
        operation.rationale.ref,
        nextId(state, "rationale", "rationale"),
      );
    } else if (operation.kind === "create_outcome") {
      outcomeRefs.set(
        operation.outcome.ref,
        nextId(state, "outcome", "outcome"),
      );
    } else if (operation.kind === "split_rationale") {
      for (const target of operation.targets) {
        rationaleRefs.set(target.ref, nextId(state, "rationale", "rationale"));
      }
    }
  }

  const rationale = (ref: string): Rationale => {
    const id = resolveRef(ref, rationaleRefs);
    const found = state.rationales.find((candidate) => candidate.id === id);
    if (!found) throw new Error(`Validated Rationale ${ref} disappeared.`);
    return found;
  };
  const outcome = (ref: string): Outcome => {
    const id = resolveRef(ref, outcomeRefs);
    const found = state.outcomes.find((candidate) => candidate.id === id);
    if (!found) throw new Error(`Validated Outcome ${ref} disappeared.`);
    return found;
  };
  const outcomeRevision = (ref: ProposedOutcomeRef): SemanticRevisionRef => {
    const entity = ref.entityKind === "rationale"
      ? rationale(ref.entityRef)
      : outcome(ref.entityRef);
    const requestedId = ref.revisionRef;
    const revision = requestedId
      ? entity.revisions.find((candidate) => candidate.id === requestedId)
      : entity.revisions.at(-1);
    if (!revision) {
      throw new Error(`Validated ${ref.entityKind} ${ref.entityRef} has no matching revision.`);
    }
    return {
      entityKind: ref.entityKind,
      entityId: entity.id,
      revisionId: revision.id,
    };
  };
  const linksUsed = new Set<string>();
  const remember = (links: ProposedEvidenceLink[] = []): EvidenceLink[] => {
    links.forEach((link) => linksUsed.add(link.atomId));
    return canonicalLinks(links);
  };

  for (const operation of proposal.operations) {
    switch (operation.kind) {
      case "establish_intents":
        for (const proposed of operation.intents) {
          const id = intentRefs.get(proposed.ref);
          if (!id) throw new Error(`Missing canonical intent ID for ${proposed.ref}.`);
          state.intents.push({
            id,
            createdAtCursor: cursor,
            revisions: [
              {
                id: `${id}:revision-1`,
                ordinal: 1,
                kind: "established",
                summary: proposed.summary.trim(),
                discoveredAtCursor: cursor,
                sourceObservationIds: [],
              },
            ],
          });
        }
        break;
      case "add_intent": {
        const id = intentRefs.get(operation.intent.ref);
        if (!id) throw new Error(`Missing canonical intent ID for ${operation.intent.ref}.`);
        state.intents.push({
          id,
          createdAtCursor: cursor,
          revisions: [
            {
              id: `${id}:revision-1`,
              ordinal: 1,
              kind: "established",
              summary: operation.intent.summary.trim(),
              discoveredAtCursor: cursor,
              sourceObservationIds: unique(operation.sourceObservationIds),
            },
          ],
        });
        break;
      }
      case "revise_intent":
      case "retire_intent": {
        const thread = state.intents.find(
          (candidate) => candidate.id === resolveRef(operation.intentId, intentRefs),
        );
        if (!thread) throw new Error(`Validated intent ${operation.intentId} disappeared.`);
        const ordinal = thread.revisions.length + 1;
        thread.revisions.push({
          id: `${thread.id}:revision-${ordinal}`,
          ordinal,
          kind: operation.kind === "retire_intent" ? "retired" : "revised",
          summary: operation.summary.trim(),
          discoveredAtCursor: cursor,
          sourceObservationIds: unique(operation.sourceObservationIds),
        });
        break;
      }
      case "create_rationale":
        operation.rationale.revision.evidenceLinks.forEach((link) =>
          linksUsed.add(link.atomId),
        );
        createRationale(
          state,
          operation.rationale,
          cursor,
          rationaleRefs,
          intentRefs,
        );
        break;
      case "append_rationale_revision":
        operation.revision.evidenceLinks.forEach((link) =>
          linksUsed.add(link.atomId),
        );
        createRationaleRevision(
          state,
          rationale(operation.rationaleRef),
          operation.revision,
          cursor,
          intentRefs,
        );
        break;
      case "attach_rationale_evidence": {
        const target = rationale(operation.rationaleRef);
        const targetRevision = target.revisions.at(-1);
        if (!targetRevision) throw new Error(`Validated Rationale ${target.id} has no revision.`);
        const attachmentLinks = remember(operation.evidenceLinks);
        target.evidenceAttachments.push({
          id: nextId(state, "attachment", "attachment"),
          targetRevisionId: targetRevision.id,
          discoveredAtCursor: cursor,
          summary: operation.summary.trim(),
          evidenceLinks: attachmentLinks,
        });
        break;
      }
      case "create_outcome":
        operation.outcome.revision.evidenceLinks.forEach((link) =>
          linksUsed.add(link.atomId),
        );
        createOutcome(
          state,
          operation.outcome,
          cursor,
          outcomeRefs,
          intentRefs,
        );
        break;
      case "append_outcome_revision": {
        operation.revision.evidenceLinks.forEach((link) =>
          linksUsed.add(link.atomId),
        );
        const revised = outcome(operation.outcomeRef);
        if (operation.name !== undefined) {
          // Keep the superseded name searchable rather than dropping it: the
          // board and the relation lists both read `name`, so the rename has
          // to reach the entity for the card heading and every reference to
          // it to agree with the statement underneath.
          revised.aliases = unique([...revised.aliases, revised.name]);
          revised.name = operation.name.trim();
        }
        createOutcomeRevision(
          state,
          revised,
          operation.revision,
          cursor,
          intentRefs,
        );
        break;
      }
      case "attach_outcome_representation": {
        const target = outcome(operation.outcomeRef);
        const targetRevision = operation.targetRevisionRef
          ? target.revisions.find((revision) => revision.id === operation.targetRevisionRef)
          : target.revisions.at(-1);
        if (!targetRevision) {
          throw new Error(`Validated Outcome ${target.id} has no target revision.`);
        }
        const attachmentLinks = remember(operation.evidenceLinks);
        const compiled = buildOutcomeRepresentations({
          outcomeId: target.id,
          targetRevisionId: targetRevision.id,
          discoveredAtCursor: cursor,
          evidenceLinks: attachmentLinks,
          evidenceAtoms: state.evidenceAtoms,
          existingRepresentations: target.representations,
          proposed: operation.representations,
        });
        const existingIds = new Set(target.representations.map((item) => item.id));
        const additions = compiled.representations.filter(
          (item) => !existingIds.has(item.id),
        );
        target.representations.push(...additions);
        targetRevision.representationIds = unique([
          ...targetRevision.representationIds,
          ...additions.map((item) => item.id),
        ]);
        recordRepresentationWarnings(
          state,
          compiled.warnings,
          cursor,
          attachmentLinks,
        );
        break;
      }
      case "link_outcome_intent": {
        const target = operation.outcome.entityKind === "rationale"
          ? rationale(operation.outcome.entityRef)
          : outcome(operation.outcome.entityRef);
        for (const ref of unique(operation.intentRefs)) {
          addIntentLink(
            target,
            resolveRef(ref, intentRefs),
            cursor,
            operation.reason.trim(),
          );
        }
        break;
      }
      case "link_rationale_outcome": {
        const targetOutcome = outcome(operation.outcomeRef);
        const targetRationale = rationale(operation.rationaleRef);
        const evidenceLinks = remember(operation.evidenceLinks);
        if (!targetOutcome.rationaleLinks.some((link) =>
          link.rationaleId === targetRationale.id && link.role === operation.role
        )) {
          targetOutcome.rationaleLinks.push({
            rationaleId: targetRationale.id,
            role: operation.role,
            discoveredAtCursor: cursor,
            reason: operation.summary.trim(),
            evidenceLinks,
          });
        }
        state.causalRelations.push({
          id: nextId(state, "causalRelation", "causal-relation"),
          kind: "rationale_shapes_outcome",
          from: outcomeRevision({
            entityKind: "rationale",
            entityRef: operation.rationaleRef,
            revisionRef: operation.rationaleRevisionRef,
          }) as SemanticRevisionRef & { entityKind: "rationale" },
          to: outcomeRevision({
            entityKind: "outcome",
            entityRef: operation.outcomeRef,
            revisionRef: operation.outcomeRevisionRef,
          }) as SemanticRevisionRef & { entityKind: "outcome" },
          role: operation.role,
          summary: operation.summary.trim(),
          discoveredAtCursor: cursor,
          evidenceLinks,
        });
        break;
      }
      case "link_outcome_outcome": {
        state.causalRelations.push({
          id: nextId(state, "causalRelation", "causal-relation"),
          kind: "outcome_supports_outcome",
          from: outcomeRevision({
            entityKind: "outcome",
            entityRef: operation.fromOutcomeRef,
            revisionRef: operation.fromRevisionRef,
          }) as SemanticRevisionRef & { entityKind: "outcome" },
          to: outcomeRevision({
            entityKind: "outcome",
            entityRef: operation.toOutcomeRef,
            revisionRef: operation.toRevisionRef,
          }) as SemanticRevisionRef & { entityKind: "outcome" },
          role: operation.role,
          summary: operation.summary.trim(),
          discoveredAtCursor: cursor,
          evidenceLinks: remember(operation.evidenceLinks),
        });
        break;
      }
      case "link_outcome_rationale": {
        state.causalRelations.push({
          id: nextId(state, "causalRelation", "causal-relation"),
          kind: "outcome_informs_rationale",
          from: outcomeRevision({
            entityKind: "outcome",
            entityRef: operation.outcomeRef,
            revisionRef: operation.outcomeRevisionRef,
          }) as SemanticRevisionRef & { entityKind: "outcome" },
          to: outcomeRevision({
            entityKind: "rationale",
            entityRef: operation.rationaleRef,
            revisionRef: operation.rationaleRevisionRef,
          }) as SemanticRevisionRef & { entityKind: "rationale" },
          role: operation.role,
          summary: operation.summary.trim(),
          discoveredAtCursor: cursor,
          evidenceLinks: remember(operation.evidenceLinks),
        });
        break;
      }
      case "link_rationale_rationale": {
        const from = rationale(operation.fromRationaleRef);
        const to = rationale(operation.toRationaleRef);
        state.causalRelations.push({
          id: nextId(state, "causalRelation", "causal-relation"),
          kind: "rationale_informs_rationale",
          from: outcomeRevision({
            entityKind: "rationale",
            entityRef: from.id,
            revisionRef: operation.fromRevisionRef,
          }) as SemanticRevisionRef & { entityKind: "rationale" },
          to: outcomeRevision({
            entityKind: "rationale",
            entityRef: to.id,
            revisionRef: operation.toRevisionRef,
          }) as SemanticRevisionRef & { entityKind: "rationale" },
          role: operation.role,
          summary: operation.summary.trim(),
          discoveredAtCursor: cursor,
          evidenceLinks: remember(operation.evidenceLinks),
        });
        break;
      }
      case "add_relation": {
        const from = rationale(operation.fromRationaleRef);
        const to = rationale(operation.toRationaleRef);
        const evidenceLinks = remember(operation.evidenceLinks);
        state.rationaleRelations.push({
          id: nextId(state, "relation", "relation"),
          fromRationaleId: from.id,
          toRationaleId: to.id,
          kind: operation.relation,
          summary: operation.summary.trim(),
          discoveredAtCursor: cursor,
          evidenceLinks,
        });
        if (["informs", "depends_on", "complements"].includes(operation.relation)) {
          state.causalRelations.push({
            id: nextId(state, "causalRelation", "causal-relation"),
            kind: "rationale_informs_rationale",
            from: outcomeRevision({
              entityKind: "rationale",
              entityRef: operation.fromRationaleRef,
            }) as SemanticRevisionRef & { entityKind: "rationale" },
            to: outcomeRevision({
              entityKind: "rationale",
              entityRef: operation.toRationaleRef,
            }) as SemanticRevisionRef & { entityKind: "rationale" },
            role: operation.relation === "depends_on" ? "informs" : "qualifies",
            summary: operation.summary.trim(),
            discoveredAtCursor: cursor,
            evidenceLinks,
          });
        }
        break;
      }
        break;
      case "record_supporting_work":
        state.supportingWork.push({
          id: nextId(state, "supporting", "supporting"),
          discoveredAtCursor: cursor,
          summary: operation.summary.trim(),
          evidenceLinks: remember(operation.evidenceLinks),
        });
        break;
      case "record_unresolved_evidence":
        state.unresolvedEvidence.push({
          id: nextId(state, "unresolved", "unresolved"),
          discoveredAtCursor: cursor,
          summary: operation.summary.trim(),
          reason: operation.reason.trim(),
          evidenceAtomIds: unique(operation.evidenceAtomIds),
          resolutions: [],
          status: "open",
        });
        break;
      case "rename_rationale": {
        const target = rationale(operation.rationaleRef);
        const previousName = target.name;
        target.aliases = unique([...target.aliases, previousName]);
        target.name = operation.newName.trim();
        state.identityCorrections.push({
          id: nextId(state, "correction", "correction"),
          kind: "rename",
          discoveredAtCursor: cursor,
          rationaleId: target.id,
          previousName,
          newName: target.name,
          reason: operation.reason.trim(),
          evidenceLinks: remember(operation.evidenceLinks),
        });
        break;
      }
      case "merge_rationales": {
        const target = rationale(operation.targetRationaleRef);
        const sources = unique(operation.sourceRationaleRefs).map(rationale);
        const evidenceLinks = remember(operation.evidenceLinks);
        for (const source of sources) {
          if (source.id === target.id) continue;
          source.supersededBy = unique([...source.supersededBy, target.id]);
          appendSupersededRevision(
            state,
            source,
            cursor,
            operation.reason.trim(),
            evidenceLinks,
          );
        }
        state.identityCorrections.push({
          id: nextId(state, "correction", "correction"),
          kind: "merge",
          discoveredAtCursor: cursor,
          sourceRationaleIds: sources.map((source) => source.id),
          targetRationaleId: target.id,
          reason: operation.reason.trim(),
          evidenceLinks,
        });
        break;
      }
      case "split_rationale": {
        const source = rationale(operation.sourceRationaleRef);
        operation.targets.forEach((target) =>
          target.revision.evidenceLinks.forEach((link) =>
            linksUsed.add(link.atomId),
          ),
        );
        const targets = operation.targets.map((target) =>
          createRationale(state, target, cursor, rationaleRefs, intentRefs),
        );
        const evidenceLinks = remember(operation.evidenceLinks);
        source.supersededBy = unique([
          ...source.supersededBy,
          ...targets.map((target) => target.id),
        ]);
        appendSupersededRevision(
          state,
          source,
          cursor,
          operation.reason.trim(),
          evidenceLinks,
        );
        state.identityCorrections.push({
          id: nextId(state, "correction", "correction"),
          kind: "split",
          discoveredAtCursor: cursor,
          sourceRationaleId: source.id,
          targetRationaleIds: targets.map((target) => target.id),
          reason: operation.reason.trim(),
          evidenceLinks,
        });
        break;
      }
      case "supersede_rationale": {
        const target = rationale(operation.rationaleRef);
        const successors = unique(operation.successorRationaleRefs).map(rationale);
        const evidenceLinks = remember(operation.evidenceLinks);
        target.supersededBy = unique([
          ...target.supersededBy,
          ...successors.map((successor) => successor.id),
        ]);
        appendSupersededRevision(
          state,
          target,
          cursor,
          operation.reason.trim(),
          evidenceLinks,
        );
        state.identityCorrections.push({
          id: nextId(state, "correction", "correction"),
          kind: "supersede",
          discoveredAtCursor: cursor,
          rationaleId: target.id,
          successorRationaleIds: successors.map((successor) => successor.id),
          reason: operation.reason.trim(),
          evidenceLinks,
        });
        break;
      }
      case "attach": {
        const revision = outcomeRevision(operation.revision);
        const entity = revision.entityKind === "rationale"
          ? rationale(operation.revision.entityRef)
          : outcome(operation.revision.entityRef);
        const canonicalRevision = entity.revisions.find((item) => item.id === revision.revisionId);
        const evidenceAtomIds = canonicalRevision?.evidenceLinks.map((link) => link.atomId) ?? [];
        const prior = state.skeletonAttachments.find((attachment) =>
          attachment.entityId === revision.entityId && attachment.role === operation.role
        );
        if (prior?.slotId && prior.slotId !== operation.slotId) {
          throw new Error(
            `Entity ${revision.entityId} is already assigned to slot ${prior.slotId}; move it explicitly before attaching to ${operation.slotId}.`,
          );
        }
        // Attachments are the current entity-to-Slot assignment, not one row
        // per historical revision. Revision history lives on the entity and in
        // SlotEntityEvent.
        state.skeletonAttachments = state.skeletonAttachments.filter((attachment) =>
          !(attachment.entityId === revision.entityId && attachment.role === operation.role)
        );
        if (!state.skeletonAttachments.some((attachment) =>
          attachment.slotId === operation.slotId && attachment.revisionId === revision.revisionId
        )) {
          state.counters.skeletonAttachment += 1;
          state.skeletonAttachments.push({
            id: `skeleton-attachment-${String(state.counters.skeletonAttachment).padStart(4, "0")}`,
            slotId: operation.slotId,
            role: operation.role,
            entityId: revision.entityId,
            revisionId: revision.revisionId,
            evidenceAtomIds: unique(evidenceAtomIds),
            discoveredAtCursor: cursor,
          });
        }
        break;
      }
      case "detach":
        state.skeletonAttachments = state.skeletonAttachments.filter((attachment) =>
          !(attachment.slotId === operation.slotId && attachment.revisionId === operation.revisionId)
        );
        break;
      case "reconcile":
        addReconciliation(
          state,
          operation.class,
          operation.slotId,
          operation.evidenceIds,
          operation.note,
          cursor,
        );
        operation.evidenceIds.forEach((id) => linksUsed.add(id));
        break;
      case "unattributed":
        addReconciliation(
          state,
          "unattributed",
          undefined,
          operation.evidenceIds,
          operation.note,
          cursor,
        );
        operation.evidenceIds.forEach((id) => linksUsed.add(id));
        break;
      case "map_slot_intent":
        state.slotIntentMap[operation.slotId] = unique(operation.intentIds.map((id) =>
          resolveRef(id, intentRefs)
        ));
        break;
      case "revise_slot_account": {
        state.counters.slotAccountRevision += 1;
        const priorCount = state.slotAccountRevisions.filter(
          (revision) => revision.slotId === operation.slotId,
        ).length;
        const changes = (operation.changes ?? []).map((change) => {
          const revision = outcomeRevision(change.revision);
          state.counters.slotEntityEvent += 1;
          const event = {
            id: `slot-entity-event-${String(state.counters.slotEntityEvent).padStart(4, "0")}`,
            slotId: operation.slotId,
            entityKind: revision.entityKind,
            entityId: revision.entityId,
            change: change.change,
            discoveredAtCursor: cursor,
            reason: change.reason.trim(),
            revisionId: revision.revisionId,
            ...(change.otherSlotId ? { otherSlotId: change.otherSlotId } : {}),
          };
          state.slotEntityEvents!.push(event);
          return event;
        });
        state.slotAccountRevisions.push({
          id: `slot-account-revision-${String(state.counters.slotAccountRevision).padStart(4, "0")}`,
          slotId: operation.slotId,
          ordinal: priorCount + 1,
          discoveredAtCursor: cursor,
          reason: operation.reason.trim(),
          items: operation.items.map((item) => ({
            itemId: item.itemId.trim(),
            text: item.text.trim(),
            revision: outcomeRevision(item.revision),
            ...(item.changeReason ? { changeReason: item.changeReason.trim() } : {}),
          })),
          ...(changes.length ? { changes } : {}),
        });
        break;
      }
    }
  }
  markResolvedEvidence(state, linksUsed, cursor);
  refreshDeterministicReconciliation(state, cursor);
}

function validateReconciliationEvidence(
  evidenceIds: string[],
  label: string,
  request: JudgeRequest,
  errors: string[],
): void {
  if (evidenceIds.length === 0) errors.push(`${label}.evidenceIds must not be empty.`);
  const visible = new Set(request.artifact.map((atom) => atom.id));
  for (const id of evidenceIds) {
    if (!visible.has(id)) errors.push(`${label} references artifact evidence ${id} outside this batch.`);
  }
}

function addReconciliation(
  state: CuratorRunState,
  kind: "corroborate" | "contradict" | "unattributed",
  slotId: string | undefined,
  evidenceAtomIds: string[],
  note: string,
  cursor: number,
): void {
  const ids = unique(evidenceAtomIds);
  for (const item of state.reconciliations) {
    if (item.status !== "open") continue;
    if (item.class === "unattributed" && ids.some((id) => item.evidenceAtomIds.includes(id))) {
      item.status = "resolved";
      item.resolvedAtCursor = cursor;
    }
    if (item.slotId === slotId && item.class !== kind && ids.some((id) => item.evidenceAtomIds.includes(id))) {
      item.status = "resolved";
      item.resolvedAtCursor = cursor;
    }
  }
  state.counters.reconciliation += 1;
  state.reconciliations.push({
    id: `reconciliation-${String(state.counters.reconciliation).padStart(4, "0")}`,
    class: kind,
    ...(slotId ? { slotId } : {}),
    evidenceAtomIds: ids,
    note: note.trim(),
    discoveredAtCursor: cursor,
    status: "open",
  });
}

export function conservativeIntentProposal(userPrompt: string): JudgeProposal {
  const fallback = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
    .test(userPrompt)
    ? "用户请求结果"
    : "User-requested outcome";
  return {
    protocol: "storyline-semantic-judge/v3",
    operations: [
      {
        kind: "establish_intents",
        intents: [{ ref: "prompt-outcome", summary: fallback }],
      },
    ],
  };
}

export function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}
