import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";

import {
  makeViewerUrl,
  npmExecutable,
  parseWorkbenchArgs,
  preflightWorkbench,
  readTerminalStreamRevision,
  StorylineTerminalTransportError,
  startStorylineWorkbench,
  workbenchInternals,
} from "../scripts/run-storyline-workbench.mjs";
import { resolveStorylineClientSourceConfig } from "../src/storyline-renderer/client-config.ts";

test("the workbench probes for the renderer contract version actually served by the UI", async () => {
  const rendererSource = await readFile(
    new URL("../src/storyline-renderer/StorylineExperience.tsx", import.meta.url),
    "utf8",
  );
  const servedMarker = rendererSource.match(/data-storyline-renderer-version="\d+"/)?.[0];

  assert.ok(servedMarker, "the renderer must publish a numeric contract marker");
  assert.equal(workbenchInternals.FRONTEND_MARKER, servedMarker);
});

test("the CLI normalizes workbench inputs and forwards only supported live-run flags", () => {
  const cwd = path.join(path.sep, "tmp", "storyline workbench");
  const parsed = parseWorkbenchArgs([
    "--semantic-mode", "degraded",
    "--run-dir", "runs/demo",
    "--task-file", "tasks/demo.md",
    "--no-wait-for-viewer",
    "--run-id", "stable-run-7",
    "--semantic-auto-transport",
    "--outcome-reasoning-effort", "low",
    "--outcome-timeout-ms", "120000",
    "--codex-model", "gpt-test",
    "--app-port", "4310",
    "--bridge-port", "0",
    "--preview-port", "0",
    "--viewer-timeout-ms", "9876",
    "--exit-after-run",
  ], { cwd });

  assert.equal(parsed.runDir, path.resolve(cwd, "runs/demo"));
  assert.equal(parsed.taskFile, path.resolve(cwd, "tasks/demo.md"));
  assert.equal(parsed.task, undefined);
  assert.equal(parsed.runId, "stable-run-7");
  assert.equal(parsed.appPort, 4_310);
  assert.equal(parsed.appPortExplicit, true);
  assert.equal(parsed.bridgePort, 0);
  assert.equal(parsed.previewPort, 0);
  assert.equal(parsed.viewerTimeoutMs, 9_876);
  assert.equal(parsed.waitForViewer, false);
  assert.equal(parsed.exitAfterRun, true);
  assert.deepEqual(parsed.liveArgs, [
    "--semantic-mode", "degraded",
    "--run-id", "stable-run-7",
    "--semantic-auto-transport",
    "--outcome-reasoning-effort", "low",
    "--outcome-timeout-ms", "120000",
    "--codex-model", "gpt-test",
  ]);
});

test("the workbench forwards independent semantic worker configuration without rewriting it", () => {
  const parsed = parseWorkbenchArgs([
    "--run-dir", "runs/dual",
    "--task", "Build a careful report.",
    "--semantic-mode", "codex",
    "--semantic-command", "codex-next",
    "--semantic-auto-transport",
    "--outcome-model", "terra-outcome",
    "--outcome-reasoning-effort", "low",
    "--outcome-timeout-ms", "45000",
    "--rationale-model", "terra-rationale",
    "--rationale-reasoning-effort", "medium",
    "--rationale-timeout-ms", "60000",
  ]);

  assert.deepEqual(parsed.liveArgs, [
    "--semantic-mode", "codex",
    "--semantic-command", "codex-next",
    "--semantic-auto-transport",
    "--outcome-model", "terra-outcome",
    "--outcome-reasoning-effort", "low",
    "--outcome-timeout-ms", "45000",
    "--rationale-model", "terra-rationale",
    "--rationale-reasoning-effort", "medium",
    "--rationale-timeout-ms", "60000",
  ]);
});

test("the workbench forwards Luna maximum reasoning to the main live agent", () => {
  const parsed = parseWorkbenchArgs([
    "--run-dir", "runs/nyc-local-explorer",
    "--task", "Build a local explorer for New York City.",
    "--codex-model", "gpt-5.6-luna",
    "--codex-reasoning-effort", "max",
  ]);

  assert.deepEqual(parsed.liveArgs, [
    "--codex-model", "gpt-5.6-luna",
    "--codex-reasoning-effort", "max",
  ]);
});

test("the workbench forwards the fixed-window baseline mode without enabling Storyline workers", () => {
  const parsed = parseWorkbenchArgs([
    "--run-dir", "runs/baseline",
    "--task", "Research a public question.",
    "--progress-mode", "baseline",
    "--baseline-model", "gpt-5.6-luna",
    "--baseline-reasoning-effort", "low",
    "--baseline-timeout-ms", "120000",
    "--baseline-window-events", "30",
  ]);
  assert.equal(parsed.progressMode, "baseline");
  assert.deepEqual(parsed.liveArgs, [
    "--progress-mode", "baseline",
    "--baseline-model", "gpt-5.6-luna",
    "--baseline-reasoning-effort", "low",
    "--baseline-timeout-ms", "120000",
    "--baseline-window-events", "30",
  ]);
  const viewer = new URL(makeViewerUrl({
    appPort: 3000,
    eventsUrl: "http://127.0.0.1:4318/events",
    runId: "baseline-run",
    progressMode: "baseline",
  }));
  assert.equal(viewer.searchParams.get("view"), "baseline");
});

test("the CLI requires one task source and rejects unknown or unsafe duplicate options", () => {
  assert.equal(parseWorkbenchArgs([
    "--run-dir", "demo",
    "--task", "one",
  ]).appPortExplicit, false);
  assert.throws(
    () => parseWorkbenchArgs(["--run-dir", "demo"]),
    /exactly one of --task or --task-file/,
  );
  assert.throws(
    () => parseWorkbenchArgs([
      "--run-dir", "demo",
      "--task", "one",
      "--task-file", "TASK.md",
    ]),
    /exactly one of --task or --task-file/,
  );
  assert.throws(
    () => parseWorkbenchArgs([
      "--run-dir", "demo",
      "--task", "one",
      "--task", "two",
    ]),
    /--task may be provided only once/,
  );
  assert.throws(
    () => parseWorkbenchArgs([
      "--run-dir", "demo",
      "--task", "one",
      "--mystery", "value",
    ]),
    /Unexpected argument: --mystery/,
  );
});

test("the workbench starts bridge then frontend, gates on a viewer, and cleans up owned services", async () => {
  const harness = makeHarness({
    probes: ["vacant", "compatible"],
  });
  const task = "Keep $(shell text) and ; metacharacters literal";
  const result = await startStorylineWorkbench(baseOptions({
    task,
    exitAfterRun: true,
    liveArgs: ["--semantic-mode", "degraded", "--allow-no-emits"],
  }), harness.dependencies);

  assert.equal(result.exitCode, 0);
  assert.deepEqual(harness.order.slice(0, 5), [
    "preflight",
    "bridge:start",
    "preview:start",
    "frontend:probe:vacant",
    "frontend:spawn",
  ]);
  assert.ok(
    harness.order.indexOf("viewer:wait") < harness.order.indexOf("runner:spawn"),
    "the runner must start only after a viewer is connected",
  );
  assert.deepEqual(harness.frontendInvocation.args, [
    "run", "dev", "--", "--hostname", "127.0.0.1", "--port", "3000",
  ]);
  assert.equal(harness.frontendInvocation.command, npmExecutable());
  assert.equal(result.appPort, 3_000);
  assert.equal(harness.runnerInvocation.command, process.execPath);
  assert.deepEqual(harness.runnerInvocation.args.slice(-5), [
    "--task",
    task,
    "--semantic-mode",
    "degraded",
    "--allow-no-emits",
  ]);
  assert.equal(harness.bridgeClosed, true);
  assert.equal(harness.previewClosed, true);
  assert.equal(harness.stoppedChildren.includes(harness.frontend), true);
  assert.equal(harness.stoppedChildren.includes(harness.runner), false);
  assert.deepEqual(harness.deliveryWaits, [{
    deliveryRevision: 17,
    timeoutMs: 5_000,
  }]);
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_terminal_transport_delivered"
      && event.deliveryRevision === 17
      && event.scope === "server_side_sse_transport"
  ), true);

  const viewerEvent = harness.events.find((event) =>
    event.type === "storyline_viewer_url"
  );
  const viewerUrl = new URL(viewerEvent.url);
  assert.equal(viewerUrl.pathname, "/");
  assert.equal(viewerUrl.searchParams.get("source"), "live");
  assert.equal(viewerUrl.searchParams.get("events"), harness.eventsUrl);
  assert.equal(viewerUrl.searchParams.get("runId"), "demo-run");
  assert.equal(viewerUrl.searchParams.get("previews"), "http://127.0.0.1:43209/previews/");
  assert.deepEqual(resolveStorylineClientSourceConfig(viewerUrl.search), {
    mode: "live",
    explicit: true,
    liveUrl: harness.eventsUrl,
    expectedRunId: "demo-run",
    previewUrl: "http://127.0.0.1:43209/previews/",
  });
});

test("a compatible existing frontend is reused and the viewer gate can be bypassed", async () => {
  const harness = makeHarness({ probes: ["compatible"] });
  const result = await startStorylineWorkbench(baseOptions({
    waitForViewer: false,
    exitAfterRun: true,
  }), harness.dependencies);

  assert.equal(result.exitCode, 0);
  assert.equal(harness.frontendInvocation, undefined);
  assert.equal(result.appPort, 3_000);
  assert.equal(harness.order.some((item) => item.startsWith("frontend:allocate:")), false);
  assert.equal(harness.viewerWaitCount, 0);
  assert.equal(harness.order.includes("runner:spawn"), true);
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_frontend_reused"
  ), true);
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_viewer_wait_bypassed"
  ), true);
});

test("an unrelated service on the frontend port fails before the runner starts", async () => {
  const harness = makeHarness({ probes: ["incompatible"] });

  await assert.rejects(
    startStorylineWorkbench(baseOptions({
      appPortExplicit: true,
      exitAfterRun: true,
    }), harness.dependencies),
    /occupied by a service without Storyline renderer marker version 3/,
  );
  assert.equal(harness.runnerInvocation, undefined);
  assert.equal(harness.frontendInvocation, undefined);
  assert.equal(harness.order.some((item) => item.startsWith("frontend:allocate:")), false);
  assert.equal(harness.bridgeClosed, true);
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_workbench_failed"
  ), true);
});

test("an occupied implicit default port selects a free renderer port", async () => {
  const harness = makeHarness({
    probes: [
      { state: "unknown", reason: "http_404" },
      "vacant",
      "compatible",
    ],
    availableAppPort: 43_211,
    frontendUnknownTimeoutMs: 0,
  });
  const result = await startStorylineWorkbench(baseOptions({
    exitAfterRun: true,
  }), harness.dependencies);

  assert.equal(result.exitCode, 0);
  assert.equal(result.appPort, 43_211);
  assert.deepEqual(harness.frontendInvocation.args.slice(-2), ["--port", "43211"]);
  const viewerEvent = harness.events.find((event) =>
    event.type === "storyline_viewer_url"
  );
  assert.equal(new URL(viewerEvent.url).port, "43211");
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_frontend_port_reselected"
      && event.defaultPort === 3_000
      && event.selectedPort === 43_211
      && event.reason === "http_404"
  ), true);
});

test("an unconfirmed implicit probe failure does not silently relocate the renderer", async () => {
  const harness = makeHarness({
    probes: [{ state: "unknown", reason: "probe_timeout" }],
    frontendUnknownTimeoutMs: 0,
  });

  await assert.rejects(
    startStorylineWorkbench(baseOptions({ exitAfterRun: true }), harness.dependencies),
    /could not be confirmed/,
  );
  assert.equal(harness.order.some((item) => item.startsWith("frontend:allocate:")), false);
  assert.equal(harness.runnerInvocation, undefined);
});

test("an allocated renderer-port collision fails boundedly before Codex starts", async () => {
  const harness = makeHarness({
    probes: ["incompatible", "incompatible"],
    availableAppPort: 43_211,
  });

  await assert.rejects(
    startStorylineWorkbench(baseOptions({ exitAfterRun: true }), harness.dependencies),
    /Port 43211 is occupied/,
  );
  assert.deepEqual(
    harness.order.filter((item) => item.startsWith("frontend:allocate:")),
    ["frontend:allocate:43211"],
  );
  assert.equal(harness.runnerInvocation, undefined);
});

test("a viewer timeout prevents Codex from starting and still closes the bridge", async () => {
  const viewerError = new Error("No Storyline viewer connected before timeout.");
  viewerError.name = "StorylineViewerTimeoutError";
  const harness = makeHarness({ probes: ["compatible"], viewerError });

  await assert.rejects(
    startStorylineWorkbench(baseOptions({ exitAfterRun: true }), harness.dependencies),
    { name: "StorylineViewerTimeoutError" },
  );
  assert.equal(harness.viewerWaitCount, 1);
  assert.equal(harness.runnerInvocation, undefined);
  assert.equal(harness.bridgeClosed, true);
});

test("the default lifecycle lingers after Codex and shuts down cleanly on Ctrl-C", async () => {
  const signalTarget = new EventEmitter();
  let signalled = false;
  const harness = makeHarness({
    probes: ["compatible"],
    signalTarget,
    onLifecycle(event) {
      if (event.type === "storyline_workbench_lingering" && !signalled) {
        signalled = true;
        queueMicrotask(() => signalTarget.emit("SIGINT"));
      }
    },
  });
  const result = await startStorylineWorkbench(baseOptions(), harness.dependencies);

  assert.equal(result.exitCode, 0);
  assert.equal(signalled, true);
  assert.equal(harness.bridgeClosed, true);
  assert.equal(harness.signalledChildren.length, 0);
  assert.deepEqual(harness.events.filter((event) =>
    event.type === "storyline_workbench_signal"
  ).map((event) => event.signal), ["SIGINT"]);
});

test("a first signal during the runner is forwarded once and preserves its semantic drain", async () => {
  const signalTarget = new EventEmitter();
  const harness = makeHarness({
    probes: ["vacant", "compatible"],
    signalTarget,
    manualRunner: true,
  });
  const running = startStorylineWorkbench(baseOptions(), harness.dependencies);
  await harness.runnerStarted;

  signalTarget.emit("SIGINT");
  await Promise.resolve();
  assert.deepEqual(harness.signalledChildren, [
    { child: harness.runner, signal: "SIGINT" },
  ]);
  assert.equal(harness.stoppedChildren.length, 0, "the frontend stays up while draining");
  assert.equal(harness.order.includes("runner:stop"), false);

  harness.completeRunner({ exitCode: 1, signal: null });
  const result = await running;
  assert.equal(result.exitCode, 1);
  assert.equal(harness.order.includes("runner:stop"), false);
  assert.ok(
    harness.order.indexOf("runner:completed") < harness.order.indexOf("frontend:stop"),
    "owned frontend cleanup happens only after the drained runner exits",
  );
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_runner_drain_requested"
  ), true);
  assert.deepEqual(harness.deliveryWaits, [{ deliveryRevision: 17, timeoutMs: 5_000 }]);
  assert.ok(
    harness.order.indexOf("runner:completed") < harness.order.indexOf("transport:wait"),
    "terminal transport waits only after the runner's semantic drain completes",
  );
  assert.ok(
    harness.order.indexOf("transport:delivered") < harness.order.indexOf("frontend:stop"),
    "owned services stay up through terminal SSE transport outcome",
  );
});

test("a second signal force-kills an active draining runner without forwarding it normally", async () => {
  const signalTarget = new EventEmitter();
  const harness = makeHarness({ signalTarget, manualRunner: true });
  const running = startStorylineWorkbench(baseOptions(), harness.dependencies);
  await harness.runnerStarted;

  signalTarget.emit("SIGINT");
  signalTarget.emit("SIGTERM");
  await Promise.resolve();
  assert.deepEqual(harness.signalledChildren, [
    { child: harness.runner, signal: "SIGINT" },
    { child: harness.runner, signal: "SIGKILL" },
  ]);

  harness.completeRunner({ exitCode: null, signal: "SIGKILL" });
  const result = await running;
  assert.equal(result.exitCode, 1);
  assert.deepEqual(harness.deliveryWaits, []);
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_workbench_force_signal"
  ), true);
});

test("a nonzero runner that produced no stream exits instead of lingering", async () => {
  const harness = makeHarness({
    runnerResult: { exitCode: 7, signal: null },
    streamExists: false,
  });
  const result = await startStorylineWorkbench(baseOptions(), harness.dependencies);

  assert.equal(result.exitCode, 7);
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_workbench_lingering"
  ), false);
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_workbench_linger_skipped"
      && event.reason === "runner_failed_before_stream"
  ), true);
});

test("temporary frontend probe failures are retried before reusing a compatible server", async () => {
  let timestamp = Date.parse("2026-07-21T00:00:00.000Z");
  const harness = makeHarness({
    probes: ["unknown", "unknown", "compatible"],
    now() {
      timestamp += 100;
      return timestamp;
    },
  });
  let interrupted = false;
  harness.dependencies.writeLifecycle = (event) => {
    harness.events.push(event);
    if (event.type === "storyline_workbench_lingering" && !interrupted) {
      interrupted = true;
      queueMicrotask(() => harness.dependencies.signalTarget.emit("SIGINT"));
    }
  };
  const result = await startStorylineWorkbench(baseOptions(), harness.dependencies);

  assert.equal(result.exitCode, 0);
  assert.equal(harness.frontendInvocation, undefined);
  assert.equal(harness.order.filter((item) => item.startsWith("frontend:probe")).length, 3);
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_frontend_probe_retrying"
  ), true);
});

test("exit-after-run skips terminal SSE transport only when the viewer gate was bypassed with no clients", async () => {
  const harness = makeHarness({ clientCount: 0 });
  const result = await startStorylineWorkbench(baseOptions({
    waitForViewer: false,
    exitAfterRun: true,
  }), harness.dependencies);

  assert.equal(result.exitCode, 0);
  assert.deepEqual(harness.deliveryWaits, []);
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_terminal_transport_wait_skipped"
      && event.reason === "viewer_gate_bypassed_no_clients"
  ), true);
});

test("a required viewer that disconnects still gets a bounded terminal reconnect window", async () => {
  const harness = makeHarness({ clientCount: 0, clientCountAfterDelivery: 1 });
  const result = await startStorylineWorkbench(baseOptions({
    exitAfterRun: true,
  }), harness.dependencies);

  assert.equal(result.exitCode, 0);
  assert.deepEqual(harness.deliveryWaits, [{ deliveryRevision: 17, timeoutMs: 5_000 }]);
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_terminal_transport_wait_skipped"
  ), false);
});

test("terminal SSE transport timeout fails exit-after-run and still cleans up", async () => {
  const deliveryError = new Error("viewer disconnected before terminal outcome");
  deliveryError.name = "StorylineDeliveryTimeoutError";
  const harness = makeHarness({ deliveryError });

  await assert.rejects(
    startStorylineWorkbench(baseOptions({ exitAfterRun: true }), harness.dependencies),
    StorylineTerminalTransportError,
  );
  assert.deepEqual(harness.deliveryWaits, [{ deliveryRevision: 17, timeoutMs: 5_000 }]);
  assert.equal(harness.bridgeClosed, true);
  assert.equal(harness.events.some((event) =>
    event.type === "storyline_terminal_transport_failed"
      && event.policy === "fail_workbench"
      && event.stage === "transport_barrier"
      && event.deliveryRevision === 17
  ), true);
});

test("missing or unsupported terminal SSE transport evidence fails exit-after-run", async (t) => {
  await t.test("missing terminal-qualified revision", async () => {
    const harness = makeHarness({
      terminalDelivery: {
        deliveryRevision: undefined,
        reason: "terminal-qualified revision missing",
      },
    });
    await assert.rejects(
      startStorylineWorkbench(baseOptions({ exitAfterRun: true }), harness.dependencies),
      /terminal-qualified revision missing/,
    );
    assert.equal(harness.events.some((event) =>
      event.type === "storyline_terminal_transport_failed"
        && event.stage === "terminal_revision"
    ), true);
  });

  await t.test("bridge without a terminal transport barrier", async () => {
    const harness = makeHarness({ supportsDeliveryBarrier: false });
    await assert.rejects(
      startStorylineWorkbench(baseOptions({ exitAfterRun: true }), harness.dependencies),
      /does not expose a server-side SSE transport barrier/,
    );
    assert.equal(harness.events.some((event) =>
      event.type === "storyline_terminal_transport_failed"
        && event.stage === "unsupported_bridge"
    ), true);
  });
});

test("preflight rejects a missing task file and stale run output", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "storyline-workbench-preflight-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const taskFile = path.join(directory, "TASK.md");
  const options = baseOptions({
    runDir: directory,
    task: undefined,
    taskFile,
  });

  await assert.rejects(preflightWorkbench(options), /Task file does not exist/);
  await writeFile(taskFile, "Complete a task.\n", "utf8");
  await mkdir(path.join(directory, "run"));
  await writeFile(path.join(directory, "run", "storyline-stream.jsonl"), "{}\n", "utf8");
  await assert.rejects(preflightWorkbench(options), /Run output already exists/);
});

test("preflight failure occurs before the bridge starts", async () => {
  const harness = makeHarness({ preflightError: new Error("stale output") });
  await assert.rejects(
    startStorylineWorkbench(baseOptions(), harness.dependencies),
    /stale output/,
  );
  assert.deepEqual(harness.order, ["preflight"]);
});

test("terminal stream revision prefers metadata and strictly validates stream fallback", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "storyline-workbench-terminal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, "run");
  await mkdir(output);
  const metadataPath = path.join(output, "live-run-metadata.json");
  const streamPath = path.join(output, "storyline-stream.jsonl");
  await writeFile(metadataPath, JSON.stringify({
    schemaVersion: 1,
    runId: "demo-run",
    result: "completed",
    completedAt: "2026-07-21T00:00:00.000Z",
    metrics: {
      finalStreamRevision: 99,
      finalTerminalStreamRevision: 23,
    },
  }), "utf8");

  assert.deepEqual(await readTerminalStreamRevision({
    runDir: directory,
    expectedRunId: "demo-run",
  }), { deliveryRevision: 23, source: "metadata" });

  await writeFile(metadataPath, JSON.stringify({
    schemaVersion: 1,
    runId: "demo-run",
    completedAt: "2026-07-21T00:00:00.000Z",
    metrics: { finalStreamRevision: 99 },
  }), "utf8");
  const genericOnly = await readTerminalStreamRevision({
    runDir: directory,
    expectedRunId: "demo-run",
  });
  assert.equal(genericOnly.deliveryRevision, undefined);
  assert.match(genericOnly.reason, /finalTerminalStreamRevision/);

  await writeFile(metadataPath, "{}", "utf8");
  await writeFile(streamPath, `${JSON.stringify({
    schemaVersion: 1,
    type: "status",
    runId: "demo-run",
    deliveryRevision: 24,
    deliveredAt: "2026-07-21T00:00:01.000Z",
    state: "completed",
  })}\n`, "utf8");
  const fallback = await readTerminalStreamRevision({
    runDir: directory,
    expectedRunId: "demo-run",
  });
  assert.equal(fallback.deliveryRevision, 24);
  assert.equal(fallback.source, "stream_fallback");
  assert.match(fallback.warning, /metadata/);

  await writeFile(streamPath, JSON.stringify({
    schemaVersion: 1,
    type: "status",
    runId: "demo-run",
    deliveryRevision: 25,
    deliveredAt: "2026-07-21T00:00:02.000Z",
    state: "completed",
  }), "utf8");
  const uncommitted = await readTerminalStreamRevision({
    runDir: directory,
    expectedRunId: "demo-run",
  });
  assert.equal(uncommitted.deliveryRevision, undefined);
  assert.match(uncommitted.reason, /uncommitted JSONL record/);
});

test("viewer URLs satisfy the renderer contract and npm is selected per platform", () => {
  const eventsUrl = "http://127.0.0.1:4567/events";
  const viewerUrl = new URL(makeViewerUrl({
    appPort: 3_000,
    eventsUrl,
    runId: "run-a_7",
  }));

  assert.equal(viewerUrl.searchParams.get("events"), eventsUrl);
  assert.equal(viewerUrl.searchParams.get("runId"), "run-a_7");
  assert.deepEqual(resolveStorylineClientSourceConfig(viewerUrl.search), {
    mode: "live",
    explicit: true,
    liveUrl: eventsUrl,
    expectedRunId: "run-a_7",
  });
  assert.equal(npmExecutable("win32"), "npm.cmd");
  assert.equal(npmExecutable("darwin"), "npm");
});

test("renderer accepts a run-scoped replay source over the same safe events URL", () => {
  const resolved = resolveStorylineClientSourceConfig(
    "?source=replay&events=http%3A%2F%2F127.0.0.1%3A4567%2Fevents&runId=run-a_7",
  );
  assert.deepEqual(resolved, {
    mode: "replay",
    explicit: true,
    liveUrl: "http://127.0.0.1:4567/events",
    expectedRunId: "run-a_7",
  });
});

test("renderer validation rejects an intentionally unsafe generated events URL", () => {
  const viewerUrl = new URL(makeViewerUrl({
    appPort: 3_000,
    eventsUrl: "http://127.0.0.1:4567/events?token=secret",
    runId: "run-a_7",
  }));
  const resolved = resolveStorylineClientSourceConfig(viewerUrl.search);

  assert.equal(resolved.mode, "live");
  assert.equal(resolved.explicit, true);
  assert.equal(resolved.liveUrl, undefined);
  assert.match(resolved.error, /cannot contain credentials, query, or fragment/);
});

function baseOptions(overrides = {}) {
  return {
    help: false,
    runDir: path.join(path.sep, "tmp", "workbench-run"),
    runId: "demo-run",
    task: "Complete one focused task.",
    taskFile: undefined,
    appPort: 3_000,
    appPortExplicit: false,
    bridgePort: 0,
    previewPort: 0,
    viewerTimeoutMs: 1_000,
    waitForViewer: true,
    exitAfterRun: false,
    liveArgs: [],
    ...overrides,
  };
}

function makeHarness({
  probes = ["compatible"],
  viewerError,
  deliveryError,
  clientCount = 1,
  clientCountAfterDelivery,
  supportsDeliveryBarrier = true,
  terminalDelivery = { deliveryRevision: 17, source: "metadata" },
  signalTarget = new EventEmitter(),
  onLifecycle = () => {},
  manualRunner = false,
  runnerResult = { exitCode: 0, signal: null },
  streamExists = true,
  preflightError,
  availableAppPort = 43_211,
  frontendUnknownTimeoutMs = 500,
  now = () => Date.parse("2026-07-21T00:00:00.000Z"),
} = {}) {
  const order = [];
  const events = [];
  const stoppedChildren = [];
  const signalledChildren = [];
  const deliveryWaits = [];
  const frontend = fakeChild(1_001);
  const runner = fakeChild(2_002);
  const eventsUrl = "http://127.0.0.1:43210/events";
  const runnerCompletion = deferred();
  const runnerStarted = deferred();
  let probeIndex = 0;
  let frontendInvocation;
  let runnerInvocation;
  let bridgeClosed = false;
  let previewClosed = false;
  let viewerWaitCount = 0;

  const bridge = {
    host: "127.0.0.1",
    port: 43_210,
    eventsUrl,
    get clientCount() {
      return clientCount;
    },
    async waitForClient() {
      order.push("viewer:wait");
      viewerWaitCount += 1;
      if (viewerError) throw viewerError;
      order.push("viewer:connected");
    },
    async waitForClientsThrough(deliveryRevision, { timeoutMs }) {
      order.push("transport:wait");
      deliveryWaits.push({ deliveryRevision, timeoutMs });
      if (deliveryError) throw deliveryError;
      if (clientCountAfterDelivery !== undefined) clientCount = clientCountAfterDelivery;
      order.push("transport:delivered");
    },
    async close() {
      order.push("bridge:close");
      bridgeClosed = true;
    },
  };
  const previewBroker = {
    host: "127.0.0.1",
    port: 43_209,
    previewsUrl: "http://127.0.0.1:43209/previews/",
    async close() {
      order.push("preview:close");
      previewClosed = true;
    },
  };
  if (!supportsDeliveryBarrier) delete bridge.waitForClientsThrough;
  const dependencies = {
    signalTarget,
    frontendTimeoutMs: 500,
    frontendUnknownTimeoutMs,
    deliveryTimeoutMs: 5_000,
    now,
    writeLifecycle(event) {
      events.push(event);
      onLifecycle(event);
    },
    async preflight() {
      order.push("preflight");
      if (preflightError) throw preflightError;
    },
    async startBridge() {
      order.push("bridge:start");
      return bridge;
    },
    async startPreviewBroker() {
      order.push("preview:start");
      return previewBroker;
    },
    async probeFrontend() {
      const configured = probes[Math.min(probeIndex, probes.length - 1)];
      probeIndex += 1;
      const probe = typeof configured === "string"
        ? configured === "incompatible"
          ? { state: configured, reason: "marker_not_found" }
          : configured === "unknown"
            ? { state: configured, reason: "probe_timeout" }
            : { state: configured }
        : configured;
      order.push(`frontend:probe:${probe.state}`);
      return probe;
    },
    async findAvailableAppPort() {
      order.push(`frontend:allocate:${availableAppPort}`);
      return availableAppPort;
    },
    spawnFrontend(invocation) {
      frontendInvocation = invocation;
      order.push("frontend:spawn");
      return frontend;
    },
    spawnRunner(invocation) {
      runnerInvocation = invocation;
      order.push("runner:spawn");
      runnerStarted.resolve();
      return runner;
    },
    waitForProcess(child) {
      if (child === runner) {
        order.push("runner:wait");
        if (manualRunner) return runnerCompletion.promise;
        setChildResult(runner, runnerResult);
        return Promise.resolve(runnerResult);
      }
      order.push("frontend:wait");
      return new Promise(() => {});
    },
    signalProcess(child, signal) {
      signalledChildren.push({ child, signal });
    },
    async stopProcess(child, { signal }) {
      stoppedChildren.push(child);
      order.push(child === frontend ? "frontend:stop" : "runner:stop");
      child.exitCode = signal === "SIGKILL" ? null : 0;
      child.signalCode = signal === "SIGKILL" ? "SIGKILL" : null;
      return { exitCode: child.exitCode, signal: child.signalCode };
    },
    async sleep() {},
    async pathExists() {
      return streamExists;
    },
    async readTerminalStreamRevision() {
      order.push("outcome:read");
      return terminalDelivery;
    },
  };

  return {
    dependencies,
    events,
    eventsUrl,
    frontend,
    runner,
    order,
    stoppedChildren,
    signalledChildren,
    deliveryWaits,
    runnerStarted: runnerStarted.promise,
    completeRunner(result = runnerResult) {
      setChildResult(runner, result);
      order.push("runner:completed");
      runnerCompletion.resolve(result);
    },
    get frontendInvocation() {
      return frontendInvocation;
    },
    get runnerInvocation() {
      return runnerInvocation;
    },
    get bridgeClosed() {
      return bridgeClosed;
    },
    get previewClosed() {
      return previewClosed;
    },
    get viewerWaitCount() {
      return viewerWaitCount;
    },
  };
}

function fakeChild(pid) {
  return {
    pid,
    exitCode: null,
    signalCode: null,
  };
}

function setChildResult(child, result) {
  child.exitCode = result.exitCode;
  child.signalCode = result.signal;
}

function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}
