#!/usr/bin/env node

import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  startStorylinePreviewBroker,
  startStorylineStreamBridge,
} from "./serve-storyline-stream.mjs";

const LOOPBACK_HOST = "127.0.0.1";
const DEFAULT_APP_PORT = 3_000;
const DEFAULT_BRIDGE_PORT = 0;
const DEFAULT_PREVIEW_PORT = 0;
const DEFAULT_VIEWER_TIMEOUT_MS = 300_000;
const DEFAULT_FRONTEND_TIMEOUT_MS = 120_000;
const DEFAULT_FRONTEND_UNKNOWN_TIMEOUT_MS = 5_000;
const DEFAULT_DELIVERY_TIMEOUT_MS = 5_000;
const FRONTEND_PROBE_TIMEOUT_MS = 1_000;
const FRONTEND_PROBE_INTERVAL_MS = 200;
const FRONTEND_MARKER = 'data-storyline-renderer-version="11"';
const MAX_PROBE_BYTES = 512 * 1024;
const TERMINAL_STATES = new Set(["completed", "degraded", "failed"]);
const FRESH_RUN_OUTPUTS = [
  "codex-trace.jsonl",
  "codex-trace-timed.jsonl",
  "codex-stderr.log",
  "storyline-emits.jsonl",
  "storyline-observations.jsonl",
  "storyline-stream.jsonl",
  "storyline-latest.json",
  "baseline-latest.json",
  "baseline-state.jsonl",
  "baseline-worker-audit.jsonl",
  "live-run-metadata.json",
  "adapter-diagnostics.jsonl",
  "workspace-evidence.jsonl",
  "workspace-baseline.json",
  "outcome-worker-audit.jsonl",
  "rationale-worker-audit.jsonl",
  "codex-last-message.txt",
  "README.md",
  "task.md",
  "curator-state",
  "semantic-calls",
  "semantic-workspaces",
  "cache",
  "tmp",
  "capture-hook-definition.json",
  "capture-mailbox",
  "hook-barrier.jsonl",
  "renderer-resources",
];
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const liveRunnerPath = path.join(repoRoot, "scripts", "run-live-storyline.mjs");

const LIVE_VALUE_FLAGS = new Set([
  "--run-id",
  "--codex-command",
  "--codex-model",
  "--codex-reasoning-effort",
  "--max-duration-ms",
  "--progress-mode",
  "--baseline-command",
  "--baseline-model",
  "--baseline-reasoning-effort",
  "--baseline-timeout-ms",
  "--baseline-window-events",
  "--interval-events",
  "--interval-seconds",
  "--interval-max-events",
  "--semantic-mode",
  "--semantic-command",
  "--outcome-model",
  "--outcome-reasoning-effort",
  "--outcome-timeout-ms",
  "--rationale-model",
  "--rationale-reasoning-effort",
  "--rationale-timeout-ms",
  "--relation-model",
  "--relation-reasoning-effort",
  "--relation-timeout-ms",
  "--drain-timeout-ms",
  "--emitter-poll-ms",
]);
const LIVE_BOOLEAN_FLAGS = new Set([
  "--semantic-auto-transport",
  "--allow-no-emits",
  "--no-stage-skill",
]);
const OWN_VALUE_FLAGS = new Set([
  "--run-dir",
  "--task",
  "--task-file",
  "--app-port",
  "--bridge-port",
  "--preview-port",
  "--viewer-timeout-ms",
]);
const OWN_BOOLEAN_FLAGS = new Set([
  "--no-wait-for-viewer",
  "--exit-after-run",
]);

export function usage() {
  return `Run the PARSE interface, the stream bridge, and the live Codex pipeline together.

Usage:
  npm run parse:run -- --run-dir <directory> --task <text> [options]
  npm run parse:run -- --run-dir <directory> --task-file <TASK.md> [options]

Workbench:
  --app-port <port>             strict frontend port (implicit default prefers ${DEFAULT_APP_PORT})
  --bridge-port <port>          SSE bridge port; 0 chooses a free port (default: 0)
  --preview-port <port>         isolated static preview port; 0 chooses a free port (default: 0)
  --viewer-timeout-ms <ms>      wait for a browser SSE client (default: ${DEFAULT_VIEWER_TIMEOUT_MS})
  --no-wait-for-viewer          start Codex without waiting for the browser
  --exit-after-run              stop the bridge and owned frontend after Codex exits

All documented model, semantic-worker, timeout, emitter, and staging flags from
scripts/run-live-storyline.mjs are forwarded as argument-vector entries.`;
}

export function parseWorkbenchArgs(argv, { cwd = process.cwd() } = {}) {
  const values = new Map();
  const booleans = new Set();
  const forwarded = [];
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      help = true;
      continue;
    }
    if (OWN_BOOLEAN_FLAGS.has(argument)) {
      assertUnique(booleans, argument);
      booleans.add(argument);
      continue;
    }
    if (LIVE_BOOLEAN_FLAGS.has(argument)) {
      assertUnique(booleans, argument);
      booleans.add(argument);
      forwarded.push(argument);
      continue;
    }
    if (!OWN_VALUE_FLAGS.has(argument) && !LIVE_VALUE_FLAGS.has(argument)) {
      throw new Error(`Unexpected argument: ${argument}`);
    }
    if (values.has(argument)) throw new Error(`${argument} may be provided only once.`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${argument} requires a value.`);
    }
    values.set(argument, value);
    if (LIVE_VALUE_FLAGS.has(argument)) forwarded.push(argument, value);
    index += 1;
  }

  if (help) return { help: true };
  const runDirValue = values.get("--run-dir");
  if (!runDirValue) throw new Error("--run-dir is required.");
  const task = values.get("--task");
  const taskFile = values.get("--task-file");
  if (Boolean(task) === Boolean(taskFile)) {
    throw new Error("Provide exactly one of --task or --task-file.");
  }
  if (task !== undefined && !task.trim()) throw new Error("--task must not be empty.");

  const runDir = path.resolve(cwd, runDirValue);
  const runId = safeRunId(values.get("--run-id") ?? path.basename(runDir));
  const progressMode = values.get("--progress-mode") ?? "both";
  if (!["storyline", "baseline", "both"].includes(progressMode)) {
    throw new Error(`Invalid --progress-mode: ${progressMode}`);
  }
  return {
    help: false,
    runDir,
    runId,
    progressMode,
    task: task === undefined ? undefined : task,
    taskFile: taskFile === undefined ? undefined : path.resolve(cwd, taskFile),
    appPort: parsePort(values.get("--app-port"), DEFAULT_APP_PORT, "app-port", false),
    appPortExplicit: values.has("--app-port"),
    bridgePort: parsePort(
      values.get("--bridge-port"),
      DEFAULT_BRIDGE_PORT,
      "bridge-port",
      true,
    ),
    previewPort: parsePort(
      values.get("--preview-port"),
      DEFAULT_PREVIEW_PORT,
      "preview-port",
      true,
    ),
    viewerTimeoutMs: positiveInteger(
      values.get("--viewer-timeout-ms"),
      DEFAULT_VIEWER_TIMEOUT_MS,
      "viewer-timeout-ms",
    ),
    waitForViewer: !booleans.has("--no-wait-for-viewer"),
    exitAfterRun: booleans.has("--exit-after-run"),
    liveArgs: forwarded,
  };
}

export function npmExecutable(platform = process.platform) {
  return platform === "win32" ? "npm.cmd" : "npm";
}

export function makeViewerUrl({ appPort, eventsUrl, previewsUrl, runId, progressMode = "both" }) {
  const url = new URL("/", `http://${LOOPBACK_HOST}:${appPort}`);
  url.searchParams.set("source", "live");
  url.searchParams.set("events", eventsUrl);
  url.searchParams.set("runId", runId);
  if (previewsUrl) url.searchParams.set("previews", previewsUrl);
  if (progressMode === "baseline") url.searchParams.set("view", "baseline");
  return url.toString();
}

export async function probeStorylineFrontend({
  port,
  signal,
  timeoutMs = FRONTEND_PROBE_TIMEOUT_MS,
}) {
  return await new Promise((resolve, reject) => {
    let settled = false;
    let request;
    const finish = (result, error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(result);
    };
    const onAbort = () => {
      request?.destroy();
      finish(undefined, abortReason(signal));
    };
    if (signal?.aborted) {
      finish(undefined, abortReason(signal));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    request = http.get({
      host: LOOPBACK_HOST,
      port,
      path: "/",
      headers: { Accept: "text/html" },
    }, (response) => {
      response.setEncoding("utf8");
      let body = "";
      const statusCode = response.statusCode ?? 0;
      response.on("data", (chunk) => {
        if (settled) return;
        body += chunk;
        if (body.includes(FRONTEND_MARKER)) {
          response.destroy();
          finish({ state: "compatible" });
        } else if (Buffer.byteLength(body, "utf8") > MAX_PROBE_BYTES) {
          response.destroy();
          finish(statusCode >= 200 && statusCode < 300
            ? { state: "incompatible", reason: "marker_not_found" }
            : { state: "unknown", reason: `http_${statusCode || "unknown"}` });
        }
      });
      response.once("end", () => {
        if (body.includes(FRONTEND_MARKER)) {
          finish({ state: "compatible" });
        } else if (statusCode >= 200 && statusCode < 300) {
          finish({ state: "incompatible", reason: "marker_not_found" });
        } else {
          finish({ state: "unknown", reason: `http_${statusCode || "unknown"}` });
        }
      });
      response.once("error", (error) => {
        finish({ state: "unknown", reason: error.code ?? "response_error" });
      });
    });
    request.setTimeout(timeoutMs, () => {
      request.destroy();
      finish({ state: "unknown", reason: "probe_timeout" });
    });
    request.once("error", (error) => {
      if (signal?.aborted) {
        finish(undefined, abortReason(signal));
      } else if (error.code === "ECONNREFUSED") {
        finish({ state: "vacant" });
      } else {
        finish({ state: "unknown", reason: error.code ?? "request_error" });
      }
    });
  });
}

export async function startStorylineWorkbench(options, overrides = {}) {
  if (!options || options.help) throw new Error("Normalized workbench options are required.");
  const dependencies = makeDependencies(overrides);
  const controller = new AbortController();
  const lifecycle = (type, fields = {}) => dependencies.writeLifecycle({
    type,
    at: new Date(dependencies.now()).toISOString(),
    ...fields,
  });
  let bridge;
  let previewBroker;
  let frontend;
  let ownsFrontend = false;
  let runner;
  let runnerResult;
  let runnerCompleted = false;
  let frontendPort;
  let viewerUrl;
  let shutdownSignal;
  let signalCount = 0;
  let runnerDrainRequested = false;
  let forceKillRequested = false;
  let stopped = false;
  let resolveShutdown;
  const shutdown = new Promise((resolve) => {
    resolveShutdown = resolve;
  });

  const requestShutdown = (signal) => {
    signalCount += 1;
    if (signalCount === 1) {
      shutdownSignal = signal;
      lifecycle("storyline_workbench_signal", {
        signal,
        phase: runner && !runnerCompleted ? "runner" : runnerCompleted ? "linger" : "setup",
      });
      resolveShutdown(signal);
      if (runner && !runnerCompleted && isRunning(runner)) {
        runnerDrainRequested = true;
        lifecycle("storyline_runner_drain_requested", { signal });
        dependencies.signalProcess(runner, signal);
        return;
      }
      controller.abort(new WorkbenchInterruptedError(signal));
      return;
    }
    lifecycle("storyline_workbench_force_signal", {
      signal,
      forwardedSignal: "SIGKILL",
    });
    controller.abort(new WorkbenchInterruptedError(signal));
    if (runner && !runnerCompleted && isRunning(runner)) {
      forceKillRequested = true;
      dependencies.signalProcess(runner, "SIGKILL");
    }
  };
  const onSigint = () => requestShutdown("SIGINT");
  const onSigterm = () => requestShutdown("SIGTERM");
  dependencies.signalTarget.on("SIGINT", onSigint);
  dependencies.signalTarget.on("SIGTERM", onSigterm);

  lifecycle("storyline_workbench_starting", {
    runDir: options.runDir,
    runId: options.runId,
  });

  try {
    await dependencies.preflight(options);
    lifecycle("storyline_workbench_preflight_ready", {
      taskSource: options.taskFile ?? "inline",
    });
    throwIfAborted(controller.signal);

    bridge = await dependencies.startBridge({
      runDir: options.runDir,
      runId: options.runId,
      progressMode: options.progressMode,
      port: options.bridgePort,
    });
    lifecycle("storyline_bridge_ready", {
      host: bridge.host,
      port: bridge.port,
      eventsUrl: bridge.eventsUrl,
      contextUrl: bridge.contextUrl,
    });
    previewBroker = await dependencies.startPreviewBroker({
      runDir: options.runDir,
      port: options.previewPort,
    });
    lifecycle("storyline_preview_broker_ready", {
      host: previewBroker.host,
      port: previewBroker.port,
      previewsUrl: previewBroker.previewsUrl,
    });
    throwIfAborted(controller.signal);

    const frontendResult = await ensureFrontend({
      appPort: options.appPort,
      appPortExplicit: Boolean(options.appPortExplicit),
      signal: controller.signal,
      dependencies,
      lifecycle,
    });
    frontend = frontendResult.child;
    ownsFrontend = frontendResult.owned;
    frontendPort = frontendResult.port;
    throwIfAborted(controller.signal);

    viewerUrl = makeViewerUrl({
      appPort: frontendPort,
      eventsUrl: bridge.eventsUrl,
      previewsUrl: previewBroker.previewsUrl,
      runId: options.runId,
    });
    lifecycle("storyline_viewer_url", { url: viewerUrl });

    if (options.waitForViewer) {
      if (typeof bridge.waitForClient !== "function") {
        throw new Error("The Storyline bridge does not support the viewer readiness gate.");
      }
      lifecycle("storyline_waiting_for_viewer", {
        timeoutMs: options.viewerTimeoutMs,
      });
      await bridge.waitForClient({
        timeoutMs: options.viewerTimeoutMs,
        signal: controller.signal,
      });
      lifecycle("storyline_viewer_connected", { clientCount: bridge.clientCount });
    } else {
      lifecycle("storyline_viewer_wait_bypassed");
    }
    throwIfAborted(controller.signal);

    const runnerInvocation = makeRunnerInvocation(options);
    runner = dependencies.spawnRunner(runnerInvocation);
    lifecycle("storyline_runner_started", {
      pid: runner.pid,
      runId: options.runId,
    });

    runnerResult = await dependencies.waitForProcess(runner);
    runnerCompleted = true;
    lifecycle("storyline_runner_completed", {
      exitCode: runnerResult?.exitCode ?? null,
      signal: runnerResult?.signal ?? null,
      drainRequested: runnerDrainRequested,
      forceKilled: forceKillRequested,
    });

    const gracefulRunnerDrain = Boolean(
      shutdownSignal && runnerDrainRequested && !forceKillRequested,
    );
    if (!forceKillRequested && (options.exitAfterRun || gracefulRunnerDrain)) {
      await waitForTerminalTransport({
        bridge,
        options,
        signal: controller.signal,
        dependencies,
        lifecycle,
        required: options.exitAfterRun,
      });
    }

    if (!options.exitAfterRun && !shutdownSignal) {
      const failed = runnerResult?.exitCode !== 0 || Boolean(runnerResult?.signal);
      const streamExists = failed
        ? await dependencies.pathExists(storylineStreamPath(options.runDir))
        : true;
      if (failed && !streamExists) {
        lifecycle("storyline_workbench_linger_skipped", {
          reason: "runner_failed_before_stream",
        });
      } else {
        lifecycle("storyline_workbench_lingering", {
          message: "Runner finished; bridge remains available until Ctrl-C.",
        });
        await shutdown;
      }
    }

    return {
      exitCode: runnerExitCode(runnerResult),
      runner: runnerResult,
      appPort: frontendPort,
      viewerUrl,
    };
  } catch (error) {
    if (shutdownSignal && controller.signal.aborted) {
      return {
        exitCode: runnerCompleted
          ? runnerExitCode(runnerResult)
          : signalExitCode(shutdownSignal),
        runner: runnerResult,
        appPort: frontendPort,
        viewerUrl,
      };
    }
    lifecycle("storyline_workbench_failed", { message: errorMessage(error) });
    throw error;
  } finally {
    if (!stopped) {
      stopped = true;
      lifecycle("storyline_workbench_stopping", {
        reason: shutdownSignal ?? (runnerCompleted ? "runner_complete" : "failure"),
      });
      if (
        runner
        && !runnerCompleted
        && isRunning(runner)
        && (!runnerDrainRequested || forceKillRequested)
      ) {
        await ignoreCleanupError(() => dependencies.stopProcess(runner, {
          label: "live runner",
          signal: shutdownSignal ?? "SIGTERM",
        }), lifecycle, "live runner");
      }
      if (bridge) {
        await ignoreCleanupError(() => bridge.close(), lifecycle, "stream bridge");
      }
      if (previewBroker) {
        await ignoreCleanupError(() => previewBroker.close(), lifecycle, "preview broker");
      }
      if (ownsFrontend && frontend) {
        await ignoreCleanupError(() => dependencies.stopProcess(frontend, {
          label: "frontend",
          signal: "SIGTERM",
        }), lifecycle, "frontend");
      }
      dependencies.signalTarget.off("SIGINT", onSigint);
      dependencies.signalTarget.off("SIGTERM", onSigterm);
      lifecycle("storyline_workbench_stopped");
    }
  }
}

export async function preflightWorkbench(options) {
  if (options.taskFile) {
    let taskFileStatus;
    try {
      taskFileStatus = await stat(options.taskFile);
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new Error(`Task file does not exist: ${options.taskFile}`);
      }
      throw error;
    }
    if (!taskFileStatus.isFile()) {
      throw new Error(`Task file is not a regular file: ${options.taskFile}`);
    }
  }

  try {
    const runDirectoryStatus = await stat(options.runDir);
    if (!runDirectoryStatus.isDirectory()) {
      throw new Error(`Run directory is not a directory: ${options.runDir}`);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const outputDirectory = path.join(options.runDir, "run");
  const candidates = FRESH_RUN_OUTPUTS.map((name) => path.join(outputDirectory, name));
  const present = [];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) present.push(candidate);
  }
  if (present.length > 0) {
    throw new Error(
      `Run output already exists; choose a fresh run directory: ${present.join(", ")}`,
    );
  }
}

export async function readTerminalStreamRevision({ runDir, expectedRunId }) {
  const metadataPath = path.join(runDir, "run", "live-run-metadata.json");
  let metadataProblem;
  try {
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    if (!isRecord(metadata) || metadata.schemaVersion !== 1) {
      throw new Error("metadata is not a schemaVersion 1 object");
    }
    if (metadata.runId !== expectedRunId) {
      throw new Error(`metadata belongs to run ${String(metadata.runId)}`);
    }
    if (typeof metadata.completedAt !== "string" || !metadata.completedAt) {
      throw new Error("metadata is not a completed run record");
    }
    if (!isRecord(metadata.metrics)) {
      throw new Error("metadata.metrics is missing");
    }
    const deliveryRevision = metadata.metrics.finalTerminalStreamRevision;
    if (!isPositiveSafeInteger(deliveryRevision)) {
      throw new Error(
        "metadata.metrics.finalTerminalStreamRevision is not a positive integer",
      );
    }
    return { deliveryRevision, source: "metadata" };
  } catch (error) {
    metadataProblem = errorMessage(error);
  }

  const streamPath = storylineStreamPath(runDir);
  try {
    const contents = await readFile(streamPath, "utf8");
    if (!contents.endsWith("\n")) {
      throw new Error("stream ends with an uncommitted JSONL record");
    }
    const committed = contents.slice(0, -1);
    if (!committed || committed.endsWith("\n")) {
      throw new Error("stream has no final committed record");
    }
    const finalLine = committed.slice(committed.lastIndexOf("\n") + 1);
    const event = JSON.parse(finalLine);
    if (!isRecord(event) || event.schemaVersion !== 1 || event.type !== "status") {
      throw new Error("final stream record is not a schemaVersion 1 status event");
    }
    if (event.runId !== expectedRunId) {
      throw new Error(`final stream status belongs to run ${String(event.runId)}`);
    }
    if (!TERMINAL_STATES.has(event.state)) {
      throw new Error(`final stream status is not terminal: ${String(event.state)}`);
    }
    if (!isPositiveSafeInteger(event.deliveryRevision)) {
      throw new Error("final stream deliveryRevision is not a positive integer");
    }
    if (typeof event.deliveredAt !== "string" || !event.deliveredAt) {
      throw new Error("final stream status has no deliveredAt timestamp");
    }
    return {
      deliveryRevision: event.deliveryRevision,
      source: "stream_fallback",
      warning: metadataProblem,
    };
  } catch (error) {
    return {
      deliveryRevision: undefined,
      source: undefined,
      reason: `metadata: ${metadataProblem}; stream fallback: ${errorMessage(error)}`,
    };
  }
}

async function waitForTerminalTransport({
  bridge,
  options,
  signal,
  dependencies,
  lifecycle,
  required,
}) {
  if (signal.aborted) {
    lifecycle("storyline_terminal_transport_wait_interrupted", {
      reason: "forced_or_post_run_shutdown",
    });
    return;
  }
  if (!options.waitForViewer && bridge.clientCount < 1) {
    lifecycle("storyline_terminal_transport_wait_skipped", {
      reason: "viewer_gate_bypassed_no_clients",
    });
    return;
  }

  const terminal = await dependencies.readTerminalStreamRevision({
    runDir: options.runDir,
    expectedRunId: options.runId,
  });
  if (!isPositiveSafeInteger(terminal.deliveryRevision)) {
    return handleTerminalTransportFailure({
      lifecycle,
      required,
      stage: "terminal_revision",
      message: terminal.reason
        ?? "No terminal-qualified stream revision was available from the completed run.",
    });
  }
  if (terminal.warning) {
    lifecycle("storyline_terminal_transport_revision_fallback", {
      source: terminal.source,
      message: terminal.warning,
    });
  }
  if (typeof bridge.waitForClientsThrough !== "function") {
    return handleTerminalTransportFailure({
      lifecycle,
      required,
      stage: "unsupported_bridge",
      deliveryRevision: terminal.deliveryRevision,
      message: "The Storyline bridge does not expose a server-side SSE transport barrier.",
    });
  }

  lifecycle("storyline_terminal_transport_waiting", {
    deliveryRevision: terminal.deliveryRevision,
    source: terminal.source,
    timeoutMs: dependencies.deliveryTimeoutMs,
    clientCount: bridge.clientCount,
  });
  try {
    await bridge.waitForClientsThrough(terminal.deliveryRevision, {
      timeoutMs: dependencies.deliveryTimeoutMs,
      signal,
    });
    lifecycle("storyline_terminal_transport_delivered", {
      deliveryRevision: terminal.deliveryRevision,
      clientCount: bridge.clientCount,
      scope: "server_side_sse_transport",
    });
  } catch (error) {
    if (signal.aborted) {
      lifecycle("storyline_terminal_transport_wait_interrupted", {
        reason: "forced_or_post_run_shutdown",
        deliveryRevision: terminal.deliveryRevision,
      });
      return;
    }
    return handleTerminalTransportFailure({
      lifecycle,
      required,
      stage: "transport_barrier",
      deliveryRevision: terminal.deliveryRevision,
      message: errorMessage(error),
      cause: error,
    });
  }
}

function handleTerminalTransportFailure({
  lifecycle,
  required,
  stage,
  deliveryRevision,
  message,
  cause,
}) {
  const fields = {
    stage,
    ...(deliveryRevision === undefined ? {} : { deliveryRevision }),
    message,
  };
  if (required) {
    lifecycle("storyline_terminal_transport_failed", {
      ...fields,
      policy: "fail_workbench",
    });
    throw new StorylineTerminalTransportError(message, { cause });
  }
  lifecycle("storyline_terminal_transport_warning", {
    ...fields,
    policy: "continue_cleanup_after_graceful_signal",
  });
}

function makeDependencies(overrides) {
  return {
    preflight: overrides.preflight ?? preflightWorkbench,
    startBridge: overrides.startBridge ?? startStorylineStreamBridge,
    startPreviewBroker: overrides.startPreviewBroker ?? startStorylinePreviewBroker,
    probeFrontend: overrides.probeFrontend ?? probeStorylineFrontend,
    findAvailableAppPort: overrides.findAvailableAppPort ?? findAvailableAppPort,
    spawnFrontend: overrides.spawnFrontend ?? defaultSpawnFrontend,
    spawnRunner: overrides.spawnRunner ?? defaultSpawnRunner,
    waitForProcess: overrides.waitForProcess ?? waitForProcess,
    signalProcess: overrides.signalProcess ?? signalProcessTree,
    stopProcess: overrides.stopProcess ?? stopProcess,
    sleep: overrides.sleep ?? abortableDelay,
    pathExists: overrides.pathExists ?? pathExists,
    readTerminalStreamRevision: overrides.readTerminalStreamRevision
      ?? readTerminalStreamRevision,
    signalTarget: overrides.signalTarget ?? process,
    writeLifecycle: overrides.writeLifecycle ?? writeLifecycle,
    now: overrides.now ?? Date.now,
    frontendTimeoutMs: overrides.frontendTimeoutMs ?? DEFAULT_FRONTEND_TIMEOUT_MS,
    frontendUnknownTimeoutMs: overrides.frontendUnknownTimeoutMs
      ?? DEFAULT_FRONTEND_UNKNOWN_TIMEOUT_MS,
    deliveryTimeoutMs: overrides.deliveryTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS,
  };
}

async function ensureFrontend({
  appPort,
  appPortExplicit,
  signal,
  dependencies,
  lifecycle,
}) {
  let selectedPort = appPort;
  let initial = await dependencies.probeFrontend({
    port: selectedPort,
    signal,
    timeoutMs: FRONTEND_PROBE_TIMEOUT_MS,
  });
  if (initial.state === "unknown") {
    const deadline = dependencies.now() + dependencies.frontendUnknownTimeoutMs;
    lifecycle("storyline_frontend_probe_retrying", {
      host: LOOPBACK_HOST,
      port: appPort,
      timeoutMs: dependencies.frontendUnknownTimeoutMs,
      reason: initial.reason,
    });
    while (initial.state === "unknown" && dependencies.now() < deadline) {
      const remaining = Math.max(1, deadline - dependencies.now());
      await dependencies.sleep(
        Math.min(FRONTEND_PROBE_INTERVAL_MS, remaining),
        signal,
      );
      initial = await dependencies.probeFrontend({
        port: selectedPort,
        signal,
        timeoutMs: FRONTEND_PROBE_TIMEOUT_MS,
      });
    }
    if (initial.state === "unknown" && appPortExplicit) {
      throw new Error(
        `Port ${selectedPort} is reachable, but the Storyline renderer could not be confirmed within ${dependencies.frontendUnknownTimeoutMs}ms (${initial.reason ?? "unknown response"}).`,
      );
    }
  }

  const confirmedImplicitConflict = initial.state === "incompatible"
    || (initial.state === "unknown" && initial.reason === "http_404");
  if (!appPortExplicit && confirmedImplicitConflict) {
    const reason = initial.reason ?? initial.state;
    const fallbackPort = await dependencies.findAvailableAppPort();
    lifecycle("storyline_frontend_port_reselected", {
      defaultPort: appPort,
      selectedPort: fallbackPort,
      reason,
    });
    selectedPort = fallbackPort;
    initial = await dependencies.probeFrontend({
      port: selectedPort,
      signal,
      timeoutMs: FRONTEND_PROBE_TIMEOUT_MS,
    });
  }
  if (initial.state === "compatible") {
    lifecycle("storyline_frontend_reused", { host: LOOPBACK_HOST, port: selectedPort });
    return { child: undefined, owned: false, port: selectedPort };
  }
  if (initial.state === "incompatible") {
    throw new Error(
      `Port ${selectedPort} is occupied by a service without Storyline renderer marker version 3.`,
    );
  }
  if (initial.state === "unknown") {
    throw new Error(
      `Port ${selectedPort} is reachable, but the Storyline renderer could not be confirmed (${initial.reason ?? "unknown response"}).`,
    );
  }
  if (initial.state !== "vacant") {
    throw new Error(`Unexpected Storyline frontend probe state: ${String(initial.state)}.`);
  }

  const invocation = makeFrontendInvocation(selectedPort);
  const child = dependencies.spawnFrontend(invocation);
  lifecycle("storyline_frontend_started", {
    host: LOOPBACK_HOST,
    port: selectedPort,
    pid: child.pid,
  });
  const exit = dependencies.waitForProcess(child).then(
    (result) => ({ kind: "exit", result }),
    (error) => ({ kind: "error", error }),
  );
  const timeoutMs = dependencies.frontendTimeoutMs;
  const deadline = dependencies.now() + timeoutMs;

  try {
    while (dependencies.now() < deadline) {
      throwIfAborted(signal);
      const probe = await dependencies.probeFrontend({
        port: selectedPort,
        signal,
        timeoutMs: FRONTEND_PROBE_TIMEOUT_MS,
      });
      if (probe.state === "compatible") {
        lifecycle("storyline_frontend_ready", { host: LOOPBACK_HOST, port: selectedPort });
        return { child, owned: true, port: selectedPort };
      }
      const remaining = Math.max(1, deadline - dependencies.now());
      const next = await Promise.race([
        exit,
        dependencies.sleep(
          Math.min(FRONTEND_PROBE_INTERVAL_MS, remaining),
          signal,
        ).then(() => ({ kind: "poll" })),
      ]);
      if (next.kind === "error") throw next.error;
      if (next.kind === "exit") {
        throw new Error(
          `Storyline frontend exited before becoming ready (${formatExit(next.result)}).`,
        );
      }
    }
    throw new Error(`Timed out waiting ${timeoutMs}ms for the Storyline frontend marker.`);
  } catch (error) {
    await ignoreCleanupError(() => dependencies.stopProcess(child, {
      label: "frontend",
      signal: "SIGTERM",
    }), lifecycle, "frontend");
    throw error;
  }
}

export async function findAvailableAppPort() {
  const server = http.createServer();
  server.unref();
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
    server.listen({ host: LOOPBACK_HOST, port: 0, exclusive: true });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await closeServer(server);
    throw new Error("Could not allocate a loopback port for the Storyline renderer.");
  }
  const port = address.port;
  await closeServer(server);
  return port;
}

async function closeServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function makeFrontendInvocation(port) {
  return {
    command: npmExecutable(),
    args: [
      "run",
      "dev",
      "--",
      "--hostname",
      LOOPBACK_HOST,
      "--port",
      String(port),
    ],
    cwd: repoRoot,
    env: process.env,
  };
}

function makeRunnerInvocation(options) {
  return {
    command: process.execPath,
    args: [
      liveRunnerPath,
      "--run-dir",
      options.runDir,
      options.taskFile ? "--task-file" : "--task",
      options.taskFile ?? options.task,
      ...options.liveArgs,
    ],
    cwd: repoRoot,
    env: process.env,
  };
}

function defaultSpawnFrontend(invocation) {
  const child = spawn(invocation.command, invocation.args, {
    cwd: invocation.cwd,
    env: invocation.env,
    shell: false,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.storylineDetached = process.platform !== "win32";
  child.stdout?.pipe(process.stderr, { end: false });
  child.stderr?.pipe(process.stderr, { end: false });
  return child;
}

function defaultSpawnRunner(invocation) {
  const child = spawn(invocation.command, invocation.args, {
    cwd: invocation.cwd,
    env: invocation.env,
    shell: false,
    detached: process.platform !== "win32",
    stdio: "inherit",
  });
  child.storylineDetached = process.platform !== "win32";
  return child;
}

function waitForProcess(child) {
  if (child.exitCode !== null) {
    return Promise.resolve({ exitCode: child.exitCode, signal: child.signalCode ?? null });
  }
  if (child.signalCode !== null) {
    return Promise.resolve({ exitCode: null, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      child.off("exit", onExit);
      reject(error);
    };
    const onExit = (exitCode, signal) => {
      child.off("error", onError);
      resolve({ exitCode, signal });
    };
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

function signalProcessTree(child, signal) {
  if (!isRunning(child) || !child.pid) return;
  try {
    if (process.platform !== "win32" && child.storylineDetached) {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

async function stopProcess(child, { signal = "SIGTERM" } = {}) {
  if (!isRunning(child)) {
    return { exitCode: child.exitCode, signal: child.signalCode ?? null };
  }
  signalProcessTree(child, signal);
  const first = await Promise.race([
    waitForProcess(child),
    abortableDelay(5_000).then(() => undefined),
  ]);
  if (first) return first;
  signalProcessTree(child, "SIGKILL");
  return await Promise.race([
    waitForProcess(child),
    abortableDelay(1_000).then(() => ({ exitCode: null, signal: "SIGKILL" })),
  ]);
}

function isRunning(child) {
  return child.exitCode === null && child.signalCode === null;
}

async function pathExists(file) {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function storylineStreamPath(runDir) {
  return path.join(runDir, "run", "storyline-stream.jsonl");
}

function abortableDelay(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortReason(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function ignoreCleanupError(work, lifecycle, component) {
  try {
    await work();
  } catch (error) {
    lifecycle("storyline_workbench_cleanup_warning", {
      component,
      message: errorMessage(error),
    });
  }
}

function throwIfAborted(signal) {
  if (signal.aborted) throw abortReason(signal);
}

function abortReason(signal) {
  return signal?.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error("The workbench operation was aborted."), { name: "AbortError" });
}

function parsePort(value, fallback, label, allowZero) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${label} must be an integer port.`);
  const parsed = Number(value);
  const minimum = allowZero ? 0 : 1;
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > 65_535) {
    throw new Error(`${label} must be between ${minimum} and 65535.`);
  }
  return parsed;
}

function positiveInteger(value, fallback, label) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${label} must be a positive integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return parsed;
}

function safeRunId(value) {
  const runId = value.trim();
  if (!runId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) {
    throw new Error("run-id must contain only letters, digits, dot, underscore, or hyphen.");
  }
  return runId;
}

function assertUnique(values, argument) {
  if (values.has(argument)) throw new Error(`${argument} may be provided only once.`);
}

function signalExitCode(signal) {
  if (signal === "SIGINT") return 130;
  if (signal === "SIGTERM") return 143;
  return signal ? 1 : 0;
}

function runnerExitCode(result) {
  if (Number.isInteger(result?.exitCode)) return result.exitCode;
  return result?.signal ? signalExitCode(result.signal) : 1;
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function formatExit(result) {
  return result.signal ? `signal ${result.signal}` : `exit ${result.exitCode}`;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function writeLifecycle(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

export class StorylineTerminalTransportError extends Error {
  constructor(message, { cause } = {}) {
    super(`Terminal Storyline SSE transport failed: ${message}`);
    this.name = "StorylineTerminalTransportError";
    if (cause !== undefined) this.cause = cause;
  }
}

class WorkbenchInterruptedError extends Error {
  constructor(signal) {
    super(`Workbench interrupted by ${signal}.`);
    this.name = "WorkbenchInterruptedError";
    this.signal = signal;
  }
}

async function main() {
  const options = parseWorkbenchArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const result = await startStorylineWorkbench(options);
  process.exitCode = result.exitCode;
}

const invokedAsScript = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedAsScript) {
  main().catch((error) => {
    writeLifecycle({
      type: "storyline_workbench_cli_error",
      at: new Date().toISOString(),
      message: errorMessage(error),
    });
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
}

// Exported for focused orchestration tests without launching subprocesses.
export const workbenchInternals = {
  FRONTEND_MARKER,
  makeFrontendInvocation,
  makeRunnerInvocation,
};
