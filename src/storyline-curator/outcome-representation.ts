import { createHash } from "node:crypto";
import { posix } from "node:path";

import {
  extractRepresentationCandidates,
  readRepresentationCandidates,
  type CapturedRepresentationCandidate,
} from "./representation-candidates";
import type {
  OutcomeRepresentation,
  OutcomeRepresentationRole,
  EvidenceAtom,
  ProposedOutcomeRepresentation,
  ProposedEvidenceLink,
} from "./types";

const MAX_REPRESENTATIONS_PER_REVISION = 4;
const MAX_TITLE_CODE_POINTS = 80;
const MAX_FILE_ENTRIES = 12;
const MAX_PIPELINE_STEPS = 6;
const MAX_PIPELINE_LABEL_CODE_POINTS = 48;
const MAX_UI_REGIONS = 5;
const MAX_UI_INTERACTIONS = 4;
const MAX_PREVIEW_FILES = 32;
const MAX_PREVIEW_BYTES = 10 * 1024 * 1024;
const MAX_PREVIEW_ENTRY_BYTES = 1024 * 1024;
const SAFE_IMAGE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/svg+xml",
]);
const SAFE_PREVIEW_MEDIA_TYPES = new Set([
  "text/html",
  "text/css",
  "text/javascript",
  "application/javascript",
  "application/json",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/svg+xml",
]);

export interface BuildOutcomeRepresentationsOptions {
  outcomeId: string;
  targetRevisionId: string;
  discoveredAtCursor: number;
  evidenceLinks: readonly ProposedEvidenceLink[];
  evidenceAtoms: readonly EvidenceAtom[];
  existingRepresentations?: readonly OutcomeRepresentation[];
  proposed?: readonly ProposedOutcomeRepresentation[] | unknown;
}

export interface BuildOutcomeRepresentationsResult {
  representations: OutcomeRepresentation[];
  warnings: string[];
}

/**
 * Compile bounded renderer entities from evidence already associated with an
 * Outcome revision. File-backed forms are rule-derived; higher-level forms
 * may be suggested by the same worker call that curated the Outcome.
 */
export function buildOutcomeRepresentations(
  options: BuildOutcomeRepresentationsOptions,
): BuildOutcomeRepresentationsResult {
  const warnings: string[] = [];
  const linkedIds = new Set(options.evidenceLinks.map((link) => link.atomId));
  const atoms = options.evidenceAtoms.filter((atom) => linkedIds.has(atom.id));
  const candidates: OutcomeRepresentation[] = [];

  for (const atom of atoms) {
    const image = imageRepresentation(options, atom);
    if (image) candidates.push(image);
    const captured = capturedCandidateRepresentations(options, atom);
    candidates.push(...captured);
    if (!captured.some((candidate) => candidate.kind === "table")) {
      const table = tableRepresentation(options, atom);
      if (table) candidates.push(table);
    }
  }

  const preview = webPreviewRepresentation(options, atoms, warnings);
  if (preview) candidates.push(preview);

  const files = fileSetRepresentation(options, atoms);
  if (files) candidates.push(files);

  if (Array.isArray(options.proposed)) {
    for (const [index, proposed] of options.proposed.entries()) {
      const compiled = compileSemanticRepresentation(options, proposed, linkedIds);
      if (typeof compiled === "string") {
        warnings.push(`representations[${index}]: ${compiled}`);
      } else {
        candidates.push(compiled);
      }
    }
  } else if (options.proposed !== undefined) {
    warnings.push("representations must be an array");
  }

  const existingIds = new Set(
    (options.existingRepresentations ?? []).map((representation) => representation.id),
  );
  const deduped = [...new Map(candidates.filter((candidate) =>
    !existingIds.has(candidate.id)
  ).map((candidate) => [
    semanticRepresentationKey(candidate),
    candidate,
  ])).values()];
  const selected = deduped
    .sort(compareRepresentationCandidates)
    .slice(0, MAX_REPRESENTATIONS_PER_REVISION)
    .map((candidate, index) => ({
      ...candidate,
      role: index === 0 ? "primary" as const : "supporting" as const,
    }));
  const lineage: OutcomeRepresentation[] = [...(options.existingRepresentations ?? [])];
  const representations = selected.map((candidate) => {
    const previous = lineage
      .filter((representation) => representation.slotId === candidate.slotId)
      .sort((left, right) => right.version - left.version || right.discoveredAtCursor - left.discoveredAtCursor)
      .at(0);
    const versioned = {
      ...candidate,
      version: (previous?.version ?? 0) + 1,
      ...(previous ? { supersedesId: previous.id } : {}),
    };
    lineage.push(versioned);
    return versioned;
  });
  return { representations, warnings };
}

function imageRepresentation(
  options: BuildOutcomeRepresentationsOptions,
  atom: EvidenceAtom,
): OutcomeRepresentation | undefined {
  if (atom.redacted) return undefined;
  const path = safeRelativePath(atom.locator?.path);
  const mediaType = atom.locator?.mediaType?.toLowerCase();
  const resourceId = snapshotResourceId(atom);
  if (
    !path
    || !mediaType
    || !SAFE_IMAGE_MEDIA_TYPES.has(mediaType)
    || !resourceId
    || atom.metadata?.rendererSnapshotResourceStored !== true
  ) return undefined;
  return withIdentity(options, {
    kind: "image",
    role: "primary",
    title: leafLabel(path),
    evidenceAtomIds: [atom.id],
    resourceId,
    mediaType: mediaType as "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml",
    contentClass: /\b(?:plots?|charts?|graphs?|figures?|visuali[sz]ations?)\b/i.test(path)
      ? "plot"
      : "image",
    sourcePath: path,
  });
}

function capturedCandidateRepresentations(
  options: BuildOutcomeRepresentationsOptions,
  atom: EvidenceAtom,
): OutcomeRepresentation[] {
  const candidates = readRepresentationCandidates(
    atom.metadata?.rendererRepresentationCandidates,
  );
  return candidates.flatMap((candidate) => {
    const sourcePath = safeRelativePath(candidate.sourcePath);
    if (!sourcePath) return [];
    if (candidate.kind === "table") {
      return [withIdentity(options, {
        kind: "table",
        role: "primary",
        title: clip(candidate.title, MAX_TITLE_CODE_POINTS),
        evidenceAtomIds: [atom.id],
        sourcePath,
        columns: candidate.columns,
        rows: candidate.rows,
        totalRows: candidate.totalRows,
        totalColumns: candidate.totalColumns,
        omittedRows: candidate.omittedRows,
        omittedColumns: candidate.omittedColumns,
        sampleStrategy: candidate.sampleStrategy,
        truncated: candidate.omittedRows > 0 || candidate.omittedColumns > 0,
      })];
    }
    return [plotRepresentation(options, atom, candidate, sourcePath)];
  });
}

function plotRepresentation(
  options: BuildOutcomeRepresentationsOptions,
  atom: EvidenceAtom,
  candidate: Extract<CapturedRepresentationCandidate, { kind: "plot" }>,
  sourcePath: string,
): OutcomeRepresentation {
  return withIdentity(options, {
    kind: "plot",
    role: "primary",
    title: clip(candidate.title, MAX_TITLE_CODE_POINTS),
    evidenceAtomIds: [atom.id],
    sourcePath,
    ...(candidate.sourceChartId ? { sourceChartId: candidate.sourceChartId } : {}),
    chartType: candidate.chartType,
    rows: candidate.rows,
    x: candidate.x,
    y: candidate.y,
    ...(candidate.color ? { color: candidate.color } : {}),
    totalRows: candidate.totalRows,
    truncated: candidate.truncated,
  });
}

function tableRepresentation(
  options: BuildOutcomeRepresentationsOptions,
  atom: EvidenceAtom,
): OutcomeRepresentation | undefined {
  if (
    atom.redacted
    || atom.truncated
    || atom.kind !== "file_diff"
    || atom.locator?.mediaType?.toLowerCase() !== "text/csv"
    || atom.metadata?.changeKind !== "add"
    || atom.metadata?.contentDisposition !== "complete_diff"
    || typeof atom.content !== "string"
  ) return undefined;
  const path = safeRelativePath(atom.locator.path);
  if (!path) return undefined;
  const csv = atom.content.split("\n").flatMap((line) => {
    if (line.startsWith("+++") || !line.startsWith("+")) return [];
    return [line.slice(1)];
  }).join("\n");
  const candidate = extractRepresentationCandidates({
    path,
    mediaType: "text/csv",
    text: csv,
  }).find((item) => item.kind === "table");
  if (!candidate || candidate.kind !== "table") return undefined;
  return withIdentity(options, {
    kind: "table",
    role: "primary",
    title: leafLabel(path),
    evidenceAtomIds: [atom.id],
    sourcePath: path,
    columns: candidate.columns,
    rows: candidate.rows,
    truncated: candidate.omittedRows > 0 || candidate.omittedColumns > 0,
    totalRows: candidate.totalRows,
    totalColumns: candidate.totalColumns,
    omittedRows: candidate.omittedRows,
    omittedColumns: candidate.omittedColumns,
    sampleStrategy: candidate.sampleStrategy,
  });
}

function fileSetRepresentation(
  options: BuildOutcomeRepresentationsOptions,
  atoms: readonly EvidenceAtom[],
): OutcomeRepresentation | undefined {
  const entries = atoms.flatMap((atom) => {
    const path = safeRelativePath(atom.locator?.path);
    if (!path || atom.redacted) return [];
    const resourceId = rendererResourceId(atom);
    const changeWeight = diffWeight(atom);
    return [{
      path,
      changeWeight,
      ...(resourceId ? { resourceId } : {}),
    }];
  });
  const files = [...new Map(entries.map((entry) => [entry.path, entry])).values()]
    .sort((left, right) => right.changeWeight - left.changeWeight || left.path.localeCompare(right.path))
    .slice(0, MAX_FILE_ENTRIES);
  if (files.length === 0) return undefined;
  return withIdentity(options, {
    kind: "file_set",
    role: "supporting",
    title: files.length === 1 ? leafLabel(files[0].path) : `${files.length} changed files`,
    evidenceAtomIds: atoms.filter((atom) => files.some((file) => file.path === atom.locator?.path)).map((atom) => atom.id),
    files,
  });
}

function webPreviewRepresentation(
  options: BuildOutcomeRepresentationsOptions,
  atoms: readonly EvidenceAtom[],
  warnings: string[],
): OutcomeRepresentation | undefined {
  const previous = [...(options.existingRepresentations ?? [])]
    .filter((item): item is Extract<OutcomeRepresentation, { kind: "web_preview" }> =>
      item.kind === "web_preview"
    )
    .sort((left, right) => right.version - left.version || right.discoveredAtCursor - left.discoveredAtCursor)[0];
  let entry = [...atoms]
    .reverse()
    .find((atom) => atom.locator?.mediaType?.toLowerCase() === "text/html"
      && safeStaticResource(atom));
  if (!entry && previous) {
    const previousRoot = posix.dirname(previous.entryPath);
    const touchesPreviousBundle = atoms.some((atom) => {
      const path = safeRelativePath(atom.locator?.path);
      return path && (previousRoot === "." || !posix.relative(previousRoot, path).startsWith(".."));
    });
    if (!touchesPreviousBundle) return undefined;
    entry = latestAtomForPath(
      options.evidenceAtoms,
      previous.entryPath,
      options.discoveredAtCursor,
    );
  }
  if (!entry) return undefined;
  const entryPath = safeRelativePath(entry.locator?.path);
  const entryResourceId = snapshotResourceId(entry);
  if (!entryPath || !entryResourceId) return undefined;
  const root = posix.dirname(entryPath);
  const latestByPath = new Map<string, EvidenceAtom>();
  for (const atom of options.evidenceAtoms) {
    if (atom.cursor > options.discoveredAtCursor) continue;
    const path = safeRelativePath(atom.locator?.path);
    if (!path || (root !== "." && posix.relative(root, path).startsWith(".."))) continue;
    const prior = latestByPath.get(path);
    if (!prior || atom.cursor >= prior.cursor) latestByPath.set(path, atom);
  }
  const assets = [...latestByPath.values()].flatMap((atom) => {
    const path = safeRelativePath(atom.locator?.path);
    const resourceId = snapshotResourceId(atom);
    const mediaType = atom.locator?.mediaType?.toLowerCase();
    const sha256 = snapshotResourceSha(atom);
    const sizeBytes = snapshotResourceSize(atom);
    if (
      !path || !resourceId || !mediaType || !sha256 || sizeBytes === undefined
      || !SAFE_PREVIEW_MEDIA_TYPES.has(mediaType)
      || (root !== "." && posix.relative(root, path).startsWith(".."))
      || !safeStaticResource(atom)
    ) return [];
    return [{ path, resourceId, mediaType, sha256, sizeBytes }];
  });
  const uniqueAssets = [...new Map(assets.map((asset) => [asset.path, asset])).values()];
  const totalBytes = uniqueAssets.reduce((sum, asset) => sum + asset.sizeBytes, 0);
  const entryAsset = uniqueAssets.find((asset) => asset.path === entryPath);
  if (!entryAsset) return undefined;
  if (entryAsset.sizeBytes > MAX_PREVIEW_ENTRY_BYTES) {
    warnings.push(`web preview entry ${entryPath} exceeds 1 MiB`);
    return undefined;
  }
  if (uniqueAssets.length > MAX_PREVIEW_FILES || totalBytes > MAX_PREVIEW_BYTES) {
    warnings.push(`web preview bundle for ${entryPath} exceeds its file or byte budget`);
    return undefined;
  }
  const previewId = `preview-${digest(JSON.stringify(uniqueAssets)).slice(0, 32)}`;
  return withIdentity(options, {
    kind: "web_preview",
    role: "primary",
    title: leafLabel(entryPath),
    evidenceAtomIds: uniqueAssets.flatMap((asset) =>
      options.evidenceAtoms
        .filter((atom) => snapshotResourceId(atom) === asset.resourceId)
        .map((atom) => atom.id)
    ),
    previewId,
    entryPath,
    entryResourceId,
    assets: uniqueAssets,
  });
}

function latestAtomForPath(
  atoms: readonly EvidenceAtom[],
  path: string,
  cursor: number,
): EvidenceAtom | undefined {
  return atoms
    .filter((atom) => atom.cursor <= cursor && safeRelativePath(atom.locator?.path) === path)
    .sort((left, right) => right.cursor - left.cursor || right.id.localeCompare(left.id))[0];
}

function compileSemanticRepresentation(
  options: BuildOutcomeRepresentationsOptions,
  value: unknown,
  linkedIds: ReadonlySet<string>,
): OutcomeRepresentation | string {
  if (!isRecord(value)) return "entry must be an object";
  const title = boundedString(value.title, MAX_TITLE_CODE_POINTS);
  const role = value.role === "primary" || value.role === "supporting"
    ? value.role
    : undefined;
  const evidenceAtomIds = stringArray(value.evidenceAtomIds);
  if (!title) return "title must be a non-empty string of at most 80 characters";
  if (!role) return "role must be primary or supporting";
  if (!evidenceAtomIds?.length || evidenceAtomIds.some((id) => !linkedIds.has(id))) {
    return "evidenceAtomIds must cite evidence linked by the Rationale operation";
  }
  if (value.kind === "pipeline") {
    if (!Array.isArray(value.steps) || value.steps.length < 2 || value.steps.length > MAX_PIPELINE_STEPS) {
      return "pipeline must contain 2 to 6 steps";
    }
    const steps = value.steps.map((candidate) => {
      const step = isRecord(candidate) ? candidate : undefined;
      return step ? boundedString(step.label, MAX_PIPELINE_LABEL_CODE_POINTS) : undefined;
    });
    if (steps.some((step) => !step)) return "pipeline step labels must be non-empty and at most 48 characters";
    return withIdentity(options, {
      kind: "pipeline",
      role,
      title,
      evidenceAtomIds,
      steps: steps.map((label) => ({ label: label! })),
    });
  }
  if (value.kind === "ui_surface") {
    const surfaceKinds = new Set(["page", "component", "dashboard", "report"]);
    const layouts = new Set(["stack", "grid", "sidebar", "dashboard"]);
    const regionKinds = new Set(["text", "chart", "table", "control", "navigation"]);
    if (!surfaceKinds.has(String(value.surfaceKind))) return "ui_surface surfaceKind is invalid";
    if (!layouts.has(String(value.layout))) return "ui_surface layout is invalid";
    if (!Array.isArray(value.regions) || value.regions.length < 1 || value.regions.length > MAX_UI_REGIONS) {
      return "ui_surface must contain 1 to 5 regions";
    }
    const regions = value.regions.map((candidate) => {
      const region = isRecord(candidate) ? candidate : undefined;
      const label = region && boundedString(region.label, MAX_PIPELINE_LABEL_CODE_POINTS);
      const kind = region && typeof region.kind === "string" && regionKinds.has(region.kind)
        ? region.kind as "text" | "chart" | "table" | "control" | "navigation"
        : undefined;
      return label && kind ? { label, kind } : undefined;
    });
    const interactions = stringArray(value.interactions);
    if (regions.some((region) => !region)) return "ui_surface regions are invalid";
    if (!interactions || interactions.length > MAX_UI_INTERACTIONS || interactions.some((item) => !boundedString(item, MAX_PIPELINE_LABEL_CODE_POINTS))) {
      return "ui_surface interactions must contain at most 4 short labels";
    }
    return withIdentity(options, {
      kind: "ui_surface",
      role,
      title,
      evidenceAtomIds,
      surfaceKind: value.surfaceKind as "page" | "component" | "dashboard" | "report",
      layout: value.layout as "stack" | "grid" | "sidebar" | "dashboard",
      regions: regions as Array<{ label: string; kind: "text" | "chart" | "table" | "control" | "navigation" }>,
      interactions: interactions.map((item) => clip(item, MAX_PIPELINE_LABEL_CODE_POINTS)),
    });
  }
  return "kind must be pipeline or ui_surface";
}

function withIdentity<T extends Record<string, unknown>>(
  options: BuildOutcomeRepresentationsOptions,
  representation: T,
): OutcomeRepresentation {
  const slotId = representationSlot(representation);
  const body = {
    ...representation,
    outcomeId: options.outcomeId,
    targetRevisionId: options.targetRevisionId,
    discoveredAtCursor: options.discoveredAtCursor,
    slotId,
    version: 1,
  };
  return {
    id: `representation-${digest(JSON.stringify(body)).slice(0, 32)}`,
    ...body,
  } as unknown as OutcomeRepresentation;
}

function compareRepresentationCandidates(
  left: OutcomeRepresentation,
  right: OutcomeRepresentation,
): number {
  const preferredRole: Record<OutcomeRepresentationRole, number> = { primary: 0, supporting: 1 };
  const kindRank: Record<OutcomeRepresentation["kind"], number> = {
    web_preview: 0,
    plot: 1,
    image: 2,
    table: 3,
    ui_surface: 4,
    pipeline: 5,
    file_set: 6,
  };
  return preferredRole[left.role] - preferredRole[right.role]
    || kindRank[left.kind] - kindRank[right.kind]
    || right.discoveredAtCursor - left.discoveredAtCursor
    || left.id.localeCompare(right.id);
}

function semanticRepresentationKey(representation: OutcomeRepresentation): string {
  if (representation.kind === "image") return `image:${representation.resourceId}`;
  if (representation.kind === "plot") {
    return `plot:${representation.sourcePath}:${representation.sourceChartId ?? representation.title}`;
  }
  if (representation.kind === "web_preview") return `web:${representation.previewId}`;
  return `${representation.kind}:${representation.title}:${representation.evidenceAtomIds.join(",")}`;
}

function representationSlot(representation: Record<string, unknown>): string {
  let identity: string;
  if (representation.kind === "image") {
    identity = `image:${String(representation.sourcePath)}`;
  } else if (representation.kind === "plot") {
    identity = `plot:${String(representation.sourcePath)}:${String(representation.sourceChartId ?? representation.title)}`;
  } else if (representation.kind === "table") {
    identity = `table:${String(representation.sourcePath)}`;
  } else if (representation.kind === "web_preview") {
    identity = `web_preview:${String(representation.entryPath)}`;
  } else if (representation.kind === "file_set") {
    identity = "file_set";
  } else {
    identity = `${String(representation.kind)}:${String(representation.title)}`;
  }
  return `slot-${digest(identity).slice(0, 24)}`;
}

function rendererResourceId(atom: EvidenceAtom): string | undefined {
  const id = atom.metadata?.rendererResourceId;
  return typeof id === "string" && /^resource-[a-f0-9]{24,64}$/.test(id) ? id : undefined;
}

function snapshotResourceId(atom: EvidenceAtom): string | undefined {
  const id = atom.metadata?.rendererSnapshotResourceId;
  return typeof id === "string" && /^resource-[a-f0-9]{24,64}$/.test(id) ? id : undefined;
}

function snapshotResourceSha(atom: EvidenceAtom): string | undefined {
  const hash = atom.metadata?.rendererSnapshotResourceSha256;
  return typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash) ? hash : undefined;
}

function snapshotResourceSize(atom: EvidenceAtom): number | undefined {
  const size = atom.metadata?.rendererSnapshotResourceSizeBytes;
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}

function safeStaticResource(atom: EvidenceAtom): boolean {
  const fidelity = atom.metadata?.rendererSnapshotFidelity;
  return !atom.redacted
    && (fidelity === "exact" || fidelity === undefined)
    && atom.metadata?.rendererSnapshotResourceStored === true
    && snapshotResourceId(atom) !== undefined
    && snapshotResourceSha(atom) !== undefined;
}

function diffWeight(atom: EvidenceAtom): number {
  const after = isRecord(atom.metadata?.after) ? atom.metadata.after : undefined;
  const size = after && typeof after.sizeBytes === "number" ? after.sizeBytes : 0;
  const lines = typeof atom.content === "string" ? atom.content.split("\n").length : 0;
  return Math.max(1, Math.min(100, lines || Math.ceil(size / 256)));
}

function safeRelativePath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const path = value.trim().replaceAll("\\", "/");
  if (!path || path.startsWith("/") || path === ".." || path.startsWith("../") || path.includes("/../")) {
    return undefined;
  }
  return path;
}

function leafLabel(path: string): string {
  return clip(path.split("/").at(-1) ?? path, MAX_TITLE_CODE_POINTS);
}

function boundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && [...trimmed].length <= max ? trimmed : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim())
    ? value.map((item) => (item as string).trim())
    : undefined;
}

function clip(value: string, max: number): string {
  const points = [...value.trim()];
  return points.length <= max ? points.join("") : `${points.slice(0, max - 1).join("")}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
