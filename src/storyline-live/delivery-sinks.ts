import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, truncate, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { ObservationEnvelope } from "../storyline-curator/types";
import type {
  ObservationJournal,
  StorylineDeliverySink,
  StorylineStreamEvent,
} from "./types";

export interface JsonlStorylineDeliverySinkOptions {
  streamPath: string;
  latestSnapshotPath: string;
  baselineLatestSnapshotPath?: string;
  existing?: "reject" | "resume";
  runId?: string;
}

/**
 * Durable append-only stream adapter. Full semantic snapshots are also
 * exposed through one atomically replaced latest-snapshot file.
 */
export class JsonlStorylineDeliverySink implements StorylineDeliverySink {
  readonly #streamPath: string;
  readonly #latestSnapshotPath: string;
  readonly #baselineLatestSnapshotPath?: string;
  readonly #existing: "reject" | "resume";
  #runId: string | undefined;
  #initialized = false;
  #lastRevision = 0;
  #queue = Promise.resolve();

  constructor(options: JsonlStorylineDeliverySinkOptions) {
    this.#streamPath = resolve(options.streamPath);
    this.#latestSnapshotPath = resolve(options.latestSnapshotPath);
    this.#baselineLatestSnapshotPath = options.baselineLatestSnapshotPath
      ? resolve(options.baselineLatestSnapshotPath)
      : undefined;
    this.#existing = options.existing ?? "reject";
    this.#runId = options.runId;
  }

  async append(event: StorylineStreamEvent): Promise<void> {
    const work = this.#queue.then(async () => {
      await this.#initialize();
      if (this.#runId && event.runId !== this.#runId) {
        throw new Error(`Stream event belongs to ${event.runId}, not ${this.#runId}.`);
      }
      this.#runId ??= event.runId;
      if (event.deliveryRevision <= this.#lastRevision) {
        throw new Error(
          `Stream revision ${event.deliveryRevision} must be greater than ${this.#lastRevision}.`,
        );
      }
      const handle = await open(this.#streamPath, "a", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(event)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      this.#lastRevision = event.deliveryRevision;
      if (event.type === "snapshot") {
        if (event.storyline.run.id !== event.runId) {
          throw new Error("Snapshot storyline run ID does not match its stream envelope.");
        }
        await atomicWriteJson(this.#latestSnapshotPath, event.storyline);
      } else if (event.type === "baseline_snapshot" && this.#baselineLatestSnapshotPath) {
        if (event.baseline.runId !== event.runId) {
          throw new Error("Baseline snapshot run ID does not match its stream envelope.");
        }
        await atomicWriteJson(this.#baselineLatestSnapshotPath, {
          ...event.baseline,
          deliveryRevision: event.deliveryRevision,
        });
      }
    });
    this.#queue = work.catch(() => undefined);
    return work;
  }

  async close(): Promise<void> {
    await this.#queue;
  }

  async lastRevision(): Promise<number> {
    await this.#queue;
    await this.#initialize();
    return this.#lastRevision;
  }

  async #initialize(): Promise<void> {
    if (this.#initialized) return;
    await mkdir(dirname(this.#streamPath), { recursive: true });
    await mkdir(dirname(this.#latestSnapshotPath), { recursive: true });
    if (this.#baselineLatestSnapshotPath) {
      await mkdir(dirname(this.#baselineLatestSnapshotPath), { recursive: true });
    }
    if (this.#existing === "reject") {
      const handle = await open(this.#streamPath, "wx", 0o600);
      await handle.close();
    } else {
      const journal = await readDeliveryJournal(this.#streamPath);
      if (this.#runId && journal.runId && journal.runId !== this.#runId) {
        throw new Error(`Storyline stream belongs to ${journal.runId}, not ${this.#runId}.`);
      }
      this.#runId ??= journal.runId;
      this.#lastRevision = journal.revision;
      if (journal.committedBytes < journal.totalBytes) {
        await truncate(this.#streamPath, journal.committedBytes);
      }
      const handle = await open(this.#streamPath, "a", 0o600);
      await handle.close();
      if (journal.latestSnapshot) {
        await atomicWriteJson(this.#latestSnapshotPath, journal.latestSnapshot);
      } else {
        await unlink(this.#latestSnapshotPath).catch((error) => {
          if (!isMissing(error)) throw error;
        });
      }
      if (this.#baselineLatestSnapshotPath) {
        if (journal.latestBaselineSnapshot) {
          await atomicWriteJson(this.#baselineLatestSnapshotPath, journal.latestBaselineSnapshot);
        } else {
          await unlink(this.#baselineLatestSnapshotPath).catch((error) => {
            if (!isMissing(error)) throw error;
          });
        }
      }
    }
    this.#initialized = true;
  }
}

export class InMemoryStorylineDeliverySink implements StorylineDeliverySink {
  readonly events: StorylineStreamEvent[] = [];

  async append(event: StorylineStreamEvent): Promise<void> {
    const previous = this.events.at(-1)?.deliveryRevision ?? 0;
    if (event.deliveryRevision <= previous) {
      throw new Error(`Stream revision ${event.deliveryRevision} is not monotonic.`);
    }
    this.events.push(structuredClone(event));
  }

  async lastRevision(): Promise<number> {
    return this.events.at(-1)?.deliveryRevision ?? 0;
  }
}

export interface JsonlObservationJournalOptions {
  path: string;
  existing?: "reject" | "resume";
}

export class JsonlObservationJournal implements ObservationJournal {
  readonly #path: string;
  readonly #existing: "reject" | "resume";
  #initialized = false;
  #lastCursor = 0;
  #runId: string | undefined;
  #ids = new Map<string, string>();
  #queue = Promise.resolve();

  constructor(options: JsonlObservationJournalOptions) {
    this.#path = resolve(options.path);
    this.#existing = options.existing ?? "reject";
  }

  async append(observation: ObservationEnvelope): Promise<void> {
    const work = this.#queue.then(async () => {
      await this.#initialize();
      const serialized = stableJson(observation);
      if (this.#runId && observation.runId !== this.#runId) {
        throw new Error(`Observation belongs to ${observation.runId}, not ${this.#runId}.`);
      }
      this.#runId ??= observation.runId;
      const existing = this.#ids.get(observation.id);
      if (existing) {
        if (existing !== serialized) {
          throw new Error(`Observation ${observation.id} conflicts with its journal entry.`);
        }
        return;
      }
      if (observation.cursor <= this.#lastCursor) {
        throw new Error(
          `Observation cursor ${observation.cursor} must be greater than ${this.#lastCursor}.`,
        );
      }
      const handle = await open(this.#path, "a", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(observation)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      this.#ids.set(observation.id, serialized);
      this.#lastCursor = observation.cursor;
    });
    this.#queue = work.catch(() => undefined);
    return work;
  }

  async close(): Promise<void> {
    await this.#queue;
  }

  async #initialize(): Promise<void> {
    if (this.#initialized) return;
    await mkdir(dirname(this.#path), { recursive: true });
    if (this.#existing === "reject") {
      const handle = await open(this.#path, "wx", 0o600);
      await handle.close();
    } else {
      let text = "";
      try {
        text = await readFile(this.#path, "utf8");
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      const journal = committedJsonl(text);
      for (const [index, line] of journal.lines.entries()) {
        const observation = JSON.parse(line) as ObservationEnvelope;
        if (!observation.id || !Number.isSafeInteger(observation.cursor)) {
          throw new Error(`Invalid observation journal record at line ${index + 1}.`);
        }
        if (observation.cursor <= this.#lastCursor) {
          throw new Error(`Broken observation cursor order at line ${index + 1}.`);
        }
        if (this.#runId && observation.runId !== this.#runId) {
          throw new Error(`Observation journal mixes run IDs at line ${index + 1}.`);
        }
        this.#runId ??= observation.runId;
        this.#lastCursor = observation.cursor;
        this.#ids.set(observation.id, stableJson(observation));
      }
      if (journal.committedBytes < journal.totalBytes) {
        await truncate(this.#path, journal.committedBytes);
      }
      const handle = await open(this.#path, "a", 0o600);
      await handle.close();
    }
    this.#initialized = true;
  }
}

export class InMemoryObservationJournal implements ObservationJournal {
  readonly observations: ObservationEnvelope[] = [];

  async append(observation: ObservationEnvelope): Promise<void> {
    const existing = this.observations.find((item) => item.id === observation.id);
    if (existing) {
      if (stableJson(existing) !== stableJson(observation)) {
        throw new Error(`Observation ${observation.id} conflicts with its journal entry.`);
      }
      return;
    }
    const previousCursor = this.observations.at(-1)?.cursor ?? 0;
    if (observation.cursor <= previousCursor) {
      throw new Error(`Observation cursor ${observation.cursor} is not monotonic.`);
    }
    this.observations.push(structuredClone(observation));
  }
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function readDeliveryJournal(path: string): Promise<{
  revision: number;
  committedBytes: number;
  totalBytes: number;
  runId?: string;
  latestSnapshot?: Extract<StorylineStreamEvent, { type: "snapshot" }>["storyline"];
  latestBaselineSnapshot?: Extract<StorylineStreamEvent, { type: "baseline_snapshot" }>["baseline"] & { deliveryRevision: number };
}> {
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return { revision: 0, committedBytes: 0, totalBytes: 0 };
    throw error;
  }
  const journal = committedJsonl(text);
  let revision = 0;
  let runId: string | undefined;
  let latestSnapshot: Extract<StorylineStreamEvent, { type: "snapshot" }>["storyline"] | undefined;
  let latestBaselineSnapshot: (Extract<StorylineStreamEvent, { type: "baseline_snapshot" }>["baseline"] & { deliveryRevision: number }) | undefined;
  for (const [index, line] of journal.lines.entries()) {
    const event = JSON.parse(line) as Partial<StorylineStreamEvent>;
    if (!Number.isSafeInteger(event.deliveryRevision) || event.deliveryRevision! <= revision) {
      throw new Error(`Invalid stream revision at ${path}:${index + 1}.`);
    }
    if (typeof event.runId !== "string" || !event.runId) {
      throw new Error(`Invalid outcome run ID at ${path}:${index + 1}.`);
    }
    if (runId && event.runId !== runId) {
      throw new Error(`Storyline stream mixes run IDs at ${path}:${index + 1}.`);
    }
    runId ??= event.runId;
    if (event.type === "snapshot") latestSnapshot = event.storyline;
    if (event.type === "baseline_snapshot") {
      latestBaselineSnapshot = {
        ...(event.baseline as Extract<StorylineStreamEvent, { type: "baseline_snapshot" }>["baseline"]),
        deliveryRevision: event.deliveryRevision!,
      };
    }
    revision = event.deliveryRevision!;
  }
  return {
    revision,
    committedBytes: journal.committedBytes,
    totalBytes: journal.totalBytes,
    runId,
    latestSnapshot,
    latestBaselineSnapshot,
  };
}

function committedJsonl(text: string): {
  lines: string[];
  committedBytes: number;
  totalBytes: number;
} {
  const finalNewline = text.lastIndexOf("\n");
  const prefix = finalNewline < 0 ? "" : text.slice(0, finalNewline + 1);
  return {
    lines: prefix.split("\n").filter((line) => line.length > 0),
    committedBytes: Buffer.byteLength(prefix, "utf8"),
    totalBytes: Buffer.byteLength(text, "utf8"),
  };
}

function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
