import { createHash } from "node:crypto";
import { posix } from "node:path";

export type ResourceAvailability = "available" | "unavailable";
export type ResourceChangeKind = "created" | "updated" | "deleted" | "renamed";

export interface ResourceVersion {
  id: string;
  logicalResourceId: string;
  ordinal: number;
  cursor: number;
  path: string;
  change: ResourceChangeKind;
  availability: ResourceAvailability;
  sha256?: string;
  resourceId?: string;
  mediaType?: string;
  sizeBytes?: number;
  renamedFrom?: string;
}

export interface ResourceThread {
  id: string;
  epoch: number;
  initialPath: string;
  createdAtCursor: number;
  versions: readonly ResourceVersion[];
}

export type ResourceObservation =
  | {
      kind: "upsert";
      cursor: number;
      path: string;
      sha256: string;
      resourceId: string;
      mediaType?: string;
      sizeBytes?: number;
    }
  | {
      kind: "delete";
      cursor: number;
      path: string;
    }
  | {
      kind: "rename";
      cursor: number;
      fromPath: string;
      path: string;
      sha256: string;
      resourceId: string;
      mediaType?: string;
      sizeBytes?: number;
    };

export interface ResourceCatalogChange {
  kind: "version_added" | "unchanged" | "ignored";
  reason: string;
  version?: ResourceVersion;
}

export interface ResourceCatalogSnapshot {
  threads: ResourceThread[];
}

interface MutableResourceThread {
  id: string;
  epoch: number;
  initialPath: string;
  createdAtCursor: number;
  versions: ResourceVersion[];
}

interface PathEvent {
  cursor: number;
  sequence: number;
  path: string;
  logicalResourceId: string;
  versionId: string;
  availability: ResourceAvailability;
  redirectPath?: string;
}

/**
 * Cursor-aware resource identity. Callers provide workspace observations; the
 * module hides path normalization, deletion/recreation epochs, rename rules,
 * de-duplication, and prefix-safe lookup behind one catalog interface.
 */
export class WorkspaceResourceCatalog {
  readonly #threads = new Map<string, MutableResourceThread>();
  readonly #pathEvents = new Map<string, PathEvent[]>();
  #sequence = 0;

  constructor(snapshot?: ResourceCatalogSnapshot) {
    if (!snapshot) return;
    for (const thread of snapshot.threads) {
      const restored = validateThread(thread);
      this.#threads.set(restored.id, restored);
      for (const version of restored.versions) this.#indexVersion(version);
    }
  }

  ingest(
    observations: ResourceObservation | readonly ResourceObservation[],
  ): ResourceCatalogChange[] {
    const batch = Array.isArray(observations) ? observations : [observations];
    return batch.map((observation) => this.#ingestOne(observation));
  }

  resolve(logicalResourceId: string, throughCursor = Number.MAX_SAFE_INTEGER): ResourceVersion | undefined {
    const thread = this.#threads.get(logicalResourceId);
    if (!thread) return undefined;
    return latestVersion(thread.versions, throughCursor);
  }

  resolvePath(path: string, throughCursor = Number.MAX_SAFE_INTEGER): ResourceVersion | undefined {
    // A path outside the workspace cannot be in the catalog. An agent that
    // writes one file elsewhere must not stop the lookup for everything else.
    if (!isWorkspaceResourcePath(path)) return undefined;
    const normalized = normalizeResourcePath(path);
    const event = latestPathEvent(this.#pathEvents.get(normalized) ?? [], throughCursor);
    if (!event) return undefined;
    if (event.availability === "unavailable") {
      const source = this.#version(event.logicalResourceId, event.versionId);
      return source && source.path === normalized
        ? source
        : source
          ? { ...source, path: normalized, availability: "unavailable" }
          : undefined;
    }
    return this.#version(event.logicalResourceId, event.versionId);
  }

  thread(logicalResourceId: string): ResourceThread | undefined {
    const thread = this.#threads.get(logicalResourceId);
    return thread ? freezeThread(thread) : undefined;
  }

  snapshot(): ResourceCatalogSnapshot {
    return {
      threads: [...this.#threads.values()]
        .sort((left, right) => left.createdAtCursor - right.createdAtCursor || left.id.localeCompare(right.id))
        .map(freezeThread),
    };
  }

  #ingestOne(observation: ResourceObservation): ResourceCatalogChange {
    const cursor = validCursor(observation.cursor);
    if (observation.kind === "upsert") {
      const path = normalizeResourcePath(observation.path);
      const identity = resourceIdentity(observation);
      const active = this.resolvePath(path, cursor);
      if (
        active?.availability === "available"
        && active.sha256 === identity.sha256
      ) {
        return { kind: "unchanged", reason: "The normalized path and content hash are unchanged." };
      }
      const thread = active?.availability === "available"
        ? this.#threads.get(active.logicalResourceId)!
        : this.#createThread(path, cursor);
      const previous = latestVersion(thread.versions, cursor);
      const version = this.#append(thread, {
        cursor,
        path,
        change: previous ? "updated" : "created",
        availability: "available",
        ...identity,
      });
      this.#addPathEvent(path, version, "available");
      return { kind: "version_added", reason: previous ? "The resource content changed." : "A resource epoch began.", version };
    }

    if (observation.kind === "delete") {
      const path = normalizeResourcePath(observation.path);
      const active = this.resolvePath(path, cursor);
      if (!active || active.availability === "unavailable") {
        return { kind: "ignored", reason: "No available resource exists at the path." };
      }
      const thread = this.#threads.get(active.logicalResourceId)!;
      const version = this.#append(thread, {
        cursor,
        path,
        change: "deleted",
        availability: "unavailable",
        ...(active.sha256 ? { sha256: active.sha256 } : {}),
        ...(active.mediaType ? { mediaType: active.mediaType } : {}),
        ...(active.sizeBytes !== undefined ? { sizeBytes: active.sizeBytes } : {}),
      });
      this.#addPathEvent(path, version, "unavailable");
      return { kind: "version_added", reason: "The resource became unavailable.", version };
    }

    const fromPath = normalizeResourcePath(observation.fromPath);
    const path = normalizeResourcePath(observation.path);
    if (fromPath === path) {
      return this.#ingestOne({ ...observation, kind: "upsert", path });
    }
    const active = this.resolvePath(fromPath, cursor);
    const identity = resourceIdentity(observation);
    if (!active || active.availability !== "available") {
      return { kind: "ignored", reason: "The rename source is not available." };
    }
    if (active.sha256 !== identity.sha256) {
      return { kind: "ignored", reason: "A rename can preserve identity only when the captured hash is unchanged." };
    }
    const occupied = this.resolvePath(path, cursor);
    if (occupied?.availability === "available" && occupied.logicalResourceId !== active.logicalResourceId) {
      return { kind: "ignored", reason: "The rename target is already occupied by another resource epoch." };
    }
    const thread = this.#threads.get(active.logicalResourceId)!;
    const version = this.#append(thread, {
      cursor,
      path,
      renamedFrom: fromPath,
      change: "renamed",
      availability: "available",
      ...identity,
    });
    this.#addPathEvent(fromPath, version, "unavailable", path);
    this.#addPathEvent(path, version, "available");
    return { kind: "version_added", reason: "An exact-hash rename preserved the logical resource identity.", version };
  }

  #createThread(path: string, cursor: number): MutableResourceThread {
    const epoch = 1 + [...this.#threads.values()].filter((thread) => thread.initialPath === path).length;
    const id = `resource-thread-${digest(`${path}\u0000${epoch}\u0000${cursor}`).slice(0, 24)}`;
    const thread: MutableResourceThread = { id, epoch, initialPath: path, createdAtCursor: cursor, versions: [] };
    this.#threads.set(id, thread);
    return thread;
  }

  #append(
    thread: MutableResourceThread,
    value: Omit<ResourceVersion, "id" | "logicalResourceId" | "ordinal">,
  ): ResourceVersion {
    const prior = thread.versions.at(-1);
    if (prior && value.cursor < prior.cursor) {
      throw new Error(`Resource observations for ${thread.id} must be ingested in cursor order.`);
    }
    const ordinal = thread.versions.length + 1;
    const version: ResourceVersion = Object.freeze({
      id: `resource-version-${digest(`${thread.id}\u0000${ordinal}\u0000${JSON.stringify(value)}`).slice(0, 24)}`,
      logicalResourceId: thread.id,
      ordinal,
      ...value,
    });
    thread.versions.push(version);
    return version;
  }

  #addPathEvent(
    path: string,
    version: ResourceVersion,
    availability: ResourceAvailability,
    redirectPath?: string,
  ): void {
    const events = this.#pathEvents.get(path) ?? [];
    events.push({
      cursor: version.cursor,
      sequence: this.#sequence++,
      path,
      logicalResourceId: version.logicalResourceId,
      versionId: version.id,
      availability,
      ...(redirectPath ? { redirectPath } : {}),
    });
    this.#pathEvents.set(path, events);
  }

  #indexVersion(version: ResourceVersion): void {
    if (version.change === "renamed" && version.renamedFrom) {
      this.#addPathEvent(version.renamedFrom, version, "unavailable", version.path);
    }
    this.#addPathEvent(version.path, version, version.availability);
  }

  #version(logicalResourceId: string, versionId: string): ResourceVersion | undefined {
    return this.#threads.get(logicalResourceId)?.versions.find((version) => version.id === versionId);
  }
}

/** Whether a path names a file inside the agent's workspace (relative, no `..`). */
export function isWorkspaceResourcePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    normalizeResourcePath(value);
    return true;
  } catch {
    return false;
  }
}

export function normalizeResourcePath(value: string): string {
  if (typeof value !== "string") throw new TypeError("Resource path must be a string.");
  const normalized = posix.normalize(value.trim().replaceAll("\\", "/")).replace(/^\.\//, "");
  if (
    !normalized
    || normalized === "."
    || normalized === ".."
    || normalized.startsWith("/")
    || normalized.startsWith("../")
    || normalized.includes("/../")
    || normalized.includes("\u0000")
  ) throw new Error(`Unsafe resource path: ${value}`);
  return normalized;
}

function resourceIdentity(
  observation: Extract<ResourceObservation, { kind: "upsert" | "rename" }>,
): Pick<ResourceVersion, "sha256" | "resourceId" | "mediaType" | "sizeBytes"> {
  const sha256 = observation.sha256.toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Resource sha256 must contain 64 lowercase hexadecimal characters.");
  if (!observation.resourceId.trim()) throw new Error("Resource resourceId must be non-empty.");
  if (observation.sizeBytes !== undefined && (!Number.isSafeInteger(observation.sizeBytes) || observation.sizeBytes < 0)) {
    throw new Error("Resource sizeBytes must be a non-negative safe integer.");
  }
  const mediaType = observation.mediaType?.trim().toLowerCase();
  return {
    sha256,
    resourceId: observation.resourceId.trim(),
    ...(mediaType ? { mediaType } : {}),
    ...(observation.sizeBytes !== undefined ? { sizeBytes: observation.sizeBytes } : {}),
  };
}

function validateThread(thread: ResourceThread): MutableResourceThread {
  if (!thread.id || !Number.isSafeInteger(thread.epoch) || thread.epoch < 1) {
    throw new Error("Invalid resource thread snapshot.");
  }
  const initialPath = normalizeResourcePath(thread.initialPath);
  const versions = thread.versions.map((version, index) => {
    if (version.logicalResourceId !== thread.id || version.ordinal !== index + 1) {
      throw new Error(`Invalid version lineage for ${thread.id}.`);
    }
    return Object.freeze({ ...version, path: normalizeResourcePath(version.path) });
  });
  return { ...thread, initialPath, versions };
}

function freezeThread(thread: MutableResourceThread): ResourceThread {
  return Object.freeze({
    id: thread.id,
    epoch: thread.epoch,
    initialPath: thread.initialPath,
    createdAtCursor: thread.createdAtCursor,
    versions: Object.freeze([...thread.versions]),
  });
}

function latestVersion(versions: readonly ResourceVersion[], cursor: number): ResourceVersion | undefined {
  validCursor(cursor);
  return [...versions]
    .filter((version) => version.cursor <= cursor)
    .sort((left, right) => right.cursor - left.cursor || right.ordinal - left.ordinal)
    .at(0);
}

function latestPathEvent(events: readonly PathEvent[], cursor: number): PathEvent | undefined {
  validCursor(cursor);
  return [...events]
    .filter((event) => event.cursor <= cursor)
    .sort((left, right) => right.cursor - left.cursor || right.sequence - left.sequence)
    .at(0);
}

function validCursor(cursor: number): number {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("Resource cursor must be a non-negative safe integer.");
  return cursor;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
