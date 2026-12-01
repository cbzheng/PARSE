/** Persistence adapters for the CuratorStore seam. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, truncate, unlink } from "node:fs/promises";
import { resolve } from "node:path";

import type { CuratorRunState, CuratorStore } from "./types";

interface JournalRecord {
  schemaVersion: 1;
  operation: "save";
  runId: string;
  expectedVersion: number | null;
  stateVersion: number;
  checksum: string;
  state: CuratorRunState;
}

interface JournalLoadResult {
  state?: CuratorRunState;
  tornAt?: number;
  appendNeedsNewline: boolean;
}

export interface AppendOnlyFileCuratorStoreOptions {
  lockTimeoutMs?: number;
  staleLockMs?: number;
}

/** Raised when optimistic concurrency detects a stale writer. */
export class CuratorStoreConflictError extends Error {
  readonly runId: string;
  readonly expectedVersion: number | null;
  readonly actualVersion: number | null;

  constructor(runId: string, expectedVersion: number | null, actualVersion: number | null) {
    super(`Stale Curator state for ${runId}: expected ${expectedVersion ?? "absent"}, found ${actualVersion ?? "absent"}.`);
    this.name = "CuratorStoreConflictError";
    this.runId = runId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export class CuratorStoreBusyError extends Error {
  constructor(file: string) {
    super(`Timed out waiting for Curator journal lock: ${file}.`);
    this.name = "CuratorStoreBusyError";
  }
}

/** Fast deterministic adapter for tests and in-process runs. */
export class InMemoryCuratorStore implements CuratorStore {
  readonly #states = new Map<string, CuratorRunState>();

  constructor(initialStates: readonly CuratorRunState[] = []) {
    for (const state of initialStates) this.#states.set(state.runId, clone(state));
  }

  async load(runId: string): Promise<CuratorRunState | undefined> {
    const state = this.#states.get(runId);
    return state ? clone(state) : undefined;
  }

  async save(state: CuratorRunState, expectedVersion: number | null): Promise<void> {
    assertStateIdentity(state);
    const current = this.#states.get(state.runId);
    assertExpectedVersion(state.runId, current?.version ?? null, expectedVersion);
    assertNextVersion(state, current?.version ?? null);
    this.#states.set(state.runId, clone(state));
  }
}

/**
 * Append-only JSONL adapter. Each successful optimistic save appends a complete
 * checksummed state revision; committed journal records are never rewritten.
 * An exclusive lock file makes the optimistic compare-and-append atomic across
 * processes. A crash-torn, uncommitted final line is ignored on load and
 * truncated under that lock immediately before the next append.
 */
export class AppendOnlyFileCuratorStore implements CuratorStore {
  readonly #directory: string;
  readonly #lockTimeoutMs: number;
  readonly #staleLockMs: number;

  constructor(directory: string, options: AppendOnlyFileCuratorStoreOptions = {}) {
    this.#directory = resolve(directory);
    this.#lockTimeoutMs = positiveDuration(options.lockTimeoutMs ?? 10_000, "lockTimeoutMs");
    this.#staleLockMs = positiveDuration(options.staleLockMs ?? 120_000, "staleLockMs");
  }

  async load(runId: string): Promise<CuratorRunState | undefined> {
    const file = this.#journalPath(runId);
    return serializeFile(file, async () => {
      await mkdir(this.#directory, { recursive: true });
      return withJournalLock(file, this.#lockTimeoutMs, this.#staleLockMs, async () =>
        (await loadJournal(file, runId)).state,
      );
    });
  }

  async save(state: CuratorRunState, expectedVersion: number | null): Promise<void> {
    assertStateIdentity(state);
    const file = this.#journalPath(state.runId);
    await serializeFile(file, async () => {
      await mkdir(this.#directory, { recursive: true });
      await withJournalLock(file, this.#lockTimeoutMs, this.#staleLockMs, async () => {
        const loaded = await loadJournal(file, state.runId);
        const current = loaded.state;
        assertExpectedVersion(state.runId, current?.version ?? null, expectedVersion);
        assertNextVersion(state, current?.version ?? null);

        if (loaded.tornAt !== undefined) await truncate(file, loaded.tornAt);
        const snapshot = clone(state);
        const stateJson = JSON.stringify(snapshot);
        const record: JournalRecord = {
          schemaVersion: 1,
          operation: "save",
          runId: state.runId,
          expectedVersion,
          stateVersion: state.version,
          checksum: sha256(stateJson),
          state: snapshot,
        };
        const handle = await open(file, "a", 0o600);
        try {
          const separator = loaded.tornAt === undefined && loaded.appendNeedsNewline ? "\n" : "";
          await handle.writeFile(`${separator}${JSON.stringify(record)}\n`, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
      });
    });
  }

  #journalPath(runId: string): string {
    const readable = runId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "run";
    return resolve(this.#directory, `${readable}-${sha256(runId).slice(0, 12)}.jsonl`);
  }
}

/** Short aliases for callers that prefer adapter role first. */
export { InMemoryCuratorStore as MemoryCuratorStore };
export { AppendOnlyFileCuratorStore as FileCuratorStore };

async function loadJournal(file: string, expectedRunId: string): Promise<JournalLoadResult> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) return { appendNeedsNewline: false };
    throw error;
  }

  let latest: CuratorRunState | undefined;
  const lines = text.split("\n");
  const hasTrailingNewline = text.endsWith("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line) continue;
    let candidate: unknown;
    try {
      candidate = JSON.parse(line);
    } catch (error) {
      if (!hasTrailingNewline && index === lines.length - 1) {
        const finalNewline = text.lastIndexOf("\n");
        return {
          state: latest ? clone(latest) : undefined,
          tornAt: Buffer.byteLength(text.slice(0, finalNewline + 1), "utf8"),
          appendNeedsNewline: false,
        };
      }
      throw new Error(`Invalid Curator journal JSON at ${file}:${index + 1}: ${errorMessage(error)}`);
    }
    const record = validateRecord(candidate, file, index + 1);
    if (record.runId !== expectedRunId || record.state.runId !== expectedRunId) {
      throw new Error(`Curator journal run ID mismatch at ${file}:${index + 1}.`);
    }
    const stateJson = JSON.stringify(record.state);
    if (sha256(stateJson) !== record.checksum) {
      throw new Error(`Curator journal checksum mismatch at ${file}:${index + 1}.`);
    }
    const actualBefore = latest?.version ?? null;
    if (record.expectedVersion !== actualBefore) {
      throw new Error(`Broken Curator journal version chain at ${file}:${index + 1}.`);
    }
    assertNextVersion(record.state, actualBefore);
    latest = record.state;
  }
  return {
    state: latest ? clone(latest) : undefined,
    appendNeedsNewline: text.length > 0 && !hasTrailingNewline,
  };
}

function validateRecord(value: unknown, file: string, line: number): JournalRecord {
  const record = asObject(value);
  if (
    record?.schemaVersion !== 1
    || record.operation !== "save"
    || typeof record.runId !== "string"
    || (record.expectedVersion !== null && !Number.isSafeInteger(record.expectedVersion))
    || !Number.isSafeInteger(record.stateVersion)
    || typeof record.checksum !== "string"
    || !asObject(record.state)
  ) {
    throw new Error(`Invalid Curator journal record at ${file}:${line}.`);
  }
  const typed = value as JournalRecord;
  if (typed.state.version !== typed.stateVersion) {
    throw new Error(`Curator journal stateVersion mismatch at ${file}:${line}.`);
  }
  return typed;
}

function assertExpectedVersion(runId: string, actual: number | null, expected: number | null): void {
  if (actual !== expected) throw new CuratorStoreConflictError(runId, expected, actual);
}

function assertNextVersion(state: CuratorRunState, priorVersion: number | null): void {
  const expected = priorVersion === null ? 0 : priorVersion + 1;
  if (state.version !== expected) {
    throw new Error(`Curator state ${state.runId} must save version ${expected}; received ${state.version}.`);
  }
}

function assertStateIdentity(state: CuratorRunState): void {
  if (!state.runId.trim()) throw new Error("Curator state runId must not be empty.");
  if (!Number.isSafeInteger(state.version) || state.version < 0) {
    throw new Error("Curator state version must be a non-negative safe integer.");
  }
}

async function withJournalLock<T>(
  file: string,
  timeoutMs: number,
  staleLockMs: number,
  operation: () => Promise<T>,
): Promise<T> {
  const lockPath = `${file}.lock`;
  const token = `${process.pid}:${Date.now()}:${randomUUID()}`;
  const deadline = Date.now() + timeoutMs;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  while (!handle) {
    try {
      const candidate = await open(lockPath, "wx", 0o600);
      try {
        await candidate.writeFile(`${token}\n`, "utf8");
        await candidate.sync();
        handle = candidate;
      } catch (error) {
        await candidate.close();
        await unlink(lockPath).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
      await reclaimStaleLock(lockPath, staleLockMs);
      if (Date.now() >= deadline) throw new CuratorStoreBusyError(file);
      await delay(Math.min(50, Math.max(5, deadline - Date.now())));
    }
  }

  try {
    return await operation();
  } finally {
    await handle.close();
    // A stale-lock recovery may have replaced the path. Delete only the lock
    // whose token this process created, never a successor's lock.
    try {
      const currentToken = (await readFile(lockPath, "utf8")).trim();
      if (currentToken === token) await unlink(lockPath);
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
    }
  }
}

async function reclaimStaleLock(lockPath: string, staleLockMs: number): Promise<void> {
  try {
    const lockStat = await stat(lockPath);
    if (Date.now() - lockStat.mtimeMs <= staleLockMs) return;
    const stalePath = `${lockPath}.stale-${Date.now()}-${process.pid}-${randomUUID()}`;
    await rename(lockPath, stalePath);
  } catch (error) {
    // Another contender may have released or reclaimed it first.
    if (!isMissingFileError(error)) throw error;
  }
}

function positiveDuration(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer.`);
  return value;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

const fileQueues = new Map<string, Promise<void>>();

async function serializeFile<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const previous = fileQueues.get(file) ?? Promise.resolve();
  let release = (): void => undefined;
  const current = new Promise<void>((resolvePromise) => { release = resolvePromise; });
  const queued = previous.then(() => current);
  fileQueues.set(file, queued);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (fileQueues.get(file) === queued) fileQueues.delete(file);
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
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
