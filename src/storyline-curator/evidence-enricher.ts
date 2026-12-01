/** Causal, bounded file evidence captured at native file-change completion. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import type {
  EvidenceAtom,
  JsonValue,
  ObservationEnvelope,
} from "./types";

export const DEFAULT_EVIDENCE_LIMITS = Object.freeze({
  maxTextFileBytes: 512 * 1024,
  maxDiffBytesPerEvent: 64 * 1024,
  maxAtomContentBytes: 16 * 1024,
  maxSymbolAtomsPerEvent: 20,
});

export interface EvidenceLimits {
  maxTextFileBytes: number;
  maxDiffBytesPerEvent: number;
  maxAtomContentBytes: number;
  maxSymbolAtomsPerEvent: number;
}

export interface FileSnapshot {
  path: string;
  exists: boolean;
  sha256?: string;
  size?: number;
  mediaType?: string;
  text?: string;
  binary?: boolean;
  oversized?: boolean;
  raced?: boolean;
  redacted?: boolean;
  error?: string;
}

export interface SnapshotReader {
  read(path: string, maxTextBytes: number): Promise<FileSnapshot>;
}

export interface CausalEvidenceEnricherOptions {
  workspaceRoot: string;
  reader?: SnapshotReader;
  limits?: Partial<EvidenceLimits>;
}

interface FileChange {
  path: string;
  kind: string;
}

interface PendingChange {
  change: FileChange;
  before: FileSnapshot;
}

/**
 * Stateful replay adapter. Feed observations in cursor order. A started event
 * snapshots the causal before-state; its matching completed event snapshots the
 * after-state and returns bounded EvidenceAtoms. The atoms remain evidence and
 * make no analysis-granularity claims.
 */
export class CausalEvidenceEnricher {
  readonly #reader: SnapshotReader;
  readonly #limits: EvidenceLimits;
  readonly #pending = new Map<string, PendingChange[]>();
  readonly #known = new Map<string, FileSnapshot>();

  constructor(options: CausalEvidenceEnricherOptions) {
    this.#limits = validateLimits({ ...DEFAULT_EVIDENCE_LIMITS, ...options.limits });
    this.#reader = options.reader ?? new FileSystemSnapshotReader(options.workspaceRoot);
  }

  async enrich(observation: ObservationEnvelope): Promise<ObservationEnvelope> {
    if (observation.kind !== "file_change") return observation;
    const changes = extractFileChanges(observation);
    if (changes.length === 0) return observation;

    const itemId = extractItemId(observation) ?? observation.id;
    if (observation.status === "started") {
      const before = await Promise.all(changes.map(async (change) => ({
        change,
        before: await this.#captureBefore(change),
      })));
      this.#pending.set(itemId, before);
      return observation;
    }
    if (observation.status !== "completed") return observation;

    const pending = this.#pending.get(itemId);
    this.#pending.delete(itemId);
    const pendingByPath = new Map(pending?.map((entry) => [entry.change.path, entry]));
    const atoms: EvidenceAtom[] = [];
    const noEffectPaths: string[] = [];
    let eventBudget = this.#limits.maxDiffBytesPerEvent;
    let symbolBudget = this.#limits.maxSymbolAtomsPerEvent;

    for (const change of changes) {
      const pendingEntry = pendingByPath.get(change.path);
      const knownBefore = this.#known.get(change.path);
      const causalBeforeAvailable = Boolean(pendingEntry || knownBefore);
      const before = pendingEntry?.before ?? knownBefore ?? missingSnapshot(change.path);
      const after = await this.#reader.read(change.path, this.#limits.maxTextFileBytes);
      this.#known.set(change.path, after);

      const atomBudget = Math.min(eventBudget, this.#limits.maxAtomContentBytes);
      const atom = fileEvidenceAtom(observation, change, before, after, atomBudget, causalBeforeAvailable);
      atoms.push(atom);
      if (atom.metadata?.semanticEffect === "none") noEffectPaths.push(change.path);
      eventBudget -= atom.content ? Buffer.byteLength(atom.content, "utf8") : 0;

      if (atom.metadata?.semanticEffect !== "none" && causalBeforeAvailable && symbolBudget > 0 && eventBudget > 0) {
        const symbolAtoms = symbolEvidenceAtoms(
          observation,
          change,
          before,
          after,
          symbolBudget,
          eventBudget,
          this.#limits.maxAtomContentBytes,
        );
        atoms.push(...symbolAtoms);
        symbolBudget -= symbolAtoms.length;
        eventBudget -= symbolAtoms.reduce(
          (total, symbolAtom) => total + (symbolAtom.content ? Buffer.byteLength(symbolAtom.content, "utf8") : 0),
          0,
        );
      }
    }

    if (atoms.length === 0) return observation;
    const semanticAtoms = atoms.filter((atom) => atom.metadata?.semanticEffect !== "none");
    const onlyNoEffect = semanticAtoms.length === 0 && (observation.evidenceAtoms?.length ?? 0) === 0;
    const payload = asObject(observation.payload);
    return deepFreeze({
      ...observation,
      routine: onlyNoEffect ? true : observation.routine,
      payload: {
        ...(payload ?? {}),
        evidenceEnrichment: {
          semanticEffect: onlyNoEffect ? "none" : "observed_change",
          noEffectPaths,
        },
      },
      // In a mixed event, no-effect metadata remains in payload but is not
      // offered beside real evidence where a worker could over-interpret it.
      evidenceAtoms: [
        ...(observation.evidenceAtoms ?? []),
        ...(onlyNoEffect ? atoms : semanticAtoms),
      ],
    });
  }

  async #captureBefore(change: FileChange): Promise<FileSnapshot> {
    // Capture afresh at lifecycle start. `known` is only a recovery path for
    // traces that omit starts and must never override current causal evidence.
    return this.#reader.read(change.path, this.#limits.maxTextFileBytes);
  }
}

/** Real workspace snapshot adapter with path confinement and race detection. */
export class FileSystemSnapshotReader implements SnapshotReader {
  readonly #root: string;

  constructor(workspaceRoot: string) {
    this.#root = resolve(workspaceRoot);
  }

  async read(path: string, maxTextBytes: number): Promise<FileSnapshot> {
    const absolutePath = isAbsolute(path) ? resolve(path) : resolve(this.#root, path);
    const relativePath = relative(this.#root, absolutePath);
    if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
      return {
        path,
        exists: false,
        error: "path_outside_workspace",
      };
    }

    let beforeStat;
    try {
      beforeStat = await lstat(absolutePath);
    } catch (error) {
      if (isMissingFileError(error)) return missingSnapshot(path);
      return { path, exists: false, error: errorMessage(error) };
    }
    if (!beforeStat.isFile()) {
      return {
        path,
        exists: true,
        size: beforeStat.size,
        error: "not_a_regular_file",
      };
    }

    try {
      if (beforeStat.size > maxTextBytes) {
        const sha256 = await hashFile(absolutePath);
        const afterStat = await lstat(absolutePath);
        return {
          path,
          exists: true,
          sha256,
          size: beforeStat.size,
          oversized: true,
          raced: statsChanged(beforeStat, afterStat),
          mediaType: inferMediaType(path),
        };
      }

      const bytes = await readFile(absolutePath);
      const afterStat = await lstat(absolutePath);
      const binary = looksBinary(bytes);
      const sha256 = sha256Hex(bytes);
      if (binary) {
        return {
          path,
          exists: true,
          sha256,
          size: bytes.byteLength,
          binary: true,
          raced: statsChanged(beforeStat, afterStat),
          mediaType: inferMediaType(path, true),
        };
      }

      const redaction = redactSecrets(bytes.toString("utf8"));
      return {
        path,
        exists: true,
        sha256,
        size: bytes.byteLength,
        text: redaction.text,
        redacted: redaction.redacted,
        raced: statsChanged(beforeStat, afterStat),
        mediaType: inferMediaType(path),
      };
    } catch (error) {
      if (isMissingFileError(error)) {
        return { ...missingSnapshot(path), raced: true, error: "file_disappeared_during_capture" };
      }
      return { path, exists: true, size: beforeStat.size, error: errorMessage(error) };
    }
  }
}

/** Deterministic stand-in used by replay and unit tests. */
export class InMemorySnapshotReader implements SnapshotReader {
  readonly #files = new Map<string, Uint8Array>();
  readonly #raced = new Set<string>();

  constructor(initial: Readonly<Record<string, string | Uint8Array>> = {}) {
    for (const [path, content] of Object.entries(initial)) this.set(path, content);
  }

  set(path: string, content: string | Uint8Array): void {
    this.#files.set(path, typeof content === "string" ? Buffer.from(content) : Uint8Array.from(content));
  }

  delete(path: string): void {
    this.#files.delete(path);
  }

  markRaced(path: string, raced = true): void {
    if (raced) this.#raced.add(path);
    else this.#raced.delete(path);
  }

  async read(path: string, maxTextBytes: number): Promise<FileSnapshot> {
    const bytes = this.#files.get(path);
    if (!bytes) return missingSnapshot(path);
    const buffer = Buffer.from(bytes);
    const common = {
      path,
      exists: true,
      sha256: sha256Hex(buffer),
      size: buffer.byteLength,
      raced: this.#raced.has(path),
    };
    if (buffer.byteLength > maxTextBytes) {
      return { ...common, oversized: true, mediaType: inferMediaType(path) };
    }
    if (looksBinary(buffer)) {
      return { ...common, binary: true, mediaType: inferMediaType(path, true) };
    }
    const redaction = redactSecrets(buffer.toString("utf8"));
    return {
      ...common,
      text: redaction.text,
      redacted: redaction.redacted,
      mediaType: inferMediaType(path),
    };
  }
}

function fileEvidenceAtom(
  observation: ObservationEnvelope,
  change: FileChange,
  before: FileSnapshot,
  after: FileSnapshot,
  contentBudget: number,
  causalBeforeAvailable: boolean,
): EvidenceAtom {
  const noEffect = causalBeforeAvailable && snapshotsHaveSameContent(before, after);
  const metadataOnly = noEffect || !causalBeforeAvailable || snapshotUnsafeForContent(before) || snapshotUnsafeForContent(after);
  const rawDiff = !noEffect && !metadataOnly && contentBudget > 0
    ? makeDiff(change.path, before.text ?? "", after.text ?? "", before.exists, after.exists)
    : undefined;
  const clipped = rawDiff ? truncateUtf8(rawDiff, contentBudget) : { text: undefined, truncated: false };
  const beforeMeta = snapshotMetadata(before);
  const afterMeta = snapshotMetadata(after);
  const hashes = `${before.sha256 ?? "missing"}:${after.sha256 ?? "missing"}`;
  const atomId = `atom-file-${sha256Hex(`${observation.runId}\u0000${observation.cursor}\u0000${change.path}\u0000${hashes}`).slice(0, 20)}`;
  const flags = [
    before.raced || after.raced ? "race detected" : undefined,
    !causalBeforeAvailable ? "causal before-state unavailable" : undefined,
    before.binary || after.binary ? "binary content" : undefined,
    before.oversized || after.oversized ? "oversized text" : undefined,
    before.error || after.error ? "capture error" : undefined,
    noEffect ? "no effective content change" : undefined,
  ].filter(Boolean).join(", ");

  const metadata: Record<string, JsonValue> = {
    changeKind: change.kind,
    semanticEffect: noEffect ? "none" : "observed_or_unknown",
    before: beforeMeta,
    after: afterMeta,
    contentDisposition: noEffect
      ? "no_effect"
      : !causalBeforeAvailable
      ? "causal_before_unavailable"
      : metadataOnly
        ? "metadata_hash_only"
      : contentBudget <= 0
        ? "event_diff_budget_exhausted"
        : clipped.truncated
          ? "bounded_diff"
          : "complete_diff",
  };

  return deepFreeze({
    id: atomId,
    observationId: observation.id,
    cursor: observation.cursor,
    kind: rawDiff ? "file_diff" : "file_change",
    channel: observation.channel,
    authority: observation.authority,
    summary: noEffect
      ? `No effective content change for ${change.path}.`
      : `${change.kind} ${change.path}${flags ? ` (${flags})` : ""}`,
    locator: {
      path: change.path,
      sha256: after.sha256 ?? before.sha256,
      mediaType: after.mediaType ?? before.mediaType,
    },
    content: clipped.text,
    redacted: Boolean(before.redacted || after.redacted),
    truncated: Boolean(clipped.truncated || (!metadataOnly && contentBudget <= 0)),
    metadata,
  });
}

interface SymbolCandidate {
  symbol: string;
  startLine: number;
  snippet: string;
}

function symbolEvidenceAtoms(
  observation: ObservationEnvelope,
  change: FileChange,
  before: FileSnapshot,
  after: FileSnapshot,
  maxSymbols: number,
  eventContentBudget: number,
  maxAtomContentBytes: number,
): EvidenceAtom[] {
  if (snapshotUnsafeForContent(before) || snapshotUnsafeForContent(after)) return [];
  const oldCandidates = changedSymbolCandidates(before.text ?? "", after.text ?? "", "before");
  const newCandidates = changedSymbolCandidates(before.text ?? "", after.text ?? "", "after");
  const oldBySymbol = new Map(oldCandidates.map((candidate) => [candidate.symbol, candidate]));
  const newSymbols = new Set(newCandidates.map((candidate) => candidate.symbol));
  const classified = [
    ...newCandidates.map((candidate) => ({
      candidate,
      direction: oldBySymbol.has(candidate.symbol) ? "modified" : "introduced",
      snapshot: after,
    })),
    ...oldCandidates
      .filter((candidate) => !newSymbols.has(candidate.symbol))
      .map((candidate) => ({ candidate, direction: "removed", snapshot: before })),
  ].slice(0, maxSymbols);

  const atoms: EvidenceAtom[] = [];
  let remaining = eventContentBudget;
  for (const entry of classified) {
    if (remaining <= 0) break;
    const limit = Math.min(remaining, maxAtomContentBytes, 2048);
    const clipped = truncateUtf8(entry.candidate.snippet, limit);
    const atomId = `atom-symbol-${sha256Hex(
      `${observation.runId}\u0000${observation.cursor}\u0000${change.path}\u0000${entry.candidate.symbol}\u0000${entry.direction}`,
    ).slice(0, 20)}`;
    const atom: EvidenceAtom = deepFreeze({
      id: atomId,
      observationId: observation.id,
      cursor: observation.cursor,
      kind: "symbol",
      channel: observation.channel,
      authority: observation.authority,
      summary: `${entry.direction} ${entry.candidate.symbol} in ${change.path}`,
      locator: {
        path: change.path,
        symbol: entry.candidate.symbol,
        startLine: entry.candidate.startLine,
        endLine: entry.candidate.startLine + entry.candidate.snippet.split("\n").length - 1,
        sha256: entry.snapshot.sha256,
        mediaType: entry.snapshot.mediaType,
      },
      content: clipped.text,
      redacted: Boolean(entry.snapshot.redacted),
      truncated: clipped.truncated,
      metadata: {
        direction: entry.direction,
        changeKind: change.kind,
        fileObservationAtom: `atom-file-${sha256Hex(
          `${observation.runId}\u0000${observation.cursor}\u0000${change.path}\u0000${before.sha256 ?? "missing"}:${after.sha256 ?? "missing"}`,
        ).slice(0, 20)}`,
      },
    });
    atoms.push(atom);
    remaining -= atom.content ? Buffer.byteLength(atom.content, "utf8") : 0;
  }
  return atoms;
}

function changedSymbolCandidates(before: string, after: string, side: "before" | "after"): SymbolCandidate[] {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]
  ) suffix += 1;
  const lines = side === "before" ? oldLines : newLines;
  const end = lines.length - suffix;
  const candidates: SymbolCandidate[] = [];
  for (let index = prefix; index < end; index += 1) {
    const symbol = declaredSymbol(lines[index]);
    if (!symbol) continue;
    const snippetEnd = Math.min(end, index + 6);
    candidates.push({
      symbol,
      startLine: index + 1,
      snippet: lines.slice(index, snippetEnd).join("\n"),
    });
  }
  return deduplicateSymbols(candidates);
}

function declaredSymbol(line: string): string | undefined {
  const patterns: Array<[RegExp, string]> = [
    [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, "function"],
    [/^\s*(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/, "class"],
    [/^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, "interface"],
    [/^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)/, "type"],
    [/^\s*def\s+([A-Za-z_]\w*)/, "def"],
    [/^\s*class\s+([A-Za-z_]\w*)/, "class"],
    [/^\s*(?:pub\s+)?fn\s+([A-Za-z_]\w*)/, "fn"],
    [/^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/, "type"],
    [/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, "func"],
    [/^\s*#+\s+(.+?)\s*#*$/, "section"],
  ];
  for (const [pattern, kind] of patterns) {
    const match = line.match(pattern);
    if (match) return `${kind}:${match[1].trim()}`;
  }
  return undefined;
}

function deduplicateSymbols(candidates: SymbolCandidate[]): SymbolCandidate[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.symbol)) return false;
    seen.add(candidate.symbol);
    return true;
  });
}

function extractFileChanges(observation: ObservationEnvelope): FileChange[] {
  const payload = asObject(observation.payload);
  const event = asObject(payload?.event) ?? payload;
  const item = asObject(event?.item) ?? event;
  if (!item || !Array.isArray(item.changes)) return [];
  return item.changes.flatMap((candidate) => {
    const change = asObject(candidate);
    return typeof change?.path === "string"
      ? [{ path: change.path, kind: typeof change.kind === "string" ? change.kind : "update" }]
      : [];
  });
}

function extractItemId(observation: ObservationEnvelope): string | undefined {
  const payload = asObject(observation.payload);
  if (typeof payload?.itemId === "string") return payload.itemId;
  const event = asObject(payload?.event) ?? payload;
  const item = asObject(event?.item) ?? event;
  return typeof item?.id === "string" ? item.id : undefined;
}

function snapshotUnsafeForContent(snapshot: FileSnapshot): boolean {
  return Boolean(snapshot.binary || snapshot.oversized || snapshot.raced || snapshot.error);
}

function snapshotsHaveSameContent(before: FileSnapshot, after: FileSnapshot): boolean {
  if (before.raced || after.raced || before.error || after.error) return false;
  if (before.exists !== after.exists) return false;
  if (!before.exists && !after.exists) return true;
  return Boolean(before.sha256 && after.sha256 && before.sha256 === after.sha256);
}

function snapshotMetadata(snapshot: FileSnapshot): Record<string, JsonValue> {
  const result: Record<string, JsonValue> = { exists: snapshot.exists };
  if (snapshot.sha256) result.sha256 = snapshot.sha256;
  if (snapshot.size !== undefined) result.size = snapshot.size;
  if (snapshot.mediaType) result.mediaType = snapshot.mediaType;
  if (snapshot.binary) result.binary = true;
  if (snapshot.oversized) result.oversized = true;
  if (snapshot.raced) result.raced = true;
  if (snapshot.redacted) result.redacted = true;
  if (snapshot.error) result.error = snapshot.error;
  return result;
}

function makeDiff(path: string, before: string, after: string, beforeExists: boolean, afterExists: boolean): string {
  if (before === after && beforeExists === afterExists) return `--- a/${path}\n+++ b/${path}\n@@ unchanged @@\n`;
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]
  ) suffix += 1;
  const oldChanged = oldLines.slice(prefix, oldLines.length - suffix);
  const newChanged = newLines.slice(prefix, newLines.length - suffix);
  const header = [
    `--- ${beforeExists ? `a/${path}` : "/dev/null"}`,
    `+++ ${afterExists ? `b/${path}` : "/dev/null"}`,
    `@@ -${prefix + 1},${oldChanged.length} +${prefix + 1},${newChanged.length} @@`,
  ];
  return `${[...header, ...oldChanged.map((line) => `-${line}`), ...newChanged.map((line) => `+${line}`)].join("\n")}\n`;
}

function truncateUtf8(text: string, maxBytes: number): { text?: string; truncated: boolean } {
  if (maxBytes <= 0) return { truncated: text.length > 0 };
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  const suffix = "\n... [diff truncated]\n";
  const usable = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let result = "";
  let used = 0;
  for (const character of text) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (used + bytes > usable) break;
    result += character;
    used += bytes;
  }
  return { text: `${result}${suffix}`, truncated: true };
}

function redactSecrets(text: string): { text: string; redacted: boolean } {
  let redacted = false;
  const replace = (pattern: RegExp, replacement: string | ((...args: string[]) => string)): void => {
    text = text.replace(pattern, (...args: string[]) => {
      redacted = true;
      return typeof replacement === "string" ? replacement : replacement(...args);
    });
  };
  replace(
    /((?:["']?(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret)["']?)\s*[:=]\s*)(["'])([^\r\n]*?)\2/gi,
    (_match, prefix, quote) => `${prefix}${quote}[REDACTED]${quote}`,
  );
  replace(
    /((?:["']?(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret)["']?)\s*[:=]\s*)([^\s,"'\]}]+)/gi,
    (_match, prefix) => `${prefix}[REDACTED]`,
  );
  replace(/(Authorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, (_match, prefix) => `${prefix}[REDACTED]`);
  replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]");
  replace(/\b(?:sk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{16,}\b/g, "[REDACTED TOKEN]");
  return { text, redacted };
}

function validateLimits(limits: EvidenceLimits): EvidenceLimits {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer.`);
  }
  return Object.freeze(limits);
}

function missingSnapshot(path: string): FileSnapshot {
  return { path, exists: false };
}

function looksBinary(bytes: Uint8Array): boolean {
  const inspected = bytes.subarray(0, Math.min(bytes.byteLength, 8192));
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
    md: "text/markdown",
    mjs: "text/javascript",
    py: "text/x-python",
    ts: "text/typescript",
    tsx: "text/typescript-jsx",
    txt: "text/plain",
    yaml: "application/yaml",
    yml: "application/yaml",
  };
  return (extension && known[extension]) || (binary ? "application/octet-stream" : "text/plain");
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function sha256Hex(value: string | Uint8Array): string {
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  return value;
}
