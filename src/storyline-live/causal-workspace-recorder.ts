import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  writeFile,
} from "node:fs/promises";
import {
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";

import {
  extractRepresentationCandidates,
  sanitizeSafeStandaloneSvg,
} from "../storyline-curator/representation-candidates";
import type { EvidenceAtom, JsonValue } from "../storyline-curator/types";

export const DEFAULT_WORKSPACE_CAPTURE_LIMITS = Object.freeze({
  maxFileBytes: 512 * 1024,
  maxImageBytes: 5 * 1024 * 1024,
  maxSnapshotBytes: 16 * 1024,
  maxDiffBytesPerEvent: 64 * 1024,
  maxAtomContentBytes: 16 * 1024,
});

export interface WorkspaceCaptureLimits {
  maxFileBytes: number;
  maxImageBytes: number;
  maxSnapshotBytes: number;
  maxDiffBytesPerEvent: number;
  maxAtomContentBytes: number;
}

export interface CausalWorkspaceRecorderOptions {
  root: string;
  auditPath?: string;
  baselinePath?: string;
  /** Optional immutable renderer resource directory inside the run output. */
  resourceDirectory?: string;
  excludePrefixes?: readonly string[];
  limits?: Partial<WorkspaceCaptureLimits>;
}

export interface WorkspaceCaptureContext {
  observationId: string;
  cursor: number;
  receivedAt: string;
  sourceEventSequence?: number;
  elapsedMs?: number;
}

export interface WorkspaceCaptureToolMetadata {
  toolName?: string;
  toolUseId?: string;
  turnId?: string;
}

export type WorkspaceCaptureBoundary = "observer_receipt" | "post_tool_use";

export type WorkspaceCaptureStatus =
  | "captured"
  | "excluded_path"
  | "outside_workspace";

export interface WorkspaceSnapshot {
  path: string;
  kind: "missing" | "file" | "directory" | "symlink" | "other";
  sizeBytes: number;
  sha256?: string;
  redactedSha256?: string;
  mediaType?: string;
  contentStatus?: "captured" | "truncated" | "binary" | "oversized";
  contentExcerpt?: string;
  redactionCount?: number;
  linkTarget?: string;
  raced?: boolean;
  error?: string;
  /** Opaque, content-addressed renderer resource. Never a filesystem path. */
  resourceId?: string;
  /** Exact, non-redacted static-page byte resource captured for preview use. */
  staticResourceId?: string;
}

export interface BoundedWorkspaceDiff {
  format: "bounded-line-delta";
  commonPrefixLines: number;
  commonSuffixLines: number;
  removedLineCount: number;
  addedLineCount: number;
  text: string;
  truncated: boolean;
  capturedBytes: number;
}

export interface WorkspaceCaptureRecord {
  schemaVersion: 1;
  evidenceSequence: number;
  observationId: string;
  cursor: number;
  capturedAt: string;
  sourceEventSequence?: number;
  elapsedMs?: number;
  captureBoundary: WorkspaceCaptureBoundary;
  exactEventVersion: boolean;
  tool?: WorkspaceCaptureToolMetadata;
  path: string;
  changeKind: string;
  captureStatus: WorkspaceCaptureStatus;
  causalBeforeAvailable?: boolean;
  before?: WorkspaceSnapshot;
  after?: WorkspaceSnapshot;
  diff?: BoundedWorkspaceDiff;
}

export interface WorkspaceCaptureResult {
  records: readonly WorkspaceCaptureRecord[];
  evidenceAtoms: readonly EvidenceAtom[];
}

export interface WorkspaceBaseline {
  schemaVersion: 1;
  capturedAt: string;
  limits: WorkspaceCaptureLimits;
  files: readonly WorkspaceSnapshot[];
}

interface InternalSnapshot extends WorkspaceSnapshot {
  text?: string;
  /** Hash and size of a safe renderer-derived resource when source bytes were normalized. */
  staticResourceSha256?: string;
  staticResourceSizeBytes?: number;
}

interface FileChange {
  path: string;
  kind: string;
}

const DEFAULT_EXCLUDES = [".git/", "run/", ".agents/", ".codex/", "node_modules/"] as const;

/**
 * Captures bounded workspace evidence when completed Codex file-change events
 * are received or a synchronous PostToolUse barrier fires. The recorder owns
 * path confinement, redaction, byte budgets, prior-state tracking, and the
 * optional append-only audit journal.
 *
 * Call `initializeBaseline` before consuming events when causal before-state
 * for files that already exist is required. Without it, the first observation
 * for a path remains hash-only and later observations use the last captured
 * state as their before-state.
 */
export class CausalWorkspaceRecorder {
  readonly #root: string;
  readonly #auditPath?: string;
  readonly #baselinePath?: string;
  readonly #limits: WorkspaceCaptureLimits;
  readonly #resourceDirectory?: string;
  readonly #excludePrefixes: readonly string[];
  readonly #previous = new Map<string, InternalSnapshot>();
  #baselineInitialized = false;
  #evidenceSequence = 0;
  #tail: Promise<void> = Promise.resolve();

  constructor(options: CausalWorkspaceRecorderOptions) {
    this.#root = resolve(options.root);
    this.#auditPath = options.auditPath && resolve(options.auditPath);
    this.#baselinePath = options.baselinePath && resolve(options.baselinePath);
    this.#resourceDirectory = options.resourceDirectory && resolve(options.resourceDirectory);
    this.#limits = validateLimits({
      ...DEFAULT_WORKSPACE_CAPTURE_LIMITS,
      ...options.limits,
    });
    this.#excludePrefixes = Object.freeze([
      ...DEFAULT_EXCLUDES,
      ...(options.excludePrefixes ?? []).map(normalizeExcludePrefix),
    ]);
  }

  initializeBaseline(capturedAt = new Date().toISOString()): Promise<WorkspaceBaseline> {
    return this.#serialize(async () => {
      if (this.#evidenceSequence > 0) {
        throw new Error("Workspace baseline must be initialized before recording events.");
      }
      const paths = await this.#listBaselinePaths();
      const files: WorkspaceSnapshot[] = [];
      this.#previous.clear();
      for (const path of paths) {
        const snapshot = await this.#snapshot(path);
        this.#previous.set(path, snapshot);
        files.push(publicSnapshot(snapshot));
      }
      this.#baselineInitialized = true;
      const baseline: WorkspaceBaseline = {
        schemaVersion: 1,
        capturedAt,
        limits: this.#limits,
        files,
      };
      if (this.#baselinePath) {
        await mkdir(dirname(this.#baselinePath), { recursive: true });
        await writeFile(this.#baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, {
          encoding: "utf8",
          flag: "wx",
        });
      }
      return Object.freeze(baseline);
    });
  }

  recordCodexEvent(
    event: unknown,
    context: WorkspaceCaptureContext,
  ): Promise<WorkspaceCaptureResult> {
    const changes = completedFileChanges(event);
    if (changes.length === 0) return Promise.resolve(EMPTY_CAPTURE_RESULT);
    validateContext(context);
    return this.#serialize(() => this.#recordChanges(
      changes,
      context,
      "observer_receipt",
    ));
  }

  /**
   * Captures every workspace change visible at a synchronous PostToolUse
   * barrier. Unlike `recordCodexEvent`, this does not trust a trace-provided
   * changed-path list: it scans all non-excluded paths and compares them with
   * the initialized prior state, including additions and deletions. The final
   * callback is checked after scanning but before state/audit commit, so a
   * timed-out fail-open hook cannot create falsely exact evidence.
   */
  recordPostToolUse(
    context: WorkspaceCaptureContext,
    tool?: WorkspaceCaptureToolMetadata,
    barrierActive: () => boolean = () => true,
  ): Promise<WorkspaceCaptureResult> {
    validateContext(context);
    const normalizedTool = normalizeToolMetadata(tool, this.#limits.maxAtomContentBytes);
    return this.#serialize(async () => {
      if (!this.#baselineInitialized) {
        throw new Error("Workspace baseline must be initialized before PostToolUse capture.");
      }

      const visiblePaths = await this.#listBaselinePaths();
      const candidates = [...new Set([
        ...this.#previous.keys(),
        ...visiblePaths,
      ])].sort((left, right) => left.localeCompare(right));
      const scanned = new Map<string, InternalSnapshot>();
      const changes: FileChange[] = [];

      for (const path of candidates) {
        const before = this.#previous.get(path) ?? missingSnapshot(path);
        const after = await this.#snapshot(path);
        if (snapshotsEqual(before, after)) continue;
        scanned.set(path, after);
        changes.push({
          path,
          kind: before.kind === "missing"
            ? "add"
            : after.kind === "missing"
              ? "delete"
              : "update",
        });
      }

      if (changes.length === 0 || !barrierActive()) return EMPTY_CAPTURE_RESULT;
      return this.#recordChanges(
        changes,
        context,
        "post_tool_use",
        normalizedTool,
        scanned,
      );
    });
  }

  async #recordChanges(
    changes: readonly FileChange[],
    context: WorkspaceCaptureContext,
    captureBoundary: WorkspaceCaptureBoundary,
    tool?: WorkspaceCaptureToolMetadata,
    scanned?: ReadonlyMap<string, InternalSnapshot>,
  ): Promise<WorkspaceCaptureResult> {
    const records: WorkspaceCaptureRecord[] = [];
    const evidenceAtoms: EvidenceAtom[] = [];
    let remainingDiffBytes = this.#limits.maxDiffBytesPerEvent;

    for (const change of changes) {
      const confined = this.#confine(change.path);
      if (confined.status !== "captured") {
        records.push(this.#record(
          context,
          change,
          confined.path,
          confined.status,
          captureBoundary,
          tool,
        ));
        continue;
      }
      const path = confined.path;
      if (this.#isExcluded(path)) {
        records.push(this.#record(
          context,
          change,
          path,
          "excluded_path",
          captureBoundary,
          tool,
        ));
        continue;
      }

      const knownBefore = this.#previous.get(path);
      const causalBeforeAvailable = this.#baselineInitialized || knownBefore !== undefined;
      const before = knownBefore ?? missingSnapshot(path);
      let after = scanned?.get(path) ?? await this.#snapshot(path);
      after = await this.#withStaticResource(after);
      const unchanged = causalBeforeAvailable && snapshotsEqual(before, after);
      const diff = !unchanged && causalBeforeAvailable && remainingDiffBytes > 0
        ? boundedDiff(
          before,
          after,
          Math.min(remainingDiffBytes, this.#limits.maxAtomContentBytes),
        )
        : undefined;
      if (diff) remainingDiffBytes -= diff.capturedBytes;

      const record = this.#record(
        context,
        change,
        path,
        "captured",
        captureBoundary,
        tool,
        {
          causalBeforeAvailable,
          before: publicSnapshot(before),
          after: publicSnapshot(after),
          ...(diff ? { diff } : {}),
        },
      );
      records.push(record);
      const atom = toEvidenceAtom(
        record,
        before,
        after,
        unchanged,
        Boolean(this.#resourceDirectory),
      );
      await this.#persistEvidenceResource(atom);
      evidenceAtoms.push(atom);
      this.#previous.set(path, after);
    }

    await this.#appendAudit(records);
    return Object.freeze({
      records: Object.freeze(records),
      evidenceAtoms: Object.freeze(evidenceAtoms),
    });
  }

  #record(
    context: WorkspaceCaptureContext,
    change: FileChange,
    path: string,
    captureStatus: WorkspaceCaptureStatus,
    captureBoundary: WorkspaceCaptureBoundary,
    tool?: WorkspaceCaptureToolMetadata,
    captured: Partial<Pick<
      WorkspaceCaptureRecord,
      "causalBeforeAvailable" | "before" | "after" | "diff"
    >> = {},
  ): WorkspaceCaptureRecord {
    return Object.freeze({
      schemaVersion: 1,
      evidenceSequence: ++this.#evidenceSequence,
      observationId: context.observationId,
      cursor: context.cursor,
      capturedAt: context.receivedAt,
      ...(context.sourceEventSequence === undefined
        ? {}
        : { sourceEventSequence: context.sourceEventSequence }),
      ...(context.elapsedMs === undefined ? {} : { elapsedMs: context.elapsedMs }),
      captureBoundary,
      exactEventVersion: captureBoundary === "post_tool_use",
      ...(tool === undefined ? {} : { tool }),
      path,
      changeKind: change.kind,
      captureStatus,
      ...captured,
    });
  }

  async #appendAudit(records: readonly WorkspaceCaptureRecord[]): Promise<void> {
    if (!this.#auditPath || records.length === 0) return;
    await mkdir(dirname(this.#auditPath), { recursive: true });
    await appendFile(
      this.#auditPath,
      records.map((record) => JSON.stringify(record)).join("\n") + "\n",
      "utf8",
    );
  }

  async #listBaselinePaths(directory = this.#root): Promise<string[]> {
    const found: string[] = [];
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = resolve(directory, entry.name);
      const path = portableRelative(this.#root, absolute);
      if (this.#isExcluded(path)) continue;
      if (entry.isDirectory()) found.push(...await this.#listBaselinePaths(absolute));
      else found.push(path);
    }
    return found;
  }

  #confine(input: string): { status: "captured" | "outside_workspace"; path: string } {
    const absolute = isAbsolute(input) ? resolve(input) : resolve(this.#root, input);
    const path = portableRelative(this.#root, absolute);
    if (!path || path === "." || path === ".." || path.startsWith("../") || isAbsolute(path)) {
      return { status: "outside_workspace", path: input };
    }
    return { status: "captured", path };
  }

  #isExcluded(path: string): boolean {
    const directoryPath = `${path.replace(/\/+$/, "")}/`;
    if (path.split("/").some((segment) => (
      segment === ".git"
      || segment === ".agents"
      || segment === ".codex"
      || segment === "node_modules"
    ))) {
      return true;
    }
    return this.#excludePrefixes.some(
      (prefix) => directoryPath === prefix || directoryPath.startsWith(prefix),
    );
  }

  async #snapshot(path: string): Promise<InternalSnapshot> {
    const absolute = resolve(this.#root, path);
    let beforeStat;
    try {
      beforeStat = await lstat(absolute);
    } catch (error) {
      if (isMissingFileError(error)) return missingSnapshot(path);
      return { ...missingSnapshot(path), error: errorMessage(error) };
    }

    if (beforeStat.isSymbolicLink()) {
      try {
        const rawTarget = await readlink(absolute);
        const redacted = redactText(rawTarget);
        const excerpt = truncateUtf8(redacted.text, this.#limits.maxSnapshotBytes, "\n…[truncated]");
        return {
          path,
          kind: "symlink",
          sizeBytes: Buffer.byteLength(rawTarget),
          sha256: sha256(rawTarget),
          redactedSha256: sha256(redacted.text),
          linkTarget: excerpt.text,
          redactionCount: redacted.count,
          contentStatus: excerpt.truncated ? "truncated" : "captured",
          text: redacted.text,
        };
      } catch (error) {
        return {
          path,
          kind: "symlink",
          sizeBytes: beforeStat.size,
          error: errorMessage(error),
        };
      }
    }
    if (beforeStat.isDirectory()) {
      return { path, kind: "directory", sizeBytes: 0 };
    }
    if (!beforeStat.isFile()) {
      return { path, kind: "other", sizeBytes: beforeStat.size };
    }

    const digest = await hashFile(absolute);
    const mediaType = inferMediaType(path);
    const imageCandidate = isSafeImageMediaType(mediaType);
    const readableLimit = imageCandidate
      ? this.#limits.maxImageBytes
      : this.#limits.maxFileBytes;
    if (beforeStat.size > readableLimit) {
      return {
        path,
        kind: "file",
        sizeBytes: beforeStat.size,
        sha256: digest,
        mediaType,
        contentStatus: "oversized",
      };
    }

    try {
      const bytes = await readFile(absolute);
      const afterStat = await lstat(absolute);
      const raced = statsChanged(beforeStat, afterStat);
      if (looksBinary(bytes)) {
        const binaryMediaType = inferMediaType(path, true);
        const resourceId = imageCandidate && !raced
          ? await this.#persistResource(bytes)
          : undefined;
        return {
          path,
          kind: "file",
          sizeBytes: bytes.byteLength,
          sha256: sha256(bytes),
          mediaType: binaryMediaType,
          contentStatus: "binary",
          raced,
          ...(resourceId ? { resourceId } : {}),
        };
      }
      const redacted = redactText(bytes.toString("utf8"));
      const excerpt = truncateUtf8(redacted.text, this.#limits.maxSnapshotBytes, "\n…[truncated]");
      return {
        path,
        kind: "file",
        sizeBytes: bytes.byteLength,
        sha256: sha256(bytes),
        redactedSha256: sha256(redacted.text),
        mediaType: inferMediaType(path),
        contentStatus: excerpt.truncated ? "truncated" : "captured",
        contentExcerpt: excerpt.text,
        redactionCount: redacted.count,
        raced,
        text: redacted.text,
      };
    } catch (error) {
      if (isMissingFileError(error)) {
        return { ...missingSnapshot(path), raced: true, error: "file_disappeared_during_capture" };
      }
      return {
        path,
        kind: "file",
        sizeBytes: beforeStat.size,
        sha256: digest,
        error: errorMessage(error),
      };
    }
  }

  async #withStaticResource(snapshot: InternalSnapshot): Promise<InternalSnapshot> {
    if (
      !this.#resourceDirectory
      || snapshot.kind !== "file"
      || snapshot.raced
      || snapshot.error
      || (snapshot.redactionCount ?? 0) > 0
      || !snapshot.mediaType
      || !isSafeStaticPreviewMediaType(snapshot.mediaType)
    ) return snapshot;
    if (snapshot.mediaType === "image/svg+xml") {
      if (snapshot.text === undefined || snapshot.contentStatus === "oversized") return snapshot;
      const safeSource = sanitizeSafeStandaloneSvg(snapshot.text);
      if (safeSource === undefined) return snapshot;
      const bytes = Buffer.from(safeSource, "utf8");
      const staticResourceId = await this.#persistResource(bytes);
      return staticResourceId
        ? {
            ...snapshot,
            staticResourceId,
            staticResourceSha256: sha256(bytes),
            staticResourceSizeBytes: bytes.byteLength,
          }
        : snapshot;
    }
    if (isSafeImageMediaType(snapshot.mediaType)) {
      return snapshot.resourceId
        ? { ...snapshot, staticResourceId: snapshot.resourceId }
        : snapshot;
    }
    if (snapshot.text === undefined || snapshot.contentStatus === "oversized") return snapshot;
    const bytes = Buffer.from(snapshot.text, "utf8");
    if (snapshot.sha256 !== sha256(bytes)) return snapshot;
    const staticResourceId = await this.#persistResource(bytes);
    return staticResourceId ? { ...snapshot, staticResourceId } : snapshot;
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation, operation);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async #persistEvidenceResource(atom: EvidenceAtom): Promise<void> {
    const resourceId = atom.metadata?.rendererResourceId;
    if (
      typeof resourceId !== "string"
      || atom.metadata?.rendererResourceStored !== true
      || atom.content === undefined
    ) return;
    await this.#persistResource(Buffer.from(atom.content, "utf8"), resourceId);
  }

  async #persistResource(
    bytes: Uint8Array,
    requestedId?: string,
  ): Promise<string | undefined> {
    if (!this.#resourceDirectory) return undefined;
    const digest = sha256(bytes);
    const id = requestedId ?? `resource-${digest.slice(0, 32)}`;
    if (!/^resource-[a-f0-9]{24,64}$/.test(id)) {
      throw new Error("Renderer resource ID is invalid.");
    }
    await mkdir(this.#resourceDirectory, { recursive: true });
    try {
      await writeFile(resolve(this.#resourceDirectory, id), bytes, { flag: "wx" });
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
    }
    return id;
  }
}

const EMPTY_CAPTURE_RESULT: WorkspaceCaptureResult = Object.freeze({
  records: Object.freeze([]),
  evidenceAtoms: Object.freeze([]),
});

function completedFileChanges(event: unknown): FileChange[] {
  const value = asObject(event);
  const item = asObject(value?.item);
  if (value?.type !== "item.completed" || item?.type !== "file_change") return [];
  const candidates = Array.isArray(item.changes)
    ? item.changes
    : typeof item.path === "string"
      ? [{ path: item.path, kind: "update" }]
      : [];
  const seen = new Set<string>();
  const changes: FileChange[] = [];
  for (const candidate of candidates) {
    const change = asObject(candidate);
    if (typeof change?.path !== "string" || seen.has(change.path)) continue;
    seen.add(change.path);
    changes.push({
      path: change.path,
      kind: typeof change.kind === "string" ? change.kind : "unknown",
    });
  }
  return changes;
}

function toEvidenceAtom(
  record: WorkspaceCaptureRecord,
  before: InternalSnapshot,
  after: InternalSnapshot,
  unchanged: boolean,
  resourcesEnabled: boolean,
): EvidenceAtom {
  const causalBeforeAvailable = record.causalBeforeAvailable === true;
  const exactEventVersion = record.exactEventVersion;
  const flags = [
    !exactEventVersion ? "observer receipt; exact event version unavailable" : undefined,
    !causalBeforeAvailable ? "causal before-state unavailable" : undefined,
    before.raced || after.raced ? "race detected" : undefined,
    before.contentStatus === "binary" || after.contentStatus === "binary" ? "binary content" : undefined,
    before.contentStatus === "oversized" || after.contentStatus === "oversized" ? "oversized content" : undefined,
    before.error || after.error ? "capture error" : undefined,
  ].filter((value): value is string => Boolean(value));
  const hashes = `${before.sha256 ?? "missing"}:${after.sha256 ?? "missing"}`;
  const content = record.diff?.text;
  const resourceId = resourcesEnabled
    ? after.resourceId ?? (content ? `resource-${sha256(content).slice(0, 32)}` : undefined)
    : undefined;
  const resourceSha256 = after.resourceId ? after.sha256 : content ? sha256(content) : undefined;
  const contentDisposition = unchanged
    ? "no_effect"
    : !causalBeforeAvailable
      ? "causal_before_unavailable"
      : content
        ? record.captureBoundary === "observer_receipt"
          ? record.diff?.truncated ? "bounded_observer_receipt_diff" : "observer_receipt_diff"
          : record.diff?.truncated ? "bounded_diff" : "complete_diff"
        : "metadata_hash_only";
  const representationCandidates = (
    after.kind === "file"
    && after.text !== undefined
    && !after.raced
    && !after.error
    && (after.redactionCount ?? 0) === 0
    && after.mediaType
  )
    ? extractRepresentationCandidates({
      path: record.path,
      mediaType: after.mediaType,
      text: after.text,
    })
    : [];
  const metadata: Record<string, JsonValue> = {
    changeKind: record.changeKind,
    semanticEffect: unchanged ? "none" : exactEventVersion ? "observed" : "observed_or_unknown",
    captureBoundary: record.captureBoundary,
    exactEventVersion,
    beforeStateRelation: exactEventVersion
      ? "previous_post_tool_use_barrier"
      : "previous_recorder_capture",
    causalBeforeAvailable,
    before: snapshotMetadata(before),
    after: snapshotMetadata(after),
    contentDisposition,
    rendererDiffCompleteness: content
      ? record.diff?.truncated ? "truncated" : "complete"
      : "absent",
    rendererSnapshotFidelity: (after.redactionCount ?? 0) > 0
        ? "redacted"
        : after.raced
          ? "raced"
          : after.contentStatus === "oversized"
            ? "oversized"
            : after.kind === "file" && (after.text !== undefined || after.resourceId)
              ? "exact"
              : "absent",
    ...(representationCandidates.length > 0
      ? { rendererRepresentationCandidates: representationCandidates as JsonValue }
      : {}),
    ...(record.tool ? { tool: toolMetadataJson(record.tool) } : {}),
    ...(resourceId ? {
      rendererResourceId: resourceId,
      rendererResourceSha256: resourceSha256 ?? "",
      rendererResourceStored: true,
      rendererResourceContentKind: after.resourceId === resourceId ? "image" : "diff",
    } : {}),
    ...(after.staticResourceId && after.sha256 && after.mediaType ? {
      rendererSnapshotResourceId: after.staticResourceId,
      rendererSnapshotResourceSha256: after.staticResourceSha256 ?? after.sha256,
      rendererSnapshotResourceStored: true,
      rendererSnapshotResourceSizeBytes: after.staticResourceSizeBytes ?? after.sizeBytes,
      rendererSnapshotResourceMediaType: after.mediaType,
    } : {}),
  };
  return Object.freeze({
    id: `atom-workspace-${sha256(`${record.observationId}\u0000${record.cursor}\u0000${record.path}\u0000${hashes}`).slice(0, 20)}`,
    observationId: record.observationId,
    cursor: record.cursor,
    kind: content ? "file_diff" : "file_change",
    channel: "trace",
    authority: "workspace_observation",
    summary: unchanged
      ? `No effective content change for ${record.path}.`
      : `${record.changeKind} ${record.path}${flags.length ? ` (${flags.join(", ")})` : ""}`,
    locator: {
      path: record.path,
      ...(after.sha256 || before.sha256 ? { sha256: after.sha256 ?? before.sha256 } : {}),
      ...(after.mediaType || before.mediaType
        ? { mediaType: after.mediaType ?? before.mediaType }
        : {}),
    },
    ...(content === undefined ? {} : { content }),
    redacted: Boolean((before.redactionCount ?? 0) + (after.redactionCount ?? 0)),
    truncated: record.diff?.truncated ?? false,
    metadata,
  });
}

function boundedDiff(
  before: InternalSnapshot,
  after: InternalSnapshot,
  maxBytes: number,
): BoundedWorkspaceDiff | undefined {
  if (before.text === undefined || after.text === undefined || before.raced || after.raced) return undefined;
  const beforeLines = before.text.split("\n");
  const afterLines = after.text.split("\n");
  let prefix = 0;
  while (
    prefix < beforeLines.length
    && prefix < afterLines.length
    && beforeLines[prefix] === afterLines[prefix]
  ) prefix += 1;
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix
    && suffix < afterLines.length - prefix
    && beforeLines[beforeLines.length - suffix - 1] === afterLines[afterLines.length - suffix - 1]
  ) suffix += 1;
  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);
  const raw = [
    `@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ].join("\n");
  const clipped = truncateUtf8(raw, maxBytes, "\n…[diff truncated]");
  return Object.freeze({
    format: "bounded-line-delta",
    commonPrefixLines: prefix,
    commonSuffixLines: suffix,
    removedLineCount: removed.length,
    addedLineCount: added.length,
    text: clipped.text,
    truncated: clipped.truncated,
    capturedBytes: Buffer.byteLength(clipped.text, "utf8"),
  });
}

function publicSnapshot(snapshot: InternalSnapshot): WorkspaceSnapshot {
  const record = { ...snapshot };
  delete record.text;
  return Object.freeze(record);
}

function snapshotMetadata(snapshot: WorkspaceSnapshot): Record<string, JsonValue> {
  return {
    kind: snapshot.kind,
    sizeBytes: snapshot.sizeBytes,
    ...(snapshot.sha256 ? { sha256: snapshot.sha256 } : {}),
    ...(snapshot.redactedSha256 ? { redactedSha256: snapshot.redactedSha256 } : {}),
    ...(snapshot.mediaType ? { mediaType: snapshot.mediaType } : {}),
    ...(snapshot.contentStatus ? { contentStatus: snapshot.contentStatus } : {}),
    ...(snapshot.redactionCount ? { redactionCount: snapshot.redactionCount } : {}),
    ...(snapshot.raced ? { raced: true } : {}),
    ...(snapshot.error ? { error: snapshot.error } : {}),
  };
}

function missingSnapshot(path: string): InternalSnapshot {
  // Empty internal text permits a truthful add/delete diff when absence is
  // known from a baseline. `publicSnapshot` always removes this field.
  return { path, kind: "missing", sizeBytes: 0, text: "" };
}

function snapshotsEqual(before: WorkspaceSnapshot, after: WorkspaceSnapshot): boolean {
  if (before.raced || after.raced || before.error || after.error) return false;
  if (before.kind !== after.kind) return false;
  if (before.kind === "missing") return true;
  return Boolean(before.sha256 && after.sha256 && before.sha256 === after.sha256);
}

function redactText(input: string): { text: string; count: number } {
  let text = input;
  let count = 0;
  const replace = (pattern: RegExp, replacement: string | ((...args: string[]) => string)): void => {
    text = text.replace(pattern, (...args: string[]) => {
      count += 1;
      return typeof replacement === "string" ? replacement : replacement(...args);
    });
  };
  replace(
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]",
  );
  replace(/\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16})\b/g, "[REDACTED TOKEN]");
  replace(/(authorization\s*:\s*bearer\s+)[^\s"']+/gi, (_match, prefix) => `${prefix}[REDACTED]`);
  replace(
    /((?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*["']?)[^\s,"']{6,}/gi,
    (_match, prefix) => `${prefix}[REDACTED]`,
  );
  return { text, count };
}

function truncateUtf8(text: string, maxBytes: number, marker: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) {
    return { text: utf8Prefix(marker, maxBytes), truncated: true };
  }
  let result = "";
  let used = 0;
  const available = maxBytes - markerBytes;
  for (const character of text) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (used + bytes > available) break;
    result += character;
    used += bytes;
  }
  return { text: `${result}${marker}`, truncated: true };
}

function utf8Prefix(text: string, maxBytes: number): string {
  let result = "";
  let used = 0;
  for (const character of text) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (used + bytes > maxBytes) break;
    result += character;
    used += bytes;
  }
  return result;
}

function normalizeExcludePrefix(prefix: string): string {
  if (isAbsolute(prefix)) {
    throw new Error(`Invalid workspace capture exclude prefix: ${prefix}`);
  }
  const normalized = prefix.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`Invalid workspace capture exclude prefix: ${prefix}`);
  }
  return `${normalized}/`;
}

function normalizeToolMetadata(
  tool: WorkspaceCaptureToolMetadata | undefined,
  maxBytes: number,
): WorkspaceCaptureToolMetadata | undefined {
  if (!tool) return undefined;
  const normalized: WorkspaceCaptureToolMetadata = {};
  for (const key of ["toolName", "toolUseId", "turnId"] as const) {
    const value = tool[key];
    if (typeof value !== "string" || value.length === 0) continue;
    const redacted = redactText(value).text;
    normalized[key] = truncateUtf8(
      redacted,
      Math.min(maxBytes, 4_096),
      "…[truncated]",
    ).text;
  }
  return Object.keys(normalized).length === 0 ? undefined : Object.freeze(normalized);
}

function toolMetadataJson(tool: WorkspaceCaptureToolMetadata): Record<string, JsonValue> {
  return {
    ...(tool.toolName ? { toolName: tool.toolName } : {}),
    ...(tool.toolUseId ? { toolUseId: tool.toolUseId } : {}),
    ...(tool.turnId ? { turnId: tool.turnId } : {}),
  };
}

function portableRelative(root: string, absolute: string): string {
  return relative(root, absolute).split(sep).join("/");
}

function validateLimits(limits: WorkspaceCaptureLimits): WorkspaceCaptureLimits {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive integer.`);
    }
  }
  return Object.freeze(limits);
}

function validateContext(context: WorkspaceCaptureContext): void {
  if (!context.observationId) throw new Error("observationId is required.");
  if (!Number.isSafeInteger(context.cursor) || context.cursor < 0) {
    throw new Error("cursor must be a non-negative safe integer.");
  }
  if (!Number.isFinite(Date.parse(context.receivedAt))) {
    throw new Error("receivedAt must be an ISO-compatible timestamp.");
  }
}

function looksBinary(bytes: Uint8Array): boolean {
  const inspected = bytes.subarray(0, Math.min(bytes.byteLength, 8_192));
  if (inspected.includes(0)) return true;
  if (inspected.byteLength === 0) return false;
  let suspicious = 0;
  for (const byte of inspected) {
    if (byte < 7 || (byte > 13 && byte < 32)) suspicious += 1;
  }
  return suspicious / inspected.byteLength > 0.1;
}

function inferMediaType(path: string, binary = false): string {
  const extension = path.toLowerCase().split(".").pop();
  const known: Record<string, string> = {
    css: "text/css",
    csv: "text/csv",
    html: "text/html",
    js: "text/javascript",
    json: "application/json",
    jsonl: "application/x-ndjson",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    md: "text/markdown",
    mjs: "text/javascript",
    py: "text/x-python",
    png: "image/png",
    svg: "image/svg+xml",
    ts: "text/typescript",
    tsv: "text/tab-separated-values",
    tsx: "text/typescript-jsx",
    txt: "text/plain",
    webp: "image/webp",
    yaml: "application/yaml",
    yml: "application/yaml",
  };
  return (extension && known[extension]) || (binary ? "application/octet-stream" : "text/plain");
}

function isSafeImageMediaType(mediaType: string): boolean {
  return mediaType === "image/png"
    || mediaType === "image/jpeg"
    || mediaType === "image/webp"
    || mediaType === "image/svg+xml";
}

function isSafeStaticPreviewMediaType(mediaType: string): boolean {
  return isSafeImageMediaType(mediaType)
    || mediaType === "text/html"
    || mediaType === "text/css"
    || mediaType === "text/javascript"
    || mediaType === "application/javascript"
    || mediaType === "application/json";
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function statsChanged(
  before: { size: number; mtimeMs: number; ino: number },
  after: { size: number; mtimeMs: number; ino: number },
): boolean {
  return before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino;
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isAlreadyExistsError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
