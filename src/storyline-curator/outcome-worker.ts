import type {
  OutcomePresentationPlan,
  OutcomePresentationRole,
} from "./outcome-presentation";
import {
  OUTCOME_PRESENTATION_ROLES,
} from "./outcome-presentation";
import type {
  SemanticWorkerContext,
  SemanticWorkerInvocationMetadata,
} from "./semantic-worker-coordinator";
import type { ProposedOutcomeRepresentation } from "./types";
import { OUTCOME_EXTRACTION_PROMPT } from "../prompts/outcome-extraction";

export const OUTCOME_WORKER_PROTOCOL = "storyline-outcome-worker/v2" as const;
export const OUTCOME_DELTA_PROTOCOL = "storyline-outcome-delta/v2" as const;
export const OUTCOME_WORKER_IMPLEMENTATION_VERSION = "2.0-single-home" as const;
export const OUTCOME_REQUEST_MAX_BYTES = 48 * 1024;

export type OutcomeFacetClass =
  | "material_product"
  | "consequential_result"
  | "context"
  | "routine";

export interface OutcomeFacet {
  id: string;
  cursor: number;
  summary: string;
  class: OutcomeFacetClass;
  /** Deterministic identity for one independently inspectable work product. */
  productKey?: string;
  evidenceIds: string[];
  logicalResourceIds: string[];
  /** Bounded captured body/diff, sent once for this role/content receipt. */
  excerpt?: string;
  excerptTruncated?: boolean;
}

export interface OutcomeWorkerRequest {
  protocol: typeof OUTCOME_WORKER_PROTOCOL;
  run: { id: string; trigger: string; attempt: 1 | 2; throughCursor: number };
  intents: Array<{ id: string; summary: string }>;
  skeleton: {
    revision: number;
    slots: Array<{ slotId: string; label: string; purpose: string; status: string }>;
  };
  facets: OutcomeFacet[];
  resources: Array<{
    logicalResourceId: string;
    path: string;
    sha256?: string;
    mediaType?: string;
    availability: "available" | "unavailable";
  }>;
  /**
   * The Outcomes this batch is most likely to be about, in full. Each one must
   * receive exactly one identityDecision, so this list stays small.
   */
  identityCandidates: Array<{
    id: string;
    name: string;
    kind: OutcomeKind;
    latestResult: string;
    aliases?: string[];
    currentSlotId?: string;
    /** Exact host-owned keys already bound to this canonical Outcome. */
    productKeys?: string[];
  }>;
  /**
   * Every other Outcome alive in the run, named and no more.
   *
   * A Result made of many files is only stable if a later file can still find
   * the Result it belongs to. With candidates alone the worker saw the eight
   * most recent Outcomes and `identityRef` had to name one of them, so in a
   * long research run the fifth note about a venue could not reach the card
   * holding the first four however plainly it belonged there — it had to start
   * another one. An index entry may be named as an identityRef and needs no
   * decision; entries the response never touches cost nothing to leave alone.
   */
  outcomeIndex?: Array<{
    id: string;
    name: string;
    kind: OutcomeKind;
    /** Workspace paths this Outcome is currently made of. */
    paths?: string[];
  }>;
  /** Bounded one-hop semantic neighborhood; never full canonical state. */
  semanticContext: SemanticContextDigest[];
  priorValidationErrors?: string[];
}

export interface SemanticContextDigest {
  entityKind: "outcome" | "rationale";
  entityId: string;
  revisionId: string;
  title: string;
  summary: string;
  slotId?: string;
}

export type OutcomeKind =
  | "dataset"
  | "pipeline"
  | "model"
  | "evaluation"
  | "validation"
  | "software"
  | "webpage"
  | "report"
  | "deck"
  | "research_synthesis"
  | "media"
  | "other";

export interface ProposedOutcome {
  localId: string;
  /** Existing canonical ID, or an empty string for a new Outcome. */
  identityRef: string;
  name: string;
  result: string;
  kind: OutcomeKind;
  condition: "unknown" | "healthy" | "disturbed" | "blocked" | "partial";
  changeReason: string;
  facetIds: string[];
  evidenceIds: string[];
  intentIds: string[];
  slotContributions: Array<{ slotId: string; text: string }>;
  presentation: OutcomePresentationPlan;
  /**
   * Semantic representations the physical extractor cannot derive from bytes —
   * currently a pipeline flow authored from meaning, with every step citing
   * evidence. Empty for outcomes whose form is fully physical (table/webpage/…).
   */
  representations: ProposedOutcomeRepresentation[];
}

export interface OutcomeIdentityDecision {
  identityRef: string;
  action: "revise" | "remove" | "unchanged";
  reason: string;
  evidenceIds: string[];
}

export type OutcomeFacetDispositionClass = "outcome" | "context" | "routine" | "unresolved";

export interface OutcomeFacetDisposition {
  facetId: string;
  class: OutcomeFacetDispositionClass;
  /** Proposed localId or canonical identityRef when class is outcome. */
  outcomeRef?: string;
  reason: string;
}

export interface OutcomeDelta {
  protocol: typeof OUTCOME_DELTA_PROTOCOL;
  summary: string;
  outcomes: ProposedOutcome[];
  identityDecisions: OutcomeIdentityDecision[];
  dispositions: OutcomeFacetDisposition[];
  relations: OutcomeRelationProposal[];
  /** Host-only diagnostics for malformed provisional hints; entity work remains valid. */
  relationDiagnostics?: string[];
  /** Host transport metadata; never accepted from model output. */
  invocation?: SemanticWorkerInvocationMetadata;
}

export interface OutcomeRelationProposal {
  fromOutcomeRef: string;
  toOutcomeRef: string;
  role: "enables" | "produces" | "composes" | "validates";
  summary: string;
  evidenceIds: string[];
}

export interface OutcomeWorker {
  readonly name: string;
  readonly version: string;
  propose(
    request: OutcomeWorkerRequest,
    context?: SemanticWorkerContext,
  ): Promise<OutcomeDelta>;
}

export type OutcomeJsonPrimitive = string | number | boolean | null;
export type OutcomeJsonValue =
  | OutcomeJsonPrimitive
  | OutcomeJsonValue[]
  | { [key: string]: OutcomeJsonValue };

export interface FrozenOutcomeChildRequest {
  readonly protocol: typeof OUTCOME_WORKER_PROTOCOL;
  readonly forkTurns: "none";
  readonly request: Readonly<OutcomeWorkerRequest>;
  readonly instructions: string;
  readonly responseSchema: Record<string, unknown>;
}

export interface OutcomeChildResult {
  output: string | OutcomeJsonValue;
  trace: readonly OutcomeJsonValue[];
  metadata: {
    forkTurns: "none";
    childId?: string;
    model?: string;
    invocation?: SemanticWorkerInvocationMetadata;
  };
}

export type RunOutcomeChild = (
  request: FrozenOutcomeChildRequest,
  context?: SemanticWorkerContext,
) => Promise<OutcomeChildResult>;

export class OutcomeWorkerError extends Error {
  constructor(
    readonly code:
      | "invalid_request"
      | "request_too_large"
      | "invalid_child_result"
      | "tool_call_detected"
      | "invalid_json"
      | "invalid_delta",
    message: string,
  ) {
    super(message);
    this.name = "OutcomeWorkerError";
  }
}

export class OutcomeWorkerProtocolError extends OutcomeWorkerError {
  constructor(readonly validationErrors: readonly string[]) {
    super("invalid_delta", `Invalid Outcome Worker response: ${validationErrors.join(" ")}`);
    this.name = "OutcomeWorkerProtocolError";
  }
}

/**
 * Stateless semantic seam. The adapter supplies model transport; this module
 * freezes input and owns the Outcome-only contract and response validation.
 */
export class StatelessOutcomeWorker implements OutcomeWorker {
  readonly name: string;
  readonly version: string;

  constructor(
    private readonly runChild: RunOutcomeChild,
    options: { name?: string; version?: string } = {},
  ) {
    this.name = options.name ?? "stateless-outcome-worker";
    this.version = options.version ?? OUTCOME_WORKER_IMPLEMENTATION_VERSION;
  }

  async propose(
    request: OutcomeWorkerRequest,
    context: SemanticWorkerContext = {},
  ): Promise<OutcomeDelta> {
    validateRequest(request);
    const frozen = deepFreeze(structuredClone(request));
    const result = await this.runChild(deepFreeze({
      protocol: OUTCOME_WORKER_PROTOCOL,
      forkTurns: "none" as const,
      request: frozen,
      instructions: OUTCOME_EXTRACTION_PROMPT,
      responseSchema: OUTCOME_WORKER_SCHEMA,
    }), context);
    validateChildResult(result);
    if (result.metadata.forkTurns !== "none") {
      throw new OutcomeWorkerError("invalid_child_result", "Outcome child must use forkTurns=none.");
    }
    if (result.trace.some(traceContainsToolUse)) {
      throw new OutcomeWorkerError("tool_call_detected", "Outcome child trace contains tool use.");
    }
    const delta = validateOutcomeDelta(parseChildOutput(result.output), frozen);
    return result.metadata.invocation
      ? { ...delta, invocation: structuredClone(result.metadata.invocation) }
      : delta;
  }
}

const NON_EMPTY_STRING = { type: "string", minLength: 1 } as const;
const STRING_ARRAY = { type: "array", items: NON_EMPTY_STRING } as const;

export const OUTCOME_WORKER_SCHEMA: Record<string, unknown> = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  required: ["protocol", "summary", "outcomes", "identityDecisions", "dispositions", "relations"],
  properties: {
    protocol: { type: "string", const: OUTCOME_DELTA_PROTOCOL },
    summary: NON_EMPTY_STRING,
    outcomes: {
      type: "array",
      maxItems: 16,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "localId", "identityRef", "name", "result", "kind", "condition",
          "changeReason", "facetIds", "evidenceIds", "intentIds", "slotContributions", "presentation",
        ],
        properties: {
          localId: { type: "string", minLength: 1, maxLength: 64 },
          identityRef: { type: "string", maxLength: 160 },
          name: { type: "string", minLength: 1, maxLength: 56 },
          result: { type: "string", minLength: 1, maxLength: 160 },
          kind: {
            type: "string",
            enum: [
              "dataset", "pipeline", "model", "evaluation", "validation",
              "software", "webpage", "report", "deck", "research_synthesis",
              "media", "other",
            ],
          },
          condition: { type: "string", enum: ["unknown", "healthy", "disturbed", "blocked", "partial"] },
          changeReason: { type: "string", minLength: 1, maxLength: 160 },
          facetIds: { type: "array", minItems: 1, items: NON_EMPTY_STRING },
          evidenceIds: { type: "array", minItems: 1, items: NON_EMPTY_STRING },
          intentIds: STRING_ARRAY,
          slotContributions: {
            type: "array",
            maxItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["slotId", "text"],
              properties: {
                slotId: NON_EMPTY_STRING,
                text: { type: "string", minLength: 1, maxLength: 160 },
              },
            },
          },
          presentation: {
            type: "object",
            additionalProperties: false,
            required: ["title", "bindings"],
            properties: {
              title: { type: "string", maxLength: 80 },
              bindings: {
                type: "array",
                minItems: 1,
                maxItems: 24,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["role", "logicalResourceId", "evidenceId", "label"],
                  properties: {
                    role: { type: "string", enum: [...OUTCOME_PRESENTATION_ROLES] },
                    logicalResourceId: { type: "string", maxLength: 160 },
                    evidenceId: { type: "string", maxLength: 160 },
                    label: { type: "string", maxLength: 80 },
                  },
                },
              },
            },
          },
        },
      },
    },
    identityDecisions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["identityRef", "action", "reason", "evidenceIds"],
        properties: {
          identityRef: NON_EMPTY_STRING,
          action: { type: "string", enum: ["revise", "remove", "unchanged"] },
          reason: { type: "string", minLength: 1, maxLength: 160 },
          evidenceIds: { type: "array", items: NON_EMPTY_STRING },
        },
      },
    },
    dispositions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["facetId", "class", "outcomeRef", "reason"],
        properties: {
          facetId: NON_EMPTY_STRING,
          class: { type: "string", enum: ["outcome", "context", "routine", "unresolved"] },
          outcomeRef: { type: "string", maxLength: 160 },
          reason: { type: "string", minLength: 1, maxLength: 160 },
        },
      },
    },
    relations: {
      type: "array",
      maxItems: 12,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["fromOutcomeRef", "toOutcomeRef", "role", "summary", "evidenceIds"],
        properties: {
          fromOutcomeRef: NON_EMPTY_STRING,
          toOutcomeRef: NON_EMPTY_STRING,
          role: { type: "string", enum: ["enables", "produces", "composes", "validates"] },
          summary: { type: "string", minLength: 1, maxLength: 160 },
          evidenceIds: { type: "array", minItems: 1, items: NON_EMPTY_STRING },
        },
      },
    },
  },
};

export function validateOutcomeDelta(value: unknown, request: OutcomeWorkerRequest): OutcomeDelta {
  const errors: string[] = [];
  if (!isRecord(value)) throw new OutcomeWorkerProtocolError(["response must be an object."]);
  if (value.protocol !== OUTCOME_DELTA_PROTOCOL) errors.push(`protocol must be ${OUTCOME_DELTA_PROTOCOL}.`);
  const summary = boundedString(value.summary, 240);
  if (!summary) errors.push("summary must be a non-empty string of at most 240 characters.");
  const outcomes = Array.isArray(value.outcomes)
    ? value.outcomes.flatMap((candidate, index) => {
        const parsed = validateOutcome(candidate, request, `outcomes[${index}]`, errors);
        return parsed ? [parsed] : [];
      })
    : (errors.push("outcomes must be an array."), []);
  if (outcomes.length > 16) errors.push("outcomes must contain at most 16 entries.");
  const identityDecisions = Array.isArray(value.identityDecisions)
    ? value.identityDecisions.flatMap((candidate, index) => {
        const parsed = validateIdentityDecision(candidate, request, `identityDecisions[${index}]`, errors);
        return parsed ? [parsed] : [];
      })
    : (errors.push("identityDecisions must be an array."), []);
  const dispositions = Array.isArray(value.dispositions)
    ? value.dispositions.flatMap((candidate, index) => {
        const parsed = validateDisposition(candidate, `dispositions[${index}]`, errors);
        return parsed ? [parsed] : [];
      })
    : (errors.push("dispositions must be an array."), []);
  const productRepairs: string[] = [];
  const reconciled = errors.length
    ? { outcomes, dispositions, absorbedBy: new Map<string, string>() }
    : reconcileProductKeys(outcomes, dispositions, request, productRepairs);
  const relationErrors: string[] = [];
  const relations = validateOutcomeRelations(
    // A relation that pointed at an absorbed proposal now points at the
    // Outcome that absorbed it, so a merge never silently drops a link.
    remapRelationRefs(value.relations, reconciled.absorbedBy),
    reconciled.outcomes,
    request,
    relationErrors,
  );

  validateCoverage(
    reconciled.outcomes,
    identityDecisions,
    reconciled.dispositions,
    request,
    errors,
  );
  if (errors.length) throw new OutcomeWorkerProtocolError(errors);
  const diagnostics = [...productRepairs, ...relationErrors];
  return {
    protocol: OUTCOME_DELTA_PROTOCOL,
    summary: summary!,
    outcomes: reconciled.outcomes,
    identityDecisions,
    dispositions: reconciled.dispositions,
    relations,
    ...(diagnostics.length ? { relationDiagnostics: diagnostics } : {}),
  };
}

/**
 * Settle the proposal against the request's product keys instead of rejecting
 * it for disagreeing with them.
 *
 * Product identity is the host's decision, not the model's: the request already
 * says which facets belong to one inspectable product. A proposal that groups
 * them differently used to fail validation outright, and a failed batch is a
 * whole window of work that never reaches the board — in three recorded runs
 * this was the single largest source of dropped Outcomes, and the one repair
 * attempt it buys almost always failed the same way. Grouping is also the part
 * of the answer the host can fix without asking anything: every fact needed is
 * in the request.
 *
 * One shape is repaired: several proposed Outcomes over one product become one
 * Outcome — the first keeps its name and result, and absorbs the others'
 * facets, evidence, intents, slot contributions and bindings. A product belongs
 * to one Result, and that has not changed.
 *
 * The reverse is no longer a conflict. One Outcome spanning several products is
 * how a Result made of several files says so — forty notes about one venue are
 * one thing the user asked for, not forty. This function used to tear those
 * apart, keeping whichever product most of the facets described and releasing
 * the rest to `unresolved`, which is why a research task produced one card per
 * file however the model grouped them.
 *
 * Everything it does is recorded in relationDiagnostics, so a run that only
 * holds together because of these repairs says so.
 */
function reconcileProductKeys(
  outcomes: readonly ProposedOutcome[],
  dispositions: readonly OutcomeFacetDisposition[],
  request: OutcomeWorkerRequest,
  repairs: string[],
): {
  outcomes: ProposedOutcome[];
  dispositions: OutcomeFacetDisposition[];
  absorbedBy: ReadonlyMap<string, string>;
} {
  const productKeyOf = new Map(
    request.facets.flatMap((facet) => facet.productKey ? [[facet.id, facet.productKey] as const] : []),
  );
  if (productKeyOf.size === 0) {
    return { outcomes: [...outcomes], dispositions: [...dispositions], absorbedBy: new Map() };
  }

  // An Outcome now holds every product its facets name, so overlap rather than
  // sameness is what makes two proposals one: they collide when they claim any
  // product in common, and stand apart when they claim none.
  const keysOf = (outcome: ProposedOutcome): string[] => unique(
    outcome.facetIds.flatMap((facetId) => {
      const key = productKeyOf.get(facetId);
      return key ? [key] : [];
    }),
  );

  const merged: ProposedOutcome[] = [];
  const ownerByKey = new Map<string, ProposedOutcome>();
  const absorbedBy = new Map<string, string>();
  for (const outcome of outcomes) {
    const keys = keysOf(outcome);
    const owner = keys.flatMap((key) => ownerByKey.get(key) ?? [])[0];
    if (!owner) {
      const copy = structuredClone(outcome) as ProposedOutcome;
      merged.push(copy);
      for (const key of keys) ownerByKey.set(key, copy);
      continue;
    }
    // An identity the model bound to the absorbed proposal cannot be dropped
    // silently; the owner takes it when free, and otherwise the split stands so
    // the identity rules still see it.
    if (outcome.identityRef && owner.identityRef && owner.identityRef !== outcome.identityRef) {
      const copy = structuredClone(outcome) as ProposedOutcome;
      merged.push(copy);
      continue;
    }
    if (outcome.identityRef && !owner.identityRef) owner.identityRef = outcome.identityRef;
    owner.facetIds = unique([...owner.facetIds, ...outcome.facetIds]);
    owner.evidenceIds = unique([...owner.evidenceIds, ...outcome.evidenceIds]);
    owner.intentIds = unique([...owner.intentIds, ...outcome.intentIds]);
    for (const contribution of outcome.slotContributions) {
      if (!owner.slotContributions.some((item) => item.slotId === contribution.slotId)) {
        owner.slotContributions.push(structuredClone(contribution));
      }
    }
    for (const binding of outcome.presentation.bindings) {
      const duplicate = owner.presentation.bindings.some((item) =>
        item.evidenceId === binding.evidenceId
        && item.logicalResourceId === binding.logicalResourceId
      );
      if (!duplicate) owner.presentation.bindings.push(structuredClone(binding));
    }
    absorbedBy.set(outcome.localId, owner.localId);
    repairs.push(`Merged proposed Outcome ${outcome.localId} into ${owner.localId}: one product.`);
  }

  // Nothing is released for spanning several products any more: an Outcome
  // holding the four notes it was built from is the point, not a conflict. A
  // facet only leaves here if the merge above already gave it to somebody else,
  // which the disposition repair below reads off `claimantOf`.
  const releasedFacets = new Set<string>();
  // An Outcome that kept nothing has nothing left to establish.
  const surviving = merged.filter((outcome) => {
    if (outcome.facetIds.length > 0) return true;
    repairs.push(`Dropped proposed Outcome ${outcome.localId}: every facet belonged elsewhere.`);
    return false;
  });

  // Evidence and bindings follow their facets, and the dispositions have to
  // name the Outcome that now claims each facet.
  const claimantOf = new Map<string, ProposedOutcome>();
  for (const outcome of surviving) {
    for (const facetId of outcome.facetIds) claimantOf.set(facetId, outcome);
  }
  for (const outcome of surviving) {
    const citedFacets = outcome.facetIds.flatMap((facetId) => {
      const facet = request.facets.find((candidate) => candidate.id === facetId);
      return facet ? [facet] : [];
    });
    const allowedEvidence = new Set(citedFacets.flatMap((facet) => facet.evidenceIds));
    const allowedResources = new Set(citedFacets.flatMap((facet) => facet.logicalResourceIds));
    outcome.evidenceIds = outcome.evidenceIds.filter((id) => allowedEvidence.has(id));
    outcome.presentation.bindings = outcome.presentation.bindings.filter((binding) =>
      (!binding.evidenceId || allowedEvidence.has(binding.evidenceId))
      && (!binding.logicalResourceId || allowedResources.has(binding.logicalResourceId))
    );
  }

  const byFacet = new Map<string, OutcomeFacetDisposition>();
  for (const disposition of dispositions) {
    if (!byFacet.has(disposition.facetId)) byFacet.set(disposition.facetId, disposition);
  }
  const repaired: OutcomeFacetDisposition[] = [];
  for (const facet of request.facets) {
    const stated = byFacet.get(facet.id);
    const claimant = claimantOf.get(facet.id);
    if (claimant) {
      // A facet an Outcome claims has one possible disposition, so state it
      // rather than failing the batch over the bookkeeping.
      repaired.push({
        facetId: facet.id,
        class: "outcome",
        outcomeRef: claimant.localId,
        reason: stated?.reason ?? "Recorded as part of this result.",
      });
      continue;
    }
    if (releasedFacets.has(facet.id)) {
      repaired.push({
        facetId: facet.id,
        class: "unresolved",
        reason: stated?.reason ?? "Belongs to another product; left for a later cycle.",
      });
      continue;
    }
    if (!stated) continue;
    // Reaching here means no Outcome claims this facet. A disposition that
    // still routes it to one names an Outcome that does not have it — the same
    // grouping disagreement, seen from the disposition side — so it records
    // what is actually true: seen, and not made a delivery here.
    if (stated.class === "outcome") {
      repaired.push({ facetId: stated.facetId, class: "unresolved", reason: stated.reason });
      continue;
    }
    repaired.push(stated);
  }

  if (repairs.length) {
    repairs.unshift(
      `Product-key reconciliation repaired ${repairs.length} grouping conflict(s) in this proposal.`,
    );
  }
  return { outcomes: surviving, dispositions: repaired, absorbedBy };
}

function remapRelationRefs(value: unknown, absorbedBy: ReadonlyMap<string, string>): unknown {
  if (absorbedBy.size === 0 || !Array.isArray(value)) return value;
  return value.map((candidate) => {
    if (!isRecord(candidate)) return candidate;
    const from = typeof candidate.fromOutcomeRef === "string"
      ? absorbedBy.get(candidate.fromOutcomeRef) ?? candidate.fromOutcomeRef
      : candidate.fromOutcomeRef;
    const to = typeof candidate.toOutcomeRef === "string"
      ? absorbedBy.get(candidate.toOutcomeRef) ?? candidate.toOutcomeRef
      : candidate.toOutcomeRef;
    // A relation whose two ends merged into one Outcome is no longer a
    // relation; dropping the endpoints leaves it to fail as unknown rather
    // than asserting that something enabled itself.
    if (typeof from === "string" && from === to) return { ...candidate, fromOutcomeRef: "", toOutcomeRef: "" };
    return { ...candidate, fromOutcomeRef: from, toOutcomeRef: to };
  });
}

function validateOutcomeRelations(
  value: unknown,
  outcomes: readonly ProposedOutcome[],
  request: OutcomeWorkerRequest,
  errors: string[],
): OutcomeRelationProposal[] {
  if (!Array.isArray(value)) {
    errors.push("relations must be an array.");
    return [];
  }
  if (value.length > 12) errors.push("relations must contain at most 12 entries.");
  const knownRefs = new Set([
    ...request.semanticContext.filter((item) => item.entityKind === "outcome").map((item) => item.entityId),
    ...outcomes.flatMap((item) => [item.localId, ...(item.identityRef ? [item.identityRef] : [])]),
  ]);
  const knownEvidence = new Set(request.facets.flatMap((facet) => facet.evidenceIds));
  return value.flatMap((candidate, index) => {
    const at = `relations[${index}]`;
    const errorCount = errors.length;
    if (!isRecord(candidate)) {
      errors.push(`${at} must be an object.`);
      return [];
    }
    const fromOutcomeRef = boundedString(candidate.fromOutcomeRef, 160);
    const toOutcomeRef = boundedString(candidate.toOutcomeRef, 160);
    const role = candidate.role === "enables" || candidate.role === "produces"
      || candidate.role === "composes" || candidate.role === "validates"
      ? candidate.role : undefined;
    const summary = boundedPublicLine(candidate.summary, 160, 28);
    const evidenceIds = checkedIds(candidate.evidenceIds, knownEvidence, `${at}.evidenceIds`, errors, true);
    if (!fromOutcomeRef || !knownRefs.has(fromOutcomeRef)) errors.push(`${at}.fromOutcomeRef is unknown.`);
    if (!toOutcomeRef || !knownRefs.has(toOutcomeRef)) errors.push(`${at}.toOutcomeRef is unknown.`);
    if (fromOutcomeRef && fromOutcomeRef === toOutcomeRef) errors.push(`${at} cannot relate an Outcome to itself.`);
    if (!role) errors.push(`${at}.role is invalid.`);
    if (!summary) errors.push(`${at}.summary is invalid.`);
    return errors.length === errorCount && fromOutcomeRef && toOutcomeRef && role && summary
      ? [{ fromOutcomeRef, toOutcomeRef, role, summary, evidenceIds }]
      : [];
  });
}

function validateOutcome(
  value: unknown,
  request: OutcomeWorkerRequest,
  at: string,
  errors: string[],
): ProposedOutcome | undefined {
  if (!isRecord(value)) {
    errors.push(`${at} must be an object.`);
    return undefined;
  }
  const localId = boundedString(value.localId, 64);
  const identityRef = typeof value.identityRef === "string" ? value.identityRef.trim() : undefined;
  const name = boundedPublicLine(value.name, 56, 8);
  const result = boundedPublicLine(value.result, 160, 28);
  const kind = isOutcomeKind(value.kind) ? value.kind : undefined;
  const condition = isCondition(value.condition) ? value.condition : undefined;
  const changeReason = boundedPublicLine(value.changeReason, 160, 28);
  const facetIds = checkedIds(value.facetIds, new Set(request.facets.map((facet) => facet.id)), `${at}.facetIds`, errors, true);
  const evidenceIds = checkedIds(value.evidenceIds, new Set(request.facets.flatMap((facet) => facet.evidenceIds)), `${at}.evidenceIds`, errors, true);
  const intentIds = checkedIds(value.intentIds, new Set(request.intents.map((intent) => intent.id)), `${at}.intentIds`, errors, false);
  if (!localId) errors.push(`${at}.localId is invalid.`);
  if (identityRef === undefined) errors.push(`${at}.identityRef must be a string.`);
  if (identityRef && !knownIdentityIds(request).has(identityRef)) {
    errors.push(`${at}.identityRef is not a known Outcome.`);
  }
  if (!name) errors.push(`${at}.name is invalid.`);
  if (!result) errors.push(`${at}.result is invalid.`);
  if (!kind) errors.push(`${at}.kind is invalid; decisions and findings are Rationales, not Outcomes.`);
  if (!condition) errors.push(`${at}.condition is invalid.`);
  if (!changeReason) errors.push(`${at}.changeReason is invalid.`);

  const validSlots = new Set(request.skeleton.slots.map((slot) => slot.slotId));
  const slotContributions = Array.isArray(value.slotContributions)
    ? value.slotContributions.flatMap((candidate, index) => {
        if (!isRecord(candidate)) {
          errors.push(`${at}.slotContributions[${index}] must be an object.`);
          return [];
        }
        const slotId = boundedString(candidate.slotId, 160);
        const text = boundedPublicLine(candidate.text, 160, 28);
        if (!slotId || !validSlots.has(slotId)) errors.push(`${at}.slotContributions[${index}].slotId is unknown.`);
        if (!text) errors.push(`${at}.slotContributions[${index}].text is invalid.`);
        return slotId && text && validSlots.has(slotId) ? [{ slotId, text }] : [];
      })
    : (errors.push(`${at}.slotContributions must be an array.`), []);
  if (slotContributions.length > 1) errors.push(`${at}.slotContributions must contain at most one Slot.`);

  const presentation = validatePresentationPlan(value.presentation, request, `${at}.presentation`, errors);
  const representations = validateOutcomeRepresentations(value.representations, request, `${at}.representations`, errors);
  if (!localId || identityRef === undefined || !name || !result || !kind || !condition || !changeReason || !presentation) return undefined;
  return {
    localId,
    identityRef,
    name,
    result,
    kind,
    condition,
    changeReason,
    facetIds,
    evidenceIds,
    intentIds,
    slotContributions,
    presentation,
    representations,
  };
}

/**
 * Parse worker-authored semantic representations. Only `pipeline` is authored
 * here (tables/plots/webpages are extracted physically from evidence). Every
 * step must cite evidence supplied to this batch; the downstream compiler
 * re-checks step counts and citations and drops anything unsupported.
 */
function validateOutcomeRepresentations(
  value: unknown,
  request: OutcomeWorkerRequest,
  at: string,
  errors: string[],
): ProposedOutcomeRepresentation[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    errors.push(`${at} must be an array.`);
    return [];
  }
  const evidence = new Set(request.facets.flatMap((facet) => facet.evidenceIds));
  return value.flatMap((candidate, index): ProposedOutcomeRepresentation[] => {
    const label = `${at}[${index}]`;
    if (!isRecord(candidate) || candidate.kind !== "pipeline") {
      errors.push(`${label} must be a pipeline representation.`);
      return [];
    }
    const role = candidate.role === "primary" || candidate.role === "supporting"
      ? candidate.role
      : undefined;
    const title = boundedString(candidate.title, 80);
    const evidenceAtomIds = Array.isArray(candidate.evidenceAtomIds)
      ? candidate.evidenceAtomIds.filter((id): id is string => typeof id === "string" && evidence.has(id))
      : [];
    const steps = Array.isArray(candidate.steps)
      ? candidate.steps.flatMap((step) => {
          const stepLabel = isRecord(step) ? boundedString(step.label, 48) : undefined;
          return stepLabel ? [{ label: stepLabel }] : [];
        })
      : [];
    if (!role) errors.push(`${label}.role must be primary or supporting.`);
    if (!title) errors.push(`${label}.title is invalid.`);
    if (evidenceAtomIds.length === 0) errors.push(`${label}.evidenceAtomIds must cite supplied evidence.`);
    if (steps.length < 2 || steps.length > 6) errors.push(`${label}.steps must contain 2 to 6 labelled steps.`);
    if (!role || !title || evidenceAtomIds.length === 0 || steps.length < 2 || steps.length > 6) return [];
    return [{ kind: "pipeline", role, title, evidenceAtomIds, steps }];
  });
}

function validateIdentityDecision(
  value: unknown,
  request: OutcomeWorkerRequest,
  at: string,
  errors: string[],
): OutcomeIdentityDecision | undefined {
  if (!isRecord(value)) {
    errors.push(`${at} must be an object.`);
    return undefined;
  }
  const identityRef = boundedString(value.identityRef, 160);
  const action = value.action === "revise" || value.action === "remove" || value.action === "unchanged"
    ? value.action
    : undefined;
  const reason = boundedPublicLine(value.reason, 160, 28);
  const evidenceIds = checkedIds(
    value.evidenceIds,
    new Set(request.facets.flatMap((facet) => facet.evidenceIds)),
    `${at}.evidenceIds`,
    errors,
    false,
  );
  if (!identityRef || !knownIdentityIds(request).has(identityRef)) {
    errors.push(`${at}.identityRef is not a known Outcome.`);
  }
  if (!action) errors.push(`${at}.action is invalid.`);
  if (!reason) errors.push(`${at}.reason is invalid.`);
  if (action === "remove" && evidenceIds.length === 0) errors.push(`${at}.remove requires fresh evidenceIds.`);
  return identityRef && action && reason ? { identityRef, action, reason, evidenceIds } : undefined;
}

function validatePresentationPlan(
  value: unknown,
  request: OutcomeWorkerRequest,
  at: string,
  errors: string[],
): OutcomePresentationPlan | undefined {
  if (!isRecord(value) || !Array.isArray(value.bindings) || value.bindings.length === 0) {
    errors.push(`${at} must contain at least one binding.`);
    return undefined;
  }
  const title = optionalBoundedString(value.title, 80, `${at}.title`, errors);
  const resources = new Set(request.resources.map((resource) => resource.logicalResourceId));
  const evidence = new Set(request.facets.flatMap((facet) => facet.evidenceIds));
  const bindings = value.bindings.flatMap((candidate, index) => {
    if (!isRecord(candidate) || !isRole(candidate.role)) {
      errors.push(`${at}.bindings[${index}] has an invalid role.`);
      return [];
    }
    const logicalResourceId = boundedString(candidate.logicalResourceId, 160);
    const evidenceId = boundedString(candidate.evidenceId, 160);
    const label = optionalBoundedString(candidate.label, 80, `${at}.bindings[${index}].label`, errors);
    if (!logicalResourceId && !evidenceId) errors.push(`${at}.bindings[${index}] must bind evidence or a logical resource.`);
    if (logicalResourceId && !resources.has(logicalResourceId)) errors.push(`${at}.bindings[${index}] cites an unknown logical resource.`);
    if (evidenceId && !evidence.has(evidenceId)) errors.push(`${at}.bindings[${index}] cites unknown evidence.`);
    if ((!logicalResourceId && !evidenceId) || (logicalResourceId && !resources.has(logicalResourceId)) || (evidenceId && !evidence.has(evidenceId))) return [];
    return [{
      role: candidate.role as OutcomePresentationRole,
      ...(logicalResourceId ? { logicalResourceId } : {}),
      ...(evidenceId ? { evidenceId } : {}),
      ...(label ? { label } : {}),
    }];
  });
  if (value.bindings.length > 24) errors.push(`${at}.bindings must contain at most 24 entries.`);
  return {
    ...(title ? { title } : {}),
    bindings,
  };
}

function optionalBoundedString(
  value: unknown,
  maxLength: number,
  at: string,
  errors: string[],
): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") {
    errors.push(`${at} must be a string.`);
    return undefined;
  }
  const bounded = boundedString(value, maxLength);
  if (!bounded) errors.push(`${at} is invalid.`);
  return bounded;
}

function validateDisposition(
  value: unknown,
  at: string,
  errors: string[],
): OutcomeFacetDisposition | undefined {
  if (!isRecord(value)) {
    errors.push(`${at} must be an object.`);
    return undefined;
  }
  const facetId = boundedString(value.facetId, 160);
  const dispositionClass = isDispositionClass(value.class) ? value.class : undefined;
  const outcomeRef = boundedString(value.outcomeRef, 160);
  const reason = boundedPublicLine(value.reason, 160, 28);
  if (!facetId) errors.push(`${at}.facetId is invalid.`);
  if (!dispositionClass) errors.push(`${at}.class is invalid.`);
  if (!reason) errors.push(`${at}.reason is invalid.`);
  if (dispositionClass === "outcome" && !outcomeRef) errors.push(`${at}.outcomeRef is required for outcome.`);
  if (dispositionClass !== "outcome" && outcomeRef) errors.push(`${at}.outcomeRef is only allowed for outcome.`);
  if (!facetId || !dispositionClass || !reason) return undefined;
  return { facetId, class: dispositionClass, ...(outcomeRef ? { outcomeRef } : {}), reason };
}

function validateCoverage(
  outcomes: readonly ProposedOutcome[],
  identityDecisions: readonly OutcomeIdentityDecision[],
  dispositions: readonly OutcomeFacetDisposition[],
  request: OutcomeWorkerRequest,
  errors: string[],
): void {
  const localIds = new Set<string>();
  const identityRefs = new Set<string>();
  const productOwners = new Map<string, string>();
  for (const [index, outcome] of outcomes.entries()) {
    if (localIds.has(outcome.localId)) errors.push(`outcomes[${index}].localId is duplicated.`);
    localIds.add(outcome.localId);
    if (outcome.identityRef) {
      if (identityRefs.has(outcome.identityRef)) errors.push(`outcomes[${index}].identityRef is duplicated.`);
      identityRefs.add(outcome.identityRef);
    }
    const citedFacets = outcome.facetIds.flatMap((facetId) => {
      const facet = request.facets.find((candidate) => candidate.id === facetId);
      return facet ? [facet] : [];
    });
    const productKeys = unique(outcome.facetIds.flatMap((facetId) => {
      const facet = request.facets.find((candidate) => candidate.id === facetId);
      return facet?.productKey ? [facet.productKey] : [];
    }));
    // Several product keys on one Outcome is the normal shape of a Result made
    // of several files. Only the reverse is an error: one product split across
    // two Outcomes leaves the registry unable to say which one owns it.
    for (const productKey of productKeys) {
      const owner = productOwners.get(productKey);
      if (owner && owner !== outcome.localId) {
        errors.push(`Product key ${productKey} is split across Outcomes ${owner} and ${outcome.localId}.`);
      }
      productOwners.set(productKey, outcome.localId);
    }
    const allowedEvidence = new Set(citedFacets.flatMap((facet) => facet.evidenceIds));
    const allowedResources = new Set(citedFacets.flatMap((facet) => facet.logicalResourceIds));
    for (const evidenceId of outcome.evidenceIds) {
      if (!allowedEvidence.has(evidenceId)) errors.push(`outcomes[${index}] cites evidence outside its facets: ${evidenceId}.`);
    }
    for (const [bindingIndex, binding] of outcome.presentation.bindings.entries()) {
      if (binding.evidenceId && !allowedEvidence.has(binding.evidenceId)) {
        errors.push(`outcomes[${index}].presentation.bindings[${bindingIndex}] cites evidence outside its facets.`);
      }
      if (binding.logicalResourceId && !allowedResources.has(binding.logicalResourceId)) {
        errors.push(`outcomes[${index}].presentation.bindings[${bindingIndex}] cites a resource outside its facets.`);
      }
    }
  }
  const knownOutcomeRefs = new Set(outcomes.flatMap((outcome) => [outcome.localId, ...(outcome.identityRef ? [outcome.identityRef] : [])]));
  const dispositionCounts = new Map<string, number>();
  for (const [index, disposition] of dispositions.entries()) {
    dispositionCounts.set(disposition.facetId, (dispositionCounts.get(disposition.facetId) ?? 0) + 1);
    if (!request.facets.some((facet) => facet.id === disposition.facetId)) {
      errors.push(`dispositions[${index}].facetId is not in the request.`);
    }
    if (disposition.class === "outcome") {
      if (!disposition.outcomeRef || !knownOutcomeRefs.has(disposition.outcomeRef)) {
        errors.push(`dispositions[${index}].outcomeRef does not identify a proposed Outcome.`);
      } else {
        const outcome = outcomes.find((candidate) => candidate.localId === disposition.outcomeRef || candidate.identityRef === disposition.outcomeRef);
        if (!outcome?.facetIds.includes(disposition.facetId)) {
          errors.push(`dispositions[${index}] cites an Outcome that does not claim the facet.`);
        }
      }
    }
  }
  for (const facet of request.facets) {
    const count = dispositionCounts.get(facet.id) ?? 0;
    if (count !== 1) errors.push(`Facet ${facet.id} must have exactly one disposition; received ${count}.`);
    if ((facet.class === "material_product" || facet.class === "consequential_result")) {
      const disposition = dispositions.find((candidate) => candidate.facetId === facet.id);
      if (disposition && !["outcome", "unresolved"].includes(disposition.class)) {
        errors.push(`Material facet ${facet.id} must be an Outcome or unresolved.`);
      }
    }
  }
  for (const outcome of outcomes) {
    for (const facetId of outcome.facetIds) {
      const disposition = dispositions.find((candidate) => candidate.facetId === facetId);
      if (disposition?.class !== "outcome") errors.push(`Outcome ${outcome.localId} claims facet ${facetId} without an outcome disposition.`);
    }
  }
  const decisionCounts = new Map<string, number>();
  for (const decision of identityDecisions) {
    decisionCounts.set(decision.identityRef, (decisionCounts.get(decision.identityRef) ?? 0) + 1);
    const proposed = outcomes.find((outcome) => outcome.identityRef === decision.identityRef);
    if (decision.action === "revise" && !proposed) {
      errors.push(`Identity ${decision.identityRef} is marked revise without a proposed Outcome revision.`);
    }
    if (decision.action !== "revise" && proposed) {
      errors.push(`Identity ${decision.identityRef} has a proposed revision but is marked ${decision.action}.`);
    }
  }
  for (const candidate of request.identityCandidates) {
    const count = decisionCounts.get(candidate.id) ?? 0;
    if (count !== 1) errors.push(`Identity candidate ${candidate.id} must have exactly one decision; received ${count}.`);
  }
  // An index entry the response reached for is in play and must be ruled on
  // like any candidate. The ones it left alone are not: requiring a decision
  // per live Outcome would make every call in a long run rule on the whole
  // board, which is the cost that kept the reachable set at eight.
  const candidateIds = new Set(request.identityCandidates.map((candidate) => candidate.id));
  for (const outcome of outcomes) {
    if (!outcome.identityRef || candidateIds.has(outcome.identityRef)) continue;
    const count = decisionCounts.get(outcome.identityRef) ?? 0;
    if (count !== 1) {
      errors.push(
        `Identity ${outcome.identityRef} is revised but has no decision; received ${count}.`,
      );
    }
  }
}

/** Every Outcome an identityRef may name: the candidates plus the index. */
function knownIdentityIds(request: OutcomeWorkerRequest): Set<string> {
  return new Set([
    ...request.identityCandidates.map((candidate) => candidate.id),
    ...(request.outcomeIndex ?? []).map((entry) => entry.id),
  ]);
}

function validateRequest(request: OutcomeWorkerRequest): void {
  if (request.protocol !== OUTCOME_WORKER_PROTOCOL) throw new OutcomeWorkerError("invalid_request", `Outcome Worker request protocol must be ${OUTCOME_WORKER_PROTOCOL}.`);
  if (!request.run?.id || !Number.isSafeInteger(request.run.throughCursor) || request.run.throughCursor < 0) {
    throw new OutcomeWorkerError("invalid_request", "Outcome Worker request run metadata is invalid.");
  }
  if (request.run.attempt !== 1 && request.run.attempt !== 2) {
    throw new OutcomeWorkerError("invalid_request", "Outcome Worker request attempt must be 1 or 2.");
  }
  if (request.facets.length < 1 || request.facets.length > 12) {
    throw new OutcomeWorkerError("invalid_request", "Outcome Worker request must contain 1-12 facets.");
  }
  if (request.identityCandidates.length > 8) {
    throw new OutcomeWorkerError("invalid_request", "Outcome Worker request must contain at most 8 identity candidates.");
  }
  if (!Array.isArray(request.semanticContext) || request.semanticContext.length > 16) {
    throw new OutcomeWorkerError("invalid_request", "Outcome Worker semanticContext must contain at most 16 entries.");
  }
  if (request.outcomeIndex) {
    const indexed = new Set<string>();
    for (const entry of request.outcomeIndex) {
      if (indexed.has(entry.id)) {
        throw new OutcomeWorkerError("invalid_request", `Duplicate Outcome index entry ${entry.id}.`);
      }
      indexed.add(entry.id);
    }
  }
  const facets = new Set<string>();
  for (const facet of request.facets) {
    if (facets.has(facet.id)) throw new OutcomeWorkerError("invalid_request", `Duplicate Outcome facet ${facet.id}.`);
    facets.add(facet.id);
    const material = facet.class === "material_product" || facet.class === "consequential_result";
    if (material !== Boolean(facet.productKey?.trim())) {
      throw new OutcomeWorkerError("invalid_request", `Facet ${facet.id} must ${material ? "have" : "not have"} a productKey.`);
    }
    if (facet.excerpt !== undefined && Buffer.byteLength(facet.excerpt, "utf8") > 16 * 1024) {
      throw new OutcomeWorkerError("invalid_request", `Facet ${facet.id} excerpt exceeds 16 KiB.`);
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify(request), "utf8");
  if (bytes > OUTCOME_REQUEST_MAX_BYTES) {
    throw new OutcomeWorkerError(
      "request_too_large",
      `Outcome request is ${bytes} bytes; maximum is ${OUTCOME_REQUEST_MAX_BYTES}.`,
    );
  }
}

function validateChildResult(result: OutcomeChildResult): void {
  if (!result || typeof result !== "object" || !Array.isArray(result.trace)
    || !result.metadata || typeof result.metadata !== "object") {
    throw new OutcomeWorkerError("invalid_child_result", "Outcome child returned an invalid envelope.");
  }
  if (typeof result.output !== "string" && (!result.output || typeof result.output !== "object")) {
    throw new OutcomeWorkerError("invalid_child_result", "Outcome child output must be JSON text or a JSON value.");
  }
}

function parseChildOutput(output: string | OutcomeJsonValue): unknown {
  if (typeof output !== "string") return output;
  try {
    return JSON.parse(output);
  } catch (error) {
    throw new OutcomeWorkerError(
      "invalid_json",
      `Outcome child did not return valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function traceContainsToolUse(value: OutcomeJsonValue): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(traceContainsToolUse);
  const type = typeof value.type === "string" ? value.type.toLowerCase() : "";
  const itemType = value.item && typeof value.item === "object" && !Array.isArray(value.item)
    && typeof value.item.type === "string" ? value.item.type.toLowerCase() : "";
  if (TOOL_EVENT_TYPES.has(type) || TOOL_EVENT_TYPES.has(itemType)) return true;
  return Object.values(value).some(traceContainsToolUse);
}

function checkedIds(
  value: unknown,
  allowed: ReadonlySet<string>,
  at: string,
  errors: string[],
  requireOne: boolean,
): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    errors.push(`${at} must be an array of non-empty strings.`);
    return [];
  }
  const ids = value.map((item) => (item as string).trim());
  if (requireOne && ids.length === 0) errors.push(`${at} must not be empty.`);
  for (const id of ids) if (!allowed.has(id)) errors.push(`${at} cites unknown ID ${id}.`);
  if (new Set(ids).size !== ids.length) errors.push(`${at} contains duplicates.`);
  return ids;
}

function isOutcomeKind(value: unknown): value is OutcomeKind {
  return typeof value === "string" && [
    "dataset", "pipeline", "model", "evaluation", "validation", "software",
    "webpage", "report", "deck", "research_synthesis", "media", "other",
  ].includes(value);
}

function isCondition(value: unknown): value is ProposedOutcome["condition"] {
  return typeof value === "string" && ["unknown", "healthy", "disturbed", "blocked", "partial"].includes(value);
}

function isDispositionClass(value: unknown): value is OutcomeFacetDispositionClass {
  return typeof value === "string" && ["outcome", "context", "routine", "unresolved"].includes(value);
}

function isRole(value: unknown): value is OutcomePresentationRole {
  return typeof value === "string" && (OUTCOME_PRESENTATION_ROLES as readonly string[]).includes(value);
}

function boundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && [...trimmed].length <= max ? trimmed : undefined;
}

function boundedPublicLine(
  value: unknown,
  characterLimit: number,
  englishWordLimit: number,
): string | undefined {
  const bounded = boundedString(value, characterLimit);
  if (!bounded || /\r|\n/u.test(bounded)) return undefined;
  const words = bounded.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/gu)?.length ?? 0;
  return words <= englishWordLimit ? bounded : undefined;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

const TOOL_EVENT_TYPES = new Set([
  "tool_call", "tool_result", "function_call", "mcp_tool_call", "command_execution",
  "web_search", "image_generation", "computer_initialize_state",
]);
