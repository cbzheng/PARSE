import type { RationaleSignal, RationaleSignalAuthority } from "./rationale-signals";
import type {
  SemanticWorkerContext,
  SemanticWorkerInvocationMetadata,
} from "./semantic-worker-coordinator";
import { RATIONALE_EXTRACTION_PROMPT } from "../prompts/rationale-extraction";

export const RATIONALE_WORKER_PROTOCOL = "storyline-rationale-worker/v2";
export const RATIONALE_DELTA_PROTOCOL = "storyline-rationale-delta/v2";
export const RATIONALE_WORKER_IMPLEMENTATION_VERSION = "2.0-single-home";
export const RATIONALE_REQUEST_MAX_BYTES = 48 * 1024;

export type RationaleAttribution =
  | "agent_declared"
  | "curator_inferred"
  | "corroborated";

export type RationaleSignalDisposition =
  | "rationale"
  | "context"
  | "routine"
  | "unresolved";

export interface RationaleIntentDigest {
  id: string;
  summary: string;
}

export interface RationaleSlotDigest {
  id: string;
  label: string;
  purpose: string;
  status: "planned" | "in_progress" | "claimed_done" | "blocked" | "abandoned";
}

export interface RationaleIdentityCandidate {
  id: string;
  code: string;
  title: string;
  statement: string;
  currentSlotId?: string;
  /** Exact host-owned claim keys already bound to this canonical Rationale. */
  claimKeys?: string[];
}

export interface RationaleWorkerRequest {
  protocol: typeof RATIONALE_WORKER_PROTOCOL;
  run: {
    id: string;
    trigger: string;
    attempt: 1 | 2;
    throughCursor: number;
  };
  intents: readonly RationaleIntentDigest[];
  skeleton: {
    revision: number;
    slots: readonly RationaleSlotDigest[];
  };
  signals: readonly RationaleSignal[];
  identityCandidates: readonly RationaleIdentityCandidate[];
  semanticContext: readonly RationaleSemanticContextDigest[];
  priorValidationErrors: readonly string[];
}

export interface RationaleSemanticContextDigest {
  entityKind: "outcome" | "rationale";
  entityId: string;
  revisionId: string;
  title: string;
  summary: string;
  slotId?: string;
}

export interface RationaleSlotContribution {
  slotId: string;
  slotContribution: string;
}

/** A normalized semantic delta. Evidence and attribution are host-derived. */
export interface ProposedRationale {
  localId: string;
  identityRef: string;
  title: string;
  statement: string;
  changeReason: string;
  attribution: RationaleAttribution;
  /** The one claim-role signal that owns this semantic identity. */
  primarySignalId: string;
  signalIds: readonly string[];
  traceObservationIds: readonly string[];
  evidenceIds: readonly string[];
  intentIds: readonly string[];
  slots: readonly RationaleSlotContribution[];
}

export interface RationaleIdentityDecision {
  identityRef: string;
  action: "revise" | "remove" | "unchanged";
  reason: string;
  signalIds: readonly string[];
}

export interface RationaleDisposition {
  signalId: string;
  disposition: RationaleSignalDisposition;
  rationaleRef: string;
  note: string;
}

export interface RationaleDelta {
  protocol: typeof RATIONALE_DELTA_PROTOCOL;
  summary: string;
  rationales: readonly ProposedRationale[];
  identityDecisions: readonly RationaleIdentityDecision[];
  dispositions: readonly RationaleDisposition[];
  relations: readonly RationaleRelationProposal[];
  /** Host-only diagnostics for malformed provisional hints; entity work remains valid. */
  relationDiagnostics?: readonly string[];
  /** Host transport metadata; never accepted from model output. */
  invocation?: SemanticWorkerInvocationMetadata;
}

export interface RationaleRelationProposal {
  kind: "rationale_shapes_outcome" | "outcome_informs_rationale" | "rationale_informs_rationale";
  fromRef: string;
  toRef: string;
  role: "insight" | "constraint" | "validation" | "informs" | "qualifies" | "contradicts";
  summary: string;
  signalIds: readonly string[];
}

/** The only semantic seam the coordinator needs to know. */
export interface RationaleWorker {
  readonly name: string;
  readonly version: string;
  propose(
    request: RationaleWorkerRequest,
    context?: SemanticWorkerContext,
  ): Promise<RationaleDelta>;
}

export interface FrozenRationaleChildRequest {
  readonly protocol: typeof RATIONALE_WORKER_PROTOCOL;
  readonly forkTurns: "none";
  readonly instructions: string;
  readonly request: Readonly<RationaleWorkerRequest>;
  readonly responseSchema: RationaleJsonValue;
}

export interface RationaleChildResult {
  output: string | RationaleJsonValue;
  trace: readonly RationaleJsonValue[];
  metadata: {
    forkTurns: "none";
    childId?: string;
    model?: string;
    invocation?: SemanticWorkerInvocationMetadata;
  };
}

export type RunRationaleChild = (
  request: FrozenRationaleChildRequest,
  context?: SemanticWorkerContext,
) => Promise<RationaleChildResult>;

export interface StatelessRationaleWorkerOptions {
  runChild: RunRationaleChild;
  name?: string;
  version?: string;
}

/**
 * Tool-free Adapter for a fresh stateless child. Validation, granularity,
 * disposition completeness, evidence expansion, and attribution stay behind
 * this module's small propose() interface.
 */
export class StatelessRationaleWorker implements RationaleWorker {
  readonly name: string;
  readonly version: string;
  readonly #runChild: RunRationaleChild;

  constructor(options: StatelessRationaleWorkerOptions) {
    this.name = options.name ?? "stateless-rationale-worker";
    this.version = options.version ?? RATIONALE_WORKER_IMPLEMENTATION_VERSION;
    this.#runChild = options.runChild;
  }

  async propose(
    request: RationaleWorkerRequest,
    context: SemanticWorkerContext = {},
  ): Promise<RationaleDelta> {
    validateRequest(request);
    const childRequest: FrozenRationaleChildRequest = deepFreeze({
      protocol: RATIONALE_WORKER_PROTOCOL,
      forkTurns: "none",
      instructions: RATIONALE_EXTRACTION_PROMPT,
      request: structuredClone(request),
      responseSchema: RATIONALE_DELTA_SCHEMA,
    });
    const result = await this.#runChild(childRequest, context);
    validateChildResult(result);
    if (result.metadata.forkTurns !== "none") {
      throw new RationaleWorkerError(
        "invalid_child_result",
        "Rationale child must be a fresh stateless fork with forkTurns=none.",
      );
    }
    const toolEntry = result.trace.find(traceContainsToolUse);
    if (toolEntry) {
      throw new RationaleWorkerError(
        "tool_call_detected",
        "Rationale child trace contains tool use; only the frozen request may be observed.",
      );
    }
    const delta = normalizeDelta(parseOutput(result.output), request);
    return result.metadata.invocation
      ? { ...delta, invocation: structuredClone(result.metadata.invocation) }
      : delta;
  }
}

export class RationaleWorkerError extends Error {
  readonly code:
    | "invalid_request"
    | "request_too_large"
    | "invalid_child_result"
    | "tool_call_detected"
    | "invalid_json"
    | "invalid_delta";

  constructor(code: RationaleWorkerError["code"], message: string) {
    super(message);
    this.name = "RationaleWorkerError";
    this.code = code;
  }
}

export type RationaleJsonPrimitive = string | number | boolean | null;
export type RationaleJsonValue =
  | RationaleJsonPrimitive
  | RationaleJsonValue[]
  | { [key: string]: RationaleJsonValue };

const NON_EMPTY_STRING: RationaleJsonValue = { type: "string", minLength: 1 };
const STRING_ARRAY: RationaleJsonValue = { type: "array", items: NON_EMPTY_STRING };
const SLOT_SCHEMA: RationaleJsonValue = {
  type: "object",
  additionalProperties: false,
  required: ["slotId", "slotContribution"],
  properties: {
    slotId: NON_EMPTY_STRING,
    slotContribution: { type: "string", minLength: 1, maxLength: 160 },
  },
};

/** Strict model response; host-derived attribution/evidence are intentionally absent. */
export const RATIONALE_DELTA_SCHEMA: RationaleJsonValue = deepFreeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  required: ["protocol", "summary", "rationales", "identityDecisions", "dispositions", "relations"],
  properties: {
    protocol: { type: "string", const: RATIONALE_DELTA_PROTOCOL },
    summary: NON_EMPTY_STRING,
    rationales: {
      type: "array",
      maxItems: 16,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "localId", "identityRef", "title", "statement", "changeReason",
          "primarySignalId", "signalIds", "intentIds", "slots",
        ],
        properties: {
          localId: { type: "string", minLength: 1, maxLength: 64 },
          identityRef: { type: "string", maxLength: 80 },
          title: { type: "string", minLength: 1, maxLength: 56 },
          statement: { type: "string", minLength: 1, maxLength: 160 },
          changeReason: { type: "string", minLength: 1, maxLength: 160 },
          primarySignalId: NON_EMPTY_STRING,
          signalIds: { type: "array", minItems: 1, items: NON_EMPTY_STRING },
          intentIds: STRING_ARRAY,
          slots: { type: "array", maxItems: 1, items: SLOT_SCHEMA },
        },
      },
    },
    identityDecisions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["identityRef", "action", "reason", "signalIds"],
        properties: {
          identityRef: NON_EMPTY_STRING,
          action: { type: "string", enum: ["revise", "remove", "unchanged"] },
          reason: { type: "string", minLength: 1, maxLength: 160 },
          signalIds: { type: "array", items: NON_EMPTY_STRING },
        },
      },
    },
    dispositions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["signalId", "disposition", "rationaleRef", "note"],
        properties: {
          signalId: NON_EMPTY_STRING,
          disposition: {
            type: "string",
            enum: ["rationale", "context", "routine", "unresolved"],
          },
          rationaleRef: { type: "string" },
          note: { type: "string", minLength: 1, maxLength: 160 },
        },
      },
    },
    relations: {
      type: "array",
      maxItems: 12,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "fromRef", "toRef", "role", "summary", "signalIds"],
        properties: {
          kind: { type: "string", enum: ["rationale_shapes_outcome", "outcome_informs_rationale", "rationale_informs_rationale"] },
          fromRef: NON_EMPTY_STRING,
          toRef: NON_EMPTY_STRING,
          role: { type: "string", enum: ["insight", "constraint", "validation", "informs", "qualifies", "contradicts"] },
          summary: { type: "string", minLength: 1, maxLength: 160 },
          signalIds: { type: "array", minItems: 1, items: NON_EMPTY_STRING },
        },
      },
    },
  },
});

interface RawRationale {
  localId: string;
  identityRef: string;
  title: string;
  statement: string;
  changeReason: string;
  primarySignalId: string;
  signalIds: string[];
  intentIds: string[];
  slots: RationaleSlotContribution[];
}

function validateRequest(request: RationaleWorkerRequest): void {
  if (request.protocol !== RATIONALE_WORKER_PROTOCOL) invalidRequest("request.protocol is invalid.");
  requireToken(request.run.id, "request.run.id");
  requireToken(request.run.trigger, "request.run.trigger");
  if (request.run.attempt !== 1 && request.run.attempt !== 2) {
    invalidRequest("request.run.attempt must be 1 or 2.");
  }
  if (!Number.isSafeInteger(request.run.throughCursor) || request.run.throughCursor < 0) {
    invalidRequest("request.run.throughCursor must be a non-negative safe integer.");
  }
  if (request.signals.length === 0 || request.signals.length > 16) {
    invalidRequest("request.signals must contain 1-16 independently dispositionable facets.");
  }
  if (request.identityCandidates.length > 8) {
    invalidRequest("request.identityCandidates must contain at most 8 entries.");
  }
  if (!Array.isArray(request.semanticContext) || request.semanticContext.length > 16) {
    invalidRequest("request.semanticContext must contain at most 16 entries.");
  }
  uniqueBy(request.signals, (signal) => signal.id, "request.signals");
  uniqueBy(request.intents, (intent) => intent.id, "request.intents");
  uniqueBy(request.skeleton.slots, (slot) => slot.id, "request.skeleton.slots");
  uniqueBy(request.identityCandidates, (candidate) => candidate.id, "request.identityCandidates");
  request.signals.forEach((signal, index) => validateSignal(signal, `request.signals[${index}]`));
  const bytes = Buffer.byteLength(JSON.stringify(request), "utf8");
  if (bytes > RATIONALE_REQUEST_MAX_BYTES) {
    throw new RationaleWorkerError(
      "request_too_large",
      `Rationale request is ${bytes} bytes; maximum is ${RATIONALE_REQUEST_MAX_BYTES}.`,
    );
  }
}

function validateSignal(signal: RationaleSignal, path: string): void {
  requireToken(signal.id, `${path}.id`);
  requireToken(signal.sourceId, `${path}.sourceId`);
  requireToken(signal.observationId, `${path}.observationId`);
  requireToken(signal.facetKey, `${path}.facetKey`);
  requireToken(signal.claimKey, `${path}.claimKey`);
  if (signal.role !== "claim" && signal.role !== "support") {
    invalidRequest(`${path}.role is invalid.`);
  }
  requireLine(signal.summary, `${path}.summary`, 240);
  if (!AUTHORITIES.has(signal.authority)) invalidRequest(`${path}.authority is invalid.`);
  uniqueStrings(signal.evidenceIds, `${path}.evidenceIds`);
}

function validateChildResult(result: RationaleChildResult): void {
  if (!result || typeof result !== "object" || !Array.isArray(result.trace)
    || !result.metadata || typeof result.metadata !== "object") {
    throw new RationaleWorkerError("invalid_child_result", "Rationale child returned an invalid result envelope.");
  }
  if (typeof result.output !== "string" && (!result.output || typeof result.output !== "object")) {
    throw new RationaleWorkerError("invalid_child_result", "Rationale child output must be JSON text or a JSON value.");
  }
}

function parseOutput(output: string | RationaleJsonValue): unknown {
  if (typeof output !== "string") return output;
  try {
    return JSON.parse(output);
  } catch (error) {
    throw new RationaleWorkerError(
      "invalid_json",
      `Rationale child did not return valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function normalizeDelta(value: unknown, request: RationaleWorkerRequest): RationaleDelta {
  try {
    return normalizeDeltaStrict(value, request);
  } catch (error) {
    if (
      request.run.attempt !== 2
      || !(error instanceof RationaleWorkerError)
      || error.code !== "invalid_delta"
    ) throw error;
    return normalizePartialDelta(value, request);
  }
}

function normalizeDeltaStrict(value: unknown, request: RationaleWorkerRequest): RationaleDelta {
  const errors: string[] = [];
  const root = record(value, "response", errors);
  if (!root) throwInvalidDelta(errors);
  exactKeys(root!, ["protocol", "summary", "rationales", "identityDecisions", "dispositions", "relations"], "response", errors);
  if (root!.protocol !== RATIONALE_DELTA_PROTOCOL) {
    errors.push(`response.protocol must equal ${RATIONALE_DELTA_PROTOCOL}.`);
  }
  checkLine(root!.summary, "response.summary", 240, errors);
  const rawRationales = list(root!.rationales, "response.rationales", errors).flatMap((item, index) =>
    parseRationale(item, index, errors)
  );
  const identityDecisions = list(root!.identityDecisions, "response.identityDecisions", errors)
    .flatMap((item, index) => parseIdentityDecision(item, index, errors));
  const dispositions = list(root!.dispositions, "response.dispositions", errors).flatMap((item, index) =>
    parseDisposition(item, index, errors)
  );
  const relationErrors: string[] = [];
  const relations = parseRationaleRelations(root!.relations, request, rawRationales, relationErrors);

  if (rawRationales.length > 16) errors.push("response.rationales must contain at most 16 entries.");
  uniqueParsed(rawRationales, (item) => item.localId, "response.rationales localId", errors);
  uniqueParsed(
    rawRationales.filter((item) => item.identityRef),
    (item) => item.identityRef,
    "response.rationales identityRef",
    errors,
  );
  const signalById = new Map(request.signals.map((signal) => [signal.id, signal]));
  const intentIds = new Set(request.intents.map((intent) => intent.id));
  const slotIds = new Set(request.skeleton.slots.map((slot) => slot.id));
  const candidates = new Set(request.identityCandidates.map((candidate) => candidate.id));
  const rationaleByRef = new Map<string, RawRationale>();
  const claimOwners = new Map<string, string>();

  for (const [index, rationale] of rawRationales.entries()) {
    const path = `response.rationales[${index}]`;
    if (rationale.identityRef && !candidates.has(rationale.identityRef)) {
      errors.push(`${path}.identityRef is not a supplied identity candidate.`);
    }
    const rationaleRef = rationale.identityRef || rationale.localId;
    if (rationaleByRef.has(rationaleRef)) errors.push(`${path} repeats rationale identity ${rationaleRef}.`);
    rationaleByRef.set(rationaleRef, rationale);
    const signals = rationale.signalIds.flatMap((id) => {
      const signal = signalById.get(id);
      if (!signal) errors.push(`${path}.signalIds references unknown signal ${id}.`);
      return signal ? [signal] : [];
    });
    const primarySignal = signalById.get(rationale.primarySignalId);
    if (!primarySignal) {
      errors.push(`${path}.primarySignalId references an unknown signal.`);
    } else if (!rationale.signalIds.includes(rationale.primarySignalId)) {
      errors.push(`${path}.primarySignalId must also appear in signalIds.`);
    } else if (primarySignal.role !== "claim") {
      errors.push(`${path}.primarySignalId must identify a claim-role signal.`);
    }
    const claimSignals = signals.filter((signal) => signal.role === "claim");
    const claimKeys = new Set(claimSignals.map((signal) => signal.claimKey));
    if (claimKeys.size > 1) {
      errors.push(`${path} combines independently reviewable claim-role signals; split them into separate Rationales.`);
    }
    for (const claimKey of claimKeys) {
      const owner = claimOwners.get(claimKey);
      if (owner && owner !== rationaleRef) {
        errors.push(`${path} duplicates claimKey ${claimKey} already assigned to ${owner}.`);
      }
      claimOwners.set(claimKey, rationaleRef);
    }
    rationale.intentIds.forEach((id) => {
      if (!intentIds.has(id)) errors.push(`${path}.intentIds references unknown Intent ${id}.`);
    });
    rationale.slots.forEach((slot) => {
      if (!slotIds.has(slot.slotId)) errors.push(`${path}.slots references unknown slot ${slot.slotId}.`);
    });
    if (rationale.slots.length > 1) errors.push(`${path}.slots must contain at most one Slot.`);
  }

  const decisionCounts = new Map<string, number>();
  for (const [index, decision] of identityDecisions.entries()) {
    const path = `response.identityDecisions[${index}]`;
    if (!candidates.has(decision.identityRef)) errors.push(`${path}.identityRef is not a supplied identity candidate.`);
    decisionCounts.set(decision.identityRef, (decisionCounts.get(decision.identityRef) ?? 0) + 1);
    const proposed = rawRationales.find((item) => item.identityRef === decision.identityRef);
    if (decision.action === "revise" && !proposed) errors.push(`${path} marks revise without a proposed Rationale revision.`);
    if (decision.action !== "revise" && proposed) errors.push(`${path} conflicts with a proposed Rationale revision.`);
    decision.signalIds.forEach((id) => {
      if (!signalById.has(id)) errors.push(`${path}.signalIds references unknown signal ${id}.`);
    });
    if (decision.action === "remove" && decision.signalIds.length === 0) {
      errors.push(`${path}.remove requires fresh signalIds.`);
    }
  }
  for (const candidate of request.identityCandidates) {
    const count = decisionCounts.get(candidate.id) ?? 0;
    if (count !== 1) errors.push(`identity candidate ${candidate.id} must have exactly one decision; received ${count}.`);
  }

  const dispositionBySignal = new Map<string, RationaleDisposition>();
  for (const [index, disposition] of dispositions.entries()) {
    const path = `response.dispositions[${index}]`;
    if (!signalById.has(disposition.signalId)) errors.push(`${path}.signalId is unknown.`);
    if (dispositionBySignal.has(disposition.signalId)) errors.push(`${path}.signalId is dispositioned more than once.`);
    dispositionBySignal.set(disposition.signalId, disposition);
    if (disposition.disposition === "rationale") {
      const rationale = rationaleByRef.get(disposition.rationaleRef);
      if (!rationale) errors.push(`${path}.rationaleRef does not identify a proposed Rationale.`);
      else if (!rationale.signalIds.includes(disposition.signalId)) {
        errors.push(`${path}.signalId is not cited by its Rationale.`);
      }
    } else if (disposition.rationaleRef !== "") {
      errors.push(`${path}.rationaleRef must be empty for ${disposition.disposition}.`);
    }
  }
  for (const signal of request.signals) {
    if (!dispositionBySignal.has(signal.id)) errors.push(`signal ${signal.id} is not dispositioned.`);
  }
  for (const [index, rationale] of rawRationales.entries()) {
    const rationaleRef = rationale.identityRef || rationale.localId;
    for (const signalId of rationale.signalIds) {
      const disposition = dispositionBySignal.get(signalId);
      if (disposition?.disposition !== "rationale" || disposition.rationaleRef !== rationaleRef) {
        errors.push(`response.rationales[${index}].signalIds includes ${signalId} without a matching rationale disposition.`);
      }
    }
  }
  if (errors.length > 0) throwInvalidDelta(errors);

  const rationales = rawRationales.map((rationale) => {
    const signals = rationale.signalIds.map((id) => signalById.get(id)!);
    return deepFreeze({
      ...rationale,
      attribution: deriveAttribution(signals),
      traceObservationIds: uniqueValues(signals.map((signal) => signal.observationId)),
      evidenceIds: uniqueValues(signals.flatMap((signal) => signal.evidenceIds)),
    });
  });
  return deepFreeze({
    protocol: RATIONALE_DELTA_PROTOCOL,
    summary: root!.summary as string,
    rationales,
    identityDecisions,
    dispositions,
    relations,
    ...(relationErrors.length ? { relationDiagnostics: relationErrors } : {}),
  });
}

function parseRationaleRelations(
  value: unknown,
  request: RationaleWorkerRequest,
  rationales: readonly RawRationale[],
  errors: string[],
): RationaleRelationProposal[] {
  const values = list(value, "response.relations", errors);
  if (values.length > 12) errors.push("response.relations must contain at most 12 entries.");
  const contextKinds = new Map(request.semanticContext.map((item) => [item.entityId, item.entityKind]));
  const localRationales = new Set(rationales.flatMap((item) => [item.localId, ...(item.identityRef ? [item.identityRef] : [])]));
  const signalIds = new Set(request.signals.map((item) => item.id));
  return values.flatMap((candidate, index) => {
    const path = `response.relations[${index}]`;
    const item = record(candidate, path, errors);
    if (!item) return [];
    exactKeys(item, ["kind", "fromRef", "toRef", "role", "summary", "signalIds"], path, errors);
    const kind = item.kind;
    const fromRef = item.fromRef;
    const toRef = item.toRef;
    const role = item.role;
    checkToken(fromRef, `${path}.fromRef`, errors);
    checkToken(toRef, `${path}.toRef`, errors);
    checkLine(item.summary, `${path}.summary`, 160, errors, 28);
    const citedSignals = stringList(item.signalIds, `${path}.signalIds`, errors, 1);
    citedSignals.forEach((id) => {
      if (!signalIds.has(id)) errors.push(`${path}.signalIds references unknown signal ${id}.`);
    });
    const fromKind = typeof fromRef === "string"
      ? contextKinds.get(fromRef) ?? (localRationales.has(fromRef) ? "rationale" : undefined)
      : undefined;
    const toKind = typeof toRef === "string"
      ? contextKinds.get(toRef) ?? (localRationales.has(toRef) ? "rationale" : undefined)
      : undefined;
    const valid = kind === "rationale_shapes_outcome"
      ? fromKind === "rationale" && toKind === "outcome" && ["insight", "constraint", "validation"].includes(String(role))
      : kind === "outcome_informs_rationale"
        ? fromKind === "outcome" && toKind === "rationale" && ["informs", "qualifies", "contradicts"].includes(String(role))
        : kind === "rationale_informs_rationale"
          ? fromKind === "rationale" && toKind === "rationale" && ["informs", "qualifies", "contradicts"].includes(String(role))
          : false;
    if (!valid) errors.push(`${path} has incompatible kind, endpoints, or role.`);
    if (fromRef === toRef) errors.push(`${path} cannot relate an entity to itself.`);
    return valid && typeof fromRef === "string" && typeof toRef === "string"
      && typeof role === "string" && typeof item.summary === "string"
      ? [{ kind, fromRef, toRef, role, summary: item.summary, signalIds: citedSignals } as RationaleRelationProposal]
      : [];
  });
}

/**
 * The bounded repair attempt is candidate-fail-closed, not batch-fail-closed.
 * Each independently valid Rationale survives; malformed candidates and their
 * unclaimed signals become explicit unresolved dispositions.
 */
function normalizePartialDelta(
  value: unknown,
  request: RationaleWorkerRequest,
): RationaleDelta {
  const root = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const candidates = Array.isArray(root.rationales) ? root.rationales : [];
  const accepted: unknown[] = [];
  for (const candidate of candidates) {
    const trial = partialEnvelope(root, [...accepted, candidate], request);
    try {
      normalizeDeltaStrict(trial, request);
      accepted.push(candidate);
    } catch {
      // Candidate evidence remains visible through an unresolved disposition.
    }
  }
  const repaired = partialEnvelope(root, accepted, request);
  const normalized = normalizeDeltaStrict(repaired, request);
  const rejected = candidates.length - accepted.length;
  return deepFreeze({
    ...normalized,
    summary: rejected > 0
      ? `Accepted ${accepted.length} Rationale candidate(s); preserved ${rejected} rejected candidate(s) as unresolved.`
      : normalized.summary,
  });
}

function partialEnvelope(
  root: Record<string, unknown>,
  rationales: readonly unknown[],
  request: RationaleWorkerRequest,
): Record<string, unknown> {
  const originalDecisions = Array.isArray(root.identityDecisions)
    ? root.identityDecisions.filter((item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item)
      )
    : [];
  const originalDispositions = Array.isArray(root.dispositions)
    ? root.dispositions.filter((item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item)
      )
    : [];
  const acceptedBySignal = new Map<string, string>();
  const acceptedByIdentity = new Map<string, Record<string, unknown>>();
  for (const candidate of rationales) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    const localId = typeof record.localId === "string" ? record.localId : "";
    const identityRef = typeof record.identityRef === "string" ? record.identityRef : "";
    const ref = identityRef || localId;
    if (identityRef) acceptedByIdentity.set(identityRef, record);
    if (!Array.isArray(record.signalIds)) continue;
    for (const id of record.signalIds) {
      if (typeof id === "string" && !acceptedBySignal.has(id)) acceptedBySignal.set(id, ref);
    }
  }
  const originalDispositionBySignal = new Map(originalDispositions.flatMap((item) =>
    typeof item.signalId === "string" ? [[item.signalId, item] as const] : []
  ));
  const dispositions = request.signals.map((signal) => {
    const rationaleRef = acceptedBySignal.get(signal.id);
    if (rationaleRef) {
      return {
        signalId: signal.id,
        disposition: "rationale",
        rationaleRef,
        note: "Accepted candidate cites this signal.",
      };
    }
    const original = originalDispositionBySignal.get(signal.id);
    if (
      original
      && (original.disposition === "context" || original.disposition === "routine" || original.disposition === "unresolved")
      && original.rationaleRef === ""
      && typeof original.note === "string"
    ) return original;
    return {
      signalId: signal.id,
      disposition: "unresolved",
      rationaleRef: "",
      note: "No independently valid Rationale candidate claimed this signal.",
    };
  });
  const originalDecisionByIdentity = new Map(originalDecisions.flatMap((item) =>
    typeof item.identityRef === "string" ? [[item.identityRef, item] as const] : []
  ));
  const identityDecisions = request.identityCandidates.map((candidate) => {
    const accepted = acceptedByIdentity.get(candidate.id);
    if (accepted) {
      return {
        identityRef: candidate.id,
        action: "revise",
        reason: typeof accepted.changeReason === "string"
          ? accepted.changeReason
          : "Accepted evidence revises this Rationale.",
        signalIds: Array.isArray(accepted.signalIds)
          ? accepted.signalIds.filter((id): id is string => typeof id === "string")
          : [],
      };
    }
    const original = originalDecisionByIdentity.get(candidate.id);
    if (
      original
      && (original.action === "remove" || original.action === "unchanged")
      && typeof original.reason === "string"
      && Array.isArray(original.signalIds)
    ) return original;
    return {
      identityRef: candidate.id,
      action: "unchanged",
      reason: "No independently valid revision or explicit retraction was accepted.",
      signalIds: [],
    };
  });
  return {
    protocol: RATIONALE_DELTA_PROTOCOL,
    summary: typeof root.summary === "string" && root.summary.trim()
      ? root.summary
      : "Partially accepted independently valid Rationale candidates.",
    rationales: [...rationales],
    identityDecisions,
    dispositions,
    relations: [],
  };
}

function parseRationale(value: unknown, index: number, errors: string[]): RawRationale[] {
  const path = `response.rationales[${index}]`;
  const item = record(value, path, errors);
  if (!item) return [];
  exactKeys(item, [
    "localId", "identityRef", "title", "statement", "changeReason",
    "primarySignalId", "signalIds", "intentIds", "slots",
  ], path, errors);
  checkToken(item.localId, `${path}.localId`, errors);
  if (typeof item.identityRef !== "string") errors.push(`${path}.identityRef must be a string.`);
  checkLine(item.title, `${path}.title`, 56, errors, 8);
  checkLine(item.statement, `${path}.statement`, 160, errors, 28);
  checkLine(item.changeReason, `${path}.changeReason`, 160, errors, 28);
  checkToken(item.primarySignalId, `${path}.primarySignalId`, errors);
  const signalIds = stringList(item.signalIds, `${path}.signalIds`, errors, 1);
  const intentIds = stringList(item.intentIds, `${path}.intentIds`, errors);
  const slots = list(item.slots, `${path}.slots`, errors).flatMap((slot, slotIndex) => {
    const slotPath = `${path}.slots[${slotIndex}]`;
    const candidate = record(slot, slotPath, errors);
    if (!candidate) return [];
    exactKeys(candidate, ["slotId", "slotContribution"], slotPath, errors);
    checkToken(candidate.slotId, `${slotPath}.slotId`, errors);
    checkLine(candidate.slotContribution, `${slotPath}.slotContribution`, 160, errors, 28);
    return typeof candidate.slotId === "string" && typeof candidate.slotContribution === "string"
      ? [{ slotId: candidate.slotId, slotContribution: candidate.slotContribution }]
      : [];
  });
  uniqueParsed(slots, (slot) => slot.slotId, `${path}.slots`, errors);
  if (errors.some((error) => error.startsWith(path))) return [];
  return [{
    localId: item.localId as string,
    identityRef: item.identityRef as string,
    title: item.title as string,
    statement: item.statement as string,
    changeReason: item.changeReason as string,
    primarySignalId: item.primarySignalId as string,
    signalIds,
    intentIds,
    slots,
  }];
}

function parseIdentityDecision(
  value: unknown,
  index: number,
  errors: string[],
): RationaleIdentityDecision[] {
  const path = `response.identityDecisions[${index}]`;
  const item = record(value, path, errors);
  if (!item) return [];
  exactKeys(item, ["identityRef", "action", "reason", "signalIds"], path, errors);
  checkToken(item.identityRef, `${path}.identityRef`, errors);
  if (item.action !== "revise" && item.action !== "remove" && item.action !== "unchanged") {
    errors.push(`${path}.action is invalid.`);
  }
  checkLine(item.reason, `${path}.reason`, 160, errors, 28);
  const signalIds = stringList(item.signalIds, `${path}.signalIds`, errors);
  if (errors.some((error) => error.startsWith(path))) return [];
  return [{
    identityRef: item.identityRef as string,
    action: item.action as RationaleIdentityDecision["action"],
    reason: item.reason as string,
    signalIds,
  }];
}

function parseDisposition(value: unknown, index: number, errors: string[]): RationaleDisposition[] {
  const path = `response.dispositions[${index}]`;
  const item = record(value, path, errors);
  if (!item) return [];
  exactKeys(item, ["signalId", "disposition", "rationaleRef", "note"], path, errors);
  checkToken(item.signalId, `${path}.signalId`, errors);
  if (!DISPOSITIONS.has(item.disposition as RationaleSignalDisposition)) {
    errors.push(`${path}.disposition is invalid.`);
  }
  if (typeof item.rationaleRef !== "string") errors.push(`${path}.rationaleRef must be a string.`);
  checkLine(item.note, `${path}.note`, 160, errors, 28);
  if (errors.some((error) => error.startsWith(path))) return [];
  return [{
    signalId: item.signalId as string,
    disposition: item.disposition as RationaleSignalDisposition,
    rationaleRef: item.rationaleRef as string,
    note: item.note as string,
  }];
}

function deriveAttribution(signals: readonly RationaleSignal[]): RationaleAttribution {
  const authorities = new Set(signals.map((signal) => signal.authority));
  const expressed = authorities.has("agent_expression");
  const independentlyObserved = authorities.has("workspace_observation")
    || authorities.has("execution_result");
  if (expressed && independentlyObserved) return "corroborated";
  if (expressed) return "agent_declared";
  return "curator_inferred";
}

function traceContainsToolUse(value: RationaleJsonValue): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(traceContainsToolUse);
  const type = typeof value.type === "string" ? value.type.toLowerCase() : "";
  const itemType = value.item && typeof value.item === "object" && !Array.isArray(value.item)
    && typeof value.item.type === "string" ? value.item.type.toLowerCase() : "";
  if (TOOL_EVENT_TYPES.has(type) || TOOL_EVENT_TYPES.has(itemType)) return true;
  return Object.values(value).some(traceContainsToolUse);
}

function record(value: unknown, path: string, errors: string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    errors.push(`${path} must be an object.`);
    return undefined;
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, path: string, errors: string[]): unknown[] {
  if (!Array.isArray(value)) {
    errors.push(`${path} must be an array.`);
    return [];
  }
  return value;
}

function stringList(value: unknown, path: string, errors: string[], min = 0): string[] {
  const values = list(value, path, errors);
  if (!values.every((item) => typeof item === "string" && item.trim())) {
    errors.push(`${path} must contain only non-empty strings.`);
    return [];
  }
  if (values.length < min) errors.push(`${path} must contain at least ${min} entries.`);
  if (new Set(values).size !== values.length) errors.push(`${path} must not contain duplicates.`);
  return values as string[];
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  errors: string[],
): void {
  const expected = new Set(allowed);
  Object.keys(value).forEach((key) => {
    if (!expected.has(key)) errors.push(`${path}.${key} is not allowed.`);
  });
  allowed.forEach((key) => {
    if (!(key in value)) errors.push(`${path}.${key} is required.`);
  });
}

function checkToken(value: unknown, path: string, errors: string[]): void {
  if (typeof value !== "string" || !value.trim() || /\r|\n/u.test(value)) {
    errors.push(`${path} must be a non-empty single-line string.`);
  }
}

function checkLine(
  value: unknown,
  path: string,
  characterLimit: number,
  errors: string[],
  wordLimit?: number,
): void {
  checkToken(value, path, errors);
  if (typeof value !== "string") return;
  if ([...value].length > characterLimit) errors.push(`${path} exceeds ${characterLimit} characters.`);
  const words = value.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/gu)?.length ?? 0;
  if (wordLimit !== undefined && words > wordLimit) errors.push(`${path} exceeds ${wordLimit} English words.`);
}

function requireToken(value: string, path: string): void {
  const errors: string[] = [];
  checkToken(value, path, errors);
  if (errors.length > 0) invalidRequest(errors.join(" "));
}

function requireLine(value: string, path: string, characterLimit: number): void {
  const errors: string[] = [];
  checkLine(value, path, characterLimit, errors);
  if (errors.length > 0) invalidRequest(errors.join(" "));
}

function uniqueStrings(values: readonly string[], path: string): void {
  const errors: string[] = [];
  values.forEach((value, index) => checkToken(value, `${path}[${index}]`, errors));
  if (new Set(values).size !== values.length) errors.push(`${path} must not contain duplicates.`);
  if (errors.length > 0) invalidRequest(errors.join(" "));
}

function uniqueBy<T>(values: readonly T[], key: (value: T) => string, path: string): void {
  if (new Set(values.map(key)).size !== values.length) invalidRequest(`${path} contains duplicate identities.`);
}

function uniqueParsed<T>(
  values: readonly T[],
  key: (value: T) => string,
  path: string,
  errors: string[],
): void {
  if (new Set(values.map(key)).size !== values.length) errors.push(`${path} contains duplicates.`);
}

function uniqueValues(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function invalidRequest(message: string): never {
  throw new RationaleWorkerError("invalid_request", message);
}

function throwInvalidDelta(errors: readonly string[]): never {
  throw new RationaleWorkerError("invalid_delta", errors.join(" ") || "Rationale delta is invalid.");
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  Object.values(value).forEach((child) => deepFreeze(child));
  return value;
}

const DISPOSITIONS = new Set<RationaleSignalDisposition>([
  "rationale", "context", "routine", "unresolved",
]);
const AUTHORITIES = new Set<RationaleSignalAuthority>([
  "agent_expression", "workspace_observation", "execution_result", "runtime_diagnostic",
]);
const TOOL_EVENT_TYPES = new Set([
  "tool_call", "tool_result", "function_call", "mcp_tool_call", "command_execution",
  "web_search", "image_generation", "computer_initialize_state",
]);
