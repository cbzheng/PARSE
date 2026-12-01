import { createHash } from "node:crypto";

/** Authority describes what a trace item can establish, independent of its channel. */
export type RationaleSignalAuthority =
  | "agent_expression"
  | "workspace_observation"
  | "execution_result"
  | "runtime_diagnostic";

/**
 * A claim can own Rationale identity. Support can ground or qualify that claim,
 * but must never be promoted into a standalone metacognitive statement merely
 * because a structured file contains many rows or fields.
 */
export type RationaleSignalRole = "claim" | "support";

/**
 * Hard bound on one facet excerpt. Exceeding it rejects the entire request, so
 * the request builder's per-facet excerpt share must never be raised past it.
 */
export const RATIONALE_FACET_EXCERPT_MAX_CHARS = 4096;

/**
 * One independently dispositionable facet prepared by the deterministic router.
 * Facets with the same claimKey may jointly support one Rationale; different
 * claimKeys must remain independently reviewable.
 */
export interface RationaleFacetDraft {
  key: string;
  claimKey: string;
  role: RationaleSignalRole;
  summary: string;
  excerpt?: string;
}

/** One trace source may expose several independently meaningful facets. */
export interface RationaleSignalSource {
  /** Stable trace/resource identity; unlike content hashes, this survives revisions. */
  sourceId: string;
  observationId: string;
  cursor: number;
  authority: RationaleSignalAuthority;
  evidenceIds: readonly string[];
  facets: readonly RationaleFacetDraft[];
}

/** The bounded, stable unit crossing the Rationale Worker seam. */
export interface RationaleSignal {
  id: string;
  sourceId: string;
  observationId: string;
  cursor: number;
  authority: RationaleSignalAuthority;
  role: RationaleSignalRole;
  evidenceIds: readonly string[];
  facetKey: string;
  claimKey: string;
  summary: string;
  excerpt?: string;
}

/**
 * Turn routed trace facets into stable signals without interpreting their
 * meaning. Identity depends on sourceId + facet key, never mutable prose.
 */
export function createRationaleSignals(
  sources: readonly RationaleSignalSource[],
): readonly RationaleSignal[] {
  const sourceIds = new Set<string>();
  const signalIds = new Set<string>();
  const signals: RationaleSignal[] = [];

  for (const [sourceIndex, source] of sources.entries()) {
    const sourcePath = `sources[${sourceIndex}]`;
    requireStableToken(source.sourceId, `${sourcePath}.sourceId`);
    requireStableToken(source.observationId, `${sourcePath}.observationId`);
    if (!Number.isSafeInteger(source.cursor) || source.cursor < 0) {
      throw new RationaleSignalError(`${sourcePath}.cursor must be a non-negative safe integer.`);
    }
      if (!AUTHORITIES.has(source.authority)) {
      throw new RationaleSignalError(`${sourcePath}.authority is not supported.`);
    }
    if (sourceIds.has(source.sourceId)) {
      throw new RationaleSignalError(`${sourcePath}.sourceId must be unique within one batch.`);
    }
    sourceIds.add(source.sourceId);
    const evidenceIds = uniqueTokens(source.evidenceIds, `${sourcePath}.evidenceIds`);
    if (source.facets.length === 0) {
      throw new RationaleSignalError(`${sourcePath}.facets must contain at least one bounded facet.`);
    }
    const facetKeys = new Set<string>();
    for (const [facetIndex, facet] of source.facets.entries()) {
      const facetPath = `${sourcePath}.facets[${facetIndex}]`;
      requireStableToken(facet.key, `${facetPath}.key`);
      requireStableToken(facet.claimKey, `${facetPath}.claimKey`);
      requireBoundedLine(facet.summary, `${facetPath}.summary`, 240);
      if (facet.excerpt !== undefined) requireBoundedText(facet.excerpt, `${facetPath}.excerpt`, RATIONALE_FACET_EXCERPT_MAX_CHARS);
      if (facetKeys.has(facet.key)) {
        throw new RationaleSignalError(`${facetPath}.key must be unique within its source.`);
      }
      if (!ROLES.has(facet.role)) {
        throw new RationaleSignalError(`${facetPath}.role is not supported.`);
      }
      facetKeys.add(facet.key);
      const id = stableRationaleSignalId(source.sourceId, facet.key);
      if (signalIds.has(id)) {
        throw new RationaleSignalError(`${facetPath} produced a duplicate stable signal id.`);
      }
      signalIds.add(id);
      signals.push(deepFreeze({
        id,
        sourceId: source.sourceId,
        observationId: source.observationId,
        cursor: source.cursor,
        authority: source.authority,
        role: facet.role,
        evidenceIds,
        facetKey: facet.key,
        claimKey: facet.claimKey,
        summary: facet.summary.trim(),
        ...(facet.excerpt === undefined ? {} : { excerpt: facet.excerpt.trim() }),
      }));
    }
  }

  return deepFreeze(signals);
}

export function stableRationaleSignalId(sourceId: string, facetKey: string): string {
  requireStableToken(sourceId, "sourceId");
  requireStableToken(facetKey, "facetKey");
  const digest = createHash("sha256")
    .update(`${sourceId.normalize("NFKC")}\u0000${facetKey.normalize("NFKC")}`)
    .digest("hex")
    .slice(0, 20);
  return `rationale-signal-${digest}`;
}

export class RationaleSignalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RationaleSignalError";
  }
}

const AUTHORITIES = new Set<RationaleSignalAuthority>([
  "agent_expression",
  "workspace_observation",
  "execution_result",
  "runtime_diagnostic",
]);

const ROLES = new Set<RationaleSignalRole>(["claim", "support"]);

function uniqueTokens(values: readonly string[], path: string): readonly string[] {
  const normalized = values.map((value, index) => {
    requireStableToken(value, `${path}[${index}]`);
    return value;
  });
  if (new Set(normalized).size !== normalized.length) {
    throw new RationaleSignalError(`${path} must not contain duplicates.`);
  }
  return deepFreeze(normalized);
}

function requireStableToken(value: string, path: string): void {
  if (typeof value !== "string" || !value.trim() || /\r|\n/u.test(value)) {
    throw new RationaleSignalError(`${path} must be a non-empty single-line string.`);
  }
  if ([...value].length > 160) {
    throw new RationaleSignalError(`${path} must contain at most 160 characters.`);
  }
}

function requireBoundedLine(value: string, path: string, limit: number): void {
  requireBoundedText(value, path, limit);
  if (/\r|\n/u.test(value)) {
    throw new RationaleSignalError(`${path} must be a single line.`);
  }
}

function requireBoundedText(value: string, path: string, limit: number): void {
  if (typeof value !== "string" || !value.trim()) {
    throw new RationaleSignalError(`${path} must be non-empty.`);
  }
  if ([...value].length > limit) {
    throw new RationaleSignalError(`${path} must contain at most ${limit} characters.`);
  }
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  Object.values(value).forEach((child) => deepFreeze(child));
  return value;
}
