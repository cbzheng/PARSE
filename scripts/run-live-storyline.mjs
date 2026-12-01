#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const canonicalSkill = path.join(repoRoot, ".agents", "skills", "storyline-emitter");
const TERMINAL_STREAM_STATES = new Set(["completed", "degraded", "failed"]);
/** Default live pacing: one board period, one relation narrative, per 5 minutes. */
const DEFAULT_INTERVAL_SECONDS = 300;
/** Ceiling on a timed window so a burst cannot outgrow the summary budget. */
const DEFAULT_INTERVAL_MAX_EVENTS = 90;

function usage() {
  return `Run Codex and the PARSE pipeline concurrently.

Usage:
  node scripts/run-live-storyline.mjs --run-dir <directory> --task-file <TASK.md> [options]
  node scripts/run-live-storyline.mjs --run-dir <directory> --task <text> [options]

Main Codex:
  --run-id <id>                    stable run ID (default: directory name)
  --codex-command <path>           Codex-compatible executable (default: codex)
  --codex-model <model>            main-agent model (default: gpt-5.6-luna)
  --codex-reasoning-effort <v>     minimal|low|medium|high|xhigh|max (default: xhigh)
  --max-duration-ms <ms>           terminate main Codex after this duration (default: 3600000)

Progress view:
  --progress-mode <mode>            both|baseline|storyline (default: both)
                                    both: PARSE board and activity summaries
                                    baseline: activity summaries only
                                    storyline: extraction only, no time-window board
  --baseline-model <model>          summary child model (default: gpt-5.6-luna)
  --baseline-reasoning-effort <v>   summary child effort (default: low)
  --baseline-timeout-ms <ms>        per-summary timeout (default: 120000)

Interval windows (shared by the baseline summarizer and the semantic cycle):
  --interval-seconds <t>            seconds per window (default: 300)
  --interval-max-events <n>         ceiling on a timed window (default: 90)
  --interval-events <n>             count trace events per window instead
                                    (mutually exclusive with --interval-seconds)
  --baseline-window-events <n>      deprecated alias of --interval-events
                                    A window closes on the first observation at
                                    or past its span, never mid-silence, so both
                                    arms cut identical windows without talking.

Semantic workers (fire once per closed window, plus a finish drain; the
relation worker also narrates each window for the PARSE board):
  --semantic-mode <codex|degraded>  real children or explicit failure mode (default: codex)
  --semantic-command <path>         child Codex executable (default: codex)
  --outcome-model <model>           Outcome child model (default: gpt-5.6-luna)
  --outcome-reasoning-effort <v>    per-Outcome child effort (default: low)
  --outcome-timeout-ms <ms>         per-Outcome child timeout (default: 120000)
  --rationale-model <model>         Rationale child model (default: gpt-5.6-luna)
  --rationale-reasoning-effort <v>  per-Rationale child effort (default: low)
  --rationale-timeout-ms <ms>       per-Rationale child timeout (default: 120000)
  --relation-model <model>          provenance child model (default: gpt-5.6-luna)
  --relation-reasoning-effort <v>   per-reconciliation child effort (default: low)
  --relation-timeout-ms <ms>        per-reconciliation child timeout (default: 120000)
  --drain-timeout-ms <ms>           total post-Codex semantic drain (default: 600000)
  --semantic-auto-transport         retain Codex automatic transport selection

Capture:
  A vetted session-injected PostToolUse hook synchronously checkpoints workspace changes.
  --emitter-poll-ms <ms>            Skeleton operation tail interval (default: 100)
  --allow-no-emits                  do not fail an instrumentation acceptance check
  --no-stage-skill                  require an existing local skill instead of copying it
  --help                            show this message

The runner rejects existing output logs. Raw Codex stdout is committed before
normalization; semantic processing runs on an independent queue. Outputs live
under RUN_DIR/run/, including storyline-stream.jsonl and storyline-latest.json.`;
}

function parseArgs(argv) {
  const options = {};
  const booleans = new Set([
    "--help",
    "-h",
    "--allow-no-emits",
    "--no-stage-skill",
    "--semantic-auto-transport",
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (booleans.has(argument)) {
      options[argument.replace(/^-+/, "").replaceAll("-", "_")] = true;
      continue;
    }
    if (!argument.startsWith("--")) throw new Error(`Unexpected argument: ${argument}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${argument} requires a value.`);
    }
    options[argument.slice(2).replaceAll("-", "_")] = value;
    index += 1;
  }
  return options;
}

function positiveInteger(value, fallback, label) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${label} must be a positive integer.`);
  return parsed;
}

function reasoningEffort(value, fallback, label) {
  const selected = value ?? fallback;
  if (!selected) return undefined;
  if (!["minimal", "low", "medium", "high", "xhigh", "max"].includes(selected)) {
    throw new Error(`${label} is invalid: ${selected}`);
  }
  return selected;
}

function semanticOption(options, role, suffix, fallback) {
  return options[`${role}_${suffix}`]
    ?? options[`semantic_${suffix}`]
    ?? fallback;
}

function safeRunId(value) {
  const runId = value.trim();
  if (!runId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) {
    throw new Error("run-id must contain only letters, digits, dot, underscore, or hyphen.");
  }
  return runId;
}

function jsonObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return value;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function appendJsonl(file, value) {
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
}

function writeJson(file, value) {
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

function shellQuote(value) {
  if (process.platform === "win32") {
    return `"${value.replaceAll('"', '\\"')}"`;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function stageCaptureHook(skillDirectory, definitionPath) {
  const script = path.join(skillDirectory, "scripts", "storyline_capture_hook.py");
  if (!exists(script)) throw new Error(`Missing storyline capture hook client: ${script}`);
  const command = `python3 ${shellQuote(script)}`;
  const postToolUse = [{
    matcher: "^(Bash|apply_patch)$",
    hooks: [{
      type: "command",
      command,
      timeout: 30,
      statusMessage: "Capturing storyline evidence",
    }],
  }];
  const definition = {
    description: "Synchronous, local-only workspace evidence barrier for the live storyline sidecar.",
    outcome: "session_override",
    hooks: { PostToolUse: postToolUse },
  };
  await fsp.writeFile(definitionPath, `${JSON.stringify(definition, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  const configOverride = `hooks.PostToolUse=[{matcher=${JSON.stringify(postToolUse[0].matcher)},hooks=[{type="command",command=${JSON.stringify(command)},timeout=30,statusMessage="Capturing storyline evidence"}]}]`;
  return { definition: definitionPath, script, command, configOverride };
}

async function startCaptureMailbox({ token, runDir, directory, auditPath, onPostToolUse }) {
  const requestsDirectory = path.join(directory, "requests");
  const acknowledgementsDirectory = path.join(directory, "acks");
  await fsp.mkdir(requestsDirectory, { recursive: true });
  await fsp.mkdir(acknowledgementsDirectory, { recursive: true });
  const metrics = {
    requestCount: 0,
    successfulRequestCount: 0,
    failedRequestCount: 0,
    capturedPathCount: 0,
    lastFailure: undefined,
  };
  const seen = new Set();
  let auditSequence = 0;
  let closed = false;
  let scanTail = Promise.resolve();

  const acknowledge = (requestId, value) => {
    writeJson(path.join(acknowledgementsDirectory, `${requestId}.json`), {
      schema_version: 1,
      request_id: requestId,
      ...value,
    });
  };
  const scan = async () => {
    const candidates = [];
    for (const name of await fsp.readdir(requestsDirectory)) {
      if (!/^[-a-f0-9]{16,128}\.json$/.test(name) || seen.has(name)) continue;
      const file = path.join(requestsDirectory, name);
      const stat = await fsp.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128 * 1024) continue;
      candidates.push({ name, file, mtimeMs: stat.mtimeMs });
    }
    candidates.sort((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name));
    for (const candidate of candidates) {
      seen.add(candidate.name);
      const requestId = candidate.name.slice(0, -5);
      metrics.requestCount += 1;
      const receivedAt = new Date().toISOString();
      let hook;
      let capturedPathCount = 0;
      let status = "failed";
      try {
        const request = jsonObject(
          JSON.parse(await fsp.readFile(candidate.file, "utf8")),
          "Capture hook request",
        );
        if (
          request.schema_version !== 1
          || request.kind !== "post_tool_use"
          || request.request_id !== requestId
        ) {
          throw new Error("Capture hook request has an unsupported protocol version, kind, or ID.");
        }
        if (request.token !== token) throw new Error("Capture hook authentication failed.");
        if (
          !Number.isSafeInteger(request.hook_pid)
          || request.hook_pid < 1
          || !Number.isFinite(request.deadline_unix_ms)
        ) {
          throw new Error("Capture hook omitted its bounded barrier lifetime.");
        }
        hook = jsonObject(request.event, "Capture hook payload");
        if (hook.hook_event_name !== "PostToolUse") {
          throw new Error("Capture mailbox accepts only PostToolUse events.");
        }
        if (
          typeof hook.cwd !== "string"
          || fs.realpathSync(hook.cwd) !== fs.realpathSync(runDir)
        ) {
          throw new Error("Capture hook cwd is outside the isolated run directory.");
        }
        if (typeof hook.tool_name !== "string" || typeof hook.tool_use_id !== "string") {
          throw new Error("Capture hook omitted its tool identity.");
        }
        const barrierActive = () => (
          exists(candidate.file)
          && Date.now() < request.deadline_unix_ms
          && processIsAlive(request.hook_pid)
        );
        if (!barrierActive()) throw new Error("Capture hook barrier expired before capture began.");
        const outcome = await onPostToolUse(hook, barrierActive);
        capturedPathCount = outcome.capturedPathCount;
        if (!outcome.barrierCommitted) {
          throw new Error("Capture hook barrier expired during capture.");
        }
        metrics.successfulRequestCount += 1;
        metrics.capturedPathCount += capturedPathCount;
        status = "captured";
        acknowledge(requestId, { ok: true, captured_path_count: capturedPathCount });
      } catch (error) {
        metrics.failedRequestCount += 1;
        metrics.lastFailure = errorMessage(error);
        acknowledge(requestId, { ok: false, error: "capture_mailbox_failed" });
      } finally {
        auditSequence += 1;
        appendJsonl(auditPath, {
          schemaVersion: 1,
          sequence: auditSequence,
          requestId,
          receivedAt,
          completedAt: new Date().toISOString(),
          status,
          capturedPathCount,
          ...(typeof hook?.tool_name === "string" ? { toolName: hook.tool_name } : {}),
          ...(typeof hook?.tool_use_id === "string" ? { toolUseId: hook.tool_use_id } : {}),
        });
      }
    }
  };
  const kick = () => {
    if (closed) return;
    scanTail = scanTail.then(scan).catch((error) => {
      metrics.failedRequestCount += 1;
      metrics.lastFailure = errorMessage(error);
    });
  };
  const poll = setInterval(kick, 10);
  poll.unref();
  kick();
  return {
    directory,
    metrics,
    async close() {
      clearInterval(poll);
      await scanTail.then(scan);
      closed = true;
    },
  };
}

function exists(file) {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
}

class LineBuffer {
  #buffer = Buffer.alloc(0);

  push(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)]);
    const lines = [];
    let newline;
    while ((newline = this.#buffer.indexOf(0x0a)) >= 0) {
      const line = this.#buffer.subarray(0, newline);
      this.#buffer = this.#buffer.subarray(newline + 1);
      lines.push(stripCarriageReturn(line).toString("utf8"));
    }
    return lines;
  }

  flush() {
    if (this.#buffer.length === 0) return [];
    const line = stripCarriageReturn(this.#buffer).toString("utf8");
    this.#buffer = Buffer.alloc(0);
    return [line];
  }
}

function stripCarriageReturn(buffer) {
  return buffer.at(-1) === 0x0d ? buffer.subarray(0, -1) : buffer;
}

class EmitterTail {
  #path;
  #offset = 0;
  #buffer = new LineBuffer();

  constructor(file) {
    this.#path = file;
  }

  drain(onEvent) {
    let bytes;
    try {
      bytes = fs.readFileSync(this.#path);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    if (bytes.length < this.#offset) throw new Error(`Emitter log was truncated: ${this.#path}`);
    if (bytes.length === this.#offset) return;
    const chunk = bytes.subarray(this.#offset);
    this.#offset = bytes.length;
    for (const line of this.#buffer.push(chunk)) {
      if (!line) throw new Error(`Emitter log contains a blank committed line: ${this.#path}`);
      onEvent(jsonObject(JSON.parse(line), "Emitter event"));
    }
  }

  finish() {
    const remaining = this.#buffer.flush();
    if (remaining.some((line) => line.length > 0)) {
      throw new Error(`Emitter log ended with an uncommitted JSONL record: ${this.#path}`);
    }
  }
}

async function stageSkill(runDir, disabled) {
  const destination = path.join(runDir, ".agents", "skills", "storyline-emitter");
  if (exists(destination)) return { destination, copied: false };
  if (disabled) throw new Error(`Missing repo-scoped skill at ${destination}.`);
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  await fsp.cp(canonicalSkill, destination, { recursive: true, errorOnExist: true });
  return { destination, copied: true };
}

function makePaths(runDir) {
  const outputDir = path.join(runDir, "run");
  return {
    outputDir,
    rawTrace: path.join(outputDir, "codex-trace.jsonl"),
    timedTrace: path.join(outputDir, "codex-trace-timed.jsonl"),
    stderr: path.join(outputDir, "codex-stderr.log"),
    emits: path.join(outputDir, "storyline-emits.jsonl"),
    observations: path.join(outputDir, "storyline-observations.jsonl"),
    stream: path.join(outputDir, "storyline-stream.jsonl"),
    latest: path.join(outputDir, "storyline-latest.json"),
    baselineLatest: path.join(outputDir, "baseline-latest.json"),
    baselineState: path.join(outputDir, "baseline-state.jsonl"),
    baselineAudit: path.join(outputDir, "baseline-worker-audit.jsonl"),
    baselineCalls: path.join(outputDir, "semantic-calls", "baseline"),
    baselineWorkspace: path.join(outputDir, "semantic-workspaces", "baseline"),
    stateDirectory: path.join(outputDir, "curator-state"),
    adapterDiagnostics: path.join(outputDir, "adapter-diagnostics.jsonl"),
    workspaceEvidence: path.join(outputDir, "workspace-evidence.jsonl"),
    workspaceBaseline: path.join(outputDir, "workspace-baseline.json"),
    rendererResources: path.join(outputDir, "renderer-resources"),
    outcomeAudit: path.join(outputDir, "outcome-worker-audit.jsonl"),
    outcomeCalls: path.join(outputDir, "semantic-calls", "outcome"),
    outcomeWorkspace: path.join(outputDir, "semantic-workspaces", "outcome"),
    rationaleAudit: path.join(outputDir, "rationale-worker-audit.jsonl"),
    rationaleCalls: path.join(outputDir, "semantic-calls", "rationale"),
    rationaleWorkspace: path.join(outputDir, "semantic-workspaces", "rationale"),
    relationAudit: path.join(outputDir, "relation-worker-audit.jsonl"),
    relationCalls: path.join(outputDir, "semantic-calls", "relation"),
    relationWorkspace: path.join(outputDir, "semantic-workspaces", "relation"),
    lastMessage: path.join(outputDir, "codex-last-message.txt"),
    metadata: path.join(outputDir, "live-run-metadata.json"),
    readme: path.join(outputDir, "README.md"),
    taskSnapshot: path.join(outputDir, "task.md"),
    cacheDirectory: path.join(outputDir, "cache"),
    temporaryDirectory: path.join(outputDir, "tmp"),
    captureHookDefinition: path.join(outputDir, "capture-hook-definition.json"),
    captureMailbox: path.join(outputDir, "capture-mailbox"),
    hookBarrier: path.join(outputDir, "hook-barrier.jsonl"),
  };
}

function assertFresh(paths) {
  const outputs = [
    paths.rawTrace,
    paths.timedTrace,
    paths.stderr,
    paths.emits,
    paths.observations,
    paths.latest,
    paths.baselineLatest,
    paths.baselineState,
    paths.baselineAudit,
    paths.metadata,
    paths.adapterDiagnostics,
    paths.workspaceEvidence,
    paths.workspaceBaseline,
    paths.rendererResources,
    paths.outcomeAudit,
    paths.rationaleAudit,
    paths.relationAudit,
    paths.lastMessage,
    paths.readme,
    paths.taskSnapshot,
    paths.stateDirectory,
    paths.outcomeCalls,
    paths.outcomeWorkspace,
    paths.rationaleCalls,
    paths.rationaleWorkspace,
    paths.relationCalls,
    paths.relationWorkspace,
    paths.baselineCalls,
    paths.baselineWorkspace,
    paths.cacheDirectory,
    paths.temporaryDirectory,
    paths.captureHookDefinition,
    paths.captureMailbox,
    paths.hookBarrier,
  ];
  const present = outputs.filter(exists);
  if (present.length > 0) {
    throw new Error(`Run output already exists; choose a fresh run directory: ${present.join(", ")}`);
  }
}

function assertNoProjectCodexLayer(runDir) {
  const candidates = [
    path.join(runDir, ".codex", "hooks.json"),
    path.join(runDir, ".codex", "config.toml"),
  ];
  const present = candidates.filter(exists);
  if (present.length > 0) {
    throw new Error(
      `Refusing to bypass hook trust while project-local Codex configuration exists: ${present.join(", ")}`,
    );
  }
}

function mainCodexArgs(options, runDir, paths, captureHook) {
  const effort = reasoningEffort(options.codex_reasoning_effort, "xhigh", "codex-reasoning-effort");
  const model = options.codex_model ?? "gpt-5.6-luna";
  return [
    "exec",
    "--json",
    "--approve-for-me",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--color",
    "never",
    "--output-last-message",
    paths.lastMessage,
    "--disable",
    "multi_agent",
    "--enable",
    "hooks",
    "--dangerously-bypass-hook-trust",
    "-c",
    captureHook.configOverride,
    "-c",
    'project_root_markers=[".storyline-run-root"]',
    ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
    "--model",
    model,
    "-C",
    runDir,
    "-",
  ];
}

function verifyEmitter(skillDirectory, emitPath, allowNoEmits) {
  const cli = path.join(skillDirectory, "scripts", "storyline_emit.py");
  const checked = spawnSync("python3", [cli, "check", "--require-skeleton", "--require-terminal"], {
    cwd: path.dirname(path.dirname(path.dirname(skillDirectory))),
    env: { ...process.env, STORYLINE_EMIT_LOG: emitPath },
    encoding: "utf8",
  });
  if (checked.status !== 0) {
    throw new Error(`storyline-emitter check failed: ${(checked.stderr || checked.stdout).trim()}`);
  }
  const summary = jsonObject(JSON.parse(checked.stdout), "Emitter check output");
  if (!allowNoEmits && (Number(summary.skeleton_revision) < 1 || Number(summary.slot_count) < 3)) {
    throw new Error("The Codex run did not declare a valid delivery Skeleton.");
  }
  return summary;
}

function streamMetrics(paths, runId) {
  const stream = readJsonl(paths.stream);
  const timed = readJsonl(paths.timedTrace);
  const observations = readJsonl(paths.observations);
  const atoms = observations.flatMap((observation) => observation.evidenceAtoms ?? []);
  const snapshots = stream.filter((event) => event.type === "snapshot");
  const baselineSnapshots = stream.filter((event) => event.type === "baseline_snapshot");
  const firstOutcome = snapshots.find((event) =>
    (event.storyline?.rationales?.length ?? 0) > 0
      || (event.storyline?.outcomes?.length ?? 0) > 0
  );
  const skeletonUpdates = snapshots.filter((event) =>
    (event.storyline?.skeleton?.currentRevision ?? 0) > 0
  );
  const firstSkeletonUpdate = skeletonUpdates[0];
  const turnCompleted = timed.find((entry) => entry.event?.type === "turn.completed");
  const revisions = stream.map((event) => event.deliveryRevision);
  const revisionsStrictlyIncreasing = revisions.every(
    (value, index) => Number.isSafeInteger(value)
      && value > 0
      && (index === 0 || value > revisions[index - 1]),
  );
  const finalEvent = stream.at(-1);
  const finalTerminalStreamRevision = revisionsStrictlyIncreasing
    && finalEvent?.schemaVersion === 1
    && finalEvent?.runId === runId
    && finalEvent?.type === "status"
    && TERMINAL_STREAM_STATES.has(finalEvent?.state)
    && typeof finalEvent?.deliveredAt === "string"
    && finalEvent.deliveredAt
    ? finalEvent.deliveryRevision
    : undefined;
  return {
    streamEventCount: stream.length,
    finalStreamRevision: revisions.at(-1) ?? 0,
    finalTerminalStreamRevision,
    activityEventCount: stream.filter((event) => event.type === "activity").length,
    snapshotEventCount: snapshots.length,
    baselineSnapshotEventCount: baselineSnapshots.length,
    baselineSummaryCount: baselineSnapshots.at(-1)?.baseline?.summaries?.length ?? 0,
    skeletonSnapshotCount: skeletonUpdates.length,
    deliveryRevisionsStrictlyIncreasing: revisionsStrictlyIncreasing,
    firstOutcomeSnapshotDeliveredAt: firstOutcome?.deliveredAt,
    firstSkeletonDeliveredAt: firstSkeletonUpdate?.deliveredAt,
    codexTurnCompletedReceivedAt: turnCompleted?.captured_at,
    outcomeSnapshotBeforeCodexCompletion: Boolean(
      firstOutcome?.deliveredAt
      && turnCompleted?.captured_at
      && Date.parse(firstOutcome.deliveredAt) < Date.parse(turnCompleted.captured_at)
    ),
    skeletonBeforeCodexCompletion: Boolean(
      firstSkeletonUpdate?.deliveredAt
      && turnCompleted?.captured_at
      && Date.parse(firstSkeletonUpdate.deliveredAt) < Date.parse(turnCompleted.captured_at)
    ),
    postToolBarrierEvidenceAtomCount: atoms.filter(
      (atom) => atom.metadata?.captureBoundary === "post_tool_use"
        && atom.metadata?.exactEventVersion === true,
    ).length,
    observerReceiptEvidenceAtomCount: atoms.filter(
      (atom) => atom.metadata?.captureBoundary === "observer_receipt",
    ).length,
  };
}

function readJsonl(file) {
  if (!exists(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      throw new Error(`${file}:${index + 1} is invalid JSON: ${errorMessage(error)}`);
    }
  });
}

function writeRunReadme(runDir, paths, metadata) {
  const relative = (file) => path.relative(runDir, file) || ".";
  const promptArgument = `--prompt ${JSON.stringify(path.relative(repoRoot, paths.taskSnapshot))}`;
  const observationsArgument = `--observations ${JSON.stringify(path.relative(repoRoot, paths.observations))}`;
  const replayRunDir = path.relative(repoRoot, paths.outputDir);
  const progressMode = metadata.semanticWorkers.progressMode ?? "storyline";
  const semanticEnabled = progressMode !== "baseline";
  const baselineEnabled = progressMode !== "storyline";
  const modeDescription = progressMode === "storyline"
    ? "independent semantic workers produced the evolving Storyline"
    : progressMode === "baseline"
      ? "a stateless periodic summarizer produced immutable activity summaries; Storyline semantic workers were not constructed"
      : "independent Storyline workers and a stateless periodic summarizer consumed separate queues from the same capture";
  const content = `# Live progress run\n\nThis directory was produced by \`scripts/run-live-storyline.mjs\` in \`${progressMode}\` mode. Main Codex capture, Skeleton testimony, and trace observation ran once; ${modeDescription}.\n\n- Run ID: \`${metadata.runId}\`\n- Result: \`${metadata.result}\`\n- Progress mode: \`${progressMode}\`\n- Codex exit: \`${metadata.codex.exitCode}\`\n- Shared stream: \`${relative(paths.stream)}\`\n${semanticEnabled ? `- Latest Storyline snapshot: \`${relative(paths.latest)}\`\n` : ""}${baselineEnabled ? `- Latest baseline snapshot: \`${relative(paths.baselineLatest)}\`\n- Baseline state/audit/calls: \`${relative(paths.baselineState)}\`, \`${relative(paths.baselineAudit)}\`, \`${relative(paths.baselineCalls)}/\`\n` : ""}- Canonical observations: \`${relative(paths.observations)}\`\n- Raw/timed trace: \`${relative(paths.rawTrace)}\`, \`${relative(paths.timedTrace)}\`\n- Skeleton events: \`${relative(paths.emits)}\`\n- Workspace evidence: \`${relative(paths.workspaceEvidence)}\`\n- Hook definition/barrier audit: \`${relative(paths.captureHookDefinition)}\`, \`${relative(paths.hookBarrier)}\`\n${semanticEnabled ? `- Outcome audit/calls: \`${relative(paths.outcomeAudit)}\`, \`${relative(paths.outcomeCalls)}/\`\n- Rationale audit/calls: \`${relative(paths.rationaleAudit)}\`, \`${relative(paths.rationaleCalls)}/\`\n- Relation audit/calls: \`${relative(paths.relationAudit)}\`, \`${relative(paths.relationCalls)}/\`\n` : ""}\nThe renderer tails the shared stream. Every event has a strictly increasing \`deliveryRevision\`; \`snapshot\` events carry Storyline state and \`baseline_snapshot\` events carry current Todo plus immutable summaries.\n\nThe runner injects its vetted command hook as a session-level \`hooks.PostToolUse\` override. The emitter supplies Skeleton operations only; workspace capture supplies trace/file evidence. Baseline summaries cite exact evidence IDs and do not receive prior summaries or Storyline entities.\n\nScheduling is fixed-interval: one shared window slicer (see \`semanticWorkers.intervalPolicy\` in \`live-run-metadata.json\`) drives both the baseline summary windows and the semantic worker cycles, so their boundaries and ordinals align. At each closed window the Outcome/Rationale workers drain that window's facets (audit trigger \`interval_boundary\`) and the relation worker then narrates the window (\`wotStory\` on the matching baseline summary card) before deciding its relation candidates.\n${semanticEnabled ? `\nOffline Storyline replay (this re-runs semantic worker calls unless scripted adapters are supplied):\n\n\`\`\`bash\nnode scripts/replay-storyline-curator.mjs --run-dir ${JSON.stringify(replayRunDir)} ${observationsArgument} ${promptArgument} --codex-subagents\n\`\`\`\n` : ""}`;
  fs.writeFileSync(paths.readme, content, "utf8");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || options.h) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (!options.run_dir) throw new Error("--run-dir is required.\n\n" + usage());
  if (Boolean(options.task_file) === Boolean(options.task)) {
    throw new Error("Provide exactly one of --task-file or --task.");
  }
  const runDir = path.resolve(options.run_dir);
  const taskFile = options.task_file ? path.resolve(options.task_file) : undefined;
  const task = taskFile ? await fsp.readFile(taskFile, "utf8") : options.task;
  if (!task?.trim()) throw new Error("The task must not be empty.");
  const runId = safeRunId(options.run_id ?? path.basename(runDir));
  const pollMs = positiveInteger(options.emitter_poll_ms, 100, "emitter-poll-ms");
  const maxDurationMs = positiveInteger(options.max_duration_ms, 3_600_000, "max-duration-ms");
  const drainTimeoutMs = positiveInteger(options.drain_timeout_ms, 600_000, "drain-timeout-ms");
  const progressMode = options.progress_mode ?? "both";
  if (!["storyline", "baseline", "both"].includes(progressMode)) {
    throw new Error(`Invalid progress-mode: ${progressMode}`);
  }
  const storylineEnabled = progressMode !== "baseline";
  const baselineEnabled = progressMode !== "storyline";
  const baselineTimeoutMs = positiveInteger(options.baseline_timeout_ms, 120_000, "baseline-timeout-ms");
  if (options.interval_events !== undefined && options.interval_seconds !== undefined) {
    throw new Error("--interval-events and --interval-seconds are mutually exclusive.");
  }
  const intervalSeconds = options.interval_seconds === undefined
    ? undefined
    : Number(options.interval_seconds);
  if (intervalSeconds !== undefined && (!Number.isFinite(intervalSeconds) || intervalSeconds < 1)) {
    throw new Error("interval-seconds must be a positive number.");
  }
  const intervalEvents = positiveInteger(
    options.interval_events ?? options.baseline_window_events,
    30,
    "interval-events",
  );
  // Live runs are paced by wall clock: a period is "the last five minutes of
  // work", which is what a reader watching the board expects. Counting trace
  // events only happens when a run explicitly asks for it.
  const intervalEventsRequested = options.interval_events !== undefined
    || options.baseline_window_events !== undefined;
  const intervalMaxEvents = positiveInteger(
    options.interval_max_events,
    DEFAULT_INTERVAL_MAX_EVENTS,
    "interval-max-events",
  );
  const intervalPolicy = intervalSeconds !== undefined || !intervalEventsRequested
    ? { mode: "seconds", size: intervalSeconds ?? DEFAULT_INTERVAL_SECONDS, maxEvents: intervalMaxEvents }
    : { mode: "events", size: intervalEvents };
  const semanticMode = options.semantic_mode ?? "codex";
  if (!["codex", "degraded"].includes(semanticMode)) {
    throw new Error(`Invalid semantic-mode: ${semanticMode}`);
  }
  const semanticCommand = options.semantic_command ?? "codex";
  const outcomeTimeoutMs = positiveInteger(
    semanticOption(options, "outcome", "timeout_ms", 120_000),
    120_000,
    "outcome-timeout-ms",
  );
  const rationaleTimeoutMs = positiveInteger(
    semanticOption(options, "rationale", "timeout_ms", 120_000),
    120_000,
    "rationale-timeout-ms",
  );
  const relationTimeoutMs = positiveInteger(
    semanticOption(options, "relation", "timeout_ms", 120_000),
    120_000,
    "relation-timeout-ms",
  );
  const startedAt = new Date().toISOString();
  const monotonicStart = performance.now();

  await fsp.mkdir(runDir, { recursive: true });
  const rootMarker = path.join(runDir, ".storyline-run-root");
  if (!exists(rootMarker)) await fsp.writeFile(rootMarker, "isolated live storyline run\n", "utf8");
  const paths = makePaths(runDir);
  assertFresh(paths);
  assertNoProjectCodexLayer(runDir);
  await fsp.mkdir(paths.outputDir, { recursive: true });
  await fsp.mkdir(paths.cacheDirectory, { recursive: true });
  await fsp.mkdir(paths.temporaryDirectory, { recursive: true });
  await fsp.writeFile(paths.taskSnapshot, task.trimEnd() + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
  for (const file of [
    paths.rawTrace,
    paths.timedTrace,
    paths.stderr,
    paths.adapterDiagnostics,
    paths.hookBarrier,
  ]) {
    fs.writeFileSync(file, "", { encoding: "utf8", mode: 0o600, flag: "wx" });
  }
  const skill = await stageSkill(runDir, Boolean(options.no_stage_skill));
  const captureHook = await stageCaptureHook(
    skill.destination,
    paths.captureHookDefinition,
  );
  const captureToken = `${randomUUID()}${randomUUID()}`;
  const isolatedEnvironment = {
    ...process.env,
    STORYLINE_EMIT_LOG: paths.emits,
    STORYLINE_CAPTURE_TOKEN: captureToken,
    STORYLINE_CAPTURE_MAILBOX: paths.captureMailbox,
    XDG_CACHE_HOME: paths.cacheDirectory,
    PIP_CACHE_DIR: path.join(paths.cacheDirectory, "pip"),
    UV_CACHE_DIR: path.join(paths.cacheDirectory, "uv"),
    npm_config_cache: path.join(paths.cacheDirectory, "npm"),
    YARN_CACHE_FOLDER: path.join(paths.cacheDirectory, "yarn"),
    BUN_INSTALL_CACHE_DIR: path.join(paths.cacheDirectory, "bun"),
    CARGO_HOME: path.join(paths.cacheDirectory, "cargo"),
    GOCACHE: path.join(paths.cacheDirectory, "go-build"),
    GOMODCACHE: path.join(paths.cacheDirectory, "go-mod"),
    PYTHONPYCACHEPREFIX: path.join(paths.cacheDirectory, "python"),
    TMPDIR: paths.temporaryDirectory,
    TMP: paths.temporaryDirectory,
    TEMP: paths.temporaryDirectory,
  };

  writeJson(paths.metadata, {
    schemaVersion: 1,
    runId,
    result: "running",
    startedAt,
    task: { source: paths.taskSnapshot, originalSource: taskFile ?? "inline", sha256: sha256(task) },
  });
  let vite;
  let child;
  let captureBridge;
  let captureMetrics;
  let childTimedOut = false;
  let forceKill;
  let interruption;
  let pipelineError;
  const signalChildTree = (signal) => {
    if (!child?.pid || child.exitCode !== null) return;
    try {
      if (process.platform !== "win32") process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
  };
  const terminateChild = () => {
    try {
      signalChildTree("SIGTERM");
    } catch (error) {
      pipelineError ??= error;
    }
    if (!forceKill) {
      forceKill = setTimeout(() => {
        try {
          signalChildTree("SIGKILL");
        } catch {
          // The final metadata records the earlier termination reason.
        }
      }, 5_000);
      forceKill.unref();
    }
  };
  const interrupt = (signal) => {
    interruption ??= signal;
    terminateChild();
  };
  const onSigint = () => interrupt("SIGINT");
  const onSigterm = () => interrupt("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  try {
    vite = await createServer({
      root: repoRoot,
      configFile: false,
      cacheDir: "node_modules/.vite-scripts",
      appType: "custom",
      logLevel: "silent",
      server: { middlewareMode: true, hmr: false },
    });
    const core = await vite.ssrLoadModule("/src/storyline-curator/index.ts");
    const baselineCore = await vite.ssrLoadModule("/src/storyline-baseline/index.ts");
    const live = await vite.ssrLoadModule("/src/storyline-live/index.ts");
    const adapter = new live.IncrementalObservationAdapter({ runId });
    const source = new live.PushObservationSource();
    const recorder = new live.CausalWorkspaceRecorder({
      root: runDir,
      auditPath: paths.workspaceEvidence,
      baselinePath: paths.workspaceBaseline,
      resourceDirectory: paths.rendererResources,
    });
    await recorder.initializeBaseline(startedAt);

    const httpOnly = !options.semantic_auto_transport;
    const disabledWorker = (role) => ({
      name: `explicit-degraded-${role}-worker`,
      version: "1",
      async propose(request) {
        if (role === "Outcome") {
          return {
            protocol: "storyline-outcome-delta/v2",
            summary: "Outcome curation is disabled for this degraded run.",
            outcomes: [],
            identityDecisions: [],
            dispositions: request.facets.map((facet) => ({
              facetId: facet.id,
              class: facet.class === "context" || facet.class === "routine"
                ? facet.class
                : "unresolved",
              outcomeRef: "",
              reason: "Outcome curation is disabled by --semantic-mode degraded.",
            })),
            relations: [],
          };
        }
        if (role === "Rationale") {
          return {
            protocol: "storyline-rationale-delta/v2",
            summary: "Rationale curation is disabled for this degraded run.",
            rationales: [],
            identityDecisions: [],
            dispositions: request.signals.map((signal) => ({
              signalId: signal.id,
              disposition: "unresolved",
              rationaleRef: "",
              note: "Rationale curation is disabled by --semantic-mode degraded.",
            })),
            relations: [],
          };
        }
        throw new Error(`${role} Worker is disabled by --semantic-mode degraded.`);
      },
    });
    const outcomeWorker = !storylineEnabled ? undefined : semanticMode === "codex"
      ? core.createCodexExecOutcomeWorker({
          workingDirectory: paths.outcomeWorkspace,
          auditPath: paths.outcomeAudit,
          callsDirectory: paths.outcomeCalls,
          command: semanticOption(options, "outcome", "command", semanticCommand),
          model: semanticOption(options, "outcome", "model", "gpt-5.6-luna"),
          reasoningEffort: reasoningEffort(
            semanticOption(options, "outcome", "reasoning_effort", "low"),
            "low",
            "outcome-reasoning-effort",
          ),
          timeoutMs: outcomeTimeoutMs,
          httpOnly,
          environment: isolatedEnvironment,
        })
      : disabledWorker("Outcome");
    const rationaleWorker = !storylineEnabled ? undefined : semanticMode === "codex"
      ? core.createCodexExecRationaleWorker({
          workingDirectory: paths.rationaleWorkspace,
          auditPath: paths.rationaleAudit,
          callsDirectory: paths.rationaleCalls,
          command: semanticOption(options, "rationale", "command", semanticCommand),
          model: semanticOption(options, "rationale", "model", "gpt-5.6-luna"),
          reasoningEffort: reasoningEffort(
            semanticOption(options, "rationale", "reasoning_effort", "low"),
            "low",
            "rationale-reasoning-effort",
          ),
          timeoutMs: rationaleTimeoutMs,
          httpOnly,
          environment: isolatedEnvironment,
        })
      : disabledWorker("Rationale");
    const provenanceReconciler = storylineEnabled && semanticMode === "codex"
      ? core.createCodexExecProvenanceReconciler({
          workingDirectory: paths.relationWorkspace,
          auditPath: paths.relationAudit,
          callsDirectory: paths.relationCalls,
          command: semanticOption(options, "relation", "command", semanticCommand),
          model: semanticOption(options, "relation", "model", "gpt-5.6-luna"),
          reasoningEffort: reasoningEffort(
            semanticOption(options, "relation", "reasoning_effort", "low"),
            "low",
            "relation-reasoning-effort",
          ),
          timeoutMs: relationTimeoutMs,
          httpOnly,
          environment: isolatedEnvironment,
        })
      : undefined;
    const curator = storylineEnabled
      ? core.createStorylineCurator({
          store: new core.AppendOnlyFileCuratorStore(paths.stateDirectory),
          outcomeWorker,
          rationaleWorker,
          provenanceReconciler,
          intervalPolicy,
        })
      : undefined;
    const baselineProgress = baselineEnabled
      ? baselineCore.createBaselineProgressSummarizer({
          author: baselineCore.createCodexExecBaselineAuthor({
            workingDirectory: paths.baselineWorkspace,
            callsDirectory: paths.baselineCalls,
            command: options.baseline_command ?? semanticCommand,
            model: options.baseline_model ?? "gpt-5.6-luna",
            reasoningEffort: reasoningEffort(
              options.baseline_reasoning_effort,
              "low",
              "baseline-reasoning-effort",
            ),
            timeoutMs: baselineTimeoutMs,
            httpOnly,
            environment: isolatedEnvironment,
          }),
          store: new baselineCore.JsonlBaselineStore(paths.baselineState),
          auditSink: new baselineCore.JsonlBaselineAuditSink(paths.baselineAudit),
          windowEventCount: intervalEvents,
          windowPolicy: intervalPolicy,
        })
      : undefined;
    const sink = new live.JsonlStorylineDeliverySink({
      streamPath: paths.stream,
      latestSnapshotPath: paths.latest,
      baselineLatestSnapshotPath: paths.baselineLatest,
      existing: "reject",
      runId,
    });
    const journal = new live.JsonlObservationJournal({
      path: paths.observations,
      existing: "reject",
    });
    const terminal = deferred();
    const session = progressMode === "baseline"
      ? new live.LiveBaselineSession({
          baseline: baselineProgress,
          sink,
          journal,
          drainTimeoutMs,
        })
      : new live.LiveStorylineSession({
          curator,
          ...(baselineProgress ? { baseline: baselineProgress } : {}),
          sink,
          journal,
          curationMode: semanticMode === "degraded" ? "degraded" : "full",
          drainTimeoutMs,
        });
    const sessionOutcome = session.run({
      runId,
      userPrompt: task,
      source,
      startedAt,
      completion: terminal.promise,
    }).then(
      (value) => ({ value }),
      (error) => {
        terminateChild("semantic session failure");
        return { error };
      },
    );

    const emitterTail = new EmitterTail(paths.emits);
    let stdoutSequence = 0;
    let stderrSequence = 0;
    let diagnosticSequence = 0;
    let pipeline = Promise.resolve();
    const barrierCoveredPaths = new Set();
    const enqueue = (operation) => {
      pipeline = pipeline.then(async () => {
        if (pipelineError) return;
        try {
          await operation();
        } catch (error) {
          pipelineError = error;
          terminateChild();
        }
      });
      return pipeline;
    };
    const recordDiagnostics = (diagnostics) => {
      for (const diagnostic of diagnostics) {
        diagnosticSequence += 1;
        appendJsonl(paths.adapterDiagnostics, {
          schemaVersion: 1,
          sequence: diagnosticSequence,
          recordedAt: new Date().toISOString(),
          ...diagnostic,
        });
      }
    };
    const acceptEmitter = (event) => {
      const result = adapter.acceptEmitter({ event, receivedAt: new Date().toISOString() });
      recordDiagnostics(result.diagnostics);
      for (const observation of result.observations) {
        enqueue(() => source.push(observation));
      }
    };
    const drainEmitter = () => emitterTail.drain(acceptEmitter);
    const acceptCodex = (event, timing, captureAllowed = true) => {
      const result = adapter.acceptCodex({
        event,
        receivedAt: timing.capturedAt,
        elapsedMs: timing.elapsedMs,
      });
      recordDiagnostics(result.diagnostics);
      const captures = [];
      for (const supplied of result.observations) {
        if (!captureAllowed) {
          enqueue(() => source.push(supplied));
          continue;
        }
        // Start the causal read at receipt, before another queued adapter or
        // semantic operation can observe a later workspace version.
        const capturePromise = recorder.recordCodexEvent(event, {
          observationId: supplied.id,
          cursor: supplied.cursor,
          receivedAt: supplied.receivedAt,
          sourceEventSequence: timing.sequence,
          elapsedMs: timing.elapsedMs,
        });
        captures.push(capturePromise);
        enqueue(async () => {
          const capture = await capturePromise;
          const observation = capture.evidenceAtoms.length > 0
            ? { ...structuredClone(supplied), evidenceAtoms: structuredClone(capture.evidenceAtoms) }
            : supplied;
          source.push(observation);
        });
      }
      return captures;
    };
    const acceptPostToolUse = async (hook, barrierActive) => {
      const receivedAt = new Date().toISOString();
      const accepted = adapter.acceptRunner({
        receivedAt,
        kind: "file_change",
        status: "completed",
        summary: `Captured the workspace after ${hook.tool_name}.`,
        agentId: "main",
        routine: false,
        payload: {
          hookEventName: "PostToolUse",
          toolName: hook.tool_name,
          toolUseId: hook.tool_use_id,
          ...(typeof hook.turn_id === "string" ? { turnId: hook.turn_id } : {}),
          receiptTimingAvailable: true,
          agentLoopBarrier: true,
        },
      });
      recordDiagnostics(accepted.diagnostics);
      const supplied = accepted.observations[0];
      if (!supplied) throw new Error("PostToolUse adapter did not produce an observation.");
      const capturePromise = recorder.recordPostToolUse({
        observationId: supplied.id,
        cursor: supplied.cursor,
        receivedAt,
        elapsedMs: Number((performance.now() - monotonicStart).toFixed(3)),
      }, {
        toolName: hook.tool_name,
        toolUseId: hook.tool_use_id,
        ...(typeof hook.turn_id === "string" ? { turnId: hook.turn_id } : {}),
      }, barrierActive);
      let capture;
      let barrierCommitted = false;
      await enqueue(async () => {
        capture = await capturePromise;
        barrierCommitted = barrierActive() || capture.evidenceAtoms.length > 0;
        for (const record of capture.records) {
          if (record.captureStatus === "captured") barrierCoveredPaths.add(record.path);
        }
        source.push({
          ...structuredClone(supplied),
          routine: capture.evidenceAtoms.length === 0,
          evidenceAtoms: structuredClone(capture.evidenceAtoms),
          summary: capture.evidenceAtoms.length > 0
            ? `Captured ${capture.evidenceAtoms.length} workspace change(s) after ${hook.tool_name}.`
            : supplied.summary,
        });
      });
      if (pipelineError) throw pipelineError;
      return {
        capturedPathCount: capture?.evidenceAtoms.length ?? 0,
        barrierCommitted,
      };
    };
    const acceptStderr = (line, capturedAt) => {
      const result = adapter.acceptStderr({ line, receivedAt: capturedAt });
      recordDiagnostics(result.diagnostics);
      for (const observation of result.observations) {
        enqueue(() => source.push(observation));
      }
    };

    captureBridge = await startCaptureMailbox({
      token: captureToken,
      runDir,
      directory: paths.captureMailbox,
      auditPath: paths.hookBarrier,
      onPostToolUse: acceptPostToolUse,
    });
    captureMetrics = captureBridge.metrics;

    const stdoutBuffer = new LineBuffer();
    const stderrBuffer = new LineBuffer();
    const command = options.codex_command ?? "codex";
    const args = mainCodexArgs(options, runDir, paths, captureHook);
    const workerPrompt = core.buildWorkingAgentPrompt(task);
    child = spawn(command, args, {
      cwd: runDir,
      stdio: ["pipe", "pipe", "pipe"],
      env: isolatedEnvironment,
      detached: process.platform !== "win32",
    });
    process.stdout.write(`${JSON.stringify({ type: "live_run_started", runId, pid: child.pid, runDir })}\n`);

    let capturePauseDepth = 0;
    const pauseForCapture = () => {
      if (process.platform === "win32" || !child?.pid || child.exitCode !== null) {
        return () => undefined;
      }
      try {
        if (capturePauseDepth === 0) signalChildTree("SIGSTOP");
        capturePauseDepth += 1;
      } catch {
        return () => undefined;
      }
      return () => {
        capturePauseDepth = Math.max(0, capturePauseDepth - 1);
        if (capturePauseDepth === 0) {
          try {
            signalChildTree("SIGCONT");
          } catch {
            // The child may already have terminated.
          }
        }
      };
    };

    child.stdout.on("data", (chunk) => {
      try {
        fs.appendFileSync(paths.rawTrace, chunk);
        // This synchronous tail read fixes the merge point: emits visible at
        // this receipt callback are assigned before these native records;
        // emits written later cannot jump ahead while a queue is blocked.
        drainEmitter();
        const received = stdoutBuffer.push(chunk).filter(Boolean).map((line) => {
          const capturedAt = new Date().toISOString();
          const timing = {
            sequence: ++stdoutSequence,
            capturedAt,
            elapsedMs: Number((performance.now() - monotonicStart).toFixed(3)),
          };
          const event = jsonObject(JSON.parse(line), "Codex JSONL event");
          appendJsonl(paths.timedTrace, {
            sequence: timing.sequence,
            captured_at: timing.capturedAt,
            elapsed_ms: timing.elapsedMs,
            event,
          });
          return { event, timing };
        });
        const laterChangedPaths = new Set();
        const captureAllowed = new Array(received.length).fill(true);
        for (let index = received.length - 1; index >= 0; index -= 1) {
          const changedPaths = completedFileChangePaths(received[index].event);
          if (changedPaths.some((file) => laterChangedPaths.has(file))) {
            captureAllowed[index] = false;
            recordDiagnostics([{
              source: "runner",
              code: "causal_capture_ambiguous",
              message: "A later completed change for the same path was already present in this receipt chunk; the earlier event remains path-only.",
            }]);
          }
          for (const file of changedPaths) laterChangedPaths.add(file);
        }
        for (const [index, receivedEvent] of received.entries()) {
          const changedPaths = completedFileChangePaths(receivedEvent.event);
          if (
            changedPaths.length > 0
            && changedPaths.every((file) => barrierCoveredPaths.has(file))
          ) {
            captureAllowed[index] = false;
            for (const file of changedPaths) barrierCoveredPaths.delete(file);
          }
        }
        for (const [index, receivedEvent] of received.entries()) {
          const release = isCompletedFileChange(receivedEvent.event) && captureAllowed[index]
            ? pauseForCapture()
            : () => undefined;
          const captures = acceptCodex(
            receivedEvent.event,
            receivedEvent.timing,
            captureAllowed[index],
          );
          Promise.allSettled(captures).finally(release);
        }
      } catch (error) {
        pipelineError ??= error;
        terminateChild();
      }
    });
    child.stderr.on("data", (chunk) => {
      try {
        fs.appendFileSync(paths.stderr, chunk);
        for (const line of stderrBuffer.push(chunk)) {
          if (!line) continue;
          const capturedAt = new Date().toISOString();
          stderrSequence += 1;
          acceptStderr(line, capturedAt);
        }
      } catch (error) {
        pipelineError ??= error;
        terminateChild();
      }
    });
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") {
        pipelineError ??= error;
        terminateChild();
      }
    });
    child.stdin.end(workerPrompt);

    const emitterPoll = setInterval(() => {
      try {
        drainEmitter();
      } catch (error) {
        pipelineError ??= error;
        terminateChild();
      }
    }, pollMs);
    emitterPoll.unref();
    const deadline = setTimeout(() => {
      childTimedOut = true;
      terminateChild();
    }, maxDurationMs);
    deadline.unref();

    const childResult = await new Promise((resolvePromise, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolvePromise({ exitCode: code ?? -1, signal }));
    }).catch((error) => ({ exitCode: -1, signal: undefined, spawnError: errorMessage(error) }));
    clearInterval(emitterPoll);
    clearTimeout(deadline);
    if (forceKill) {
      clearTimeout(forceKill);
      forceKill = undefined;
    }

    for (const line of stdoutBuffer.flush()) {
      if (!line) continue;
      const capturedAt = new Date().toISOString();
      const timing = {
        sequence: ++stdoutSequence,
        capturedAt,
        elapsedMs: Number((performance.now() - monotonicStart).toFixed(3)),
      };
      try {
        const event = jsonObject(JSON.parse(line), "Codex final JSONL event");
        appendJsonl(paths.timedTrace, {
          sequence: timing.sequence,
          captured_at: timing.capturedAt,
          elapsed_ms: timing.elapsedMs,
          event,
        });
        const changedPaths = completedFileChangePaths(event);
        const coveredByBarrier = changedPaths.length > 0
          && changedPaths.every((file) => barrierCoveredPaths.has(file));
        if (coveredByBarrier) {
          for (const file of changedPaths) barrierCoveredPaths.delete(file);
        }
        const release = isCompletedFileChange(event) && !coveredByBarrier
          ? pauseForCapture()
          : () => undefined;
        const captures = acceptCodex(event, timing, !coveredByBarrier);
        Promise.allSettled(captures).finally(release);
      } catch (error) {
        pipelineError ??= error;
      }
    }
    for (const line of stderrBuffer.flush()) {
      if (!line) continue;
      const capturedAt = new Date().toISOString();
      stderrSequence += 1;
      acceptStderr(line, capturedAt);
    }
    try {
      drainEmitter();
    } catch (error) {
      pipelineError ??= error;
    }
    await pipeline;
    try {
      await captureBridge?.close();
      captureBridge = undefined;
    } catch (error) {
      pipelineError ??= error;
    }
    try {
      emitterTail.finish();
    } catch (error) {
      pipelineError ??= error;
    }
    let emitCheck;
    let emitError;
    try {
      emitCheck = verifyEmitter(skill.destination, paths.emits, Boolean(options.allow_no_emits));
    } catch (error) {
      emitError = errorMessage(error);
    }
    const terminalFailures = [
      childResult.exitCode !== 0 ? `Codex exited ${childResult.exitCode}` : undefined,
      childTimedOut ? "Codex exceeded max-duration-ms" : undefined,
      interruption ? `Runner received ${interruption}` : undefined,
      emitError,
    ].filter(Boolean);
    terminal.resolve({
      state: terminalFailures.length > 0 ? "failed" : "completed",
      summary: terminalFailures.length > 0 ? terminalFailures.join("; ") : undefined,
    });
    if (pipelineError) source.fail(pipelineError);
    else source.close();

    const semantic = await sessionOutcome;
    const completedAt = new Date().toISOString();
    let metrics;
    let metricsError;
    try {
      metrics = streamMetrics(paths, runId);
    } catch (error) {
      metricsError = errorMessage(error);
    }
    const result = semantic.error || pipelineError
      ? "failed"
      : semantic.value.state;
    const metadata = {
      schemaVersion: 1,
      runId,
      result,
      startedAt,
      completedAt,
      durationMs: Math.round(performance.now() - monotonicStart),
      task: { source: paths.taskSnapshot, originalSource: taskFile ?? "inline", sha256: sha256(task) },
      skill: { path: skill.destination, copied: skill.copied },
      captureHook: {
        config: captureHook.definition,
        definition: captureHook.definition,
        outcome: "session_override",
        script: captureHook.script,
        trustBypass: "runner-vetted session hook definition",
        ...(captureMetrics ?? {}),
      },
      codex: {
        command,
        args,
        exitCode: childResult.exitCode,
        signal: childResult.signal,
        timedOut: childTimedOut,
        interruptedBy: interruption,
        spawnError: childResult.spawnError,
        stdoutEventCount: stdoutSequence,
        stderrLineCount: stderrSequence,
      },
      semanticWorkers: {
        progressMode,
        mode: storylineEnabled ? semanticMode : "disabled",
        intervalPolicy,
        ...(storylineEnabled ? { outcome: {
          model: semanticOption(options, "outcome", "model", "gpt-5.6-luna"),
          reasoningEffort: semanticOption(options, "outcome", "reasoning_effort", "low"),
          timeoutMs: outcomeTimeoutMs,
        }, rationale: {
          model: semanticOption(options, "rationale", "model", "gpt-5.6-luna"),
          reasoningEffort: semanticOption(options, "rationale", "reasoning_effort", "low"),
          timeoutMs: rationaleTimeoutMs,
        }, relation: {
          model: semanticOption(options, "relation", "model", "gpt-5.6-luna"),
          reasoningEffort: semanticOption(options, "relation", "reasoning_effort", "low"),
          timeoutMs: relationTimeoutMs,
        } } : {}),
        baseline: baselineEnabled ? {
          model: options.baseline_model ?? "gpt-5.6-luna",
          reasoningEffort: options.baseline_reasoning_effort ?? "low",
          timeoutMs: baselineTimeoutMs,
          windowEventCount: intervalEvents,
          windowPolicy: intervalPolicy,
        } : undefined,
      },
      semantic: semantic.value?.finalSnapshot
        ? {
            state: semantic.value.state,
            observationCount: semantic.value.observationCount,
            streamEventCount: semantic.value.streamEventCount,
            intentCount: semantic.value.finalSnapshot.intents.length,
            rationaleCount: semantic.value.finalSnapshot.rationales.length,
            outcomeCount: semantic.value.finalSnapshot.outcomes.length,
            causalRelationCount: semantic.value.finalSnapshot.causalRelations.length,
            skeletonRevisionCount: semantic.value.finalSnapshot.skeletonRevisions.length,
            skeletonSlotCount: semantic.value.finalSnapshot.skeletonRevisions.at(-1)?.slots.length ?? 0,
            unresolvedEvidenceCount: semantic.value.finalSnapshot.unresolvedEvidence.length,
          }
        : storylineEnabled
          ? { error: errorMessage(semantic.error) }
          : { state: "disabled" },
      baseline: semantic.value?.finalBaselineSnapshot
        ? {
            state: semantic.value.state,
            summaryCount: semantic.value.finalBaselineSnapshot.summaries.length,
            todoCount: semantic.value.finalBaselineSnapshot.todos.length,
            diagnosticCount: semantic.value.finalBaselineSnapshot.diagnostics.length,
            windowEventCount: semantic.value.finalBaselineSnapshot.windowEventCount,
          }
        : baselineEnabled
          ? { error: errorMessage(semantic.error) }
          : { state: "disabled" },
      emitter: emitCheck ?? { error: emitError },
      adapterDiagnosticCount: diagnosticSequence,
      pipelineError: pipelineError ? errorMessage(pipelineError) : undefined,
      metrics: metrics ?? { error: metricsError },
      paths: Object.fromEntries(
        Object.entries(paths).map(([key, file]) => [key, path.relative(runDir, file)]),
      ),
    };
    writeJson(paths.metadata, metadata);
    writeRunReadme(runDir, paths, metadata);
    process.stdout.write(`${JSON.stringify({ type: "live_run_completed", ...metadata })}\n`);

    const failures = [
      ...terminalFailures,
      pipelineError ? `capture pipeline failed: ${errorMessage(pipelineError)}` : undefined,
      semantic.error ? `live semantic session failed: ${errorMessage(semantic.error)}` : undefined,
    ].filter(Boolean);
    if (failures.length > 0) throw new Error(failures.join("; "));
  } catch (error) {
    let prior;
    try {
      prior = JSON.parse(fs.readFileSync(paths.metadata, "utf8"));
    } catch {
      prior = undefined;
    }
    if (!prior || prior.result === "running") {
      writeJson(paths.metadata, {
        ...(prior ?? { schemaVersion: 1, runId, startedAt }),
        result: "failed",
        completedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - monotonicStart),
        setupOrUnhandledError: errorMessage(error),
      });
    }
    throw error;
  } finally {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    terminateChild();
    if (forceKill) clearTimeout(forceKill);
    await captureBridge?.close().catch(() => undefined);
    await vite?.close();
  }
}

function sha256(value) {
  return `sha256-${createHash("sha256").update(value).digest("hex")}`;
}

function deferred() {
  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

function isCompletedFileChange(event) {
  return event?.type === "item.completed" && event.item?.type === "file_change";
}

function completedFileChangePaths(event) {
  if (!isCompletedFileChange(event)) return [];
  if (Array.isArray(event.item.changes)) {
    return event.item.changes
      .map((change) => change?.path)
      .filter((value) => typeof value === "string");
  }
  return typeof event.item.path === "string" ? [event.item.path] : [];
}

main().catch((error) => {
  process.stderr.write(`live-storyline: ${errorMessage(error)}\n`);
  process.exitCode = 1;
});
