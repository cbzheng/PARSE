import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  StatelessOutcomeWorker,
  type FrozenOutcomeChildRequest,
  type OutcomeChildResult,
  type OutcomeJsonValue,
  type OutcomeWorker,
  type RunOutcomeChild,
} from "./outcome-worker";
import {
  StatelessRationaleWorker,
  type FrozenRationaleChildRequest,
  type RationaleChildResult,
  type RationaleJsonValue,
  type RationaleWorker,
  type RunRationaleChild,
} from "./rationale-worker";
import {
  StatelessProvenanceReconciler,
  type FrozenProvenanceChildRequest,
  type ProvenanceChildResult,
  type ProvenanceReconciler,
  type RunProvenanceChild,
} from "./provenance-reconciler";
import {
  SemanticWorkerInvocationError,
  type SemanticWorkerFailureScope,
  type SemanticWorkerContext,
  type SemanticWorkerInvocationMetadata,
} from "./semantic-worker-coordinator";

type CodexExecSemanticWorkerRole = "outcome" | "rationale" | "relation";

export interface SemanticWorkerProcessRequest {
  command: string;
  args: string[];
  cwd: string;
  stdin: string;
  stdoutPath?: string;
  stderrPath?: string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Internal transport grace before an aborted child is force-killed. */
  terminationGraceMs?: number;
}

export interface SemanticWorkerProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  aborted?: boolean;
  outputLimitExceeded?: boolean;
  persistedOutput?: boolean;
}

export type RunSemanticWorkerProcess = (
  request: SemanticWorkerProcessRequest,
) => Promise<SemanticWorkerProcessResult>;

export interface CodexExecSemanticWorkerOptions {
  /** Empty, isolated directory exposed to exactly one worker role. */
  workingDirectory: string;
  /** Append-only, role-specific invocation audit. */
  auditPath: string;
  /** Role-specific per-call request, schema, trace, stderr, and metadata. */
  callsDirectory: string;
  command?: string;
  model?: string;
  reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh";
  /** Prefer the Responses HTTPS transport and skip WebSocket fallback. */
  httpOnly?: boolean;
  name?: string;
  version?: string;
  runProcess?: RunSemanticWorkerProcess;
  now?: () => string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  environment?: NodeJS.ProcessEnv;
}

/**
 * A fresh, tool-free Codex process for each Outcome request. No Rationale
 * schema or request can cross this adapter seam.
 */
export function createCodexExecOutcomeWorker(
  options: CodexExecSemanticWorkerOptions,
): OutcomeWorker {
  return new StatelessOutcomeWorker(createCodexExecOutcomeRunChild(options), {
    name: options.name ?? "codex-exec-outcome-worker",
    version: options.version,
  });
}

/**
 * A fresh, tool-free Codex process for each Rationale request. No Outcome
 * schema or request can cross this adapter seam.
 */
export function createCodexExecRationaleWorker(
  options: CodexExecSemanticWorkerOptions,
): RationaleWorker {
  return new StatelessRationaleWorker({
    runChild: createCodexExecRationaleRunChild(options),
    name: options.name ?? "codex-exec-rationale-worker",
    version: options.version,
  });
}

/** A bounded third pass that sees canonical revision digests, never raw workspace files. */
export function createCodexExecProvenanceReconciler(
  options: CodexExecSemanticWorkerOptions,
): ProvenanceReconciler {
  return new StatelessProvenanceReconciler(createCodexExecProvenanceRunChild(options), {
    name: options.name ?? "codex-exec-provenance-reconciler",
    version: options.version,
  });
}

export function createCodexExecOutcomeRunChild(
  options: CodexExecSemanticWorkerOptions,
): RunOutcomeChild {
  const run = createRoleRunChild<
    FrozenOutcomeChildRequest,
    OutcomeChildResult,
    OutcomeJsonValue
  >("outcome", options);
  return (request, context) => run(request, context);
}

export function createCodexExecRationaleRunChild(
  options: CodexExecSemanticWorkerOptions,
): RunRationaleChild {
  const run = createRoleRunChild<
    FrozenRationaleChildRequest,
    RationaleChildResult,
    RationaleJsonValue
  >("rationale", options);
  return (request, context) => run(request, context);
}

export function createCodexExecProvenanceRunChild(
  options: CodexExecSemanticWorkerOptions,
): RunProvenanceChild {
  const run = createRoleRunChild<
    FrozenProvenanceChildRequest,
    ProvenanceChildResult,
    unknown
  >("relation", options);
  return (request, context) => run(request, context);
}

interface FrozenSemanticChildRequest {
  forkTurns: "none";
  request: {
    run: {
      id: string;
      trigger: string;
      attempt: 1 | 2;
      throughCursor: number;
    };
  };
  instructions: string;
  responseSchema: unknown;
}

interface SemanticChildResult<Json> {
  output: string | Json;
  trace: readonly Json[];
  metadata: {
    forkTurns: "none";
    childId?: string;
    model?: string;
    invocation?: SemanticWorkerInvocationMetadata;
  };
}

function createRoleRunChild<
  Request extends FrozenSemanticChildRequest,
  Result extends SemanticChildResult<Json>,
  Json,
>(
  role: CodexExecSemanticWorkerRole,
  options: CodexExecSemanticWorkerOptions,
): (request: Request, context?: SemanticWorkerContext) => Promise<Result> {
  const workingDirectory = resolve(options.workingDirectory);
  const callsDirectory = resolve(options.callsDirectory);
  const auditPath = resolve(options.auditPath);
  const runProcess = options.runProcess ?? runSemanticWorkerProcess;
  const now = options.now ?? (() => new Date().toISOString());
  let sequence = 0;

  return async (
    request: Request,
    context: SemanticWorkerContext = {},
  ): Promise<Result> => {
    const requestHash = sha256(stableJson(request.request));
    const run = request.request.run;
    await mkdir(callsDirectory, { recursive: true });
    // A replay may intentionally reuse the same audit root. Allocate by the
    // durable directory contents, not only this adapter instance's in-memory
    // counter, so a second replay cannot fail with EEXIST before invocation.
    let callId = "";
    let callDirectory = "";
    while (!callDirectory) {
      sequence += 1;
      const candidateId = [
        role,
        String(sequence).padStart(4, "0"),
        safeSegment(run.trigger),
        `attempt-${run.attempt}`,
        requestHash.slice(0, 12),
      ].join("-");
      const candidateDirectory = resolve(callsDirectory, candidateId);
      try {
        await mkdir(candidateDirectory, { recursive: false });
        callId = candidateId;
        callDirectory = candidateDirectory;
      } catch (error) {
        if (isAlreadyExists(error)) continue;
        throw error;
      }
    }
    await mkdir(workingDirectory, { recursive: true });
    await mkdir(dirname(auditPath), { recursive: true });
    await writeFile(
      resolve(workingDirectory, ".storyline-semantic-worker-root"),
      `${role}\n`,
      "utf8",
    );

    const schemaPath = resolve(callDirectory, "response-schema.json");
    const outputPath = resolve(callDirectory, "output.json");
    const requestPath = resolve(callDirectory, "request.json");
    const tracePath = resolve(callDirectory, "trace.jsonl");
    const stderrPath = resolve(callDirectory, "stderr.log");
    const metadataPath = resolve(callDirectory, "metadata.json");
    await writeFile(schemaPath, `${JSON.stringify(request.responseSchema, null, 2)}\n`, "utf8");
    await writeFile(requestPath, `${JSON.stringify(request.request, null, 2)}\n`, "utf8");
    await writeFile(tracePath, "", "utf8");
    await writeFile(stderrPath, "", "utf8");

    const model = options.model ?? "gpt-5.6-luna";
    const prompt = childPrompt(role, request);
    const args = semanticWorkerArgs({
      role,
      workingDirectory,
      schemaPath,
      outputPath,
      model,
      reasoningEffort: options.reasoningEffort ?? "low",
      httpOnly: options.httpOnly !== false,
    });
    const startedAt = now();
    const startedMonotonic = performance.now();
    const processResult = await runProcess({
      command: options.command ?? "codex",
      args,
      cwd: workingDirectory,
      stdin: prompt,
      stdoutPath: tracePath,
      stderrPath,
      timeoutMs: options.timeoutMs ?? 120_000,
      maxStdoutBytes: options.maxStdoutBytes ?? 8 * 1024 * 1024,
      maxStderrBytes: options.maxStderrBytes ?? 1024 * 1024,
      env: options.environment,
      signal: context.signal,
    });
    const completedAt = now();
    const durationMs = Math.max(0, Math.round(performance.now() - startedMonotonic));
    if (!processResult.persistedOutput) {
      await writeFile(tracePath, processResult.stdout, "utf8");
      await writeFile(stderrPath, processResult.stderr, "utf8");
    }

    // A failed transport is not required to produce Codex JSONL. Parse its
    // trace best-effort for child/usage metadata, but classify the process
    // failure before any semantic-output parsing can collapse it to
    // `invalid_json`.
    const trace = processResult.exitCode === 0
      ? parseJsonl(processResult.stdout, tracePath) as Json[]
      : parseFailureTrace(processResult.stdout) as Json[];
    const childId = findChildId(trace as unknown[]);
    const output = processResult.exitCode === 0
      ? await readOutput(outputPath, trace as unknown[])
      : "";
    const invocation: SemanticWorkerInvocationMetadata = {
      callId,
      requestHash,
      model,
      reasoningEffort: options.reasoningEffort ?? "low",
      usage: findUsage(trace as unknown[]),
      requestBytes: Buffer.byteLength(stableJson(request.request), "utf8"),
      promptBytes: Buffer.byteLength(prompt, "utf8"),
      durationMs,
    };
    const failureScope = processResult.exitCode === 0
      ? undefined
      : semanticWorkerFailureScope(processResult);
    const metadata = {
      role,
      callId,
      requestHash,
      requestBytes: invocation.requestBytes,
      promptBytes: invocation.promptBytes,
      outputBytes: Buffer.byteLength(output, "utf8"),
      runId: run.id,
      trigger: run.trigger,
      attempt: run.attempt,
      throughCursor: run.throughCursor,
      command: options.command ?? "codex",
      args,
      cwd: workingDirectory,
      startedAt,
      completedAt,
      exitCode: processResult.exitCode,
      timedOut: Boolean(processResult.timedOut),
      aborted: Boolean(processResult.aborted),
      outputLimitExceeded: Boolean(processResult.outputLimitExceeded),
      childId,
      model,
      reasoningEffort: options.reasoningEffort ?? "low",
      usage: invocation.usage,
      durationMs,
      ...(failureScope ? { failureScope } : {}),
      files: { requestPath, schemaPath, tracePath, stderrPath, outputPath },
    };
    await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    await appendFile(auditPath, `${JSON.stringify(metadata)}\n`, { encoding: "utf8", mode: 0o600 });

    if (processResult.aborted) {
      if (context.signal) throw semanticWorkerAbortError(context.signal);
      const error = new Error(childFailureMessage(role, callId, processResult, stderrPath));
      error.name = "AbortError";
      throw error;
    }
    if (processResult.exitCode !== 0) {
      throw new SemanticWorkerInvocationError(
        failureScope ?? "transient",
        childFailureMessage(role, callId, processResult, stderrPath),
        { invocation },
      );
    }
    return {
      output,
      trace,
      metadata: { forkTurns: "none", childId, model, invocation },
    } as unknown as Result;
  };
}

function semanticWorkerArgs(options: {
  role: CodexExecSemanticWorkerRole;
  workingDirectory: string;
  schemaPath: string;
  outputPath: string;
  model: string;
  reasoningEffort: NonNullable<CodexExecSemanticWorkerOptions["reasoningEffort"]>;
  httpOnly: boolean;
}): string[] {
  return [
    "exec",
    "--json",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--strict-config",
    "--sandbox",
    "read-only",
    "--skip-git-repo-check",
    "--color",
    "never",
    "--output-schema",
    options.schemaPath,
    "--output-last-message",
    options.outputPath,
    "-c",
    'project_root_markers=[".storyline-semantic-worker-root"]',
    "-c",
    "project_doc_max_bytes=0",
    "-c",
    'approval_policy="never"',
    "-c",
    `model_reasoning_effort="${options.reasoningEffort}"`,
    ...(options.httpOnly
      ? [
          "-c", 'model_provider="storyline-http"',
          "-c", 'model_providers.storyline-http={name="OpenAI HTTP", requires_openai_auth=true, supports_websockets=false, wire_api="responses", request_max_retries=1, stream_max_retries=1}',
          "--disable", "remote_models",
        ]
      : []),
    "--disable", "shell_tool",
    "--disable", "unified_exec",
    "--disable", "multi_agent",
    "--disable", "apps",
    "--disable", "browser_use",
    "--disable", "browser_use_external",
    "--disable", "browser_use_full_cdp_access",
    "--disable", "in_app_browser",
    "--disable", "computer_use",
    "--disable", "plugins",
    "--disable", "remote_plugin",
    "--disable", "image_generation",
    "--disable", "tool_suggest",
    "--disable", "skill_mcp_dependency_install",
    "--disable", "hooks",
    "--disable", "goals",
    "-c", 'web_search="disabled"',
    "--model", options.model,
    "-C", options.workingDirectory,
    "-",
  ];
}

/**
 * The text sent to the model: a fixed preamble, the call's prompt from
 * `src/prompts/`, and the request JSON.
 */
function childPrompt(role: CodexExecSemanticWorkerRole, request: FrozenSemanticChildRequest): string {
  const label = role === "outcome"
    ? "Outcome extractor"
    : role === "rationale"
      ? "Rationale extractor"
      : "narrative and relationship writer";
  return [
    `You are the PARSE ${label} for exactly one request.`,
    "The response schema is enforced separately by the host and is not repeated here.",
    "You have no earlier conversation. Do not call any tool. Return exactly one JSON object and nothing else.",
    "",
    `<${role}-instructions>`,
    request.instructions,
    `</${role}-instructions>`,
    "",
    `<${role}-request>`,
    JSON.stringify(request.request),
    `</${role}-request>`,
  ].join("\n");
}

function parseJsonl(text: string, source: string): unknown[] {
  const trace: unknown[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      trace.push(JSON.parse(line));
    } catch (error) {
      throw new Error(`${source}:${index + 1} is not JSON: ${errorMessage(error)}`);
    }
  }
  return trace;
}

function parseFailureTrace(text: string): unknown[] {
  try {
    return parseJsonl(text, "failed semantic child trace");
  } catch {
    return [];
  }
}

function findChildId(trace: readonly unknown[]): string | undefined {
  for (const entry of trace) {
    if (!isRecord(entry)) continue;
    if (entry.type === "thread.started" && typeof entry.thread_id === "string") {
      return entry.thread_id;
    }
  }
  return undefined;
}

function findUsage(trace: readonly unknown[]): Record<string, unknown> | undefined {
  for (let index = trace.length - 1; index >= 0; index -= 1) {
    const entry = trace[index];
    if (!isRecord(entry) || entry.type !== "turn.completed" || !isRecord(entry.usage)) {
      continue;
    }
    return { ...entry.usage };
  }
  return undefined;
}

async function readOutput(outputPath: string, trace: readonly unknown[]): Promise<string> {
  try {
    return await readFile(outputPath, "utf8");
  } catch {
    for (let index = trace.length - 1; index >= 0; index -= 1) {
      const event = trace[index];
      if (!isRecord(event) || !isRecord(event.item)) continue;
      if (event.item.type === "agent_message" && typeof event.item.text === "string") {
        return event.item.text;
      }
    }
  }
  return "";
}

function childFailureMessage(
  role: CodexExecSemanticWorkerRole,
  callId: string,
  result: SemanticWorkerProcessResult,
  stderrPath: string,
): string {
  const stderr = redactSecrets(result.stderr).replace(/\s+/g, " ").trim();
  const excerpt = stderr.length > 500 ? `${stderr.slice(0, 497)}...` : stderr;
  const classification = result.aborted
    ? "aborted"
    : result.timedOut
      ? "timeout"
      : result.outputLimitExceeded
        ? "output limit exceeded"
        : isAuthenticationFailure(stderr)
          ? "authentication failed"
          : "process failed";
  return [
    `Codex ${role} child ${callId} ${classification} with exit code ${result.exitCode}.`,
    excerpt,
    `See ${stderrPath}.`,
  ].filter(Boolean).join(" ");
}

function semanticWorkerFailureScope(
  result: SemanticWorkerProcessResult,
): SemanticWorkerFailureScope {
  if (isResponseSchemaFailure(`${result.stdout}\n${result.stderr}`)) {
    return "role_schema";
  }
  return isAuthenticationFailure(result.stderr)
    ? "shared_fatal"
    : "transient";
}

function isResponseSchemaFailure(value: string): boolean {
  return /invalid_json_schema|Invalid schema for response_format|response[_ -]?format.*schema/i
    .test(value);
}

function isAuthenticationFailure(value: string): boolean {
  return /\b(?:401|403)\b|authentication|unauthori[sz]ed|forbidden|refresh token|invalid api key|credential/i
    .test(value);
}

/** Hardened child-process transport for the semantic workers. A simpler
 * sibling, `runCodexExecProcess`, serves the activity-summary author. */
export async function runSemanticWorkerProcess(
  request: SemanticWorkerProcessRequest,
): Promise<SemanticWorkerProcessResult> {
  if (request.signal?.aborted) throw semanticWorkerAbortError(request.signal);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(request.command, request.args, {
      cwd: request.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: request.env ?? process.env,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const stdoutStream = request.stdoutPath
      ? createWriteStream(request.stdoutPath, { flags: "a", mode: 0o600 })
      : undefined;
    const stderrStream = request.stderrPath
      ? createWriteStream(request.stderrPath, { flags: "a", mode: 0o600 })
      : undefined;
    const maxStdoutBytes = request.maxStdoutBytes ?? 8 * 1024 * 1024;
    const maxStderrBytes = request.maxStderrBytes ?? 1024 * 1024;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let outputLimitExceeded = false;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let settled = false;
    let terminationStarted = false;
    const terminate = (): void => {
      if (child.exitCode !== null || terminationStarted) return;
      terminationStarted = true;
      child.kill("SIGTERM");
      const graceMs = request.terminationGraceMs ?? 5_000;
      forceKillTimer = setTimeout(() => child.kill("SIGKILL"), graceMs);
      forceKillTimer.unref();
    };
    const abort = (): void => {
      aborted = true;
      terminate();
    };
    const timeout = request.timeoutMs && request.timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          terminate();
        }, request.timeoutMs)
      : undefined;
    timeout?.unref();
    const cleanup = (): void => {
      request.signal?.removeEventListener("abort", abort);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (timeout) clearTimeout(timeout);
    };
    const retain = (
      chunk: Buffer,
      chunks: Buffer[],
      stream: ReturnType<typeof createWriteStream> | undefined,
      used: number,
      limit: number,
    ): number => {
      const available = Math.max(0, limit - used);
      if (available > 0) {
        const kept = chunk.subarray(0, available);
        chunks.push(kept);
        stream?.write(kept);
      }
      if (chunk.length > available) {
        outputLimitExceeded = true;
        terminate();
      }
      return used + Math.min(chunk.length, available);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes = retain(chunk, stdout, stdoutStream, stdoutBytes, maxStdoutBytes);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes = retain(chunk, stderr, stderrStream, stderrBytes, maxStderrBytes);
    });
    child.on("error", (error) => {
      cleanup();
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      let pendingStreams = Number(Boolean(stdoutStream)) + Number(Boolean(stderrStream));
      const finish = (): void => {
        pendingStreams -= 1;
        if (pendingStreams > 0) return;
        resolvePromise({
          exitCode: code ?? -1,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
          timedOut,
          aborted,
          outputLimitExceeded,
          persistedOutput: Boolean(stdoutStream || stderrStream),
        });
      };
      if (pendingStreams === 0) {
        pendingStreams = 1;
        finish();
      } else {
        stdoutStream?.end(finish);
        stderrStream?.end(finish);
      }
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE" && !aborted) reject(error);
    });
    child.stdin.end(request.stdin);
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted) abort();
  });
}

function semanticWorkerAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error(signal.reason ? String(signal.reason) : "Semantic worker aborted.");
  error.name = "AbortError";
  return error;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-|-$/g, "") || "cycle";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isAlreadyExists(error: unknown): boolean {
  return Boolean(error)
    && typeof error === "object"
    && (error as NodeJS.ErrnoException).code === "EEXIST";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function redactSecrets(value: string): string {
  return value
    .replace(/\b(?:sk|sess)-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}
