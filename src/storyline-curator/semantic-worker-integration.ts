import { createHash } from "node:crypto";
import {
  compileOutcomePresentation,
  type OutcomePresentationPlan,
  type OutcomePresentationRevision,
} from "./outcome-presentation";
import {
  OUTCOME_WORKER_PROTOCOL,
  OUTCOME_REQUEST_MAX_BYTES,
  type OutcomeDelta,
  type OutcomeFacet,
  type OutcomeKind as WorkerOutcomeKind,
  type OutcomeWorkerRequest,
} from "./outcome-worker";
import { createRationaleSignals, RATIONALE_FACET_EXCERPT_MAX_CHARS } from "./rationale-signals";
import {
  RATIONALE_WORKER_PROTOCOL,
  RATIONALE_REQUEST_MAX_BYTES,
  type RationaleDelta,
  type RationaleWorkerRequest,
} from "./rationale-worker";
import {
  isWorkspaceResourcePath,
  WorkspaceResourceCatalog,
  type ResourceObservation,
} from "./resource-lineage";
import type { ProvenanceHint } from "./provenance-reconciler";
import {
  applyJudgeProposal,
  clone,
  currentIntentView,
  validateJudgeProposal,
} from "./rules";
import type { SemanticWorkerBatch, SemanticFacet } from "./semantic-batch-planner";
import type {
  AssuranceState,
  CuratorRunState,
  EvidenceAtom,
  EvidenceLink,
  FormationState,
  JudgeProposal,
  JudgeRequest,
  ObservationEnvelope,
  OutcomeKind,
  ProposedOutcomeRef,
  ProposedSlotEntityChange,
} from "./types";

export interface WorkerRequestContext {
  state: CuratorRunState;
  batch: SemanticWorkerBatch;
  attempt?: 1 | 2;
  priorValidationErrors?: string[];
}

export function buildOutcomeWorkerRequest(
  context: WorkerRequestContext,
): OutcomeWorkerRequest {
  const { state, batch } = context;
  const catalog = catalogFor(state);
  const productKeys = productKeysForBatch(state, batch.facets, catalog, batch.throughCursor);
  const excerpts = allocateFacetExcerpts(batch.facets, 24 * 1024, 16 * 1024);
  const facets = batch.facets.map((facet) => outcomeFacet(
    state,
    catalog,
    facet,
    excerpts.get(facet.id),
    productKeys.get(facet.id),
  ));
  const relevantResourceIds = new Set(facets.flatMap((facet) => facet.logicalResourceIds));
  const pathsById = outcomePathsById(state, catalog, batch.throughCursor);
  const batchPaths = uniqueStrings(batch.facets.flatMap((facet) => facet.resourcePath ?? []));
  const identityCandidates = outcomeIdentityCandidates(
    state,
    new Set(productKeys.values()),
    pathsById,
    batchPaths,
  );
  const outcomeIndex = outcomeIndexEntries(state, identityCandidates, pathsById);
  return fitOutcomeRequestBudget({
    protocol: OUTCOME_WORKER_PROTOCOL,
    run: {
      id: state.runId,
      trigger: batch.reason,
      attempt: context.attempt ?? 1,
      throughCursor: batch.throughCursor,
    },
    intents: state.intents.map(currentIntentView)
      .filter((intent) => intent.status === "active")
      .map(({ id, summary }) => ({ id, summary })),
    skeleton: workerSkeleton(state),
    facets,
    resources: catalog.snapshot().threads.flatMap((thread) => {
      const version = catalog.resolve(thread.id, batch.throughCursor);
      if (!version || !relevantResourceIds.has(thread.id)) return [];
      return [{
        logicalResourceId: thread.id,
        path: version.path,
        ...(version.sha256 ? { sha256: version.sha256 } : {}),
        ...(version.mediaType ? { mediaType: version.mediaType } : {}),
        availability: version.availability,
      }];
    }),
    identityCandidates,
    ...(outcomeIndex.length ? { outcomeIndex } : {}),
    semanticContext: semanticContextDigests(state, batch.throughCursor),
    priorValidationErrors: clone(context.priorValidationErrors ?? []),
  });
}

/**
 * Build the one bounded repair attempt from the exact first-attempt envelope.
 * Semantic handles are frozen by attempt one; retry adds validation feedback
 * and nothing else.
 *
 * The repair used to drop every captured body to make room for the error list.
 * The errors that trigger a repair are almost always bookkeeping — an identity
 * ref that was not a candidate, evidence cited outside its facets — so the
 * effect was to make the worker rewrite every statement blind as the price of
 * fixing an ID. In one recorded run that produced a revision of an analysis
 * document whose result quoted the superseded total from the diff's removed
 * side, because the 240-character facet summary was all that survived. Keep
 * the bodies and let the budget fitter shed only what does not fit.
 */
export function buildOutcomeWorkerRepairRequest(
  initial: OutcomeWorkerRequest,
  priorValidationErrors: readonly string[],
): OutcomeWorkerRequest {
  return fitOutcomeRequestBudget({
    ...clone(initial),
    run: { ...initial.run, attempt: 2 },
    priorValidationErrors: [...priorValidationErrors],
  });
}

export function buildRationaleWorkerRequest(
  context: WorkerRequestContext,
): RationaleWorkerRequest {
  const { state, batch } = context;
  const catalog = catalogFor(state);
  // The signal schema caps one facet excerpt at 4096 characters and rejects the
  // whole request past it, so the per-facet share must stay inside that bound
  // however large the total budget is. The total is what lets more facets carry
  // a body at all.
  const excerpts = allocateFacetExcerpts(batch.facets, 24 * 1024, RATIONALE_FACET_EXCERPT_MAX_CHARS);
  const signalSources = batch.facets.map((facet) => {
    const logicalResourceId = facet.resourcePath
      ? catalog.resolvePath(facet.resourcePath, facet.cursor)?.logicalResourceId
      : undefined;
    const drafts = rationaleFacetDrafts(
      facet,
      excerpts.get(facet.id)?.text,
      logicalResourceId,
    );
    return {
      sourceId: facet.id,
      observationId: facet.observationId,
      cursor: facet.cursor,
      authority: rationaleAuthority(facet.authority),
      evidenceIds: evidenceIdsForFacet(state, facet),
      facets: drafts,
    };
  });
  const signals = createRationaleSignals(signalSources);
  if (signals.length > 16) {
    throw new Error(
      `Rationale planner invariant violated: ${batch.facets.length} facets expanded to ${signals.length} signals; split the batch before request construction.`,
    );
  }
  return fitRationaleRequestBudget({
    protocol: RATIONALE_WORKER_PROTOCOL,
    run: {
      id: state.runId,
      trigger: batch.reason,
      attempt: context.attempt ?? 1,
      throughCursor: batch.throughCursor,
    },
    intents: state.intents.map(currentIntentView)
      .filter((intent) => intent.status === "active")
      .map(({ id, summary }) => ({ id, summary })),
    skeleton: {
      revision: state.skeletonRevisions.at(-1)?.revision ?? 0,
      slots: workerSkeleton(state).slots.map((slot) => ({
        id: slot.slotId,
        label: slot.label,
        purpose: slot.purpose,
        status: slot.status as "planned" | "in_progress" | "claimed_done" | "blocked" | "abandoned",
      })),
    },
    signals,
    identityCandidates: rationaleIdentityCandidates(
      state,
      new Set(signals.map((signal) => signal.claimKey)),
    ),
    semanticContext: semanticContextDigests(state, batch.throughCursor),
    priorValidationErrors: clone(context.priorValidationErrors ?? []),
  });
}

function semanticContextDigests(
  state: CuratorRunState,
  throughCursor: number,
): Array<{
  entityKind: "outcome" | "rationale";
  entityId: string;
  revisionId: string;
  title: string;
  summary: string;
  slotId?: string;
}> {
  const digests = [
    ...state.outcomes.flatMap((entity) => entity.revisions
      .filter((revision) => revision.discoveredAtCursor <= throughCursor)
      .slice(-1)
      .map((revision) => ({
        cursor: revision.discoveredAtCursor,
        entityKind: "outcome" as const,
        entityId: entity.id,
        revisionId: revision.id,
        title: entity.name,
        summary: revision.result,
        slotId: currentSlotForEntity(state, "outcome", entity.id),
      }))),
    ...state.rationales.flatMap((entity) => entity.revisions
      .filter((revision) => revision.discoveredAtCursor <= throughCursor)
      .slice(-1)
      .map((revision) => ({
        cursor: revision.discoveredAtCursor,
        entityKind: "rationale" as const,
        entityId: entity.id,
        revisionId: revision.id,
        title: entity.name,
        summary: revision.contribution,
        slotId: currentSlotForEntity(state, "rationale", entity.id),
      }))),
  ].sort((left, right) => right.cursor - left.cursor || left.entityId.localeCompare(right.entityId));
  return digests.slice(0, 16).map(({ cursor: _cursor, slotId, ...digest }) => ({
    ...digest,
    ...(slotId ? { slotId } : {}),
  }));
}

/** See buildOutcomeWorkerRepairRequest — the same envelope is frozen here, and
 * the same reason applies for keeping the signal excerpts: a Rationale rewritten
 * without its source states a judgement nobody made. Signal IDs and claim keys
 * are never re-derived. */
export function buildRationaleWorkerRepairRequest(
  initial: RationaleWorkerRequest,
  priorValidationErrors: readonly string[],
): RationaleWorkerRequest {
  return fitRationaleRequestBudget({
    ...clone(initial),
    run: { ...initial.run, attempt: 2 },
    priorValidationErrors: [...priorValidationErrors],
  });
}

const MAX_OUTCOME_INDEX_BYTES = 12 * 1024;

/** Product-key prefixes the host mints in front of a logical resource id. */
const PRODUCT_KEY_PREFIX = /^(?:document-product|web-bundle|software-product|pipeline-product|entry-product|declared-(?:product|build|entry|root)):/;

function outcomePathsById(
  state: CuratorRunState,
  catalog: WorkspaceResourceCatalog,
  throughCursor: number,
): Map<string, string[]> {
  const registry = semanticIdentityRegistry(state).outcomeByProductKey;
  const paths = new Map<string, string[]>();
  for (const [key, outcomeId] of Object.entries(registry)) {
    const version = catalog.resolve(key.replace(PRODUCT_KEY_PREFIX, ""), throughCursor);
    if (!version) continue;
    paths.set(outcomeId, uniqueStrings([...(paths.get(outcomeId) ?? []), version.path]));
  }
  return paths;
}

/** Leading `_`/`-` tokens of a filename, which is where a subject usually sits. */
function pathStemTokens(path: string): string[] {
  const leaf = (path.split("/").at(-1) ?? path).replace(/\.[^.]+$/, "");
  return leaf.split(/[_-]+/).filter(Boolean);
}

/**
 * How strongly an existing Outcome looks like it is about the same thing as the
 * work in this batch. Directory alone is weak — `sources/` holds every subject
 * at once — so a shared filename stem outranks it.
 */
function pathAffinity(existing: readonly string[], batch: readonly string[]): number {
  let best = 0;
  for (const left of existing) {
    const leftDir = left.slice(0, left.lastIndexOf("/") + 1);
    const leftTokens = pathStemTokens(left);
    for (const right of batch) {
      const sameDir = leftDir === right.slice(0, right.lastIndexOf("/") + 1);
      const rightTokens = pathStemTokens(right);
      let shared = 0;
      while (
        shared < leftTokens.length
        && shared < rightTokens.length
        && leftTokens[shared] === rightTokens[shared]
      ) shared += 1;
      best = Math.max(best, shared * 2 + (sameDir ? 1 : 0));
    }
  }
  return best;
}

function outcomeIdentityCandidates(
  state: CuratorRunState,
  relevantProductKeys: ReadonlySet<string>,
  pathsById: ReadonlyMap<string, string[]>,
  batchPaths: readonly string[],
): OutcomeWorkerRequest["identityCandidates"] {
  const registry = semanticIdentityRegistry(state).outcomeByProductKey;
  const relevantIds = [...relevantProductKeys].flatMap((key) => registry[key] ? [registry[key]] : []);
  // Recency alone cannot find the card a new file belongs to once a run holds
  // more Outcomes than the list has room for — the fifth note about a venue
  // arrives long after the first four stopped being recent. Files that look
  // like this batch's files come first, and recency only breaks ties.
  const affine = [...state.outcomes]
    .map((outcome, order) => ({
      id: outcome.id,
      order,
      affinity: pathAffinity(pathsById.get(outcome.id) ?? [], batchPaths),
    }))
    .filter((entry) => entry.affinity > 0)
    .sort((left, right) => right.affinity - left.affinity || right.order - left.order)
    .map((entry) => entry.id);
  const recentIds = [...state.outcomes].reverse().map((outcome) => outcome.id);
  const ids = uniqueStrings([...relevantIds, ...affine, ...recentIds]).slice(0, 8);
  return ids.flatMap((id) => {
    const outcome = state.outcomes.find((item) => item.id === id);
    if (!outcome) return [];
    const productKeys = Object.entries(registry)
      .filter(([, outcomeId]) => outcomeId === id)
      .map(([key]) => key)
      .sort();
    return [{
      id: outcome.id,
      name: outcome.name,
      kind: workerOutcomeKind(outcome.kind),
      latestResult: outcome.revisions.at(-1)?.result ?? outcome.purpose,
      aliases: clone(outcome.aliases),
      ...(currentSlotForEntity(state, "outcome", outcome.id)
        ? { currentSlotId: currentSlotForEntity(state, "outcome", outcome.id) }
        : {}),
      ...(productKeys.length ? { productKeys } : {}),
    }];
  });
}

/**
 * Every live Outcome the candidate list had no room for, named and no more, so
 * a file can still reach the Result it belongs to. Newest first: a long run's
 * oldest Outcomes are the ones the budget sheds.
 */
function outcomeIndexEntries(
  state: CuratorRunState,
  candidates: OutcomeWorkerRequest["identityCandidates"],
  pathsById: ReadonlyMap<string, string[]>,
): NonNullable<OutcomeWorkerRequest["outcomeIndex"]> {
  const listed = new Set(candidates.map((candidate) => candidate.id));
  return [...state.outcomes].reverse().flatMap((outcome) => {
    if (listed.has(outcome.id)) return [];
    const paths = pathsById.get(outcome.id) ?? [];
    return [{
      id: outcome.id,
      name: outcome.name,
      kind: workerOutcomeKind(outcome.kind),
      ...(paths.length ? { paths: paths.slice(0, 6) } : {}),
    }];
  });
}

function rationaleIdentityCandidates(
  state: CuratorRunState,
  relevantClaimKeys: ReadonlySet<string>,
): RationaleWorkerRequest["identityCandidates"] {
  const registry = semanticIdentityRegistry(state).rationaleByClaimKey;
  const relevantIds = [...relevantClaimKeys].flatMap((key) => registry[key] ? [registry[key]] : []);
  const recentIds = [...state.rationales].reverse().map((rationale) => rationale.id);
  const ids = uniqueStrings([...relevantIds, ...recentIds]).slice(0, 8);
  return ids.flatMap((id) => {
    const rationale = state.rationales.find((item) => item.id === id);
    const revision = rationale?.revisions.at(-1);
    if (!rationale) return [];
    const claimKeys = Object.entries(registry)
      .filter(([, rationaleId]) => rationaleId === id)
      .map(([key]) => key)
      .sort();
    return [{
      id: rationale.id,
      code: rationale.id,
      title: rationale.name,
      statement: revision?.contribution ?? rationale.definition,
      ...(currentSlotForEntity(state, "rationale", rationale.id)
        ? { currentSlotId: currentSlotForEntity(state, "rationale", rationale.id) }
        : {}),
      ...(claimKeys.length ? { claimKeys } : {}),
    }];
  });
}

function reconcileOutcomeIdentities(
  state: CuratorRunState,
  batch: SemanticWorkerBatch,
  delta: OutcomeDelta,
): OutcomeDelta {
  const productKeys = productKeysForBatch(
    state,
    batch.facets,
    catalogFor(state),
    batch.throughCursor,
  );
  const registry = semanticIdentityRegistry(state).outcomeByProductKey;
  const diagnostics: string[] = [];
  const outcomes = delta.outcomes.map((outcome) => {
    const keyOf = new Map(outcome.facetIds.flatMap((facetId) => {
      const key = productKeys.get(facetId);
      return key ? [[facetId, key] as const] : [];
    }));
    const ownerOf = (facetId: string): string | undefined => {
      const key = keyOf.get(facetId);
      const id = key ? registry[key] : undefined;
      return id && state.outcomes.some((item) => item.id === id) ? id : undefined;
    };
    const registered = uniqueStrings(outcome.facetIds.flatMap((facetId) =>
      ownerOf(facetId) ?? []
    ));
    // Facets of one proposal resolving to two live Outcomes is a genuine
    // disagreement: the model says these are one Result, the registry says they
    // are already two. Salvaging per facet keeps the window's work — the
    // proposal settles on the identity it names most, and the facets belonging
    // to the others are offered again next cycle rather than costing the batch.
    if (registered.length > 1) {
      const counts = new Map<string, number>();
      for (const facetId of outcome.facetIds) {
        const owner = ownerOf(facetId);
        if (owner) counts.set(owner, (counts.get(owner) ?? 0) + 1);
      }
      const kept = registered.includes(outcome.identityRef)
        ? outcome.identityRef
        : [...counts.entries()].sort((left, right) =>
            right[1] - left[1] || left[0].localeCompare(right[0])
          )[0][0];
      const facetIds = outcome.facetIds.filter((facetId) => {
        const owner = ownerOf(facetId);
        return !owner || owner === kept;
      });
      diagnostics.push(
        `Outcome ${outcome.identityRef || outcome.localId} spanned live products `
        + `${registered.join(", ")}; kept ${kept} and released `
        + `${outcome.facetIds.length - facetIds.length} facet(s).`,
      );
      return { ...outcome, identityRef: kept, facetIds };
    }
    return registered[0] && registered[0] !== outcome.identityRef
      ? { ...outcome, identityRef: registered[0] }
      : outcome;
  });
  return {
    ...delta,
    outcomes,
    ...(diagnostics.length
      ? { relationDiagnostics: [...(delta.relationDiagnostics ?? []), ...diagnostics] }
      : {}),
  };
}

function registerOutcomeIdentities(
  state: CuratorRunState,
  batch: SemanticWorkerBatch,
  delta: OutcomeDelta,
  canonicalRefs: ReadonlyMap<string, string>,
): void {
  const productKeys = productKeysForBatch(
    state,
    batch.facets,
    catalogFor(state),
    batch.throughCursor,
  );
  const registry = semanticIdentityRegistry(state).outcomeByProductKey;
  for (const outcome of delta.outcomes) {
    const canonicalId = canonicalRefs.get(outcome.identityRef || outcome.localId);
    if (!canonicalId) continue;
    for (const facetId of outcome.facetIds) {
      const key = productKeys.get(facetId);
      if (!key) continue;
      assertRegistryBinding(registry, canonicalId, key, "Outcome product");
      registry[key] = canonicalId;
    }
  }
}

/**
 * Settle which Rationale each proposal belongs to.
 *
 * The extraction call proposes an identity: `identityRef` names the existing
 * Rationale it revises, and an empty `identityRef` means a new one. That
 * proposal is kept, with two corrections:
 *
 * - evidence already recorded under an existing Rationale (same claim key)
 *   continues that Rationale, whatever the call proposed;
 * - a new Rationale whose temporary `localId` happens to equal the ID of an
 *   existing one is given a fresh label, so that it cannot be mistaken for it.
 */
function reconcileRationaleIdentities(
  state: CuratorRunState,
  delta: RationaleDelta,
  signalById: ReadonlyMap<string, RationaleWorkerRequest["signals"][number]>,
): RationaleDelta {
  const registry = semanticIdentityRegistry(state).rationaleByClaimKey;
  const existingIds = new Set(state.rationales.map((item) => item.id));
  const relabelled = new Map<string, string>();
  const rationales = delta.rationales.map((rationale) => {
    const primary = signalById.get(rationale.primarySignalId);
    const owner = primary ? registry[primary.claimKey] : undefined;
    const identityRef = owner && existingIds.has(owner) ? owner : rationale.identityRef;
    if (identityRef || !existingIds.has(rationale.localId)) {
      return identityRef === rationale.identityRef ? rationale : { ...rationale, identityRef };
    }
    const localId = `new-${rationale.localId}`;
    relabelled.set(rationale.localId, localId);
    return { ...rationale, localId };
  });
  return {
    ...delta,
    rationales,
    dispositions: relabelled.size === 0
      ? delta.dispositions
      : delta.dispositions.map((disposition) => {
          const localId = relabelled.get(disposition.rationaleRef);
          return localId ? { ...disposition, rationaleRef: localId } : disposition;
        }),
  };
}

function registerRationaleIdentities(
  state: CuratorRunState,
  delta: RationaleDelta,
  canonicalRefs: ReadonlyMap<string, string>,
  signalById: ReadonlyMap<string, RationaleWorkerRequest["signals"][number]>,
): void {
  const registry = semanticIdentityRegistry(state).rationaleByClaimKey;
  for (const rationale of delta.rationales) {
    const canonicalId = canonicalRefs.get(rationale.identityRef || rationale.localId);
    if (!canonicalId) continue;
    const primary = signalById.get(rationale.primarySignalId);
    if (!primary) continue;
    assertRegistryBinding(registry, canonicalId, primary.claimKey, "Rationale claim");
    registry[primary.claimKey] = canonicalId;
  }
}

/**
 * A key resolves to exactly one entity, and one entity may hold several keys.
 *
 * A product key names a file, and an Outcome is made of however many files it
 * took. A claim key names one piece of evidence for a judgment, and a Rationale
 * that is revised gathers the evidence of every version.
 */
function assertRegistryBinding(
  registry: Record<string, string>,
  entityId: string,
  key: string,
  label: string,
): void {
  const existingOwner = registry[key];
  if (existingOwner && existingOwner !== entityId) {
    throw new Error(`${label} key ${key} is already owned by ${existingOwner}.`);
  }
}

function fitOutcomeRequestBudget(request: OutcomeWorkerRequest): OutcomeWorkerRequest {
  let fitted = request;
  // The index is the cheapest thing in the request to lose and the excerpts are
  // the dearest: a worker that cannot see a file's contents has to restate it
  // from a 240-character summary, which is how one recorded run reported a
  // total that only existed on a diff's removed side. Shed the index first, and
  // its own cap keeps it from crowding the excerpts even before that.
  const trimIndex = (limit: number): void => {
    if (!fitted.outcomeIndex) return;
    let index = fitted.outcomeIndex;
    while (index.length > 0 && Buffer.byteLength(JSON.stringify(index), "utf8") > limit) {
      index = index.slice(0, -1);
    }
    fitted = index.length
      ? { ...fitted, outcomeIndex: index }
      : withoutOutcomeIndex(fitted);
  };
  trimIndex(MAX_OUTCOME_INDEX_BYTES);
  while (
    fitted.outcomeIndex?.length
    && Buffer.byteLength(JSON.stringify(fitted), "utf8") > OUTCOME_REQUEST_MAX_BYTES
  ) {
    const current = Buffer.byteLength(JSON.stringify(fitted.outcomeIndex), "utf8");
    trimIndex(Math.floor(current / 2));
  }
  while (Buffer.byteLength(JSON.stringify(fitted), "utf8") > OUTCOME_REQUEST_MAX_BYTES) {
    const index = longestExcerptIndex(fitted.facets);
    if (index < 0) break;
    const excerpt = fitted.facets[index].excerpt!;
    const maximum = Math.floor(Buffer.byteLength(excerpt, "utf8") / 2);
    fitted = {
      ...fitted,
      facets: fitted.facets.map((facet, facetIndex) => facetIndex === index
        ? maximum < 256
          ? { ...facet, excerpt: undefined, excerptTruncated: true }
          : { ...facet, excerpt: utf8Prefix(excerpt, maximum), excerptTruncated: true }
        : facet),
    };
  }
  return fitted;
}

function fitRationaleRequestBudget(request: RationaleWorkerRequest): RationaleWorkerRequest {
  let fitted = request;
  while (Buffer.byteLength(JSON.stringify(fitted), "utf8") > RATIONALE_REQUEST_MAX_BYTES) {
    const index = longestExcerptIndex(fitted.signals);
    if (index < 0) break;
    const excerpt = fitted.signals[index].excerpt!;
    const maximum = Math.floor(Buffer.byteLength(excerpt, "utf8") / 2);
    fitted = {
      ...fitted,
      signals: fitted.signals.map((signal, signalIndex) => signalIndex === index
        ? maximum < 256
          ? withoutExcerpt(signal)
          : { ...signal, excerpt: utf8Prefix(excerpt, maximum) }
        : signal),
    };
  }
  return fitted;
}

function longestExcerptIndex(items: readonly { excerpt?: string }[]): number {
  let selected = -1;
  let bytes = -1;
  for (const [index, item] of items.entries()) {
    if (!item.excerpt) continue;
    const size = Buffer.byteLength(item.excerpt, "utf8");
    if (size > bytes) {
      selected = index;
      bytes = size;
    }
  }
  return selected;
}

function withoutExcerpt<T extends { excerpt?: string }>(value: T): T {
  const clone = { ...value };
  delete clone.excerpt;
  return clone;
}

function withoutOutcomeIndex(request: OutcomeWorkerRequest): OutcomeWorkerRequest {
  const clone = { ...request };
  delete clone.outcomeIndex;
  return clone;
}

export function applyOutcomeWorkerDelta(
  state: CuratorRunState,
  batch: SemanticWorkerBatch,
  delta: OutcomeDelta,
): { hints: ProvenanceHint[]; relationDiagnostics: string[] } {
  const reconciledDelta = reconcileOutcomeIdentities(
    state,
    batch,
    normalizeOutcomeDeltaForApplication(delta),
  );
  const outcomesBefore = new Set(state.outcomes.map((item) => item.id));
  const proposal: JudgeProposal = {
    protocol: "storyline-semantic-judge/v3",
    summary: reconciledDelta.summary,
    operations: [],
  };
  const accountBySlot = currentAccountItems(state);
  const changesBySlot = new Map<string, ProposedSlotEntityChange[]>();
  const changedSlotIds = applyOutcomeRemovalDecisions(
    state, proposal, accountBySlot, changesBySlot, reconciledDelta,
  );
  for (const proposed of reconciledDelta.outcomes) {
    const ref = proposed.identityRef || proposed.localId;
    const priorAttachment = proposed.identityRef
      ? state.skeletonAttachments.find((attachment) =>
          attachment.role === "outcome" && attachment.entityId === proposed.identityRef
        )
      : undefined;
    const targetSlotId = proposed.slotContributions[0]?.slotId;
    if (priorAttachment && targetSlotId && priorAttachment.slotId !== targetSlotId) {
      proposal.operations.push({
        kind: "detach",
        revisionId: priorAttachment.revisionId,
        slotId: priorAttachment.slotId,
        reason: boundedStatement(proposed.changeReason),
      });
      accountBySlot.set(
        priorAttachment.slotId,
        (accountBySlot.get(priorAttachment.slotId) ?? []).filter((item) =>
          item.itemId !== `outcome:${proposed.identityRef}`
        ),
      );
      changedSlotIds.add(priorAttachment.slotId);
      pushSlotChange(changesBySlot, priorAttachment.slotId, {
        itemId: `outcome:${proposed.identityRef}`,
        change: "moved_out",
        reason: boundedStatement(proposed.changeReason),
        revision: {
          entityKind: "outcome",
          entityRef: proposed.identityRef,
          revisionRef: priorAttachment.revisionId,
        },
        otherSlotId: targetSlotId,
      });
    }
    const revision = {
      result: boundedStatement(proposed.result),
      formation: outcomeFormation(state, proposed.identityRef, proposed.evidenceIds),
      condition: proposed.condition,
      assurance: assuranceForEvidence(state, proposed.evidenceIds),
      evidenceLinks: proposed.evidenceIds.map((atomId) => hostEvidenceLink(state, atomId)),
      intentRefs: [...proposed.intentIds],
      ...(proposed.representations.length ? { representations: proposed.representations } : {}),
    };
    if (proposed.identityRef) {
      // The worker restates a name on every proposal, including revisions of
      // an identity it already knows. That name used to be discarded, which
      // pinned each card's heading to whatever the first revision happened to
      // be called. Carry it through only when it actually moved.
      const restated = boundedTitle(proposed.name);
      const current = state.outcomes.find((item) => item.id === proposed.identityRef)?.name;
      proposal.operations.push({
        kind: "append_outcome_revision",
        outcomeRef: proposed.identityRef,
        revision,
        ...(restated && current !== undefined && restated !== current ? { name: restated } : {}),
      });
    } else {
      proposal.operations.push({
        kind: "create_outcome",
        outcome: {
          ref: proposed.localId,
          name: boundedTitle(proposed.name),
          purpose: boundedStatement(proposed.result),
          kind: canonicalOutcomeKind(proposed.kind),
          revision,
        },
      });
    }
    for (const contribution of proposed.slotContributions) {
      proposal.operations.push({
        kind: "attach",
        revision: { entityKind: "outcome", entityRef: ref },
        slotId: contribution.slotId,
        role: "outcome",
      });
      const items = accountBySlot.get(contribution.slotId) ?? [];
      upsertAccountItem(items, {
        itemId: `outcome:${ref}`,
        text: boundedStatement(contribution.text),
        revision: { entityKind: "outcome", entityRef: ref },
        changeReason: boundedStatement(proposed.changeReason),
      });
      accountBySlot.set(contribution.slotId, items);
      changedSlotIds.add(contribution.slotId);
      pushSlotChange(changesBySlot, contribution.slotId, {
        itemId: `outcome:${ref}`,
        change: !proposed.identityRef
          ? "added"
          : priorAttachment && priorAttachment.slotId !== contribution.slotId
            ? "moved_in"
            : "revised",
        reason: boundedStatement(proposed.changeReason),
        revision: { entityKind: "outcome", entityRef: ref },
        ...(priorAttachment && priorAttachment.slotId !== contribution.slotId
          ? { otherSlotId: priorAttachment.slotId }
          : {}),
      });
      if (proposed.intentIds.length > 0) {
        proposal.operations.push({
          kind: "map_slot_intent",
          slotId: contribution.slotId,
          intentIds: clone(proposed.intentIds),
        });
      }
    }
  }
  appendUnresolvedOutcomeFacets(
    proposal,
    reconciledDelta,
    batch,
    state,
    semanticallyPlacedEvidenceIds(proposal),
  );
  appendAccountOperations(proposal, accountBySlot, changesBySlot, [...changedSlotIds]);
  const request = canonicalApplicationRequest(state, batch, proposal);
  validateAndApply(state, request, proposal);
  normalizeSlotAccountItemIds(state);
  const canonicalRefs = canonicalOutcomeRefs(state, reconciledDelta, outcomesBefore);
  registerOutcomeIdentities(state, batch, reconciledDelta, canonicalRefs);
  annotateOutcomeRevisions(state, reconciledDelta, canonicalRefs, outcomesBefore);
  compilePresentations(
    state,
    batch.throughCursor,
    reconciledDelta,
    canonicalRefs,
  );
  const hints = reconciledDelta.relations.flatMap((relation) => {
    const fromId = canonicalRefs.get(relation.fromOutcomeRef) ?? relation.fromOutcomeRef;
    const toId = canonicalRefs.get(relation.toOutcomeRef) ?? relation.toOutcomeRef;
    const fromRevision = state.outcomes.find((item) => item.id === fromId)?.revisions.at(-1);
    const toRevision = state.outcomes.find((item) => item.id === toId)?.revisions.at(-1);
    if (!fromRevision || !toRevision) return [];
    return [{
      from: { entityKind: "outcome" as const, entityId: fromId, revisionId: fromRevision.id },
      to: { entityKind: "outcome" as const, entityId: toId, revisionId: toRevision.id },
      role: relation.role,
      summary: relation.summary,
      evidenceIds: [...relation.evidenceIds],
      source: "outcome_worker" as const,
    }];
  });
  return { hints, relationDiagnostics: [...(reconciledDelta.relationDiagnostics ?? [])] };
}

export function applyRationaleWorkerDelta(
  state: CuratorRunState,
  batch: SemanticWorkerBatch,
  delta: RationaleDelta,
  acceptedRequest?: RationaleWorkerRequest,
): { hints: ProvenanceHint[]; relationDiagnostics: string[] } {
  const signals = acceptedRequest?.signals
    ?? buildRationaleWorkerRequest({ state, batch }).signals;
  const signalById = new Map(signals.map((signal) => [signal.id, signal]));
  const reconciledDelta = reconcileRationaleIdentities(
    state,
    normalizeRationaleDeltaForApplication(delta, signalById),
    signalById,
  );
  const rationalesBefore = new Set(state.rationales.map((item) => item.id));
  const proposal: JudgeProposal = {
    protocol: "storyline-semantic-judge/v3",
    summary: reconciledDelta.summary,
    operations: [],
  };
  const accountBySlot = currentAccountItems(state);
  const changesBySlot = new Map<string, ProposedSlotEntityChange[]>();
  const changedSlotIds = applyRationaleRemovalDecisions(
    state, proposal, accountBySlot, changesBySlot, reconciledDelta,
  );
  for (const proposed of reconciledDelta.rationales) {
    const ref = proposed.identityRef || proposed.localId;
    const priorAttachment = proposed.identityRef
      ? state.skeletonAttachments.find((attachment) =>
          attachment.role === "rationale" && attachment.entityId === proposed.identityRef
        )
      : undefined;
    const targetSlotId = proposed.slots[0]?.slotId;
    if (priorAttachment && targetSlotId && priorAttachment.slotId !== targetSlotId) {
      proposal.operations.push({
        kind: "detach",
        revisionId: priorAttachment.revisionId,
        slotId: priorAttachment.slotId,
        reason: boundedStatement(proposed.changeReason),
      });
      accountBySlot.set(
        priorAttachment.slotId,
        (accountBySlot.get(priorAttachment.slotId) ?? []).filter((item) =>
          item.itemId !== `rationale:${proposed.identityRef}`
        ),
      );
      changedSlotIds.add(priorAttachment.slotId);
      pushSlotChange(changesBySlot, priorAttachment.slotId, {
        itemId: `rationale:${proposed.identityRef}`,
        change: "moved_out",
        reason: boundedStatement(proposed.changeReason),
        revision: {
          entityKind: "rationale",
          entityRef: proposed.identityRef,
          revisionRef: priorAttachment.revisionId,
        },
        otherSlotId: targetSlotId,
      });
    }
    const revision = {
      contribution: boundedStatement(proposed.statement),
      formation: "materialized" as const,
      condition: "healthy" as const,
      assurance: rationaleAssurance(proposed.attribution),
      evidenceLinks: proposed.evidenceIds.map((atomId) => hostEvidenceLink(state, atomId)),
      intentRefs: [...proposed.intentIds],
    };
    if (proposed.identityRef) {
      proposal.operations.push({
        kind: "append_rationale_revision",
        rationaleRef: proposed.identityRef,
        revision,
      });
    } else {
      proposal.operations.push({
        kind: "create_rationale",
        rationale: {
          ref: proposed.localId,
          name: boundedTitle(proposed.title),
          definition: boundedStatement(proposed.statement),
          purpose: boundedStatement(proposed.statement),
          revision,
        },
      });
    }
    for (const contribution of proposed.slots) {
      proposal.operations.push({
        kind: "attach",
        revision: { entityKind: "rationale", entityRef: ref },
        slotId: contribution.slotId,
        role: "rationale",
      });
      const items = accountBySlot.get(contribution.slotId) ?? [];
      upsertAccountItem(items, {
        itemId: `rationale:${ref}`,
        text: boundedStatement(contribution.slotContribution),
        revision: { entityKind: "rationale", entityRef: ref },
        changeReason: boundedStatement(proposed.changeReason),
      });
      accountBySlot.set(contribution.slotId, items);
      changedSlotIds.add(contribution.slotId);
      pushSlotChange(changesBySlot, contribution.slotId, {
        itemId: `rationale:${ref}`,
        change: !proposed.identityRef
          ? "added"
          : priorAttachment && priorAttachment.slotId !== contribution.slotId
            ? "moved_in"
            : "revised",
        reason: boundedStatement(proposed.changeReason),
        revision: { entityKind: "rationale", entityRef: ref },
        ...(priorAttachment && priorAttachment.slotId !== contribution.slotId
          ? { otherSlotId: priorAttachment.slotId }
          : {}),
      });
    }
  }
  appendUnresolvedRationaleSignals(
    proposal,
    reconciledDelta,
    signalById,
    semanticallyPlacedEvidenceIds(proposal),
    state,
  );
  appendAccountOperations(proposal, accountBySlot, changesBySlot, [...changedSlotIds]);
  const request = canonicalApplicationRequest(state, batch, proposal);
  const priorRevisionCount = new Map(state.rationales.map((item) => [item.id, item.revisions.length]));
  validateAndApply(state, request, proposal);
  normalizeSlotAccountItemIds(state);
  const canonicalRefs = canonicalRationaleRefs(state, reconciledDelta, rationalesBefore);
  registerRationaleIdentities(state, reconciledDelta, canonicalRefs, signalById);
  annotateRationaleRevisions(
    state,
    reconciledDelta,
    canonicalRefs,
    priorRevisionCount,
  );
  const canonicalEntity = (ref: string): { entityKind: "outcome" | "rationale"; entityId: string; revisionId: string } | undefined => {
    const rationaleId = canonicalRefs.get(ref) ?? ref;
    const rationale = state.rationales.find((item) => item.id === rationaleId);
    if (rationale?.revisions.at(-1)) {
      return { entityKind: "rationale", entityId: rationale.id, revisionId: rationale.revisions.at(-1)!.id };
    }
    const outcome = state.outcomes.find((item) => item.id === ref);
    return outcome?.revisions.at(-1)
      ? { entityKind: "outcome", entityId: outcome.id, revisionId: outcome.revisions.at(-1)!.id }
      : undefined;
  };
  const hints = reconciledDelta.relations.flatMap((relation) => {
    const from = canonicalEntity(relation.fromRef);
    const to = canonicalEntity(relation.toRef);
    if (!from || !to) return [];
    return [{
      from,
      to,
      role: relation.role,
      summary: relation.summary,
      evidenceIds: [...new Set(relation.signalIds.flatMap((id) => signalById.get(id)?.evidenceIds ?? []))],
      source: "rationale_worker" as const,
    }];
  });
  return { hints, relationDiagnostics: [...(reconciledDelta.relationDiagnostics ?? [])] };
}

export function ingestResourceLineage(
  state: CuratorRunState,
  observation: ObservationEnvelope,
): void {
  const catalog = catalogFor(state);
  const seen = new Set<string>();
  const deletes: Array<{ path: string; sha256?: string }> = [];
  const upserts: Array<Extract<ResourceObservation, { kind: "upsert" }>> = [];
  for (const atom of observation.evidenceAtoms ?? []) {
    const path = atom.locator?.path?.trim();
    const changeKind = typeof atom.metadata?.changeKind === "string"
      ? atom.metadata.changeKind.toLowerCase()
      : "";
    if (path && ["delete", "deleted", "remove", "removed"].includes(changeKind)) {
      const key = `${path}\u0000deleted`;
      if (seen.has(key)) continue;
      seen.add(key);
      const sha256 = atom.locator?.sha256?.trim().toLowerCase();
      deletes.push({
        path,
        ...(sha256 && /^[a-f0-9]{64}$/.test(sha256) ? { sha256 } : {}),
      });
      continue;
    }
    const sha256 = atom.locator?.sha256?.trim().toLowerCase();
    if (!path || !sha256 || !/^[a-f0-9]{64}$/.test(sha256)) continue;
    const key = `${path}\u0000${sha256}`;
    if (seen.has(key)) continue;
    seen.add(key);
    upserts.push({
      kind: "upsert",
      cursor: observation.cursor,
      path,
      sha256,
      resourceId: resourceIdFromAtom(atom),
      ...(atom.locator?.mediaType ? { mediaType: atom.locator.mediaType } : {}),
    });
  }
  const changes: ResourceObservation[] = [];
  const consumedDeletes = new Set<number>();
  const consumedUpserts = new Set<number>();
  const deletesByHash = groupIndexesByHash(deletes);
  const upsertsByHash = groupIndexesByHash(upserts);
  for (const [sha256, deleteIndexes] of deletesByHash) {
    const upsertIndexes = upsertsByHash.get(sha256) ?? [];
    // Multiple identical files make a move ambiguous. Preserve their
    // independent delete/create epochs unless the pairing is unique.
    if (deleteIndexes.length !== 1 || upsertIndexes.length !== 1) continue;
    const deleteIndex = deleteIndexes[0];
    const upsertIndex = upsertIndexes[0];
    const removed = deletes[deleteIndex];
    const added = upserts[upsertIndex];
    if (removed.path === added.path) continue;
    const source = catalog.resolvePath(removed.path, observation.cursor);
    const target = catalog.resolvePath(added.path, observation.cursor);
    if (
      source?.availability !== "available"
      || source.sha256 !== sha256
      || (target?.availability === "available"
        && target.logicalResourceId !== source.logicalResourceId)
    ) continue;
    changes.push({
      kind: "rename",
      cursor: observation.cursor,
      fromPath: removed.path,
      path: added.path,
      sha256,
      resourceId: added.resourceId,
      ...(added.mediaType ? { mediaType: added.mediaType } : {}),
      ...(added.sizeBytes !== undefined ? { sizeBytes: added.sizeBytes } : {}),
    });
    consumedDeletes.add(deleteIndex);
    consumedUpserts.add(upsertIndex);
  }
  deletes.forEach((item, index) => {
    if (!consumedDeletes.has(index)) {
      changes.push({ kind: "delete", cursor: observation.cursor, path: item.path });
    }
  });
  upserts.forEach((item, index) => {
    if (!consumedUpserts.has(index)) changes.push(item);
  });
  if (changes.length === 0) return;
  catalog.ingest(changes);
  state.resourceCatalog = catalog.snapshot();
  refreshOutcomePresentations(state, observation.cursor, catalog);
}

function compilePresentations(
  state: CuratorRunState,
  cursor: number,
  delta: OutcomeDelta,
  canonicalRefs: Map<string, string>,
): void {
  const catalog = catalogFor(state);
  state.outcomePresentations ??= {};
  for (const proposed of delta.outcomes) {
    const canonicalId = canonicalRefs.get(proposed.identityRef || proposed.localId);
    const canonical = state.outcomes.find((item) => item.id === canonicalId);
    const target = canonical?.revisions.at(-1);
    if (!canonical || !target) continue;
    const revisions = state.outcomePresentations[canonical.id] ?? [];
    const plan = carryForwardPresentationPlan(revisions.at(-1), proposed.presentation);
    const compiled = compileOutcomePresentation({
      outcomeId: canonical.id,
      targetRevisionId: target.id,
      cursor,
      plan,
      catalog,
      previous: revisions.at(-1),
    });
    if (compiled.changed) revisions.push(compiled.presentation);
    state.outcomePresentations[canonical.id] = revisions;
  }
}

function carryForwardPresentationPlan(
  previous: OutcomePresentationRevision | undefined,
  next: OutcomePresentationPlan,
): OutcomePresentationPlan {
  if (!previous) return next;
  // A new primary binding represents the current main artifact and replaces the
  // prior one; supporting bindings may legitimately be plural and remain additive.
  const repeatable = new Set(["supporting"]);
  const replacedRoles = new Set(next.bindings
    .filter((binding) => !repeatable.has(binding.role))
    .map((binding) => binding.role));
  const carried: OutcomePresentationPlan["bindings"] = presentationBindings(previous).flatMap((binding) => {
    if (replacedRoles.has(binding.role)) return [];
    return [{ ...binding }];
  });
  const byIdentity = new Map<string, OutcomePresentationPlan["bindings"][number]>();
  for (const binding of [...carried, ...next.bindings]) {
    const bindingIdentity = binding.logicalResourceId
      ? `resource:${binding.logicalResourceId}`
      : `evidence:${binding.evidenceId ?? ""}`;
    const key = `${binding.role}:${bindingIdentity}`;
    byIdentity.set(key, binding);
  }
  return {
    ...next,
    bindings: [...byIdentity.values()],
  };
}

function refreshOutcomePresentations(
  state: CuratorRunState,
  cursor: number,
  catalog: WorkspaceResourceCatalog,
): void {
  state.outcomePresentations ??= {};
  for (const [outcomeId, revisions] of Object.entries(state.outcomePresentations)) {
    const previous = revisions.at(-1);
    if (!previous || previous.cursor > cursor || previous.resources.length === 0) continue;
    const plan: OutcomePresentationPlan = {
      title: previous.title,
      bindings: presentationBindings(previous),
    };
    const compiled = compileOutcomePresentation({
      outcomeId,
      targetRevisionId: previous.targetRevisionId,
      cursor,
      plan,
      catalog,
      previous,
    });
    if (compiled.changed) revisions.push(compiled.presentation);
  }
}

function presentationBindings(
  presentation: OutcomePresentationRevision,
): OutcomePresentationPlan["bindings"] {
  if (presentation.bindings?.length) {
    return presentation.bindings.map((binding) => ({ ...binding }));
  }
  // Backward-compatible fallback for pre-binding snapshots. These revisions
  // cannot recover evidence-only roles, but their resource lineage remains
  // safe and usable.
  return presentation.resources.map((resource) => ({
    role: resource.role,
    logicalResourceId: resource.logicalResourceId,
    label: resource.label,
  }));
}

function groupIndexesByHash<T extends { sha256?: string }>(
  values: readonly T[],
): Map<string, number[]> {
  const grouped = new Map<string, number[]>();
  values.forEach((value, index) => {
    if (!value.sha256) return;
    const indexes = grouped.get(value.sha256) ?? [];
    indexes.push(index);
    grouped.set(value.sha256, indexes);
  });
  return grouped;
}

function outcomeFacet(
  state: CuratorRunState,
  catalog: WorkspaceResourceCatalog,
  facet: SemanticFacet,
  excerpt?: { text: string; truncated: boolean },
  productKeyHint?: string,
): OutcomeFacet {
  const evidenceIds = evidenceIdsForFacet(state, facet);
  const resource = facet.resourcePath
    ? catalog.resolvePath(facet.resourcePath, facet.cursor)
    : undefined;
  const material = facet.kind === "resource_change"
    || facet.kind === "execution_result"
    || facet.kind === "structured_result"
    || facet.kind === "validation_result"
    || facet.kind === "delivered_answer";
  const facetClass = !material
    ? facet.kind === "source_context" ? "context" as const : "routine" as const
    : facet.kind === "resource_change" ? "material_product" as const : "consequential_result" as const;
  return {
    id: facet.id,
    cursor: facet.cursor,
    summary: boundedLine(facet.summary, 240),
    class: facetClass,
    ...(material ? {
      // Every answer the Agent states to the user is the same delivery,
      // restated: one product key so a later verdict revises the first rather
      // than stacking another card beside it.
      productKey: facet.kind === "delivered_answer"
        ? "answer:delivered"
        : productKeyHint
          ?? resource?.logicalResourceId
          ?? (facet.resourcePath ? `path:${facet.resourcePath}` : `result:${facet.id}`),
    } : {}),
    evidenceIds,
    logicalResourceIds: resource ? [resource.logicalResourceId] : [],
    ...(excerpt?.text ? {
      excerpt: excerpt.text,
      excerptTruncated: excerpt.truncated,
    } : {}),
  };
}

function productKeysForBatch(
  state: CuratorRunState,
  facets: readonly SemanticFacet[],
  catalog: WorkspaceResourceCatalog,
  throughCursor: number,
): Map<string, string> {
  const keys = new Map<string, string>();
  const resourceFacets = facets.filter((facet) => facet.resourcePath);
  const productAnchors = discoverProductAnchors(state, catalog, throughCursor);
  // Discover entrypoints from the full prefix-safe resource catalog, not just
  // this worker batch. A later CSS/JS/image-only update must remain attached to
  // the same webpage Outcome even when index.html arrived in an earlier call.
  const webProducts = catalog.snapshot().threads.flatMap((thread) => {
    const version = catalog.resolve(thread.id, throughCursor);
    return version?.availability === "available" && /(?:^|\/)index\.html?$|\.html?$/i.test(version.path)
      ? [{
          root: parentPath(version.path),
          entryPath: version.path,
          logicalResourceId: version.logicalResourceId,
        }]
      : [];
  });
  for (const facet of facets) {
    const explicitKey = explicitProductKey(state, facet);
    if (explicitKey) keys.set(facet.id, explicitKey);
  }
  for (const facet of facets) {
    if (
      keys.has(facet.id)
      || facet.resourcePath
      || !["validation_result", "execution_result"].includes(facet.kind)
    ) continue;
    const validationKey = inferredValidationProductKey(
      state,
      facet,
      catalog,
      throughCursor,
      webProducts,
      productAnchors,
    );
    if (validationKey) keys.set(facet.id, validationKey);
  }
  for (const facet of resourceFacets) {
    const path = facet.resourcePath!;
    if (keys.has(facet.id)) continue;
    keys.set(facet.id, productKeyForResourcePath(
      state,
      catalog,
      path,
      facet.cursor,
      throughCursor,
      webProducts,
      productAnchors,
    ));
  }
  return keys;
}

function inferredValidationProductKey(
  state: CuratorRunState,
  facet: SemanticFacet,
  catalog: WorkspaceResourceCatalog,
  throughCursor: number,
  webProducts: readonly WebProductAnchor[],
  productAnchors: readonly ProductAnchor[],
): string | undefined {
  const evidenceIds = new Set(evidenceIdsForFacet(state, facet));
  const commands = state.evidenceAtoms.flatMap((atom) =>
    evidenceIds.has(atom.id) && atom.locator?.command?.trim()
      ? [atom.locator.command.trim()]
      : []
  );
  const searchable = [...commands, facet.summary].join("\n");
  const referencedKeys = catalog.snapshot().threads.flatMap((thread) => {
    const version = catalog.resolve(thread.id, throughCursor);
    if (
      !version
      || version.availability !== "available"
      || !searchable.includes(version.path)
    ) return [];
    return [productKeyForResourcePath(
      state,
      catalog,
      version.path,
      facet.cursor,
      throughCursor,
      webProducts,
      productAnchors,
    )];
  });
  const uniqueReferencedKeys = [...new Set(referencedKeys)].sort();
  if (uniqueReferencedKeys.length === 1) return uniqueReferencedKeys[0];
  if (uniqueReferencedKeys.length > 1) {
    return `validation-set:${stableKeyHash(uniqueReferencedKeys)}`;
  }
  if (facet.kind === "validation_result" && commands.length > 0) {
    return `validation-command:${stableKeyHash(commands.map(normalizeCommandIdentity).sort())}`;
  }
  return undefined;
}

function productKeyForResourcePath(
  state: CuratorRunState,
  catalog: WorkspaceResourceCatalog,
  path: string,
  cursor: number,
  throughCursor: number,
  webProducts: readonly WebProductAnchor[],
  productAnchors: readonly ProductAnchor[],
): string {
  const documentSource = versionedDocumentProductSource(
    state,
    catalog,
    path,
    cursor,
  );
  if (documentSource) {
    return `document-product:${documentSource.logicalResourceId}`;
  }
  const versionCompanion = versionCompanionWebProduct(
    state,
    catalog,
    path,
    cursor,
    throughCursor,
    webProducts,
  );
  if (versionCompanion) {
    const predecessor = mainWebProductPredecessor(
      catalog,
      versionCompanion.entryPath,
      cursor,
      webProducts,
    );
    return `web-bundle:${(predecessor ?? versionCompanion).logicalResourceId}`;
  }
  const archivedWebSource = archivedWebProductSource(
    catalog,
    path,
    cursor,
    webProducts,
  );
  if (archivedWebSource) {
    return `web-bundle:${archivedWebSource.logicalResourceId}`;
  }
  const archivedFirstPass = mainWebProductPredecessor(
    catalog,
    path,
    cursor,
    webProducts,
  );
  if (archivedFirstPass) {
    return `web-bundle:${archivedFirstPass.logicalResourceId}`;
  }
  const webProduct = bestWebProductAnchor(state, webProducts, path, throughCursor);
  if (webProduct) {
    // The entry resource thread, rather than its mutable directory, owns
    // webpage identity. An exact-hash rename can therefore move the entry
    // without spuriously creating a new Outcome.
    return `web-bundle:${webProduct.logicalResourceId}`;
  }
  return bestProductAnchor(productAnchors, path)?.key
    ?? catalog.resolvePath(path, cursor)?.logicalResourceId
    ?? `path:${path}`;
}

function versionedDocumentProductSource(
  state: CuratorRunState,
  catalog: WorkspaceResourceCatalog,
  path: string,
  cursor: number,
): { logicalResourceId: string; cursor: number } | undefined {
  if (!/\.(?:md|markdown|html?)$/iu.test(path)) return undefined;
  const content = latestResourceContent(state, path, cursor);
  const titleTokens = documentTitleTokens(content);
  if (titleTokens.size < 2) return undefined;

  const archived = catalog.snapshot().threads.flatMap((thread) => {
    const version = catalog.resolve(thread.id, cursor);
    if (
      !version
      || version.availability !== "available"
      || !isVersionedDocumentPath(version.path)
    ) return [];
    const candidateTokens = documentTitleTokens(
      latestResourceContent(state, version.path, cursor),
    );
    if (sharedTokenCount(titleTokens, candidateTokens) < 2) return [];
    return [{ logicalResourceId: version.logicalResourceId, cursor: version.cursor }];
  }).sort((left, right) =>
    left.cursor - right.cursor
    || left.logicalResourceId.localeCompare(right.logicalResourceId)
  );
  if (archived.length === 0) return undefined;

  if (isVersionedDocumentPath(path)) return archived[0];
  const leaf = path.split("/").at(-1) ?? path;
  const publishableFinal = /^(?:report|brief|summary)(?:[-_.][^.]+)?\.(?:md|markdown)$/iu.test(leaf)
    || /\.html?$/iu.test(path);
  return publishableFinal ? archived[0] : undefined;
}

function isVersionedDocumentPath(path: string): boolean {
  return /(?:^|\/)(?:archive|history|snapshots?|versions?)(?:\/|$)/iu.test(path)
    && /(?:^|[/_.-])(?:draft|first(?:[-_.]?pass)?|initial|revised|final|v\d+)(?:[-_.]|$)/iu.test(path)
    && /\.(?:md|markdown|html?)$/iu.test(path);
}

function documentTitleTokens(content: string | undefined): Set<string> {
  if (!content) return new Set();
  const title = content.match(/^\s*\+?#\s+([^\r\n]+)/mu)?.[1]
    ?? content.match(/<title[^>]*>([^<]+)<\/title>/iu)?.[1]
    ?? "";
  const ignored = new Set([
    "about", "around", "brief", "decision", "draft", "final", "first",
    "report", "revised", "should", "summary", "version", "where", "with",
  ]);
  return new Set(title
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((token) => token.length >= 3 && !ignored.has(token))
    ?? []);
}

function sharedTokenCount(left: Set<string>, right: Set<string>): number {
  let count = 0;
  for (const token of left) {
    if (right.has(token)) count += 1;
  }
  return count;
}

function versionCompanionWebProduct(
  state: CuratorRunState,
  catalog: WorkspaceResourceCatalog,
  path: string,
  cursor: number,
  throughCursor: number,
  webProducts: readonly WebProductAnchor[],
): WebProductAnchor | undefined {
  if (
    !/(?:^|\/)(?:archive|history|snapshots?|versions?)(?:\/|$)/iu.test(path)
    || !/(?:^|[-_.])(?:draft|first[-_.]?pass|initial|revised|v\d+)(?:[-_.]|$)/iu.test(path)
    || !/\.(?:md|markdown|txt)$/iu.test(path)
  ) return undefined;
  const content = latestResourceContent(state, path, throughCursor);
  if (!content) return undefined;
  return webProducts
    .flatMap((anchor) => {
      const version = catalog.resolve(anchor.logicalResourceId, cursor);
      if (
        !version
        || version.cursor > cursor
        || !isIndexEntry(anchor.entryPath)
        || !content.includes(anchor.entryPath)
      ) return [];
      return [{ anchor, cursor: version.cursor }];
    })
    .sort((left, right) =>
      right.cursor - left.cursor
      || left.anchor.entryPath.localeCompare(right.anchor.entryPath)
    )[0]?.anchor;
}

function archivedWebProductSource(
  catalog: WorkspaceResourceCatalog,
  path: string,
  cursor: number,
  webProducts: readonly WebProductAnchor[],
): WebProductAnchor | undefined {
  if (!/(?:^|\/)(?:archive|history|snapshots?|versions?)(?:\/|$)/iu.test(path)) return undefined;
  const archived = catalog.resolvePath(path, cursor);
  if (!archived?.sha256 || !/\.html?$/iu.test(path)) return undefined;
  return webProducts
    .filter((anchor) =>
      anchor.entryPath !== path
      && isIndexEntry(anchor.entryPath)
      && !/(?:^|\/)(?:archive|history|snapshots?|versions?)(?:\/|$)/iu.test(anchor.entryPath)
      && catalog.resolve(anchor.logicalResourceId, cursor)?.sha256 === archived.sha256
    )
    .sort((left, right) =>
      pathDepth(left.root) - pathDepth(right.root)
      || left.entryPath.localeCompare(right.entryPath)
    )[0];
}

function mainWebProductPredecessor(
  catalog: WorkspaceResourceCatalog,
  path: string,
  cursor: number,
  webProducts: readonly WebProductAnchor[],
): WebProductAnchor | undefined {
  if (!isIndexEntry(path)) return undefined;
  return webProducts
    .flatMap((anchor) => {
      const version = catalog.resolve(anchor.logicalResourceId, cursor);
      if (
        !version
        || version.cursor >= cursor
        || cursor - version.cursor > 32
        || !/(?:^|\/)(?:archive|history|snapshots?|versions?)(?:\/|$)/iu.test(anchor.entryPath)
        || !/(?:^|[-_.])(?:draft|first[-_.]?pass|initial|v0)(?:[-_.]|$)/iu.test(anchor.entryPath)
      ) return [];
      return [{ anchor, cursor: version.cursor }];
    })
    .sort((left, right) =>
      right.cursor - left.cursor
      || left.anchor.entryPath.localeCompare(right.anchor.entryPath)
    )[0]?.anchor;
}

function normalizeCommandIdentity(command: string): string {
  return command.replace(/\s+/gu, " ").trim().slice(0, 2_000);
}

function stableKeyHash(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 24);
}

interface WebProductAnchor {
  root: string;
  entryPath: string;
  logicalResourceId: string;
}

function bestWebProductAnchor(
  state: CuratorRunState,
  anchors: readonly WebProductAnchor[],
  path: string,
  throughCursor: number,
): WebProductAnchor | undefined {
  return anchors
    .filter((anchor) => pathWithin(path, anchor.root)
      && isWebBundleResource(path))
    .sort((left, right) => {
      const leftExact = Number(left.entryPath === path);
      const rightExact = Number(right.entryPath === path);
      const leftReference = Number(webEntryReferences(state, left, path, throughCursor));
      const rightReference = Number(webEntryReferences(state, right, path, throughCursor));
      return rightExact - leftExact
        || pathDepth(right.root) - pathDepth(left.root)
        || rightReference - leftReference
        || Number(isIndexEntry(right.entryPath)) - Number(isIndexEntry(left.entryPath))
        || left.logicalResourceId.localeCompare(right.logicalResourceId);
    })[0];
}

function webEntryReferences(
  state: CuratorRunState,
  anchor: WebProductAnchor,
  path: string,
  throughCursor: number,
): boolean {
  if (path === anchor.entryPath) return true;
  return explicitlyReferencesPath(
    latestResourceContent(state, anchor.entryPath, throughCursor),
    anchor.root,
    path,
  );
}

function isIndexEntry(path: string): boolean {
  return /(?:^|\/)index\.html?$/i.test(path);
}

interface ProductAnchor {
  key: string;
  root: string;
  kind: "package" | "pipeline" | "entrypoint";
  manifestPath: string;
  explicitMembers: Set<string>;
}

const PACKAGE_MANIFEST = /(?:^|\/)(?:package\.json|pyproject\.toml|cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|setup\.cfg|setup\.py)$/i;
const PIPELINE_MANIFEST = /(?:^|\/)(?:dvc\.ya?ml|snakefile|pipeline\.ya?ml|workflow\.ya?ml|makefile)$/i;
const ENTRYPOINT = /(?:^|\/)(?:main|cli|app|pipeline|run_pipeline)\.(?:py|[cm]?[jt]sx?|rs|go)$/i;
const PACKAGE_SOURCE_ROOTS = new Set(["src", "lib", "bin"]);

function discoverProductAnchors(
  state: CuratorRunState,
  catalog: WorkspaceResourceCatalog,
  throughCursor: number,
): ProductAnchor[] {
  const active = catalog.snapshot().threads.flatMap((thread) => {
    const version = catalog.resolve(thread.id, throughCursor);
    return version?.availability === "available" ? [version] : [];
  });
  const paths = active.map((version) => version.path);
  const anchors: ProductAnchor[] = [];
  for (const version of active) {
    if (PACKAGE_MANIFEST.test(version.path)) {
      anchors.push({
        key: `software-product:${version.logicalResourceId}`,
        root: parentPath(version.path),
        kind: "package",
        manifestPath: version.path,
        explicitMembers: new Set([version.path]),
      });
      continue;
    }
    if (PIPELINE_MANIFEST.test(version.path)) {
      const root = parentPath(version.path);
      const content = latestResourceContent(state, version.path, throughCursor);
      anchors.push({
        key: `pipeline-product:${version.logicalResourceId}`,
        root,
        kind: "pipeline",
        manifestPath: version.path,
        explicitMembers: new Set([
          version.path,
          ...paths.filter((path) => path !== version.path
            && pathWithin(path, root)
            && explicitlyReferencesPath(content, root, path)),
        ]),
      });
      continue;
    }
    if (ENTRYPOINT.test(version.path)) {
      const root = parentPath(version.path);
      const content = latestResourceContent(state, version.path, throughCursor);
      anchors.push({
        key: `entry-product:${version.logicalResourceId}`,
        root,
        kind: "entrypoint",
        manifestPath: version.path,
        explicitMembers: new Set([
          version.path,
          ...paths.filter((path) => path !== version.path
            && parentPath(path) === root
            && explicitlyReferencesPath(content, root, path)),
        ]),
      });
    }
  }
  return anchors;
}

function bestProductAnchor(
  anchors: readonly ProductAnchor[],
  path: string,
): ProductAnchor | undefined {
  return anchors
    .filter((anchor) => productAnchorIncludes(anchor, path))
    .sort((left, right) =>
      productAnchorRank(right.kind) - productAnchorRank(left.kind)
      || Number(right.explicitMembers.has(path)) - Number(left.explicitMembers.has(path))
      || pathDepth(right.root) - pathDepth(left.root)
      || left.key.localeCompare(right.key)
    )[0];
}

function productAnchorIncludes(anchor: ProductAnchor, path: string): boolean {
  if (anchor.explicitMembers.has(path)) return true;
  if (anchor.kind !== "package" || !pathWithin(path, anchor.root)) return false;
  const relative = relativePath(anchor.root, path);
  const first = relative.split("/")[0]?.toLowerCase();
  return PACKAGE_SOURCE_ROOTS.has(first)
    || (!relative.includes("/") && ENTRYPOINT.test(relative));
}

function productAnchorRank(kind: ProductAnchor["kind"]): number {
  return kind === "pipeline" ? 3 : kind === "package" ? 2 : 1;
}

function pathDepth(path: string): number {
  return path ? path.split("/").length : 0;
}

function relativePath(root: string, path: string): string {
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

function explicitlyReferencesPath(
  content: string | undefined,
  root: string,
  path: string,
): boolean {
  if (!content) return false;
  const relative = relativePath(root, path);
  if (content.includes(relative)) return true;
  const extensionless = relative.replace(/\.[^.\/]+$/, "");
  if (content.includes(`./${extensionless}`) || content.includes(`./${relative}`)) return true;
  const moduleName = extensionless.replaceAll("/", ".");
  const escaped = moduleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b(?:from|import)\\s+${escaped}(?:\\b|\\s)`).test(content);
}

function latestResourceContent(
  state: CuratorRunState,
  path: string,
  throughCursor: number,
): string | undefined {
  return state.evidenceAtoms
    .filter((atom) => atom.cursor <= throughCursor
      && atom.locator?.path === path
      && !atom.redacted
      && typeof atom.content === "string")
    .sort((left, right) => right.cursor - left.cursor || right.id.localeCompare(left.id))[0]
    ?.content;
}

function explicitProductKey(
  state: CuratorRunState,
  facet: SemanticFacet,
): string | undefined {
  const evidenceIds = new Set(evidenceIdsForFacet(state, facet));
  const candidates = state.evidenceAtoms.flatMap((atom) => {
    if (!evidenceIds.has(atom.id)) return [];
    for (const [field, prefix] of [
      ["semanticProductKey", "declared-product"],
      ["productKey", "declared-product"],
      ["productId", "declared-product"],
      ["buildTarget", "declared-build"],
      ["entrypoint", "declared-entry"],
      ["productRoot", "declared-root"],
    ] as const) {
      const value = atom.metadata?.[field];
      if (typeof value === "string" && value.trim()) {
        return [`${prefix}:${encodeURIComponent(value.trim().slice(0, 160))}`];
      }
    }
    return [];
  });
  const uniqueKeys = [...new Set(candidates)];
  return uniqueKeys.length === 1 ? uniqueKeys[0] : undefined;
}

function parentPath(path: string): string {
  const parts = path.split("/");
  parts.pop();
  return parts.join("/");
}

function pathWithin(path: string, root: string): boolean {
  return !root || path === root || path.startsWith(`${root}/`);
}

function isWebBundleResource(path: string): boolean {
  // Structured data remains an independent product even when a page reads it;
  // semantic linkage can connect the products without collapsing identity.
  return /\.(?:html?|css|m?js|svg|png|jpe?g|webp|gif|woff2?)$/i.test(path);
}

function canonicalApplicationRequest(
  state: CuratorRunState,
  batch: SemanticWorkerBatch,
  proposal: JudgeProposal,
): JudgeRequest {
  const batchArtifactIds = new Set(batch.facets.flatMap((facet) => evidenceIdsForFacet(state, facet)));
  const artifactIds = proposalEvidenceIds(proposal);
  const latestSkeleton = state.skeletonRevisions.at(-1);
  return {
    protocol: "storyline-semantic-judge/v3",
    mode: "semantic_cycle",
    runId: state.runId,
    trigger: "semantic_cycle",
    attempt: 1,
    // Outcome and Rationale workers finish independently. The sibling role may
    // already have committed a later canonical revision, so validate the
    // atomic account projection against the current host prefix rather than a
    // stale role-local batch cursor.
    throughCursor: Math.max(batch.throughCursor, state.lastCursor),
    // …but the revisions themselves belong to the batch's own window, which is
    // what puts a card in the period whose narrative names it.
    discoveryCursor: batch.throughCursor,
    intents: state.intents.map(currentIntentView),
    skeleton: {
      revision: latestSkeleton?.revision ?? 0,
      slots: (latestSkeleton?.slots ?? []).map((slot) => ({
        id: slot.slotId,
        label: slot.label,
        purpose: slot.purpose,
        status: slot.status,
        intentIds: clone(state.slotIntentMap[slot.slotId] ?? []),
        attachedCount: state.skeletonAttachments.filter((item) => item.slotId === slot.slotId).length,
        accountRevision: state.slotAccountRevisions.filter((item) => item.slotId === slot.slotId).at(-1)?.ordinal ?? 0,
        accountItems: clone(state.slotAccountRevisions.filter((item) => item.slotId === slot.slotId).at(-1)?.items ?? []),
      })),
      recentStructuralChanges: state.skeletonRevisions.slice(-5).map((item) => ({
        revision: item.revision,
        cursor: item.discoveredAtCursor,
        reason: item.reason,
        op: item.operation.op,
      })),
    },
    testimony: [],
    artifact: state.evidenceAtoms.filter((atom) =>
      batchArtifactIds.has(atom.id) && artifactIds.has(atom.id)
    ),
    identityCandidates: [],
    openItems: { unattributed: [], unsupported: [] },
  };
}

function semanticallyPlacedEvidenceIds(proposal: JudgeProposal): Set<string> {
  const ids = new Set<string>();
  for (const operation of proposal.operations) {
    const links = operation.kind === "create_outcome"
      ? operation.outcome.revision.evidenceLinks
      : operation.kind === "append_outcome_revision"
        || operation.kind === "append_rationale_revision"
        ? operation.revision.evidenceLinks
        : operation.kind === "create_rationale"
          ? operation.rationale.revision.evidenceLinks
          : [];
    links.forEach((link) => ids.add(link.atomId));
  }
  return ids;
}

function proposalEvidenceIds(proposal: JudgeProposal): Set<string> {
  const ids = semanticallyPlacedEvidenceIds(proposal);
  for (const operation of proposal.operations) {
    if (operation.kind === "record_unresolved_evidence") {
      operation.evidenceAtomIds.forEach((id) => ids.add(id));
    } else if (operation.kind === "unattributed" || operation.kind === "reconcile") {
      operation.evidenceIds.forEach((id) => ids.add(id));
    }
  }
  return ids;
}

function validateAndApply(
  state: CuratorRunState,
  request: JudgeRequest,
  proposal: JudgeProposal,
): void {
  const validation = validateJudgeProposal(state, request, proposal);
  if (!validation.valid) {
    throw new Error(`Worker delta failed canonical validation: ${validation.errors.join(" ")}`);
  }
  applyJudgeProposal(state, request, proposal);
}

function currentAccountItems(state: CuratorRunState): Map<string, ProposedAccountItem[]> {
  const result = new Map<string, ProposedAccountItem[]>();
  for (const revision of state.slotAccountRevisions) {
    result.set(revision.slotId, revision.items.map((item) => ({
      itemId: item.itemId,
      text: item.text,
      revision: {
        entityKind: item.revision.entityKind,
        entityRef: item.revision.entityId,
        revisionRef: item.revision.revisionId,
      },
      ...(item.changeReason ? { changeReason: item.changeReason } : {}),
    })));
  }
  return result;
}

function applyOutcomeRemovalDecisions(
  state: CuratorRunState,
  proposal: JudgeProposal,
  accountBySlot: Map<string, ProposedAccountItem[]>,
  changesBySlot: Map<string, ProposedSlotEntityChange[]>,
  delta: OutcomeDelta,
): Set<string> {
  const changed = new Set<string>();
  for (const decision of (delta.identityDecisions ?? []).filter((item) => item.action === "remove")) {
    const attachment = state.skeletonAttachments.find((item) =>
      item.role === "outcome" && item.entityId === decision.identityRef
    );
    if (!attachment) continue;
    proposal.operations.push({
      kind: "detach",
      revisionId: attachment.revisionId,
      slotId: attachment.slotId,
      reason: boundedStatement(decision.reason),
    });
    accountBySlot.set(
      attachment.slotId,
      (accountBySlot.get(attachment.slotId) ?? []).filter((item) =>
        item.itemId !== `outcome:${decision.identityRef}`
      ),
    );
    changed.add(attachment.slotId);
    pushSlotChange(changesBySlot, attachment.slotId, {
      itemId: `outcome:${decision.identityRef}`,
      change: "removed",
      reason: boundedStatement(decision.reason),
      revision: {
        entityKind: "outcome",
        entityRef: decision.identityRef,
        revisionRef: attachment.revisionId,
      },
    });
  }
  return changed;
}

function applyRationaleRemovalDecisions(
  state: CuratorRunState,
  proposal: JudgeProposal,
  accountBySlot: Map<string, ProposedAccountItem[]>,
  changesBySlot: Map<string, ProposedSlotEntityChange[]>,
  delta: RationaleDelta,
): Set<string> {
  const changed = new Set<string>();
  for (const decision of (delta.identityDecisions ?? []).filter((item) => item.action === "remove")) {
    const attachment = state.skeletonAttachments.find((item) =>
      item.role === "rationale" && item.entityId === decision.identityRef
    );
    if (!attachment) continue;
    proposal.operations.push({
      kind: "detach",
      revisionId: attachment.revisionId,
      slotId: attachment.slotId,
      reason: boundedStatement(decision.reason),
    });
    accountBySlot.set(
      attachment.slotId,
      (accountBySlot.get(attachment.slotId) ?? []).filter((item) =>
        item.itemId !== `rationale:${decision.identityRef}`
      ),
    );
    changed.add(attachment.slotId);
    pushSlotChange(changesBySlot, attachment.slotId, {
      itemId: `rationale:${decision.identityRef}`,
      change: "removed",
      reason: boundedStatement(decision.reason),
      revision: {
        entityKind: "rationale",
        entityRef: decision.identityRef,
        revisionRef: attachment.revisionId,
      },
    });
  }
  return changed;
}

type ProposedAccountItem = {
  itemId: string;
  text: string;
  revision: ProposedOutcomeRef;
  changeReason?: string;
};

function upsertAccountItem(items: ProposedAccountItem[], addition: ProposedAccountItem): void {
  const prior = items.findIndex((item) => item.itemId === addition.itemId);
  if (prior >= 0) items.splice(prior, 1, addition);
  else items.push(addition);
}

function appendAccountOperations(
  proposal: JudgeProposal,
  accountBySlot: Map<string, ProposedAccountItem[]>,
  changesBySlot: Map<string, ProposedSlotEntityChange[]>,
  changedSlotIds: string[],
): void {
  for (const slotId of [...new Set(changedSlotIds)]) {
    proposal.operations.push({
      kind: "revise_slot_account",
      slotId,
      reason: "Canonical semantic revisions updated this delivery account.",
      items: clone(accountBySlot.get(slotId) ?? []),
      changes: clone(changesBySlot.get(slotId) ?? []),
    });
  }
}

function pushSlotChange(
  changesBySlot: Map<string, ProposedSlotEntityChange[]>,
  slotId: string,
  change: ProposedSlotEntityChange,
): void {
  const changes = changesBySlot.get(slotId) ?? [];
  changes.push(change);
  changesBySlot.set(slotId, changes);
}

/**
 * Atoms already carried as open unresolved evidence. Recording one twice is
 * rejected by the canonical validator, which fails the whole proposal — and
 * one atom commonly reaches several signals or facets in the same batch, so
 * the set has to grow as this proposal records them too.
 */
function openUnresolvedAtomIds(state: CuratorRunState): Set<string> {
  return new Set(
    state.unresolvedEvidence
      .filter((item) => item.status === "open")
      .flatMap((item) => item.evidenceAtomIds),
  );
}

function appendUnresolvedOutcomeFacets(
  proposal: JudgeProposal,
  delta: OutcomeDelta,
  batch: SemanticWorkerBatch,
  state: CuratorRunState,
  placedEvidenceIds: ReadonlySet<string>,
): void {
  const alreadyUnresolved = openUnresolvedAtomIds(state);
  for (const item of delta.dispositions.filter((candidate) => candidate.class === "unresolved")) {
    const facet = batch.facets.find((candidate) => candidate.id === item.facetId);
    const evidenceAtomIds = facet
      ? evidenceIdsForFacet(state, facet)
        .filter((id) => !placedEvidenceIds.has(id) && !alreadyUnresolved.has(id))
      : [];
    if (evidenceAtomIds.length === 0) continue;
    for (const id of evidenceAtomIds) alreadyUnresolved.add(id);
    proposal.operations.push({
      kind: "record_unresolved_evidence",
      summary: boundedStatement(facet?.summary ?? "Unresolved Outcome evidence."),
      reason: boundedStatement(item.reason),
      evidenceAtomIds,
    });
  }
}

function appendUnresolvedRationaleSignals(
  proposal: JudgeProposal,
  delta: RationaleDelta,
  signalById: ReadonlyMap<string, RationaleWorkerRequest["signals"][number]>,
  placedEvidenceIds: ReadonlySet<string>,
  state: CuratorRunState,
): void {
  const alreadyUnresolved = openUnresolvedAtomIds(state);
  for (const item of delta.dispositions.filter((candidate) => candidate.disposition === "unresolved")) {
    const signal = signalById.get(item.signalId);
    const evidenceAtomIds = signal
      ? signal.evidenceIds.filter((id) => !placedEvidenceIds.has(id) && !alreadyUnresolved.has(id))
      : [];
    if (evidenceAtomIds.length === 0) continue;
    for (const id of evidenceAtomIds) alreadyUnresolved.add(id);
    proposal.operations.push({
      kind: "record_unresolved_evidence",
      summary: "Unresolved Rationale signal.",
      reason: boundedStatement(item.note),
      evidenceAtomIds,
    });
  }
}

function annotateRationaleRevisions(
  state: CuratorRunState,
  delta: RationaleDelta,
  canonicalRefs: Map<string, string>,
  priorRevisionCount: Map<string, number>,
): void {
  for (const proposed of delta.rationales) {
    const canonicalId = canonicalRefs.get(proposed.identityRef || proposed.localId);
    const rationale = state.rationales.find((item) => item.id === canonicalId);
    if (!rationale) continue;
    const revision = rationale.revisions.at(-1);
    if (!revision || (priorRevisionCount.get(rationale.id) ?? 0) >= rationale.revisions.length) continue;
    revision.attribution = proposed.attribution;
    revision.changeReason = boundedStatement(proposed.changeReason);
  }
}

function annotateOutcomeRevisions(
  state: CuratorRunState,
  delta: OutcomeDelta,
  canonicalRefs: Map<string, string>,
  outcomesBefore: ReadonlySet<string>,
): void {
  for (const proposed of delta.outcomes) {
    const canonicalId = canonicalRefs.get(proposed.identityRef || proposed.localId);
    const outcome = state.outcomes.find((item) => item.id === canonicalId);
    const revision = outcome?.revisions.at(-1);
    if (!outcome || !revision) continue;
    if (proposed.identityRef || !outcomesBefore.has(outcome.id)) {
      revision.changeReason = boundedStatement(proposed.changeReason);
    }
  }
}

function currentSlotForEntity(
  state: CuratorRunState,
  entityKind: "outcome" | "rationale",
  entityId: string,
): string | undefined {
  return state.skeletonAttachments.find((attachment) =>
    attachment.role === entityKind && attachment.entityId === entityId
  )?.slotId;
}

function workerSkeleton(state: CuratorRunState): OutcomeWorkerRequest["skeleton"] {
  const current = state.skeletonRevisions.at(-1);
  return {
    revision: current?.revision ?? 0,
    slots: (current?.slots ?? []).map((slot) => ({
      slotId: slot.slotId,
      label: slot.label,
      purpose: slot.purpose,
      status: slot.status,
    })),
  };
}

function catalogFor(state: CuratorRunState): WorkspaceResourceCatalog {
  return new WorkspaceResourceCatalog(state.resourceCatalog);
}

function semanticIdentityRegistry(state: CuratorRunState): NonNullable<
  CuratorRunState["semanticIdentityRegistry"]
> {
  state.semanticIdentityRegistry ??= {
    outcomeByProductKey: {},
    rationaleByClaimKey: {},
  };
  return state.semanticIdentityRegistry;
}

function evidenceIdsForFacet(state: CuratorRunState, facet: SemanticFacet): string[] {
  const direct = state.evidenceAtoms.some((atom) => atom.id === facet.id) ? [facet.id] : [];
  return direct.length > 0
    ? direct
    : state.evidenceAtoms.filter((atom) => atom.observationId === facet.observationId).map((atom) => atom.id);
}

function hostEvidenceLink(state: CuratorRunState, atomId: string): EvidenceLink {
  const atom = state.evidenceAtoms.find((candidate) => candidate.id === atomId);
  if (!atom) throw new Error(`Unknown host evidence ${atomId}.`);
  const observation = state.observations.find((candidate) => candidate.id === atom.observationId);
  const verified = (atom.kind === "test_result" || atom.kind === "build_result")
    && observation?.status === "completed";
  return {
    atomId,
    relation: verified ? "verifies" : "supports",
    reason: atom.summary,
  };
}

/**
 * An Outcome whose whole evidence base is the Agent's own words was not seen
 * to exist — it was stated. The user can only take the Agent's word for it, so
 * the record says so rather than presenting it like an inspected product.
 */
function isAgentReportedEvidence(state: CuratorRunState, ids: readonly string[]): boolean {
  if (ids.length === 0) return false;
  return ids.every((id) =>
    state.evidenceAtoms.find((candidate) => candidate.id === id)?.authority === "agent_expression"
  );
}

/**
 * Formation is derived from evidence, never self-reported by a worker. It may
 * only advance: an answer first stated in a message and later written to a
 * file becomes materialized, and `rules.ts` rejects the reverse.
 */
function outcomeFormation(
  state: CuratorRunState,
  identityRef: string,
  evidenceIds: readonly string[],
): FormationState {
  if (!isAgentReportedEvidence(state, evidenceIds)) return "materialized";
  const prior = identityRef
    ? state.outcomes.find((outcome) => outcome.id === identityRef)?.revisions.at(-1)?.formation
    : undefined;
  return prior && prior !== "claimed" ? prior : "claimed";
}

function assuranceForEvidence(state: CuratorRunState, ids: string[]): AssuranceState {
  if (
    ids.some((id) => {
      const atom = state.evidenceAtoms.find((candidate) => candidate.id === id);
      const observation = atom
        ? state.observations.find((candidate) => candidate.id === atom.observationId)
        : undefined;
      return (atom?.kind === "test_result" || atom?.kind === "build_result")
        && observation?.status === "completed";
    })
  ) return "verified";
  return isAgentReportedEvidence(state, ids) ? "agent_reported" : "observed";
}

function rationaleAssurance(attribution: string): AssuranceState {
  return attribution === "agent_declared" ? "agent_reported" : "observed";
}

function rationaleAuthority(authority: string): "agent_expression" | "workspace_observation" | "execution_result" | "runtime_diagnostic" {
  if (authority === "agent_expression" || authority === "execution_result" || authority === "runtime_diagnostic") {
    return authority;
  }
  return "workspace_observation";
}

function rationaleFacetDrafts(
  facet: SemanticFacet,
  excerpt?: string,
  logicalResourceId?: string,
): Array<{ key: string; claimKey: string; role: "claim" | "support"; summary: string; excerpt?: string }> {
  const summaryParts = splitRationaleStatements(facet.summary)
    .filter((summary) => !isWorkflowRationaleStatement(summary));
  const structured = structuredRationaleDrafts(facet, excerpt, logicalResourceId);
  const statements = structured.length > 0
    ? [
        ...(summaryParts[0] ? [{
          key: `${facet.kind}:summary`,
          summary: summaryParts[0],
          claimKey: rationaleClaimKey(facet, summaryParts[0], logicalResourceId),
          role: rationaleSignalRole(facet, summaryParts[0]),
        }] : []),
        ...structured,
      ]
    : (summaryParts.length > 0 ? summaryParts : [boundedLine(facet.summary, 240)])
      .slice(0, 4)
      .map((summary, index) => ({
        key: `${facet.kind}:${index + 1}`,
        summary,
        claimKey: rationaleClaimKey(facet, summary, logicalResourceId),
        role: rationaleSignalRole(facet, summary),
      }));
  const seen = new Set<string>();
  return statements.flatMap((statement, index) => {
    if (!statement.summary.trim() || seen.has(statement.claimKey)) return [];
    seen.add(statement.claimKey);
    return [{
      key: boundedLine(statement.key, 160),
      claimKey: boundedLine(statement.claimKey, 160),
      role: statement.role,
      summary: boundedLine(statement.summary, 240),
      ...(index === 0 && excerpt ? { excerpt } : {}),
    }];
  }).slice(0, 8);
}

/**
 * Bookkeeping a document carries about itself: the diff's own hunk headers, its
 * headings, and the fields a source note records so it can be traced back.
 * None of it can ever be a judgement, and in a research run it is most of the
 * text — 1081 of 4075 recorded line signals, none backing any Rationale.
 */
const DOCUMENT_METADATA_LINE =
  /^\s*(?:@@|#{1,6}\s|(?:source\s+date|url|link|accessed|retrieved|last\s+updated)\s*[:=])/iu;

function structuredRationaleDrafts(
  facet: SemanticFacet,
  excerpt?: string,
  logicalResourceId?: string,
): Array<{ key: string; claimKey: string; role: "claim" | "support"; summary: string }> {
  if (
    !excerpt
    || !["structured_result", "validation_result", "execution_result"].includes(facet.kind)
  ) return [];
  const trimmed = excerpt.trim();
  if (!trimmed) return [];
  let candidates: Array<{ pointer: string; summary: string }> = [];
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      collectStructuredJson(JSON.parse(trimmed), "$", candidates, 12);
    } catch {
      // A bounded excerpt can end mid-JSON. Fall through to line extraction.
    }
  }
  if (candidates.length === 0) {
    for (const [index, line] of trimmed.split(/\r?\n/u).entries()) {
      const normalized = line.replace(/^\s*[+-]?\s*(?:[-*+] |\d+[.)]\s*)/u, "").trim();
      if (normalized.length < 12 || looksLikeSourceCode(normalized)) continue;
      if (DOCUMENT_METADATA_LINE.test(normalized)) continue;
      candidates.push({ pointer: `line-${index + 1}`, summary: normalized });
    }
    // Twelve lines per file, times twelve files in a batch, buried whatever the
    // document actually decided. Offer the lines that read like a judgement
    // first and keep four: across every recorded run that drops 43% of these
    // signals and still reaches 72 of the 75 Rationales they ever produced.
    candidates = candidates
      .map((candidate, order) => ({ ...candidate, order }))
      .sort((left, right) =>
        Number(rationaleSignalRole(facet, right.summary) === "claim")
          - Number(rationaleSignalRole(facet, left.summary) === "claim")
        || right.summary.length - left.summary.length
        || left.order - right.order
      )
      .slice(0, 4)
      .sort((left, right) => left.order - right.order);
  }
  return candidates.map(({ pointer, summary }) => ({
    key: `structured:${pointer}`,
    claimKey: rationaleClaimKey(
      facet,
      summary,
      logicalResourceId,
      `structured:${pointer}`,
    ),
    role: rationaleSignalRole(facet, summary),
    summary,
  }));
}

function rationaleSignalRole(
  facet: SemanticFacet,
  summary: string,
): "claim" | "support" {
  if (facet.authority === "agent_expression") {
    return isAgentTaskEffectStatement(summary) ? "support" : "claim";
  }
  // A structured artifact's bounded facet summary can already express the
  // adapter-observed judgment (for example, that a comparison validated or
  // contradicted an approach), and so can a line inside it — which is why this
  // now runs on whatever text the signal actually carries rather than only on
  // the facet summary. For a file change that summary is the diff header
  // ("add sources/x.md (observer receipt"), which can never be rationale-bearing,
  // so every line of every document arrived as support and the worker was asked
  // to find a judgement in a request that contained none.
  if (/\b(?:chose|decided|decision|because|therefore|so that|means|suggests|indicates|found|shows?|showed|reveals?|revealed|supports?|supported|validates?|validated|contradicts?|contradicted|outperforms?|outperformed|limits?|constraint|assum(?:e|ed|ption)|unresolved|unestablished|cannot|uncertain|risk|recommend)\b/iu.test(summary)) {
    return "claim";
  }
  return "support";
}

function isWorkflowRationaleStatement(summary: string): boolean {
  return /^(?:the\s+)?next\s+(?:artifact|step|phase|pass|check)\b/iu.test(summary)
    || /\b(?:I|we)(?:’ll|'ll| will)\s+(?:now\s+)?(?:assemble|collect|gather|calculate|build|create|write|check|search)\b/iu.test(summary);
}

function isAgentTaskEffectStatement(summary: string): boolean {
  return /^(?:I(?:’m|'m| am)|we(?:’re|'re| are))\s+(?:preserving|keeping|using|showing|presenting)\b/iu.test(summary)
    || /^(?:use|preserve|keep|show|present)\b/iu.test(summary)
    || /^(?:the\s+)?(?:current|final|revised)\b[^.]{0,100}\bwill\s+(?:use|show|present|keep)\b/iu.test(summary);
}

function collectStructuredJson(
  value: unknown,
  pointer: string,
  output: Array<{ pointer: string; summary: string }>,
  limit: number,
): void {
  if (output.length >= limit || value === null || value === undefined) return;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const rendered = String(value).replace(/\s+/g, " ").trim();
    if (rendered.length >= 4) output.push({ pointer, summary: `${jsonPointerLabel(pointer)}: ${rendered}` });
    return;
  }
  if (Array.isArray(value)) {
    value.slice(0, limit - output.length).forEach((item, index) =>
      collectStructuredJson(item, `${pointer}/${index}`, output, limit)
    );
    return;
  }
  if (typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (output.length >= limit) break;
    const childPointer = `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
    if (child && typeof child === "object" && !Array.isArray(child)) {
      const compact = Object.entries(child as Record<string, unknown>)
        .filter(([, item]) => item === null || ["string", "number", "boolean"].includes(typeof item))
        .slice(0, 6)
        .map(([name, item]) => `${name}=${String(item)}`)
        .join(", ");
      if (compact) output.push({ pointer: childPointer, summary: `${key}: ${compact}` });
      else collectStructuredJson(child, childPointer, output, limit);
    } else {
      collectStructuredJson(child, childPointer, output, limit);
    }
  }
}

function jsonPointerLabel(pointer: string): string {
  const segments = pointer.split("/").slice(1).map((segment) =>
    segment.replaceAll("~1", "/").replaceAll("~0", "~")
  );
  return segments.filter((segment) => !/^\d+$/u.test(segment)).at(-1) ?? "result";
}

function looksLikeSourceCode(value: string): boolean {
  return /^(?:import |from |def |class |const |let |var |function |return |if \(|for \(|\{|\}|<\/?[A-Za-z])/u.test(value)
    || /[{};]\s*$/u.test(value);
}

function splitRationaleStatements(value: string): string[] {
  return value
    .replace(/^[+\-]\s*/gm, "")
    .split(/(?<=[.!?])\s+|\s*[;•]\s*|\s+[-–—]\s+/u)
    .map((item) => item.replace(/\s+/g, " ").trim())
    .filter((item) => item.length >= 12);
}

function rationaleClaimKey(
  facet: SemanticFacet,
  statement: string,
  logicalResourceId?: string,
  stableFacet?: string,
): string {
  const normalizedClaim = statement
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\b\d+(?:\.\d+)?\b/g, "#")
    .replace(/[^\p{L}\p{N}#]+/gu, " ")
    .trim();
  const readableClaim = (stableFacet ?? normalizedClaim)
    .replace(/[^\p{L}\p{N}#$/.-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .split(/[-/]+/u)
    .slice(0, 8)
    .join("-");
  const source = logicalResourceId
    ? `resource:${logicalResourceId}`
    : facet.resourcePath
      ? `untracked:${facet.id}`
      : `kind:${facet.kind}`;
  const semanticIdentity = `${source}\u0000${stableFacet ?? (normalizedClaim || "claim")}`;
  const digest = createHash("sha256").update(semanticIdentity).digest("hex").slice(0, 12);
  const prefix = `${facet.kind}:${source}:${readableClaim || "claim"}`;
  const prefixLimit = 160 - digest.length - 1;
  return `${[...prefix].slice(0, prefixLimit).join("")}:${digest}`;
}

function facetBody(facet: SemanticFacet): string | undefined {
  const payload = facet.payload as { content?: unknown } | undefined;
  return typeof payload?.content === "string" && payload.content.trim()
    ? payload.content.trim()
    : undefined;
}

function allocateFacetExcerpts(
  facets: readonly SemanticFacet[],
  totalBytes: number,
  perFacetBytes: number,
): Map<string, { text: string; truncated: boolean }> {
  const withBodies = facets.flatMap((facet) =>
    facet.includeBody !== false && facetBody(facet) ? [facet] : []
  );
  if (withBodies.length === 0) return new Map();
  const fairShare = Math.max(512, Math.min(perFacetBytes, Math.floor(totalBytes / withBodies.length)));
  const result = new Map<string, { text: string; truncated: boolean }>();
  let remaining = totalBytes;
  for (const facet of withBodies) {
    if (remaining <= 0) break;
    const body = facetBody(facet)!;
    const limit = Math.min(fairShare, remaining);
    const text = utf8Prefix(body, limit);
    const bytes = Buffer.byteLength(text, "utf8");
    result.set(facet.id, {
      text,
      truncated: bytes < Buffer.byteLength(body, "utf8"),
    });
    remaining -= bytes;
  }
  return result;
}

function utf8Prefix(value: string, maximumBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maximumBytes) return value;
  let used = 0;
  let result = "";
  for (const character of value) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (used + bytes > maximumBytes) break;
    used += bytes;
    result += character;
  }
  return result;
}

function canonicalOutcomeKind(kind: WorkerOutcomeKind): OutcomeKind {
  return kind;
}

function workerOutcomeKind(kind: OutcomeKind): WorkerOutcomeKind {
  if ([
    "dataset", "pipeline", "model", "evaluation", "validation", "software",
    "webpage", "report", "deck", "research_synthesis", "media", "other",
  ].includes(kind)) return kind as WorkerOutcomeKind;
  if (kind === "code" || kind === "package" || kind === "ui_surface") return "software";
  if (kind === "plot" || kind === "image") return "media";
  if (kind === "table" || kind === "file") return "dataset";
  return "other";
}

function resourceIdFromAtom(atom: EvidenceAtom): string {
  for (const candidate of [
    atom.metadata?.rendererSnapshotResourceId,
    atom.metadata?.rendererResourceId,
    atom.metadata?.resourceId,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return atom.id;
}

function canonicalOutcomeRefs(
  state: CuratorRunState,
  delta: OutcomeDelta,
  before: ReadonlySet<string>,
): Map<string, string> {
  const created = state.outcomes.filter((item) => !before.has(item.id));
  let createdIndex = 0;
  return new Map(delta.outcomes.map((item) => {
    if (item.identityRef) return [item.identityRef, item.identityRef];
    const canonical = created[createdIndex++];
    if (!canonical) throw new Error(`No canonical Outcome was created for ${item.localId}.`);
    return [item.localId, canonical.id];
  }));
}

function canonicalRationaleRefs(
  state: CuratorRunState,
  delta: RationaleDelta,
  before: ReadonlySet<string>,
): Map<string, string> {
  const created = state.rationales.filter((item) => !before.has(item.id));
  let createdIndex = 0;
  return new Map(delta.rationales.map((item) => {
    if (item.identityRef) return [item.identityRef, item.identityRef];
    const canonical = created[createdIndex++];
    if (!canonical) throw new Error(`No canonical Rationale was created for ${item.localId}.`);
    return [item.localId, canonical.id];
  }));
}

function normalizeSlotAccountItemIds(state: CuratorRunState): void {
  for (const account of state.slotAccountRevisions) {
    account.items = account.items
      .map((item) => ({
        ...item,
        itemId: `${item.revision.entityKind}:${item.revision.entityId}`,
      }))
      .filter((item, index, all) =>
        all.findLastIndex((candidate) => candidate.itemId === item.itemId) === index
      );
  }
}

/**
 * Concrete model adapters already enforce the v2 schemas.  The application
 * seam also accepts small in-process adapters used by embedders and old replay
 * fixtures, so normalize their former prose fields without weakening the
 * model-facing contract.  In particular, silence never becomes a removal.
 */
function normalizeOutcomeDeltaForApplication(delta: OutcomeDelta): OutcomeDelta {
  const legacy = delta as OutcomeDelta & { identityDecisions?: OutcomeDelta["identityDecisions"] };
  return {
    ...delta,
    relations: delta.relations ?? [],
    identityDecisions: legacy.identityDecisions ?? [],
    outcomes: delta.outcomes.map((outcome) => ({
      ...outcome,
      changeReason: outcome.changeReason?.trim()
        || (outcome.identityRef
          ? "New evidence materially revises this Outcome."
          : "New evidence establishes this Outcome."),
      slotContributions: outcome.slotContributions.slice(0, 1),
    })),
  };
}

function normalizeRationaleDeltaForApplication(
  delta: RationaleDelta,
  signalById: ReadonlyMap<string, RationaleWorkerRequest["signals"][number]>,
): RationaleDelta {
  type LegacyRationale = RationaleDelta["rationales"][number] & {
    summary?: string;
    taskEffect?: string;
  };
  const legacy = delta as RationaleDelta & { identityDecisions?: RationaleDelta["identityDecisions"] };
  return {
    ...delta,
    relations: delta.relations ?? [],
    identityDecisions: legacy.identityDecisions ?? [],
    rationales: delta.rationales.map((rationale) => {
      const prior = rationale as LegacyRationale;
      const statement = rationale.statement?.trim()
        || [prior.summary, prior.taskEffect].filter(Boolean).join(" ")
        || "Observed reasoning materially shapes the task.";
      return {
        ...rationale,
        primarySignalId: rationale.primarySignalId
          || rationale.signalIds.find((id) => signalById.get(id)?.role === "claim")
          || rationale.signalIds[0]
          || "legacy-unresolved-primary",
        statement,
        changeReason: rationale.changeReason?.trim()
          || (rationale.identityRef
            ? "New evidence materially revises this Rationale."
            : "New evidence establishes this Rationale."),
        slots: rationale.slots.slice(0, 1),
      };
    }),
  };
}

function boundedTitle(value: string): string {
  return boundedWords(boundedLine(value, 56), 8);
}

function boundedStatement(value: string): string {
  // The worker schema already bounds a Rationale statement. Re-applying the
  // retired 120-character legacy limit here silently cut complete sentences
  // after they had passed validation and made the renderer look truncated.
  return value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim()
    || "Observed semantic progress.";
}

function boundedLine(value: string, characters: number): string {
  const clean = value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  return [...clean].slice(0, characters).join("").trim() || "Observed semantic progress.";
}

function boundedWords(value: string, count: number): string {
  const words = value.split(/\s+/u);
  return words.length > count ? words.slice(0, count).join(" ") : value;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}
