import { createHash } from "node:crypto";
import { mkdir, open, readFile, truncate } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type {
  BaselineAuditRecord,
  BaselineAuditSink,
  BaselineRunState,
  BaselineStore,
} from "./types";

export class BaselineStoreConflictError extends Error {
  constructor(
    readonly runId: string,
    readonly expectedVersion: number | null,
    readonly actualVersion: number | null,
  ) {
    super(`Stale Baseline state for ${runId}: expected ${expectedVersion ?? "absent"}, found ${actualVersion ?? "absent"}.`);
    this.name = "BaselineStoreConflictError";
  }
}

export class InMemoryBaselineStore implements BaselineStore {
  readonly #states = new Map<string, BaselineRunState>();

  constructor(states: readonly BaselineRunState[] = []) {
    for (const state of states) this.#states.set(state.runId, structuredClone(state));
  }

  async load(runId: string): Promise<BaselineRunState | undefined> {
    const state = this.#states.get(runId);
    return state ? structuredClone(state) : undefined;
  }

  async save(state: BaselineRunState, expectedVersion: number | null): Promise<void> {
    const current = this.#states.get(state.runId);
    assertVersions(state, current?.version ?? null, expectedVersion);
    this.#states.set(state.runId, structuredClone(state));
  }
}

interface JournalRecord {
  schemaVersion: 1;
  runId: string;
  expectedVersion: number | null;
  stateVersion: number;
  checksum: string;
  state: BaselineRunState;
}

export class JsonlBaselineStore implements BaselineStore {
  readonly #path: string;
  #queue = Promise.resolve();

  constructor(path: string) {
    this.#path = resolve(path);
  }

  async load(runId: string): Promise<BaselineRunState | undefined> {
    await this.#queue;
    return (await loadJournal(this.#path, runId)).state;
  }

  async save(state: BaselineRunState, expectedVersion: number | null): Promise<void> {
    const work = this.#queue.then(async () => {
      const loaded = await loadJournal(this.#path, state.runId);
      assertVersions(state, loaded.state?.version ?? null, expectedVersion);
      await mkdir(dirname(this.#path), { recursive: true });
      if (loaded.tornAt !== undefined) await truncate(this.#path, loaded.tornAt);
      const record: JournalRecord = {
        schemaVersion: 1,
        runId: state.runId,
        expectedVersion,
        stateVersion: state.version,
        checksum: sha256(JSON.stringify(state)),
        state: structuredClone(state),
      };
      const handle = await open(this.#path, "a", 0o600);
      try {
        const separator = loaded.appendNeedsNewline && loaded.tornAt === undefined ? "\n" : "";
        await handle.writeFile(`${separator}${JSON.stringify(record)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    });
    this.#queue = work.catch(() => undefined);
    return work;
  }
}

export class JsonlBaselineAuditSink implements BaselineAuditSink {
  readonly #path: string;
  #queue = Promise.resolve();

  constructor(path: string) {
    this.#path = resolve(path);
  }

  async append(record: BaselineAuditRecord): Promise<void> {
    const work = this.#queue.then(async () => {
      await mkdir(dirname(this.#path), { recursive: true });
      const handle = await open(this.#path, "a", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    });
    this.#queue = work.catch(() => undefined);
    return work;
  }
}

export class InMemoryBaselineAuditSink implements BaselineAuditSink {
  readonly records: BaselineAuditRecord[] = [];
  append(record: BaselineAuditRecord): void {
    this.records.push(structuredClone(record));
  }
}

async function loadJournal(path: string, runId: string): Promise<{
  state?: BaselineRunState;
  tornAt?: number;
  appendNeedsNewline: boolean;
}> {
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return { appendNeedsNewline: false };
    throw error;
  }
  const lines = text.split("\n");
  const trailingNewline = text.endsWith("\n");
  let state: BaselineRunState | undefined;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let parsed: JournalRecord;
    try {
      parsed = JSON.parse(line) as JournalRecord;
    } catch (error) {
      if (index === lines.length - 1 && !trailingNewline) {
        const newline = text.lastIndexOf("\n");
        return {
          ...(state ? { state: structuredClone(state) } : {}),
          tornAt: Buffer.byteLength(text.slice(0, newline + 1), "utf8"),
          appendNeedsNewline: false,
        };
      }
      throw new Error(`Invalid Baseline state journal at line ${index + 1}: ${String(error)}`);
    }
    if (
      parsed.schemaVersion !== 1
      || parsed.runId !== runId
      || parsed.state?.runId !== runId
      || parsed.stateVersion !== parsed.state.version
      || parsed.checksum !== sha256(JSON.stringify(parsed.state))
    ) throw new Error(`Invalid Baseline state journal record at line ${index + 1}.`);
    assertVersions(parsed.state, state?.version ?? null, parsed.expectedVersion);
    state = structuredClone(parsed.state);
  }
  return {
    ...(state ? { state } : {}),
    appendNeedsNewline: text.length > 0 && !trailingNewline,
  };
}

function assertVersions(
  state: BaselineRunState,
  actual: number | null,
  expected: number | null,
): void {
  if (actual !== expected) throw new BaselineStoreConflictError(state.runId, expected, actual);
  const next = actual === null ? 0 : actual + 1;
  if (state.version !== next) throw new Error(`Baseline state ${state.runId} must advance to version ${next}.`);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}
