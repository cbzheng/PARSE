import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  startStorylinePreviewBroker,
  startStorylineStreamBridge,
  StorylineDeliveryTimeoutError,
} from "../scripts/serve-storyline-stream.mjs";

const RUN_ID = "bridge-test-run";
const FIXED_TIME = "2026-07-20T09:00:00.000Z";

test("fresh clients bootstrap from latest and tail only newer stream records", async (t) => {
  const fixture = await setupBridge(t);
  const storyline = minimalStoryline(2);
  await writeFile(fixture.latestPath, `${JSON.stringify(storyline)}\n`, "utf8");
  await writeFile(fixture.streamPath, [
    statusEvent(1, "running"),
    snapshotEvent(2, storyline),
  ].map(JSON.stringify).join("\n") + "\n", "utf8");

  const reader = await SseReader.connect(fixture.eventsUrl);
  t.after(() => reader.close());
  const bootstrap = await reader.next();
  assert.equal(bootstrap.id, "2");
  assert.deepEqual(bootstrap.data, {
    schemaVersion: 1,
    type: "snapshot",
    runId: RUN_ID,
    deliveryRevision: 2,
    deliveredAt: FIXED_TIME,
    cause: "bootstrap",
    storyline,
  });

  await appendFile(fixture.streamPath, `${JSON.stringify(statusEvent(3, "draining"))}\n`, "utf8");
  const tailed = await reader.next();
  assert.equal(tailed.id, "3");
  assert.equal(tailed.data.state, "draining");
});

test("baseline-only clients bootstrap without a Storyline latest snapshot", async (t) => {
  const fixture = await setupBridge(t);
  const baseline = minimalBaseline(3);
  await writeFile(fixture.baselineLatestPath, `${JSON.stringify(baseline)}\n`, "utf8");
  await writeFile(fixture.streamPath, [
    statusEvent(1, "running"),
    { schemaVersion: 1, type: "baseline_snapshot", runId: RUN_ID, deliveryRevision: 3,
      deliveredAt: FIXED_TIME, cause: "observation_window", baseline },
  ].map(JSON.stringify).join("\n") + "\n", "utf8");

  const reader = await SseReader.connect(fixture.eventsUrl);
  t.after(() => reader.close());
  const bootstrap = await reader.next();
  assert.equal(bootstrap.id, "3");
  assert.equal(bootstrap.data.type, "baseline_snapshot");
  assert.equal(bootstrap.data.cause, "bootstrap");
  assert.deepEqual(bootstrap.data.baseline, baseline);
});

test("missing files and an incomplete final JSONL line wait without emitting", async (t) => {
  const fixture = await setupBridge(t);
  const reader = await SseReader.connect(fixture.eventsUrl);
  t.after(() => reader.close());
  const serialized = JSON.stringify(statusEvent(1, "running"));
  const split = Math.floor(serialized.length / 2);

  await writeFile(fixture.streamPath, `not-json\n${serialized.slice(0, split)}`, "utf8");
  await delay(220);
  assert.equal(reader.received.length, 0);

  await appendFile(fixture.streamPath, `${serialized.slice(split)}\n`, "utf8");
  const event = await reader.next();
  assert.equal(event.id, "1");
  assert.deepEqual(event.data, statusEvent(1, "running"));

  await appendFile(fixture.streamPath, [
    statusEvent(1, "completed"),
    statusEvent(2, "completed"),
  ].map(JSON.stringify).join("\n") + "\n", "utf8");
  const monotonic = await reader.next();
  assert.equal(monotonic.id, "2");
  assert.equal(monotonic.data.state, "completed");
});

test("Last-Event-ID reconnect resumes after the acknowledged revision without bootstrap duplicates", async (t) => {
  const fixture = await setupBridge(t);
  const storyline = minimalStoryline(2);
  await writeFile(fixture.latestPath, `${JSON.stringify(storyline)}\n`, "utf8");
  await writeFile(fixture.streamPath, [
    statusEvent(1, "running"),
    snapshotEvent(2, storyline),
  ].map(JSON.stringify).join("\n") + "\n", "utf8");

  const initial = await SseReader.connect(fixture.eventsUrl);
  assert.equal((await initial.next()).id, "2");
  initial.close();
  await appendFile(fixture.streamPath, `${JSON.stringify(statusEvent(3, "completed"))}\n`, "utf8");

  const resumed = await SseReader.connect(fixture.eventsUrl, { "Last-Event-ID": "2" });
  t.after(() => resumed.close());
  const event = await resumed.next();
  assert.equal(event.id, "3");
  assert.equal(event.data.state, "completed");
  await delay(160);
  assert.equal(resumed.received.length, 1);
});

test("an unverified Last-Event-ID cannot satisfy the terminal stream barrier", async (t) => {
  const fixture = await setupBridge(t);
  await writeFile(fixture.streamPath, [
    statusEvent(1, "running"),
    statusEvent(2, "completed"),
  ].map(JSON.stringify).join("\n") + "\n", "utf8");

  const forged = await SseReader.connect(fixture.eventsUrl, {
    "Last-Event-ID": "999",
  });
  t.after(() => forged.close());
  await waitFor(() => fixture.bridge.clientCount === 1, "the reconnecting viewer to connect");

  await assert.rejects(
    fixture.bridge.waitForClientsThrough(2, { timeoutMs: 25 }),
    StorylineDeliveryTimeoutError,
  );
});

test("the bridge reflects only loopback HTTP origins and rejects unsafe methods and paths", async (t) => {
  const fixture = await setupBridge(t);

  const allowed = await request(fixture.eventsUrl, {
    headers: { Origin: "http://localhost:3000" },
    stopAfterHeaders: true,
  });
  assert.equal(allowed.statusCode, 200);
  assert.equal(allowed.headers["access-control-allow-origin"], "http://localhost:3000");

  const forbidden = await request(fixture.eventsUrl, {
    headers: { Origin: "https://localhost:3000" },
  });
  assert.equal(forbidden.statusCode, 403);
  assert.equal(forbidden.headers["access-control-allow-origin"], undefined);

  const method = await request(fixture.eventsUrl, {
    method: "POST",
    headers: { Origin: "http://127.0.0.1:5173" },
  });
  assert.equal(method.statusCode, 405);
  assert.equal(method.headers.allow, "GET");
  assert.equal(method.headers["access-control-allow-origin"], "http://127.0.0.1:5173");

  const missing = await request(`${fixture.origin}/not-a-file`);
  assert.equal(missing.statusCode, 404);
});

test("the bridge exposes the exact bounded run prompt through fixed HostContext", async (t) => {
  const fixture = await setupBridge(t);
  const prompt = "Help me understand what drives bike demand.\nKeep the result reproducible.";
  await writeFile(fixture.taskPath, `${prompt}\n`, "utf8");

  const context = await request(fixture.contextUrl, {
    headers: { Origin: "http://localhost:3000" },
  });
  assert.equal(context.statusCode, 200);
  assert.equal(context.headers["cache-control"], "no-store");
  assert.equal(context.headers["x-content-type-options"], "nosniff");
  assert.deepEqual(JSON.parse(context.body.toString("utf8")), {
    schemaVersion: 1,
    runId: RUN_ID,
    userPrompt: prompt,
  });

  const head = await request(fixture.contextUrl, { method: "HEAD" });
  assert.equal(head.statusCode, 200);
  assert.equal(head.body.byteLength, 0);

  const unsafe = await request(fixture.contextUrl, { method: "POST" });
  assert.equal(unsafe.statusCode, 405);
  assert.equal(unsafe.headers.allow, "GET, HEAD");

  await writeFile(fixture.taskPath, "x".repeat((64 * 1024) + 1), "utf8");
  const oversized = await request(fixture.contextUrl);
  assert.equal(oversized.statusCode, 413);
});

test("the bridge exposes renderer-safe complete traces and physical file history", async (t) => {
  const fixture = await setupBridge(t);
  await writeFile(fixture.observationsPath, `${JSON.stringify({
    id: "obs-1",
    runId: RUN_ID,
    cursor: 1,
    receivedAt: FIXED_TIME,
    kind: "file_change",
    source: "native",
    authority: "workspace_observation",
    routine: true,
    summary: "Added output/report.md",
    evidenceAtoms: [{
      id: "atom-file",
      observationId: "obs-1",
      cursor: 1,
      kind: "file_change",
      summary: "add output/report.md",
      locator: { path: "output/report.md" },
      metadata: { changeKind: "add" },
    }],
  })}\n`, "utf8");
  await writeFile(fixture.workspaceBaselinePath, JSON.stringify({
    files: [{ path: "input.csv", kind: "file", sizeBytes: 10, mediaType: "text/csv" }],
  }), "utf8");
  await writeFile(fixture.workspaceEvidencePath, `${JSON.stringify({
    captureStatus: "captured",
    evidenceSequence: 1,
    cursor: 1,
    path: "output/report.md",
    changeKind: "add",
    before: { kind: "missing", sizeBytes: 0 },
    after: { kind: "file", sizeBytes: 20, mediaType: "text/markdown" },
  })}\n`, "utf8");
  await writeFile(fixture.latestPath, JSON.stringify({
    ...minimalStoryline(1),
    evidenceIndex: {
      "obs-1:derived-result": {
        kind: "runtime_observation",
        cursor: 1,
        summary: "Derived after observation capture",
      },
    },
  }), "utf8");

  const response = await request(fixture.inspectionUrl);
  assert.equal(response.statusCode, 200);
  const inspection = JSON.parse(response.body.toString("utf8"));
  assert.equal(inspection.throughCursor, 1);
  assert.equal(inspection.traceEntries.length, 1);
  assert.equal(inspection.traceEntries[0].routine, true);
  assert.deepEqual(
    inspection.traceEntries[0].evidenceAtomIds,
    ["atom-file", "obs-1:derived-result"],
  );
  assert.deepEqual(inspection.files.map((file) => file.path), ["input.csv", "output/report.md"]);

  const unsafe = await request(fixture.inspectionUrl, { method: "POST" });
  assert.equal(unsafe.statusCode, 405);
  assert.equal(unsafe.headers.allow, "GET, HEAD");
});

test("the bridge exposes a persistent replay recording of complete accepted JSONL events", async (t) => {
  const fixture = await setupBridge(t);
  const prompt = "Explain the recorded run.";
  const storyline = minimalStoryline(3);
  const wrongRun = { ...statusEvent(2, "running"), runId: "another-run" };
  const incomplete = JSON.stringify(statusEvent(4, "completed"));
  await writeFile(fixture.taskPath, prompt, "utf8");
  await writeFile(fixture.streamPath, [
    JSON.stringify(statusEvent(1, "running")),
    "not-json",
    JSON.stringify(wrongRun),
    JSON.stringify(snapshotEvent(3, storyline)),
    incomplete.slice(0, Math.floor(incomplete.length / 2)),
  ].join("\n"), "utf8");

  const response = await request(fixture.recordingUrl, {
    headers: { Origin: "http://localhost:3000" },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  const recording = JSON.parse(response.body.toString("utf8"));
  assert.equal(recording.schemaVersion, 1);
  assert.equal(recording.runId, RUN_ID);
  assert.equal(recording.eventCount, 2);
  assert.equal(recording.completeThroughDeliveryRevision, 3);
  assert.deepEqual(
    recording.events.map((event) => event.deliveryRevision),
    [1, 3],
  );
  assert.equal(recording.context.userPrompt, prompt);

  const head = await request(fixture.recordingUrl, { method: "HEAD" });
  assert.equal(head.statusCode, 200);
  assert.equal(head.body.byteLength, 0);
  const unsafe = await request(fixture.recordingUrl, { method: "POST" });
  assert.equal(unsafe.statusCode, 405);
  assert.equal(unsafe.headers.allow, "GET, HEAD");
});

test("the bridge serves only hash-verified opaque renderer resources", async (t) => {
  const fixture = await setupBridge(t);
  const body = Buffer.from("@@ -1,1 +1,1 @@\n-old\n+new\n", "utf8");
  const digest = createHash("sha256").update(body).digest("hex");
  const resourceId = `resource-${digest.slice(0, 32)}`;
  const storyline = minimalStoryline(1);
  storyline.resourceIndex = {
    [resourceId]: {
      id: resourceId,
      evidenceAtomId: "atom-resource",
      kind: "diff",
      label: "src/example.ts",
      mediaType: "text/typescript",
      sha256: digest,
      availability: "fetchable",
    },
  };
  await mkdir(path.join(path.dirname(fixture.latestPath), "renderer-resources"));
  await writeFile(path.join(path.dirname(fixture.latestPath), "renderer-resources", resourceId), body);
  await writeFile(fixture.latestPath, `${JSON.stringify(storyline)}\n`, "utf8");

  const served = await request(`${fixture.origin}/resources/${resourceId}`, {
    headers: { Origin: "http://localhost:3000" },
  });
  assert.equal(served.statusCode, 200);
  assert.equal(served.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(served.headers["x-content-type-options"], "nosniff");
  assert.deepEqual(served.body, body);

  const traversal = await request(`${fixture.origin}/resources/..%2Fstoryline-latest.json`);
  assert.equal(traversal.statusCode, 404);

  storyline.resourceIndex[resourceId].sha256 = "0".repeat(64);
  await writeFile(fixture.latestPath, `${JSON.stringify(storyline)}\n`, "utf8");
  const stale = await request(`${fixture.origin}/resources/${resourceId}`);
  assert.equal(stale.statusCode, 409);
});

test("the preview broker serves only Curator-approved hash-matched static bundles", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "storyline-preview-broker-"));
  const output = path.join(directory, "run");
  const resources = path.join(output, "renderer-resources");
  await mkdir(resources, { recursive: true });
  const html = Buffer.from("<!doctype html><title>Bike report</title><main>Ready</main>", "utf8");
  const digest = createHash("sha256").update(html).digest("hex");
  const resourceId = `resource-${digest.slice(0, 32)}`;
  const previewId = `preview-${"a".repeat(32)}`;
  await writeFile(path.join(resources, resourceId), html);
  const storyline = minimalStoryline(1);
  storyline.representationIndex = {
    "representation-preview": {
      id: "representation-preview",
      outcomeId: "outcome-1",
      targetRevisionId: "revision-1",
      discoveredAtCursor: 1,
      kind: "web_preview",
      role: "primary",
      title: "Bike report",
      evidenceAtomIds: ["atom-html"],
      previewId,
      entryPath: "site/index.html",
      entryResourceId: resourceId,
      assets: [{
        path: "site/index.html",
        resourceId,
        mediaType: "text/html",
        sha256: digest,
        sizeBytes: html.byteLength,
      }],
    },
  };
  await writeFile(path.join(output, "storyline-latest.json"), `${JSON.stringify(storyline)}\n`);
  const broker = await startStorylinePreviewBroker({ runDir: directory, port: 0 });
  t.after(async () => {
    await broker.close();
    await rm(directory, { recursive: true, force: true });
  });

  const served = await request(`${broker.previewsUrl}${previewId}/`, {
    headers: { Origin: "http://127.0.0.1:3000" },
  });
  assert.equal(served.statusCode, 200);
  assert.deepEqual(served.body, html);
  assert.match(served.headers["content-security-policy"], /connect-src 'none'/);
  assert.equal(served.headers["set-cookie"], undefined);

  const head = await request(`${broker.previewsUrl}${previewId}/`, { method: "HEAD" });
  assert.equal(head.statusCode, 200);
  assert.equal(head.body.byteLength, 0);
  const forbidden = await request(`${broker.previewsUrl}${previewId}/`, {
    headers: { Origin: "https://example.com" },
  });
  assert.equal(forbidden.statusCode, 403);
  const traversal = await request(`${broker.previewsUrl}${previewId}/..%2Fsecret.txt`);
  assert.equal(traversal.statusCode, 404);

  storyline.representationIndex["representation-preview"].assets[0].sha256 = "0".repeat(64);
  await writeFile(path.join(output, "storyline-latest.json"), `${JSON.stringify(storyline)}\n`);
  const stale = await request(`${broker.previewsUrl}${previewId}/`);
  assert.equal(stale.statusCode, 409);
});

test("the viewer gate resolves when an SSE client connects before run files exist", async (t) => {
  const fixture = await setupBridge(t);
  assert.equal(fixture.bridge.clientCount, 0);

  const connected = fixture.bridge.waitForClient({ timeoutMs: 1_000 });
  const reader = await SseReader.connect(fixture.eventsUrl);
  t.after(() => reader.close());
  await connected;

  assert.equal(fixture.bridge.clientCount, 1);
  await fixture.bridge.waitForClient({ timeoutMs: 1 });

  reader.close();
  await waitFor(() => fixture.bridge.clientCount === 0, "the viewer to disconnect");
});

test("viewer waits support timeout, abort, and waiter cleanup", async (t) => {
  const fixture = await setupBridge(t);

  await assert.rejects(
    fixture.bridge.waitForClient({ timeoutMs: 25 }),
    (error) => error?.name === "StorylineViewerTimeoutError" && error.timeoutMs === 25,
  );

  const controller = new AbortController();
  const aborted = fixture.bridge.waitForClient({
    timeoutMs: 1_000,
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(aborted, { name: "AbortError" });

  const connected = fixture.bridge.waitForClient({ timeoutMs: 1_000 });
  const reader = await SseReader.connect(fixture.eventsUrl);
  t.after(() => reader.close());
  await connected;
  assert.equal(fixture.bridge.clientCount, 1);
});

test("closing the bridge rejects pending and future viewer waits", async (t) => {
  const fixture = await setupBridge(t);
  const pending = fixture.bridge.waitForClient();
  const pendingRejection = assert.rejects(pending, {
    name: "StorylineBridgeClosedError",
  });

  await fixture.bridge.close();
  await pendingRejection;
  assert.equal(fixture.bridge.clientCount, 0);
  await assert.rejects(fixture.bridge.waitForClient(), {
    name: "StorylineBridgeClosedError",
  });
});

test("the stream barrier resolves after a real SSE client receives the terminal revision", async (t) => {
  const fixture = await setupBridge(t);
  const reader = await SseReader.connect(fixture.eventsUrl);
  t.after(() => reader.close());
  await fixture.bridge.waitForClient({ timeoutMs: 1_000 });

  let terminalReceived = false;
  const received = reader.next().then((event) => {
    terminalReceived = true;
    return event;
  });
  let barrierSettled = false;
  const barrier = fixture.bridge.waitForClientsThrough(1, { timeoutMs: 1_000 })
    .then(() => {
      barrierSettled = true;
      assert.equal(
        terminalReceived,
        true,
        "the socket reader must receive the terminal event before the barrier resolves",
      );
    });

  await delay(50);
  assert.equal(barrierSettled, false, "a connected client alone cannot satisfy the barrier");

  await appendFile(
    fixture.streamPath,
    `${JSON.stringify(statusEvent(1, "completed"))}\n`,
    "utf8",
  );
  const terminal = await received;
  await barrier;

  assert.equal(terminal.id, "1");
  assert.equal(terminal.data.state, "completed");
  assert.equal(barrierSettled, true);
});

test("the stream barrier waits for every currently connected SSE client", async (t) => {
  const fixture = await setupBridge(t);
  const first = await SseReader.connect(fixture.eventsUrl);
  t.after(() => first.close());
  await appendFile(
    fixture.streamPath,
    `${JSON.stringify(statusEvent(1, "running"))}\n`,
    "utf8",
  );
  assert.equal((await first.next()).id, "1");
  await fixture.bridge.waitForClientsThrough(1, { timeoutMs: 1_000 });

  const catchingUp = await SseReader.connect(fixture.eventsUrl, {
    "Last-Event-ID": "0",
  });
  t.after(() => catchingUp.close());
  await waitFor(() => fixture.bridge.clientCount === 2, "both viewers to connect");

  let barrierSettled = false;
  const barrier = fixture.bridge.waitForClientsThrough(1, { timeoutMs: 1_000 })
    .then(() => {
      barrierSettled = true;
    });
  await delay(10);
  assert.equal(barrierSettled, false, "the caught-up first client is not sufficient");

  assert.equal((await catchingUp.next()).id, "1");
  await barrier;
  assert.equal(barrierSettled, true);
});

test("disconnecting a lagging client re-evaluates the stream barrier", async (t) => {
  const fixture = await setupBridge(t);
  const caughtUp = await SseReader.connect(fixture.eventsUrl);
  t.after(() => caughtUp.close());
  await appendFile(
    fixture.streamPath,
    `${JSON.stringify(statusEvent(1, "running"))}\n`,
    "utf8",
  );
  await caughtUp.next();
  await fixture.bridge.waitForClientsThrough(1, { timeoutMs: 1_000 });

  const lagging = await SseReader.connect(fixture.eventsUrl, {
    "Last-Event-ID": "0",
  });
  await waitFor(() => fixture.bridge.clientCount === 2, "the lagging viewer to connect");
  const barrier = fixture.bridge.waitForClientsThrough(1, { timeoutMs: 1_000 });
  lagging.close();

  await barrier;
  assert.equal(fixture.bridge.clientCount, 1);
});

test("outcome waits support validation, timeout, abort, bridge close, and cleanup", async (t) => {
  const fixture = await setupBridge(t);

  await assert.rejects(
    fixture.bridge.waitForClientsThrough(0),
    /deliveryRevision must be a positive safe integer/,
  );
  await assert.rejects(
    fixture.bridge.waitForClientsThrough(1, null),
    /waitForClientsThrough options must be an object/,
  );
  assert.throws(
    () => fixture.bridge.waitForClientsThrough(1, { timeoutMs: 0 }),
    /timeoutMs must be a positive integer/,
  );
  await assert.rejects(
    fixture.bridge.waitForClientsThrough(4, { timeoutMs: 25 }),
    (error) => error?.name === "StorylineDeliveryTimeoutError"
      && error.deliveryRevision === 4
      && error.timeoutMs === 25,
  );

  const controller = new AbortController();
  const aborted = fixture.bridge.waitForClientsThrough(5, {
    timeoutMs: 1_000,
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(aborted, { name: "AbortError" });

  const pending = fixture.bridge.waitForClientsThrough(6);
  const pendingRejection = assert.rejects(pending, {
    name: "StorylineBridgeClosedError",
  });
  await fixture.bridge.close();
  await pendingRejection;
  await assert.rejects(fixture.bridge.waitForClientsThrough(6), {
    name: "StorylineBridgeClosedError",
  });
});

async function setupBridge(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "storyline-stream-bridge-"));
  const output = path.join(directory, "run");
  await mkdir(output, { recursive: true });
  const bridge = await startStorylineStreamBridge({
    runDir: directory,
    runId: RUN_ID,
    port: 0,
    pollIntervalMs: 30,
    heartbeatIntervalMs: 60_000,
  });
  t.after(async () => {
    await bridge.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    bridge,
    eventsUrl: bridge.eventsUrl,
    contextUrl: bridge.contextUrl,
    inspectionUrl: bridge.inspectionUrl,
    origin: `http://${bridge.host}:${bridge.port}`,
    latestPath: path.join(output, "storyline-latest.json"),
    baselineLatestPath: path.join(output, "baseline-latest.json"),
    streamPath: path.join(output, "storyline-stream.jsonl"),
    recordingUrl: bridge.recordingUrl,
    taskPath: path.join(output, "task.md"),
    observationsPath: path.join(output, "storyline-observations.jsonl"),
    workspaceBaselinePath: path.join(output, "workspace-baseline.json"),
    workspaceEvidencePath: path.join(output, "workspace-evidence.jsonl"),
  };
}

class SseReader {
  static async connect(url, headers = {}) {
    return await new Promise((resolve, reject) => {
      const request = http.get(url, { headers }, (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`SSE request returned ${response.statusCode}.`));
          return;
        }
        resolve(new SseReader(request, response));
      });
      request.once("error", reject);
    });
  }

  received = [];
  #buffer = "";
  #request;
  #response;
  #waiters = [];

  constructor(request, response) {
    this.#request = request;
    this.#response = response;
    response.setEncoding("utf8");
    response.on("data", (chunk) => {
      this.#buffer += chunk.replaceAll("\r\n", "\n");
      let boundary;
      while ((boundary = this.#buffer.indexOf("\n\n")) >= 0) {
        const block = this.#buffer.slice(0, boundary);
        this.#buffer = this.#buffer.slice(boundary + 2);
        const parsed = parseSseBlock(block);
        if (!parsed) continue;
        this.received.push(parsed);
        this.#waiters.shift()?.resolve(parsed);
      }
    });
  }

  async next(timeoutMs = 2_000) {
    const consumed = this.#waiters.consumed ?? 0;
    if (consumed < this.received.length) {
      this.#waiters.consumed = consumed + 1;
      return this.received[consumed];
    }
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.#waiters.findIndex((waiter) => waiter.resolve === wrappedResolve);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new Error("Timed out waiting for an SSE event."));
      }, timeoutMs);
      const wrappedResolve = (value) => {
        clearTimeout(timer);
        this.#waiters.consumed = (this.#waiters.consumed ?? 0) + 1;
        resolve(value);
      };
      this.#waiters.push({ resolve: wrappedResolve });
    });
  }

  close() {
    this.#request.destroy();
    this.#response.destroy();
  }
}

function parseSseBlock(block) {
  if (!block || block.split("\n").every((line) => line.startsWith(":"))) return undefined;
  let id;
  const data = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("id:")) id = line.slice(3).trimStart();
    if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (data.length === 0) return undefined;
  return { id, data: JSON.parse(data.join("\n")) };
}

async function request(url, { method = "GET", headers = {}, stopAfterHeaders = false } = {}) {
  return await new Promise((resolve, reject) => {
    const outgoing = http.request(url, { method, headers }, (response) => {
      const result = { statusCode: response.statusCode, headers: response.headers };
      if (stopAfterHeaders) {
        response.destroy();
        outgoing.destroy();
        resolve(result);
        return;
      }
      const chunks = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.once("end", () => resolve({ ...result, body: Buffer.concat(chunks) }));
    });
    outgoing.once("error", reject);
    outgoing.end();
  });
}

function statusEvent(deliveryRevision, state) {
  return {
    schemaVersion: 1,
    type: "status",
    runId: RUN_ID,
    deliveryRevision,
    deliveredAt: FIXED_TIME,
    state,
  };
}

function snapshotEvent(deliveryRevision, storyline) {
  return {
    schemaVersion: 1,
    type: "snapshot",
    runId: RUN_ID,
    deliveryRevision,
    deliveredAt: FIXED_TIME,
    cause: "observation",
    storyline,
  };
}

function minimalStoryline(deliveryRevision) {
  return {
    schemaVersion: 6,
    designIterationId: "SLI-007",
    run: {
      id: RUN_ID,
      status: "active",
      throughCursor: 0,
      deliveryRevision,
      snapshotHash: "sha256-bridge-test",
      startedAt: FIXED_TIME,
      updatedAt: FIXED_TIME,
      curation: { mode: "full", state: "ready", acceptance: "unrun" },
    },
    now: { cursor: 0 },
    intents: [],
    rationales: [],
    outcomes: [],
    moments: [],
    relations: [],
    lineage: [],
    focuses: [],
    evidenceIndex: [],
    causalRelations: [],
    workingAnswer: {
      schemaVersion: 1,
      runId: RUN_ID,
      stateVersion: 0,
      contentRevision: 0,
      basedOnCuratorVersion: 0,
      throughCursor: 0,
      state: "waiting",
      sections: [],
      processedSemanticRevisionIds: [],
      pendingSemanticRevisionIds: [],
      documentHash: "sha256:empty",
      updatedAt: FIXED_TIME,
    },
    operational: { pendingObservationCount: 0, activeFocusIds: [] },
  };
}

function minimalBaseline(deliveryRevision) {
  return {
    schemaVersion: 1,
    runId: RUN_ID,
    deliveryRevision,
    userPrompt: "Build one result.",
    status: "active",
    version: 1,
    throughCursor: 2,
    startedAt: FIXED_TIME,
    updatedAt: FIXED_TIME,
    windowEventCount: 30,
    todos: [],
    summaries: [],
    evidenceIndex: {},
    pendingTraceEventCount: 2,
    diagnostics: [],
  };
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(predicate, label, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}.`);
    await delay(5);
  }
}
