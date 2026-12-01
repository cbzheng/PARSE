import { createHash } from "node:crypto";

import {
  WorkspaceResourceCatalog,
  type ResourceAvailability,
  type ResourceVersion,
} from "./resource-lineage";

// Presentation no longer classifies an Outcome into a semantic template. The
// renderer shows the physical resource (table/webpage/image) or the Outcome
// statement; a presentation is just an evidence-/resource binding with a
// generic role and a media-type-driven preview policy.
export const OUTCOME_PRESENTATION_ROLES = ["primary", "supporting"] as const;

export type OutcomePresentationRole = typeof OUTCOME_PRESENTATION_ROLES[number];

export interface OutcomePresentationBinding {
  role: OutcomePresentationRole;
  logicalResourceId?: string;
  evidenceId?: string;
  label?: string;
}

/** The only presentation decision accepted from the Outcome Worker. */
export interface OutcomePresentationPlan {
  title?: string;
  bindings: OutcomePresentationBinding[];
}

export type OutcomePresentationState = "available" | "partial" | "unavailable";
export type OutcomePreviewMode = "direct" | "metadata_only" | "unavailable";
export type OutcomeContentHint = "image" | "pdf" | "web" | "table" | "text" | "file";

export interface CompiledOutcomeResource {
  role: OutcomePresentationRole;
  label: string;
  logicalResourceId: string;
  resourceVersionId?: string;
  resourceId?: string;
  path?: string;
  sha256?: string;
  mediaType?: string;
  availability: ResourceAvailability;
  previewMode: OutcomePreviewMode;
  contentHint: OutcomeContentHint;
}

export interface OutcomePresentationRevision {
  id: string;
  outcomeId: string;
  /** Semantic Outcome revision remains stable across presentation-only updates. */
  targetRevisionId: string;
  ordinal: number;
  cursor: number;
  title: string;
  state: OutcomePresentationState;
  /**
   * Normalized semantic bindings retained for the next presentation-only
   * revision. `resources` cannot represent evidence-only bindings, so it is
   * not a lossless carry-forward source by itself.
   */
  bindings?: OutcomePresentationBinding[];
  resources: CompiledOutcomeResource[];
  evidenceIds: string[];
  supersedesId?: string;
  fallbackReason?: string;
}

export interface CompileOutcomePresentationOptions {
  outcomeId: string;
  targetRevisionId: string;
  cursor: number;
  plan: OutcomePresentationPlan | unknown;
  catalog: WorkspaceResourceCatalog;
  previous?: OutcomePresentationRevision;
}

export interface CompileOutcomePresentationResult {
  presentation: OutcomePresentationRevision;
  changed: boolean;
  warnings: string[];
}

const PPTX_MEDIA_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.ms-powerpoint",
]);
const IMAGE_MEDIA_TYPES = new Set([
  "image/png", "image/jpeg", "image/webp", "image/svg+xml", "image/gif",
]);
const TABLE_MEDIA_TYPES = new Set([
  "text/csv", "text/tab-separated-values",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

/**
 * Compile a model-selected template into a bounded, renderer-safe revision.
 * The compiler owns validation and always resolves a binding to its latest
 * captured resource version at or before the supplied cursor.
 */
export function compileOutcomePresentation(
  options: CompileOutcomePresentationOptions,
): CompileOutcomePresentationResult {
  validIdentity(options.outcomeId, "outcomeId");
  validIdentity(options.targetRevisionId, "targetRevisionId");
  validCursor(options.cursor);

  const parsed = parsePlan(options.plan);
  const warnings = [...parsed.warnings];
  const evidenceIds = unique(parsed.bindings.flatMap((binding) => binding.evidenceId ? [binding.evidenceId] : []));
  const resources = parsed.bindings.flatMap((binding) => {
    if (!binding.logicalResourceId) return [];
    const bound = { ...binding, logicalResourceId: binding.logicalResourceId };
    const version = options.catalog.resolve(bound.logicalResourceId, options.cursor);
    if (!version) {
      warnings.push(`Unknown logical resource ${bound.logicalResourceId}.`);
      return [missingResource(bound)];
    }
    return [compileResource(bound, version)];
  });
  const state = presentationState(resources, parsed.bindings);
  const title = parsed.title ?? "Outcome resources";
  const semanticBody = {
    outcomeId: options.outcomeId,
    targetRevisionId: options.targetRevisionId,
    title,
    state,
    bindings: parsed.bindings.map((binding) => ({ ...binding })),
    resources,
    evidenceIds,
    ...(parsed.fallbackReason ? { fallbackReason: parsed.fallbackReason } : {}),
  };
  const fingerprint = digest(JSON.stringify(semanticBody));
  if (options.previous && presentationFingerprint(options.previous) === fingerprint) {
    return { presentation: options.previous, changed: false, warnings };
  }
  const ordinal = (options.previous?.ordinal ?? 0) + 1;
  const presentation: OutcomePresentationRevision = Object.freeze({
    id: `outcome-presentation-${fingerprint.slice(0, 24)}`,
    ...semanticBody,
    ordinal,
    cursor: options.cursor,
    ...(options.previous ? { supersedesId: options.previous.id } : {}),
  });
  return { presentation, changed: true, warnings };
}

interface ParsedPlan {
  title?: string;
  bindings: OutcomePresentationBinding[];
  fallbackReason?: string;
  warnings: string[];
}

function parsePlan(value: unknown): ParsedPlan {
  const warnings: string[] = [];
  if (!isRecord(value)) {
    return fallbackPlan([], "Presentation plan is not an object.");
  }
  const title = boundedString(value.title, 80);
  if (value.title !== undefined && !title) warnings.push("Presentation title was omitted because it is invalid.");
  const rawBindings = Array.isArray(value.bindings) ? value.bindings.slice(0, 24) : [];
  const bindings = rawBindings.flatMap((binding, index) => {
    const parsed = parseBinding(binding);
    if (!parsed) warnings.push(`Binding ${index} is invalid.`);
    return parsed ? [parsed] : [];
  });
  if (!Array.isArray(value.bindings) || value.bindings.length === 0) {
    return fallbackPlan(bindings, "Presentation plan has no bindings.", warnings, title);
  }
  if (bindings.length !== rawBindings.length) {
    return fallbackPlan(bindings, "One or more presentation bindings are invalid.", warnings, title);
  }
  return { ...(title ? { title } : {}), bindings, warnings };
}

function fallbackPlan(
  bindings: readonly OutcomePresentationBinding[],
  reason: string,
  warnings: string[] = [],
  title?: string,
): ParsedPlan {
  return {
    ...(title ? { title } : {}),
    bindings: bindings.map((binding) => ({ ...binding })),
    fallbackReason: reason,
    warnings: [...warnings, reason],
  };
}

function parseBinding(value: unknown): OutcomePresentationBinding | undefined {
  if (!isRecord(value) || !isRole(value.role)) return undefined;
  const logicalResourceId = boundedString(value.logicalResourceId, 160);
  const evidenceId = boundedString(value.evidenceId, 160);
  const label = boundedString(value.label, 80);
  if (!logicalResourceId && !evidenceId) return undefined;
  return {
    role: value.role,
    ...(logicalResourceId ? { logicalResourceId } : {}),
    ...(evidenceId ? { evidenceId } : {}),
    ...(label ? { label } : {}),
  };
}

function compileResource(
  binding: OutcomePresentationBinding & { logicalResourceId: string },
  version: ResourceVersion,
): CompiledOutcomeResource {
  const mediaType = version.mediaType?.toLowerCase();
  const storedResource = /^resource-[a-f0-9]{24,64}$/.test(version.resourceId ?? "");
  const preview = previewPolicy(
    mediaType,
    version.availability,
    storedResource,
  );
  return {
    role: binding.role,
    label: binding.label ?? leafLabel(version.path),
    logicalResourceId: binding.logicalResourceId,
    resourceVersionId: version.id,
    ...(version.resourceId ? { resourceId: version.resourceId } : {}),
    path: version.path,
    ...(version.sha256 ? { sha256: version.sha256 } : {}),
    ...(mediaType ? { mediaType } : {}),
    availability: version.availability,
    previewMode: preview.mode,
    contentHint: preview.hint,
  };
}

function missingResource(
  binding: OutcomePresentationBinding & { logicalResourceId: string },
): CompiledOutcomeResource {
  return {
    role: binding.role,
    label: binding.label ?? "Unavailable resource",
    logicalResourceId: binding.logicalResourceId,
    availability: "unavailable",
    previewMode: "unavailable",
    contentHint: "file",
  };
}

function previewPolicy(
  mediaType: string | undefined,
  availability: ResourceAvailability,
  storedResource: boolean,
): { mode: OutcomePreviewMode; hint: OutcomeContentHint } {
  if (availability === "unavailable") return { mode: "unavailable", hint: contentHint(mediaType) };
  if (!storedResource) return { mode: "metadata_only", hint: contentHint(mediaType) };
  if (mediaType && PPTX_MEDIA_TYPES.has(mediaType)) {
    return { mode: "metadata_only", hint: "file" };
  }
  if (mediaType && IMAGE_MEDIA_TYPES.has(mediaType)) return { mode: "direct", hint: "image" };
  // The loopback /resources broker currently serves bounded text diffs and
  // images only. HTML needs the existing multi-file /previews bundle, while
  // PDF/table bodies need dedicated safe brokers. Preserve their lineage as
  // metadata instead of advertising a URL that will return 415.
  if (mediaType === "application/pdf") return { mode: "metadata_only", hint: "pdf" };
  if (mediaType === "text/html") return { mode: "metadata_only", hint: "web" };
  if (mediaType && TABLE_MEDIA_TYPES.has(mediaType)) return { mode: "metadata_only", hint: "table" };
  if (mediaType?.startsWith("text/")) return { mode: "metadata_only", hint: "text" };
  return { mode: "metadata_only", hint: "file" };
}

function contentHint(mediaType: string | undefined): OutcomeContentHint {
  if (mediaType && IMAGE_MEDIA_TYPES.has(mediaType)) return "image";
  if (mediaType === "application/pdf") return "pdf";
  if (mediaType === "text/html") return "web";
  if (mediaType && TABLE_MEDIA_TYPES.has(mediaType)) return "table";
  if (mediaType?.startsWith("text/")) return "text";
  return "file";
}

function presentationState(
  resources: readonly CompiledOutcomeResource[],
  bindings: readonly OutcomePresentationBinding[],
): OutcomePresentationState {
  if (bindings.length === 0) return "unavailable";
  const availableResources = resources.filter((resource) => resource.availability === "available").length;
  const evidenceOnly = bindings.filter((binding) => !binding.logicalResourceId && binding.evidenceId).length;
  if (availableResources + evidenceOnly === bindings.length) return "available";
  return availableResources + evidenceOnly > 0 ? "partial" : "unavailable";
}

function presentationFingerprint(presentation: OutcomePresentationRevision): string {
  return digest(JSON.stringify({
    outcomeId: presentation.outcomeId,
    targetRevisionId: presentation.targetRevisionId,
    title: presentation.title,
    state: presentation.state,
    bindings: presentation.bindings,
    resources: presentation.resources,
    evidenceIds: presentation.evidenceIds,
    ...(presentation.fallbackReason ? { fallbackReason: presentation.fallbackReason } : {}),
  }));
}

function leafLabel(path: string): string {
  return path.split("/").at(-1) ?? path;
}

function isRole(value: unknown): value is OutcomePresentationRole {
  return typeof value === "string" && (OUTCOME_PRESENTATION_ROLES as readonly string[]).includes(value);
}

function boundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && [...trimmed].length <= max ? trimmed : undefined;
}

function validIdentity(value: string, field: string): void {
  if (!boundedString(value, 160)) throw new Error(`${field} must be a non-empty bounded string.`);
}

function validCursor(cursor: number): void {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("Presentation cursor must be a non-negative safe integer.");
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
