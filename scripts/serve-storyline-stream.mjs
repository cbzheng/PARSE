#!/usr/bin/env node

import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { buildStorylineInspection } from "./storyline-inspection.mjs";

const LOOPBACK_HOST = "127.0.0.1";
const DEFAULT_PORT = 4318;
const DEFAULT_POLL_INTERVAL_MS = 75;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_PREVIEW_FILES = 32;
const MAX_PREVIEW_BYTES = 10 * 1024 * 1024;
const MAX_PREVIEW_ENTRY_BYTES = 1024 * 1024;
const MAX_HOST_CONTEXT_BYTES = 64 * 1024;
const MAX_RECORDING_BYTES = 32 * 1024 * 1024;
const MAX_INSPECTION_INPUT_BYTES = 32 * 1024 * 1024;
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
const LIVE_STATES = new Set([
  "starting",
  "running",
  "draining",
  "completed",
  "degraded",
  "failed",
]);

export class StorylineViewerTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`Timed out after ${timeoutMs}ms waiting for a Storyline viewer.`);
    this.name = "StorylineViewerTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class StorylineBridgeClosedError extends Error {
  constructor(message = "The Storyline stream bridge closed before a viewer connected.") {
    super(message);
    this.name = "StorylineBridgeClosedError";
  }
}

export class StorylineDeliveryTimeoutError extends Error {
  constructor(deliveryRevision, timeoutMs) {
    super(
      `Timed out after ${timeoutMs}ms waiting for Storyline clients through stream revision ${deliveryRevision}.`,
    );
    this.name = "StorylineDeliveryTimeoutError";
    this.deliveryRevision = deliveryRevision;
    this.timeoutMs = timeoutMs;
  }
}

export async function startStorylineStreamBridge(options) {
  if (!options || typeof options.runDir !== "string" || options.runDir.trim() === "") {
    throw new Error("runDir is required.");
  }

  const port = parsePort(options.port ?? DEFAULT_PORT);
  const pollIntervalMs = positiveInteger(
    options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    "pollIntervalMs",
  );
  const heartbeatIntervalMs = positiveInteger(
    options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    "heartbeatIntervalMs",
  );
  const runOutputDir = path.resolve(options.runDir, "run");
  const streamPath = path.join(runOutputDir, "storyline-stream.jsonl");
  const latestSnapshotPath = path.join(runOutputDir, "storyline-latest.json");
  const baselineLatestSnapshotPath = path.join(runOutputDir, "baseline-latest.json");
  const taskPath = path.join(runOutputDir, "task.md");
  const observationsPath = path.join(runOutputDir, "storyline-observations.jsonl");
  const workspaceBaselinePath = path.join(runOutputDir, "workspace-baseline.json");
  const workspaceEvidencePath = path.join(runOutputDir, "workspace-evidence.jsonl");
  const resourceDirectory = path.join(runOutputDir, "renderer-resources");
  const runId = safeContextRunId(options.runId ?? path.basename(path.resolve(options.runDir)));
  const clients = new Set();
  const viewerGate = createViewerGate(clients);
  const deliveryGate = createStreamGate(clients);

  const server = createServer((request, response) => {
    void handleRequest({
      request,
      response,
      streamPath,
      latestSnapshotPath,
      baselineLatestSnapshotPath,
      taskPath,
      observationsPath,
      workspaceBaselinePath,
      workspaceEvidencePath,
      runId,
      resourceDirectory,
      pollIntervalMs,
      heartbeatIntervalMs,
      clients,
      onClientConnected: viewerGate.notifyConnected,
      onClientProgress: deliveryGate.notifyChanged,
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, LOOPBACK_HOST);
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    await closeServer(server);
    throw new Error("Could not determine the bridge listening address.");
  }

  let closed = false;
  return {
    host: LOOPBACK_HOST,
    port: address.port,
    eventsUrl: `http://${LOOPBACK_HOST}:${address.port}/events`,
    contextUrl: `http://${LOOPBACK_HOST}:${address.port}/context`,
    inspectionUrl: `http://${LOOPBACK_HOST}:${address.port}/inspection`,
    recordingUrl: `http://${LOOPBACK_HOST}:${address.port}/recording`,
    server,
    get clientCount() {
      return clients.size;
    },
    waitForClient(options = {}) {
      return viewerGate.wait(options);
    },
    waitForClientsThrough(deliveryRevision, options = {}) {
      return deliveryGate.wait(deliveryRevision, options);
    },
    async close() {
      if (closed) return;
      closed = true;
      viewerGate.close();
      deliveryGate.close();
      for (const client of clients) client.close();
      await closeServer(server);
    },
  };
}

/**
 * Separate-origin, read-only host for Curator-approved immutable static page
 * bundles. It resolves opaque preview IDs from the latest semantic snapshot;
 * callers can never provide a filesystem path or arbitrary localhost URL.
 */
export async function startStorylinePreviewBroker(options) {
  if (!options || typeof options.runDir !== "string" || options.runDir.trim() === "") {
    throw new Error("runDir is required.");
  }
  const port = parsePort(options.port ?? 0);
  const runOutputDir = path.resolve(options.runDir, "run");
  const latestSnapshotPath = path.join(runOutputDir, "storyline-latest.json");
  const resourceDirectory = path.join(runOutputDir, "renderer-resources");
  const server = createServer((request, response) => {
    void serveStaticPreview({
      request,
      response,
      latestSnapshotPath,
      resourceDirectory,
    });
  });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, LOOPBACK_HOST);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await closeServer(server);
    throw new Error("Could not determine the preview broker listening address.");
  }
  let closed = false;
  return {
    host: LOOPBACK_HOST,
    port: address.port,
    previewsUrl: `http://${LOOPBACK_HOST}:${address.port}/previews/`,
    server,
    async close() {
      if (closed) return;
      closed = true;
      await closeServer(server);
    },
  };
}

async function serveStaticPreview({ request, response, latestSnapshotPath, resourceDirectory }) {
  const origin = getHeader(request.headers.origin);
  if (origin && !isLoopbackHttpOrigin(origin)) {
    sendPlain(response, 403, "Forbidden origin.\n");
    return;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD");
    sendPlain(response, 405, "Method not allowed.\n");
    return;
  }
  const requestUrl = new URL(request.url ?? "/", `http://${LOOPBACK_HOST}`);
  const match = /^\/previews\/(preview-[a-f0-9]{24,64})(?:\/(.*))?$/.exec(requestUrl.pathname);
  if (!match || requestUrl.search || requestUrl.hash) {
    sendPlain(response, 404, "Preview not found.\n");
    return;
  }
  const storyline = await readJsonIfPresent(latestSnapshotPath);
  const representations = isRecord(storyline?.representationIndex)
    ? storyline.representationIndex
    : undefined;
  const representation = representations
    ? Object.values(representations).find((candidate) =>
      isRecord(candidate)
      && candidate.kind === "web_preview"
      && candidate.previewId === match[1]
    )
    : undefined;
  if (!isRecord(representation) || !Array.isArray(representation.assets)) {
    sendPlain(response, 404, "Preview not found.\n");
    return;
  }
  const assets = representation.assets.filter(isRecord);
  const totalBytes = assets.reduce((sum, asset) =>
    sum + (Number.isSafeInteger(asset.sizeBytes) ? Number(asset.sizeBytes) : MAX_PREVIEW_BYTES + 1), 0
  );
  if (assets.length < 1 || assets.length > MAX_PREVIEW_FILES || totalBytes > MAX_PREVIEW_BYTES) {
    sendPlain(response, 413, "Preview bundle is too large.\n");
    return;
  }
  const suffix = decodePreviewSuffix(match[2]);
  if (suffix instanceof Error) {
    sendPlain(response, 404, "Preview asset not found.\n");
    return;
  }
  const entryPath = safePreviewPath(representation.entryPath);
  if (!entryPath) {
    sendPlain(response, 404, "Preview not found.\n");
    return;
  }
  const requestedPath = suffix === ""
    ? entryPath
    : path.posix.join(path.posix.dirname(entryPath), suffix);
  const asset = assets.find((candidate) => candidate.path === requestedPath);
  if (
    !asset
    || typeof asset.resourceId !== "string"
    || !/^resource-[a-f0-9]{24,64}$/.test(asset.resourceId)
    || typeof asset.sha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(asset.sha256)
    || typeof asset.mediaType !== "string"
    || !SAFE_PREVIEW_MEDIA_TYPES.has(asset.mediaType)
    || !Number.isSafeInteger(asset.sizeBytes)
    || asset.sizeBytes < 0
    || (requestedPath === entryPath && asset.sizeBytes > MAX_PREVIEW_ENTRY_BYTES)
  ) {
    sendPlain(response, 404, "Preview asset not found.\n");
    return;
  }
  const file = path.join(resourceDirectory, asset.resourceId);
  try {
    const metadata = await lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== asset.sizeBytes) {
      sendPlain(response, 409, "Preview asset no longer matches its evidence.\n");
      return;
    }
    const body = await readFile(file);
    if (sha256(body) !== asset.sha256) {
      sendPlain(response, 409, "Preview asset no longer matches its evidence.\n");
      return;
    }
    response.writeHead(200, {
      "Content-Type": previewMediaType(asset.mediaType),
      "Content-Length": body.byteLength,
      "Cache-Control": "private, immutable, max-age=31536000",
      "Content-Security-Policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; font-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; media-src 'none'; worker-src 'none'; manifest-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors http://127.0.0.1:* http://localhost:*; sandbox allow-scripts allow-same-origin",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(request.method === "HEAD" ? undefined : body);
  } catch (error) {
    sendPlain(response, isMissing(error) ? 404 : 500, "Preview asset could not be read.\n");
  }
}

function decodePreviewSuffix(value) {
  if (!value) return "";
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return new Error("invalid encoding");
  }
  if (!safePreviewPath(decoded) || decoded.split("/").some((segment) => segment === "." || segment === "..")) {
    return new Error("invalid path");
  }
  return decoded;
}

function safePreviewPath(value) {
  if (typeof value !== "string" || !value || value.startsWith("/") || value.includes("\\")) return undefined;
  if (value === ".." || value.startsWith("../") || value.includes("/../") || value.includes("\0")) return undefined;
  return value;
}

function previewMediaType(mediaType) {
  return mediaType.startsWith("text/") || mediaType === "application/javascript" || mediaType === "application/json"
    ? `${mediaType}; charset=utf-8`
    : mediaType;
}

async function handleRequest(context) {
  const { request, response } = context;
  const requestUrl = new URL(request.url ?? "/", `http://${LOOPBACK_HOST}`);
  const origin = getHeader(request.headers.origin);

  if (origin && !isLoopbackHttpOrigin(origin)) {
    sendPlain(response, 403, "Forbidden origin.\n");
    return;
  }
  if (origin) setCorsHeaders(response, origin);

  if (requestUrl.pathname.startsWith("/resources/")) {
    await serveRendererResource({
      request,
      response,
      requestUrl,
      latestSnapshotPath: context.latestSnapshotPath,
      baselineLatestSnapshotPath: context.baselineLatestSnapshotPath,
      resourceDirectory: context.resourceDirectory,
    });
    return;
  }

  if (requestUrl.pathname === "/context") {
    await serveHostContext({
      request,
      response,
      taskPath: context.taskPath,
      runId: context.runId,
    });
    return;
  }

  if (requestUrl.pathname === "/recording") {
    await serveRecording({
      request,
      response,
      streamPath: context.streamPath,
      taskPath: context.taskPath,
      runId: context.runId,
      latestSnapshotPath: context.latestSnapshotPath,
      baselineLatestSnapshotPath: context.baselineLatestSnapshotPath,
      observationsPath: context.observationsPath,
      workspaceBaselinePath: context.workspaceBaselinePath,
      workspaceEvidencePath: context.workspaceEvidencePath,
    });
    return;
  }

  if (requestUrl.pathname === "/inspection") {
    await serveInspection({
      request,
      response,
      runId: context.runId,
      latestSnapshotPath: context.latestSnapshotPath,
      baselineLatestSnapshotPath: context.baselineLatestSnapshotPath,
      observationsPath: context.observationsPath,
      workspaceBaselinePath: context.workspaceBaselinePath,
      workspaceEvidencePath: context.workspaceEvidencePath,
    });
    return;
  }

  if (requestUrl.pathname !== "/events") {
    sendPlain(response, 404, "Not found.\n");
    return;
  }
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    sendPlain(response, 405, "Method not allowed.\n");
    return;
  }

  const lastEventId = parseLastEventId(getHeader(request.headers["last-event-id"]));
  if (lastEventId instanceof Error) {
    sendPlain(response, 400, `${lastEventId.message}\n`);
    return;
  }

  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  response.flushHeaders();

  const client = createClient({
    ...context,
    lastEventId,
  });
  context.clients.add(client);
  context.onClientConnected();
  context.onClientProgress();
  client.start();
}

async function serveRecording({
  request,
  response,
  streamPath,
  taskPath,
  runId,
  latestSnapshotPath,
  baselineLatestSnapshotPath,
  observationsPath,
  workspaceBaselinePath,
  workspaceEvidencePath,
}) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD");
    sendPlain(response, 405, "Method not allowed.\n");
    return;
  }
  try {
    const [streamMetadata, taskMetadata] = await Promise.all([
      lstat(streamPath).catch((error) => isMissing(error) ? undefined : Promise.reject(error)),
      lstat(taskPath).catch((error) => isMissing(error) ? undefined : Promise.reject(error)),
    ]);
    if (
      streamMetadata
      && (!streamMetadata.isFile() || streamMetadata.isSymbolicLink())
    ) {
      sendPlain(response, 404, "Storyline recording not found.\n");
      return;
    }
    if (streamMetadata && streamMetadata.size > MAX_RECORDING_BYTES) {
      sendPlain(response, 413, "Storyline recording is too large.\n");
      return;
    }
    if (
      !taskMetadata
      || !taskMetadata.isFile()
      || taskMetadata.isSymbolicLink()
    ) {
      sendPlain(response, 404, "Run context not found.\n");
      return;
    }
    if (taskMetadata.size > MAX_HOST_CONTEXT_BYTES) {
      sendPlain(response, 413, "Run context is too large.\n");
      return;
    }

    const [contents, userPrompt, inspection] = await Promise.all([
      streamMetadata ? readFile(streamPath) : Buffer.alloc(0),
      readFile(taskPath, "utf8"),
      readInspection({
        runId,
        latestSnapshotPath,
        baselineLatestSnapshotPath,
        observationsPath,
        workspaceBaselinePath,
        workspaceEvidencePath,
      }),
    ]);
    const events = completeRecordedEvents(contents, runId);
    const body = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      runId,
      recordedAt: new Date().toISOString(),
      completeThroughDeliveryRevision: events.at(-1)?.deliveryRevision ?? 0,
      eventCount: events.length,
      context: {
        schemaVersion: 1,
        runId,
        userPrompt: userPrompt.trim(),
      },
      inspection,
      events,
    }));
    response.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": body.byteLength,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    if (request.method === "HEAD") response.end();
    else response.end(body);
  } catch {
    sendPlain(response, 500, "Storyline recording could not be read.\n");
  }
}

async function serveInspection({
  request,
  response,
  runId,
  latestSnapshotPath,
  baselineLatestSnapshotPath,
  observationsPath,
  workspaceBaselinePath,
  workspaceEvidencePath,
}) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD");
    sendPlain(response, 405, "Method not allowed.\n");
    return;
  }
  try {
    const inspection = await readInspection({
      runId,
      latestSnapshotPath,
      baselineLatestSnapshotPath,
      observationsPath,
      workspaceBaselinePath,
      workspaceEvidencePath,
    });
    const body = Buffer.from(JSON.stringify(inspection));
    response.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": body.byteLength,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Storyline-Through-Cursor": String(inspection.throughCursor),
    });
    if (request.method === "HEAD") response.end();
    else response.end(body);
  } catch (error) {
    if (isMissing(error)) {
      sendPlain(response, 404, "Run inspection not found.\n");
      return;
    }
    sendPlain(response, 500, "Run inspection could not be read.\n");
  }
}

async function readInspection({
  runId,
  latestSnapshotPath,
  baselineLatestSnapshotPath,
  observationsPath,
  workspaceBaselinePath,
  workspaceEvidencePath,
}) {
  const [observations, latestSnapshot, latestBaseline, baseline, workspaceEvidence] = await Promise.all([
    readBoundedTextIfPresent(observationsPath, MAX_INSPECTION_INPUT_BYTES),
    readBoundedJsonIfPresent(latestSnapshotPath, MAX_INSPECTION_INPUT_BYTES),
    readBoundedJsonIfPresent(baselineLatestSnapshotPath, MAX_INSPECTION_INPUT_BYTES),
    readBoundedJsonIfPresent(workspaceBaselinePath, MAX_INSPECTION_INPUT_BYTES),
    readBoundedTextIfPresent(workspaceEvidencePath, MAX_INSPECTION_INPUT_BYTES),
  ]);
  return buildStorylineInspection({
    runId,
    observationsText: observations ?? "",
    baseline,
    semanticEvidenceIndex: {
      ...(latestSnapshot?.evidenceIndex ?? {}),
      ...(latestBaseline?.evidenceIndex ?? {}),
    },
    workspaceEvidenceText: workspaceEvidence ?? "",
  });
}

async function readBoundedJsonIfPresent(file, maxBytes) {
  const text = await readBoundedTextIfPresent(file, maxBytes);
  return text === undefined ? undefined : JSON.parse(text);
}

async function readBoundedTextIfPresent(file, maxBytes) {
  let metadata;
  try {
    metadata = await lstat(file);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) return undefined;
  if (metadata.size > maxBytes) throw new Error("Inspection input is too large.");
  return await readFile(file, "utf8");
}

function completeRecordedEvents(contents, runId) {
  if (!Buffer.isBuffer(contents) || contents.length === 0) return [];
  const lastNewline = contents.lastIndexOf(0x0a);
  if (lastNewline < 0) return [];
  const lines = contents.subarray(0, lastNewline).toString("utf8").split(/\r?\n/);
  const events = [];
  let lastSeenRevision = 0;
  for (const line of lines) {
    if (line.trim() === "") continue;
    let candidate;
    try {
      candidate = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      !isStreamEvent(candidate)
      || candidate.deliveryRevision <= lastSeenRevision
    ) continue;
    lastSeenRevision = candidate.deliveryRevision;
    if (candidate.runId !== runId) continue;
    events.push(candidate);
  }
  return events;
}

async function serveHostContext({ request, response, taskPath, runId }) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD");
    sendPlain(response, 405, "Method not allowed.\n");
    return;
  }
  try {
    const metadata = await lstat(taskPath);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      sendPlain(response, 404, "Run context not found.\n");
      return;
    }
    if (metadata.size > MAX_HOST_CONTEXT_BYTES) {
      sendPlain(response, 413, "Run context is too large.\n");
      return;
    }
    const userPrompt = await readFile(taskPath, "utf8");
    const body = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      runId,
      userPrompt: userPrompt.trim(),
    }));
    response.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": body.byteLength,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    if (request.method === "HEAD") response.end();
    else response.end(body);
  } catch (error) {
    if (isMissing(error)) {
      sendPlain(response, 404, "Run context not found.\n");
      return;
    }
    sendPlain(response, 500, "Run context could not be read.\n");
  }
}

function safeContextRunId(value) {
  const runId = String(value ?? "").trim();
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,127})$/.test(runId)) {
    throw new Error("runId must be safe for HostContext.");
  }
  return runId;
}

async function serveRendererResource({
  request,
  response,
  requestUrl,
  latestSnapshotPath,
  resourceDirectory,
}) {
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    sendPlain(response, 405, "Method not allowed.\n");
    return;
  }
  const resourceId = requestUrl.pathname.slice("/resources/".length);
  if (!/^resource-[a-f0-9]{24,64}$/.test(resourceId)) {
    sendPlain(response, 404, "Resource not found.\n");
    return;
  }
  const storyline = await readJsonIfPresent(latestSnapshotPath);
  const descriptor = isRecord(storyline?.resourceIndex)
    ? storyline.resourceIndex[resourceId]
    : undefined;
  if (
    !isRecord(descriptor)
    || descriptor.id !== resourceId
    || descriptor.availability !== "fetchable"
  ) {
    sendPlain(response, 404, "Resource not found.\n");
    return;
  }
  const mediaType = rendererResourceMediaType(descriptor);
  if (!mediaType) {
    sendPlain(response, 415, "Unsupported resource type.\n");
    return;
  }
  const file = path.join(resourceDirectory, resourceId);
  try {
    const metadata = await lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      sendPlain(response, 404, "Resource not found.\n");
      return;
    }
    const maxBytes = descriptor.kind === "image" ? 5 * 1024 * 1024 : 16 * 1024;
    if (metadata.size > maxBytes) {
      sendPlain(response, 413, "Resource is too large.\n");
      return;
    }
    const body = await readFile(file);
    const expectedHash = typeof descriptor.sha256 === "string"
      ? descriptor.sha256.replace(/^sha256:/, "")
      : undefined;
    if (
      !expectedHash
      || !/^[a-f0-9]{64}$/.test(expectedHash)
      || sha256(body) !== expectedHash
    ) {
      sendPlain(response, 409, "Resource hash does not match its evidence.\n");
      return;
    }
    response.writeHead(200, {
      "Content-Type": mediaType,
      "Content-Length": body.byteLength,
      "Cache-Control": "private, immutable, max-age=31536000",
      "X-Content-Type-Options": "nosniff",
      "X-Storyline-Truncated": descriptor.kind === "diff" ? "unknown" : "false",
    });
    response.end(body);
  } catch (error) {
    if (isMissing(error)) {
      sendPlain(response, 404, "Resource not found.\n");
      return;
    }
    sendPlain(response, 500, "Resource could not be read.\n");
  }
}

function rendererResourceMediaType(descriptor) {
  if (descriptor.kind === "diff") return "text/plain; charset=utf-8";
  if (
    descriptor.kind === "image"
    && ["image/png", "image/jpeg", "image/webp", "image/svg+xml"].includes(descriptor.mediaType)
  ) return descriptor.mediaType;
  return undefined;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function createViewerGate(clients) {
  const waiters = new Set();
  let closed = false;

  const settle = (waiter, outcome, value) => {
    if (!waiters.delete(waiter)) return;
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener("abort", waiter.abort);
    if (outcome === "resolve") waiter.resolve();
    else waiter.reject(value);
  };

  return {
    notifyConnected() {
      for (const waiter of [...waiters]) settle(waiter, "resolve");
    },

    wait(options = {}) {
      if (!isRecord(options)) {
        return Promise.reject(new TypeError("waitForClient options must be an object."));
      }
      if (closed) return Promise.reject(new StorylineBridgeClosedError());
      if (clients.size > 0) return Promise.resolve();

      const timeoutMs = options.timeoutMs === undefined
        ? undefined
        : positiveInteger(options.timeoutMs, "timeoutMs");
      const signal = options.signal;
      if (signal?.aborted) return Promise.reject(viewerAbortError(signal));

      return new Promise((resolve, reject) => {
        const waiter = {
          resolve,
          reject,
          signal,
          timer: undefined,
          abort: undefined,
        };
        waiter.abort = () => settle(waiter, "reject", viewerAbortError(signal));
        if (signal) signal.addEventListener("abort", waiter.abort, { once: true });
        if (timeoutMs !== undefined) {
          waiter.timer = setTimeout(() => {
            settle(waiter, "reject", new StorylineViewerTimeoutError(timeoutMs));
          }, timeoutMs);
          waiter.timer.unref?.();
        }
        waiters.add(waiter);
      });
    },

    close() {
      if (closed) return;
      closed = true;
      for (const waiter of [...waiters]) {
        settle(waiter, "reject", new StorylineBridgeClosedError());
      }
    },
  };
}

function createStreamGate(clients) {
  const waiters = new Set();
  let closed = false;

  const clientsAreThrough = (deliveryRevision) => (
    clients.size > 0
    && [...clients].every((client) => client.lastSentRevision >= deliveryRevision)
  );
  const settle = (waiter, outcome, value) => {
    if (!waiters.delete(waiter)) return;
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener("abort", waiter.abort);
    if (outcome === "resolve") waiter.resolve();
    else waiter.reject(value);
  };
  const notifyChanged = () => {
    if (closed) return;
    for (const waiter of [...waiters]) {
      if (clientsAreThrough(waiter.deliveryRevision)) settle(waiter, "resolve");
    }
  };

  return {
    notifyChanged,

    wait(deliveryRevision, options = {}) {
      if (!isPositiveSafeInteger(deliveryRevision)) {
        return Promise.reject(
          new TypeError("deliveryRevision must be a positive safe integer."),
        );
      }
      if (!isRecord(options)) {
        return Promise.reject(
          new TypeError("waitForClientsThrough options must be an object."),
        );
      }
      const timeoutMs = options.timeoutMs === undefined
        ? undefined
        : positiveInteger(options.timeoutMs, "timeoutMs");
      const signal = options.signal;
      if (signal?.aborted) {
        return Promise.reject(deliveryAbortError(signal, deliveryRevision));
      }
      if (closed) {
        return Promise.reject(new StorylineBridgeClosedError(
          `The Storyline stream bridge closed before clients reached stream revision ${deliveryRevision}.`,
        ));
      }
      if (clientsAreThrough(deliveryRevision)) return Promise.resolve();

      return new Promise((resolve, reject) => {
        const waiter = {
          deliveryRevision,
          resolve,
          reject,
          signal,
          timer: undefined,
          abort: undefined,
        };
        waiter.abort = () => settle(
          waiter,
          "reject",
          deliveryAbortError(signal, deliveryRevision),
        );
        if (signal) signal.addEventListener("abort", waiter.abort, { once: true });
        if (timeoutMs !== undefined) {
          waiter.timer = setTimeout(() => {
            settle(
              waiter,
              "reject",
              new StorylineDeliveryTimeoutError(deliveryRevision, timeoutMs),
            );
          }, timeoutMs);
          waiter.timer.unref?.();
        }
        waiters.add(waiter);
        notifyChanged();
      });
    },

    close() {
      if (closed) return;
      closed = true;
      for (const waiter of [...waiters]) {
        settle(waiter, "reject", new StorylineBridgeClosedError(
          `The Storyline stream bridge closed before clients reached stream revision ${waiter.deliveryRevision}.`,
        ));
      }
    },
  };
}

function createClient({
  request,
  response,
  streamPath,
  latestSnapshotPath,
  baselineLatestSnapshotPath,
  pollIntervalMs,
  heartbeatIntervalMs,
  clients,
  lastEventId,
  onClientProgress,
}) {
  let closed = false;
  let pollTimer;
  let heartbeatTimer;
  let fileOffset = 0;
  let pendingBytes = Buffer.alloc(0);
  let fileRevision = 0;
  // A reconnect header is only a claim until the same revision is found in
  // this bridge's run-scoped stream. Do not let an arbitrary header satisfy a
  // stream barrier before that validation pass.
  let lastSentRevision = 0;
  let lastQueuedRevision = lastEventId ?? 0;
  let resumeRevision = lastEventId;
  let expectedRunId;

  const client = {
    get lastSentRevision() {
      return lastSentRevision;
    },

    start() {
      const onClose = () => client.close();
      request.once("aborted", onClose);
      request.once("close", onClose);
      response.once("close", onClose);

      heartbeatTimer = setInterval(() => {
        writeChunk(`: heartbeat ${Date.now()}\n\n`);
      }, heartbeatIntervalMs);
      heartbeatTimer.unref?.();

      void initialize().finally(schedulePoll);
    },

    close() {
      if (closed) return;
      closed = true;
      clearTimeout(pollTimer);
      clearInterval(heartbeatTimer);
      clients.delete(client);
      onClientProgress();
      if (!response.writableEnded) response.end();
    },
  };

  async function initialize() {
    if (lastEventId !== undefined) return;
    const [storyline, baseline] = await Promise.all([
      readJsonIfPresent(latestSnapshotPath),
      readJsonIfPresent(baselineLatestSnapshotPath),
    ]);
    const bootstraps = [
      makeBootstrapEvent(storyline),
      makeBaselineBootstrapEvent(baseline),
    ].filter(Boolean).sort((left, right) => left.deliveryRevision - right.deliveryRevision);
    for (const bootstrap of bootstraps) {
      expectedRunId ??= bootstrap.runId;
      if (bootstrap.runId === expectedRunId) emit(bootstrap);
    }
  }

  function schedulePoll() {
    if (closed) return;
    pollTimer = setTimeout(async () => {
      try {
        await pollStream();
      } finally {
        schedulePoll();
      }
    }, pollIntervalMs);
    pollTimer.unref?.();
  }

  async function pollStream() {
    const contents = await readBufferIfPresent(streamPath);
    if (!contents || closed) return;

    if (contents.length < fileOffset) {
      fileOffset = 0;
      pendingBytes = Buffer.alloc(0);
      fileRevision = 0;
    }
    if (contents.length === fileOffset) return;

    pendingBytes = Buffer.concat([pendingBytes, contents.subarray(fileOffset)]);
    fileOffset = contents.length;
    let newline;
    while ((newline = pendingBytes.indexOf(0x0a)) >= 0) {
      const lineBytes = pendingBytes.subarray(0, newline);
      pendingBytes = pendingBytes.subarray(newline + 1);
      const line = lineBytes.toString("utf8").replace(/\r$/, "");
      if (line.trim() === "") continue;
      processLine(line);
    }
  }

  function processLine(line) {
    let candidate;
    try {
      candidate = JSON.parse(line);
    } catch {
      return;
    }
    if (!isStreamEvent(candidate)) return;
    if (candidate.deliveryRevision <= fileRevision) return;
    fileRevision = candidate.deliveryRevision;

    if (expectedRunId === undefined) expectedRunId = candidate.runId;
    if (candidate.runId !== expectedRunId) return;
    if (resumeRevision !== undefined && candidate.deliveryRevision === resumeRevision) {
      lastSentRevision = Math.max(lastSentRevision, resumeRevision);
      resumeRevision = undefined;
      onClientProgress();
    }
    emit(candidate);
  }

  function emit(event) {
    if (event.deliveryRevision <= lastQueuedRevision) return;
    const emitted = writeChunk(
      `id: ${event.deliveryRevision}\ndata: ${JSON.stringify(event)}\n\n`,
      () => {
        // Advance the externally visible watermark on the next event-loop turn,
        // after Node has flushed the write and the loopback peer has had an I/O
        // phase in which to receive it.
        setTimeout(() => {
          if (closed) return;
          lastSentRevision = Math.max(lastSentRevision, event.deliveryRevision);
          onClientProgress();
        }, 0);
      },
    );
    if (!emitted) return;
    lastQueuedRevision = event.deliveryRevision;
  }

  function writeChunk(chunk, onFlushed) {
    if (closed || response.destroyed || response.writableEnded) return false;
    try {
      response.write(chunk, (error) => {
        if (error) {
          client.close();
          return;
        }
        onFlushed?.();
      });
      return true;
    } catch {
      client.close();
      return false;
    }
  }

  return client;
}

function makeBootstrapEvent(storyline) {
  if (!isRecord(storyline) || storyline.schemaVersion !== 6 || !isRecord(storyline.run)) {
    return undefined;
  }
  const { id, deliveryRevision, updatedAt } = storyline.run;
  if (
    typeof id !== "string" || id.length === 0 ||
    !isPositiveSafeInteger(deliveryRevision) ||
    typeof updatedAt !== "string" || updatedAt.length === 0
  ) {
    return undefined;
  }
  return {
    schemaVersion: 1,
    type: "snapshot",
    runId: id,
    deliveryRevision,
    deliveredAt: updatedAt,
    cause: "bootstrap",
    storyline,
  };
}

function makeBaselineBootstrapEvent(baseline) {
  if (!isRecord(baseline) || baseline.schemaVersion !== 1) return undefined;
  const { runId, deliveryRevision, updatedAt } = baseline;
  if (
    typeof runId !== "string" || runId.length === 0
    || !isPositiveSafeInteger(deliveryRevision)
    || typeof updatedAt !== "string" || updatedAt.length === 0
  ) return undefined;
  return {
    schemaVersion: 1,
    type: "baseline_snapshot",
    runId,
    deliveryRevision,
    deliveredAt: updatedAt,
    cause: "bootstrap",
    baseline,
  };
}

function isStreamEvent(value) {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    typeof value.runId !== "string" || value.runId.length === 0 ||
    !isPositiveSafeInteger(value.deliveryRevision) ||
    typeof value.deliveredAt !== "string" || value.deliveredAt.length === 0
  ) {
    return false;
  }

  if (value.type === "status") {
    return LIVE_STATES.has(value.state) &&
      (value.summary === undefined || typeof value.summary === "string") &&
      (value.operational === undefined || isRecord(value.operational));
  }
  if (value.type === "activity") {
    return Number.isSafeInteger(value.cursor) && value.cursor >= 0 &&
      isRecord(value.now) &&
      Array.isArray(value.activeSlotIds) && value.activeSlotIds.every(isString) &&
      Number.isSafeInteger(value.queuedObservationCount) && value.queuedObservationCount >= 0 &&
      (value.operational === undefined || isRecord(value.operational));
  }
  if (value.type === "snapshot") {
    return typeof value.cause === "string" && value.cause.length > 0 &&
      isRecord(value.storyline) && value.storyline.schemaVersion === 6 &&
      isRecord(value.storyline.run) && value.storyline.run.id === value.runId &&
      value.storyline.run.deliveryRevision === value.deliveryRevision;
  }
  if (value.type === "baseline_snapshot") {
    return typeof value.cause === "string" && value.cause.length > 0
      && isRecord(value.baseline) && value.baseline.schemaVersion === 1
      && value.baseline.runId === value.runId;
  }
  return false;
}

async function readJsonIfPresent(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return undefined;
    return undefined;
  }
}

async function readBufferIfPresent(file) {
  try {
    return await readFile(file);
  } catch (error) {
    if (isMissing(error)) return undefined;
    return undefined;
  }
}

function isLoopbackHttpOrigin(origin) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" || parsed.origin !== origin || parsed.username || parsed.password) {
    return false;
  }
  if (parsed.hostname === "localhost" || parsed.hostname === "[::1]") return true;
  const octets = parsed.hostname.split(".");
  return octets.length === 4 && octets[0] === "127" && octets.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const value = Number(part);
    return value >= 0 && value <= 255;
  });
}

function setCorsHeaders(response, origin) {
  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Vary", "Origin");
}

function sendPlain(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function parseLastEventId(value) {
  if (value === undefined || value === "") return undefined;
  if (!/^\d+$/.test(value)) return new Error("Last-Event-ID must be a non-negative integer.");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    return new Error("Last-Event-ID must be a non-negative safe integer.");
  }
  return parsed;
}

function getHeader(value) {
  return Array.isArray(value) ? value[0] : value;
}

function parsePort(value) {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new Error("port must be an integer between 0 and 65535.");
  }
  return parsed;
}

function positiveInteger(value, label) {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return parsed;
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value) {
  return typeof value === "string";
}

function isMissing(error) {
  return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

function viewerAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error(
    signal?.reason
      ? String(signal.reason)
      : "Waiting for a Storyline viewer was aborted.",
  );
  error.name = "AbortError";
  return error;
}

function deliveryAbortError(signal, deliveryRevision) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error(
    signal?.reason
      ? String(signal.reason)
      : `Waiting for Storyline clients through stream revision ${deliveryRevision} was aborted.`,
  );
  error.name = "AbortError";
  return error;
}

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    if (argument !== "--run-dir" && argument !== "--port") {
      throw new Error(`Unexpected argument: ${argument}`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${argument} requires a value.`);
    }
    options[argument === "--run-dir" ? "runDir" : "port"] = value;
    index += 1;
  }
  return options;
}

function usage() {
  return `Serve a live Progressive Storyline run over loopback SSE.

Usage:
  node scripts/serve-storyline-stream.mjs --run-dir <directory> [--port <port>]

Reads only:
  RUN_DIR/run/storyline-latest.json
  RUN_DIR/run/storyline-stream.jsonl
  RUN_DIR/run/task.md
  RUN_DIR/run/storyline-observations.jsonl
  RUN_DIR/run/workspace-baseline.json
  RUN_DIR/run/workspace-evidence.jsonl

Endpoints:
  /events      live SSE
  /context     exact bounded user prompt
  /inspection  renderer-safe complete trace and workspace history
  /recording   persistent accepted stream prefix for replay

Options:
  --run-dir <directory>  run directory to observe (required)
  --port <port>          loopback port (default: ${DEFAULT_PORT})
  --help                 show this help
`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }
  if (!options.runDir) throw new Error("--run-dir is required.");

  const bridge = await startStorylineStreamBridge(options);
  process.stdout.write(`${JSON.stringify({
    type: "storyline_stream_bridge_ready",
    host: bridge.host,
    port: bridge.port,
    events: bridge.eventsUrl,
    inspection: bridge.inspectionUrl,
    recording: bridge.recordingUrl,
  })}\n`);

  const shutdown = async () => {
    await bridge.close();
    process.exitCode = 0;
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const invokedAsScript = process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedAsScript) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
