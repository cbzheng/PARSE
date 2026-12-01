#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function usage() {
  return `Replay Codex/emitter JSONL through the generic Storyline Curator.

Usage:
  node scripts/replay-storyline-curator.mjs --run-dir <run/> --prompt <TASK.md> [options]

Inputs:
  --observations <path>          canonical observation JSONL from a live run
  --trace <path>                 raw Codex JSONL (default: RUN/codex-trace.jsonl)
  --timed-trace <path>           receipt-timed JSONL (default: RUN/codex-trace-timed.jsonl)
  --emits <path>                 Skeleton operation JSONL (default: RUN/storyline-emits.jsonl)
  --stderr <path>                separate stderr log (default: RUN/codex-stderr.log)
  --workspace-evidence <path>    captured causal file evidence

Semantic workers:
  --recorded-calls [dir]         replay a finished run's own worker answers with no
                                 model calls (default dir: RUN/semantic-calls). Every
                                 Outcome/Rationale/Relation reply is served from the
                                 recorded output.json matched on role, throughCursor and
                                 attempt, so curator-side changes — product keys, identity
                                 rules, validation — can be measured against real
                                 proposals offline. It answers "would these proposals
                                 still be accepted", not "what would the model say now".
  --codex-subagents              fresh isolated Outcome/Rationale/Relation Codex children
  --interval-events <n>          fixed-interval mode: trace events per window (like the live runner)
  --interval-seconds <t>         fixed-interval mode: seconds per window (exclusive with events)
  --interval-max-events <n>      ceiling on a timed window (default: 90)
  --semantic-command <path>      child Codex executable (default: codex)
  --outcome-model <model>        Outcome child model (default: gpt-5.6-terra)
  --outcome-reasoning-effort <v> Outcome effort (default: low)
  --outcome-timeout-ms <ms>      Outcome timeout (default: 120000)
  --rationale-model <model>      Rationale child model (default: gpt-5.6-terra)
  --rationale-reasoning-effort <v> Rationale effort (default: low)
  --rationale-timeout-ms <ms>    Rationale timeout (default: 120000)
  --relation-model <model>       Relation child model (default: gpt-5.6-terra)
  --relation-reasoning-effort <v> Relation effort (default: low)
  --relation-timeout-ms <ms>     Relation timeout (default: 120000)
  --semantic-calls-dir <path>    root for independent role-specific call directories
  --outcome-audit <path>         append-only Outcome audit JSONL
  --rationale-audit <path>       append-only Rationale audit JSONL
  --relation-audit <path>        append-only relation audit JSONL

Outputs:
  --output <path>                canonical semantic graph JSON
  --renderer-output <path>       compact renderer-ready semantic input JSON
  --audit <path>                 adapter/process/semantic audit JSONL
  --state-dir <path>             optional append-only Curator state journal
  --run-id <id>                  stable run ID override
  --help                         show this message

Without a semantic-worker option, replay remains executable in explicit degraded mode:
the run keeps its bootstrap intent and batch evidence remains unresolved.`;
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (argument === "--codex-subagents") {
      options.codex_subagents = true;
      continue;
    }
    if (!argument.startsWith("--")) throw new Error(`unexpected argument: ${argument}`);
    const key = argument.slice(2).replaceAll("-", "_");
    const value = argv[index + 1];
    // The recorded-calls directory defaults to the run's own, so the flag is
    // usable with and without a path.
    if (key === "recorded_calls" && (!value || value.startsWith("--"))) {
      options.recorded_calls = true;
      continue;
    }
    if (!value || value.startsWith("--")) throw new Error(`${argument} requires a value`);
    options[key] = value;
    index += 1;
  }
  return options;
}

function resolveOptional(value, fallback) {
  const selected = value ?? fallback;
  if (!selected) return undefined;
  return path.resolve(selected);
}

function semanticOption(options, role, suffix, fallback) {
  return options[`${role}_${suffix}`]
    ?? options[`semantic_${suffix}`]
    ?? fallback;
}

function validatePositiveInteger(value, label) {
  if (value === undefined) return;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`--${label} must be a positive integer`);
  }
}

function validateReasoningEffort(value, label) {
  if (value === undefined) return;
  if (!["minimal", "low", "medium", "high", "xhigh"].includes(value)) {
    throw new Error(`--${label} must be minimal, low, medium, high, or xhigh`);
  }
}

function readIfPresent(filePath) {
  return filePath && fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : undefined;
}

function readJsonValues(filePath) {
  const text = fs.readFileSync(filePath, "utf8").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    const values = JSON.parse(text);
    if (!Array.isArray(values)) throw new Error(`${filePath} must contain an array or JSONL`);
    return values;
  }
  return text.split(/\r?\n/).filter(Boolean).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      throw new Error(`${filePath}:${index + 1}: ${error.message}`);
    }
  });
}

function normalizeWorkspaceEvidenceRecord(value) {
  const record = jsonObject(value);
  const before = jsonObject(record.before);
  const after = jsonObject(record.after);
  const diff = jsonObject(record.diff);
  const snapshot = (item) => ({
    ...item,
    size_bytes: item.size_bytes ?? item.sizeBytes,
    content_status: item.content_status ?? item.contentStatus,
    redaction_count: item.redaction_count ?? item.redactionCount,
    symbol_candidates: item.symbol_candidates ?? item.symbolCandidates,
  });
  return {
    ...record,
    evidence_sequence: record.evidence_sequence ?? record.evidenceSequence,
    source_event_sequence: record.source_event_sequence ?? record.sourceEventSequence,
    observation_id: record.observation_id ?? record.observationId,
    capture_status: record.capture_status ?? record.captureStatus,
    change_kind: record.change_kind ?? record.changeKind,
    before: snapshot(before),
    after: snapshot(after),
    diff: {
      ...diff,
      common_prefix_lines: diff.common_prefix_lines ?? diff.commonPrefixLines,
      removed_line_count: diff.removed_line_count ?? diff.removedLineCount,
      added_line_count: diff.added_line_count ?? diff.addedLineCount,
    },
  };
}

function boundedUtf8(value, maxBytes = 16 * 1024) {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) return { content: value, truncated: false };
  let end = maxBytes - Buffer.byteLength("\n[truncated]", "utf8");
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return {
    content: `${bytes.subarray(0, end).toString("utf8")}\n[truncated]`,
    truncated: true,
  };
}

function jsonObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function capturedContentUnchanged(before, after, diff) {
  if (before.kind !== after.kind) return false;
  if (
    typeof before.sha256 === "string" &&
    typeof after.sha256 === "string"
  ) {
    return before.sha256 === after.sha256;
  }
  return (
    diff.format === "bounded-line-delta" &&
    diff.removed_line_count === 0 &&
    diff.added_line_count === 0
  );
}

function meaningfulCapturedDiff(diff, unchanged) {
  return (
    !unchanged &&
    diff.format === "bounded-line-delta" &&
    typeof diff.text === "string" &&
    diff.text.length > 0 &&
    (Number(diff.removed_line_count) > 0 || Number(diff.added_line_count) > 0)
  );
}

function captureContentDisposition(before, after, diff, unchanged, hasDiff) {
  if (unchanged) return "no_effect";
  if (hasDiff) return diff.truncated ? "bounded_diff" : "complete_diff";
  if (diff.status === "event_budget_exhausted") return "event_diff_budget_exhausted";
  if (before.content_status === "binary" || after.content_status === "binary") {
    return "binary_hash_only";
  }
  if (before.content_status === "oversized" || after.content_status === "oversized") {
    return "oversized_hash_only";
  }
  return "metadata_hash_only";
}

function changedSymbolCandidates(after, diff, hasDiff) {
  if (!hasDiff || !Array.isArray(after.symbol_candidates)) return [];
  const prefixLines = Number(diff.common_prefix_lines);
  const addedLines = Number(diff.added_line_count);
  if (!Number.isSafeInteger(prefixLines) || !Number.isSafeInteger(addedLines) || addedLines <= 0) {
    return [];
  }
  const firstChangedLine = prefixLines + 1;
  const lastChangedLine = prefixLines + addedLines;
  return after.symbol_candidates.filter((candidate) => {
    const line = Number(jsonObject(candidate).line);
    return Number.isSafeInteger(line) && line >= firstChangedLine && line <= lastChangedLine;
  });
}

function capturedAtoms(record, observation) {
  if (record.capture_status !== "captured") return [];
  const before = jsonObject(record.before);
  const after = jsonObject(record.after);
  const diff = jsonObject(record.diff);
  const sourceOrdinal = String(record.evidence_sequence).padStart(6, "0");
  const unchanged = capturedContentUnchanged(before, after, diff);
  const hasDiff = meaningfulCapturedDiff(diff, unchanged);
  const contentSource = hasDiff ? diff.text : "";
  const bounded = boundedUtf8(contentSource);
  const contentDisposition = captureContentDisposition(
    before,
    after,
    diff,
    unchanged,
    hasDiff,
  );
  const primary = {
    id: `atom-capture-${sourceOrdinal}`,
    observationId: observation.id,
    cursor: observation.cursor,
    channel: observation.channel,
    authority: "workspace_observation",
    kind: hasDiff ? "file_diff" : "file_change",
    summary: unchanged
      ? `No effective content change for ${record.path} at this trace cursor.`
      : `${record.change_kind ?? "changed"} ${record.path} at this trace cursor${hasDiff ? "." : " (content represented by capture metadata only)."}`,
    locator: {
      path: record.path,
      ...(typeof after.sha256 === "string" ? { sha256: after.sha256 } : {}),
    },
    ...(bounded.content ? { content: bounded.content } : {}),
    redacted: Number(after.redaction_count ?? 0) > 0,
    truncated:
      bounded.truncated ||
      Boolean(diff.truncated) ||
      after.content_status === "truncated" ||
      after.content_status === "oversized",
    metadata: {
      captureStatus: record.capture_status,
      changeKind: record.change_kind ?? "unknown",
      semanticEffect: unchanged ? "none" : "observed_or_unknown",
      contentDisposition,
      sourceEventSequence: record.source_event_sequence,
      before: {
        kind: before.kind ?? "unknown",
        sizeBytes: before.size_bytes ?? 0,
        sha256: before.sha256 ?? null,
      },
      after: {
        kind: after.kind ?? "unknown",
        sizeBytes: after.size_bytes ?? 0,
        sha256: after.sha256 ?? null,
        contentStatus: after.content_status ?? null,
      },
      diffFormat: diff.format ?? null,
      diffStatus: diff.status ?? null,
    },
  };
  const symbols = changedSymbolCandidates(after, diff, hasDiff);
  return [
    primary,
    ...symbols.slice(0, 20).map((candidate, index) => ({
      id: `atom-capture-${sourceOrdinal}-symbol-${String(index + 1).padStart(2, "0")}`,
      observationId: observation.id,
      cursor: observation.cursor,
      channel: observation.channel,
      authority: "workspace_observation",
      kind: "symbol",
      summary: `${candidate.kind ?? "declaration"} ${candidate.name} changed in ${record.path}.`,
      locator: {
        path: record.path,
        symbol: String(candidate.name),
        startLine: Number(candidate.line),
        endLine: Number(candidate.line),
        ...(typeof after.sha256 === "string" ? { sha256: after.sha256 } : {}),
      },
      redacted: Number(after.redaction_count ?? 0) > 0,
      truncated: false,
      metadata: { candidateKind: candidate.kind ?? "declaration" },
    })),
  ];
}

function attachCapturedEvidence(observations, evidenceRecords) {
  if (!evidenceRecords.length) return observations;
  const completedBySource = new Map();
  const completedById = new Map();
  for (const observation of observations) {
    const payload = jsonObject(observation.payload);
    const sourceSequence = payload.sourceSequence;
    if (
      observation.kind === "file_change" &&
      observation.status === "completed" &&
      Number.isFinite(sourceSequence)
    ) {
      completedBySource.set(sourceSequence, observation);
    }
    if (observation.kind === "file_change" && observation.status === "completed") {
      completedById.set(observation.id, observation);
    }
  }
  const atomsByObservation = new Map();
  for (const record of evidenceRecords) {
    const observation = completedBySource.get(record.source_event_sequence)
      ?? completedById.get(record.observation_id);
    if (!observation) {
      throw new Error(
        `workspace evidence ${record.evidence_sequence} has no completed file-change observation`,
      );
    }
    const atoms = capturedAtoms(record, observation);
    atomsByObservation.set(observation.id, [
      ...(atomsByObservation.get(observation.id) ?? []),
      ...atoms,
    ]);
  }
  return observations.map((observation) => {
    const atoms = atomsByObservation.get(observation.id);
    return atoms
      ? { ...structuredClone(observation), evidenceAtoms: atoms }
      : structuredClone(observation);
  });
}

class ReplayClock {
  constructor(initial) {
    this.value = initial;
  }

  advance(candidate) {
    if (Date.parse(candidate) >= Date.parse(this.value)) this.value = candidate;
  }

  now() {
    return this.value;
  }
}

/** Stands in for a role when no worker source was chosen: every call fails. */
class UnconfiguredWorker {
  version = "1";

  constructor(role) {
    this.name = `unconfigured-${role}-worker`;
  }

  async propose() {
    throw new Error("No semantic worker was configured for this replay.");
  }
}

function auditResult(sequence, command, result) {
  return {
    recordType: "curator_process",
    sequence,
    commandType: command.type,
    throughCursor: result.snapshot.throughCursor,
    changed: result.changed,
    triggerCalls: result.triggerCalls,
    acceptedObservationIds: result.acceptedObservationIds,
    ignoredObservationIds: result.ignoredObservationIds,
    addedDiagnosticIds: result.addedDiagnosticIds,
  };
}

/**
 * The answers a finished run's semantic children already gave, served back to
 * the Curator without spending a model call.
 *
 * What it is for: the expensive failures in this pipeline are curator-side —
 * a product key that splits one artifact into two, an identity rule that
 * rejects a whole batch — and they only show up against real proposals. A live
 * run costs forty minutes and cannot be repeated under a changed rule, so a
 * regression is normally discovered a run too late. Replaying the recorded
 * answers makes those rules measurable in seconds.
 *
 * What it is not: the model saw the old requests. If a change alters what the
 * worker would be told, the recorded answer is the answer to a question no
 * longer being asked. Read the result as "would these proposals still be
 * accepted", never as "this is what the next run produces".
 *
 * Matching is on role, throughCursor and attempt, all of which the request
 * carries in `run`. Facet identity is checked as well and any drift is
 * reported rather than silently served, because a batch that no longer holds
 * the same facets is a batch the recorded answer does not describe.
 */
class RecordedSemanticCalls {
  #byKey = new Map();
  #served = new Set();
  #misses = [];
  #drift = [];

  constructor(root) {
    if (!fs.existsSync(root)) {
      throw new Error(`--recorded-calls: no recorded semantic calls at ${root}`);
    }
    for (const role of ["outcome", "rationale", "relation"]) {
      const roleDir = path.join(root, role);
      if (!fs.existsSync(roleDir)) continue;
      for (const entry of fs.readdirSync(roleDir).sort()) {
        const callDir = path.join(roleDir, entry);
        const requestPath = path.join(callDir, "request.json");
        const outputPath = path.join(callDir, "output.json");
        // A call whose child never answered (aborted at the drain deadline, or
        // still in flight when the run ended) has no output to serve.
        if (!fs.existsSync(requestPath) || !fs.existsSync(outputPath)) continue;
        const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
        this.#byKey.set(recordedCallKey(role, request.run), {
          callId: entry,
          output: JSON.parse(fs.readFileSync(outputPath, "utf8")),
          facetIds: (request.facets ?? []).map((facet) => facet.id).sort(),
        });
      }
    }
    if (this.#byKey.size === 0) {
      throw new Error(`--recorded-calls: ${root} holds no answered calls`);
    }
  }

  runChild(role) {
    return async (frozen) => {
      const request = frozen.request;
      const key = recordedCallKey(role, request.run);
      const hit = this.#byKey.get(key);
      if (!hit) {
        this.#misses.push(key);
        throw new Error(`No recorded ${role} answer for ${key}.`);
      }
      const facetIds = (request.facets ?? []).map((facet) => facet.id).sort();
      if (facetIds.join(",") !== hit.facetIds.join(",")) {
        this.#drift.push({ key, callId: hit.callId });
      }
      this.#served.add(key);
      return {
        output: hit.output,
        trace: [],
        metadata: { forkTurns: "none", childId: `recorded:${hit.callId}` },
      };
    };
  }

  report() {
    return {
      recorded: this.#byKey.size,
      served: this.#served.size,
      unused: [...this.#byKey.keys()].filter((key) => !this.#served.has(key)),
      misses: this.#misses,
      facetDrift: this.#drift,
    };
  }
}

function recordedCallKey(role, run) {
  return `${role}@${run?.throughCursor ?? "?"}#${run?.attempt ?? 1}`;
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  process.stdout.write(`${usage()}\n`);
  process.exit(0);
}
if (!options.run_dir) throw new Error(`--run-dir is required\n\n${usage()}`);
if (!options.prompt) throw new Error(`--prompt is required\n\n${usage()}`);
if (options.recorded_calls && options.codex_subagents) {
  throw new Error("choose one of --recorded-calls or --codex-subagents");
}
for (const role of ["outcome", "rationale"]) {
  validatePositiveInteger(
    semanticOption(options, role, "timeout_ms", undefined),
    `${role}-timeout-ms`,
  );
  validateReasoningEffort(
    semanticOption(options, role, "reasoning_effort", undefined),
    `${role}-reasoning-effort`,
  );
}

const runDir = path.resolve(options.run_dir);
const promptPath = path.resolve(options.prompt);
const semanticCallsRoot = resolveOptional(
  options.semantic_calls_dir,
  path.join(runDir, "semantic-calls"),
);
const paths = {
  raw: resolveOptional(options.trace, path.join(runDir, "codex-trace.jsonl")),
  timed: resolveOptional(options.timed_trace, path.join(runDir, "codex-trace-timed.jsonl")),
  emits: resolveOptional(options.emits, path.join(runDir, "storyline-emits.jsonl")),
  stderr: resolveOptional(options.stderr, path.join(runDir, "codex-stderr.log")),
  evidence: resolveOptional(
    options.workspace_evidence,
    path.join(runDir, "workspace-evidence.jsonl"),
  ),
  output: resolveOptional(options.output, path.join(runDir, "storyline-semantic-graph.json")),
  rendererOutput: resolveOptional(
    options.renderer_output,
    path.join(runDir, "storyline-render-input.json"),
  ),
  audit: resolveOptional(options.audit, path.join(runDir, "storyline-curator-audit.jsonl")),
  outcomeAudit: resolveOptional(
    options.outcome_audit,
    path.join(runDir, "outcome-worker-audit.jsonl"),
  ),
  rationaleAudit: resolveOptional(
    options.rationale_audit,
    path.join(runDir, "rationale-worker-audit.jsonl"),
  ),
  relationAudit: resolveOptional(
    options.relation_audit,
    path.join(runDir, "relation-worker-audit.jsonl"),
  ),
  outcomeCallsDirectory: resolveOptional(
    options.outcome_calls_dir,
    path.join(semanticCallsRoot, "outcome"),
  ),
  rationaleCallsDirectory: resolveOptional(
    options.rationale_calls_dir,
    path.join(semanticCallsRoot, "rationale"),
  ),
  relationCallsDirectory: resolveOptional(
    options.relation_calls_dir,
    path.join(semanticCallsRoot, "relation"),
  ),
};
if (!fs.existsSync(promptPath)) throw new Error(`prompt does not exist: ${promptPath}`);
if (options.observations && !fs.existsSync(path.resolve(options.observations))) {
  throw new Error(`observations do not exist: ${path.resolve(options.observations)}`);
}
if (!options.observations && !fs.existsSync(paths.raw) && !fs.existsSync(paths.timed)) {
  throw new Error("at least one raw or timed Codex trace must exist");
}

const vite = await createServer({
  root: repoRoot,
  configFile: false,
  cacheDir: "node_modules/.vite-scripts",
  appType: "custom",
  server: { middlewareMode: true, hmr: false, ws: false },
  logLevel: "error",
});
try {
  const core = await vite.ssrLoadModule("/src/storyline-curator/index.ts");
  const runId = options.run_id ?? `replay-${path.basename(path.dirname(runDir))}`;
  const normalized = options.observations
    ? {
        observations: readJsonValues(path.resolve(options.observations)).map(
          (observation) => ({ ...observation, runId }),
        ),
        diagnostics: [],
      }
    : core.normalizeObservationSources({
        runId,
        codexJsonl: readIfPresent(paths.raw),
        timedCodexJsonl: readIfPresent(paths.timed),
        emitterJsonl: readIfPresent(paths.emits),
        stderr: readIfPresent(paths.stderr),
      });
  const workspaceEvidence = readIfPresent(paths.evidence)
    ? readJsonValues(paths.evidence).map(normalizeWorkspaceEvidenceRecord)
    : [];
  const observations = options.observations
    ? [...normalized.observations]
    : attachCapturedEvidence([...normalized.observations], workspaceEvidence);

  let outcomeWorker;
  let rationaleWorker;
  let provenanceReconciler;
  let recorded;
  if (options.recorded_calls) {
    const callsRoot = typeof options.recorded_calls === "string"
      ? path.resolve(options.recorded_calls)
      : path.join(runDir, "semantic-calls");
    recorded = new RecordedSemanticCalls(callsRoot);
    outcomeWorker = new core.StatelessOutcomeWorker(
      recorded.runChild("outcome"),
      { name: "recorded-outcome-worker", version: "1" },
    );
    rationaleWorker = new core.StatelessRationaleWorker({
      runChild: recorded.runChild("rationale"),
      name: "recorded-rationale-worker",
      version: "1",
    });
    provenanceReconciler = new core.StatelessProvenanceReconciler(
      recorded.runChild("relation"),
      { name: "recorded-provenance-reconciler", version: "1" },
    );
  } else if (options.codex_subagents) {
    const command = options.semantic_command ?? "codex";
    outcomeWorker = core.createCodexExecOutcomeWorker({
      workingDirectory: path.join(runDir, "semantic-workspaces", "outcome"),
      auditPath: paths.outcomeAudit,
      callsDirectory: paths.outcomeCallsDirectory,
      command: semanticOption(options, "outcome", "command", command),
      model: semanticOption(options, "outcome", "model", "gpt-5.6-terra"),
      reasoningEffort: semanticOption(options, "outcome", "reasoning_effort", "low"),
      timeoutMs: Number(semanticOption(options, "outcome", "timeout_ms", 120_000)),
    });
    rationaleWorker = core.createCodexExecRationaleWorker({
      workingDirectory: path.join(runDir, "semantic-workspaces", "rationale"),
      auditPath: paths.rationaleAudit,
      callsDirectory: paths.rationaleCallsDirectory,
      command: semanticOption(options, "rationale", "command", command),
      model: semanticOption(options, "rationale", "model", "gpt-5.6-terra"),
      reasoningEffort: semanticOption(options, "rationale", "reasoning_effort", "low"),
      timeoutMs: Number(semanticOption(options, "rationale", "timeout_ms", 120_000)),
    });
    provenanceReconciler = core.createCodexExecProvenanceReconciler({
      workingDirectory: path.join(runDir, "semantic-workspaces", "relation"),
      auditPath: paths.relationAudit,
      callsDirectory: paths.relationCallsDirectory,
      command: semanticOption(options, "relation", "command", command),
      model: semanticOption(options, "relation", "model", "gpt-5.6-terra"),
      reasoningEffort: semanticOption(options, "relation", "reasoning_effort", "low"),
      timeoutMs: Number(semanticOption(options, "relation", "timeout_ms", 120_000)),
    });
  } else {
    outcomeWorker = new UnconfiguredWorker("outcome");
    rationaleWorker = new UnconfiguredWorker("rationale");
  }

  const startedAt = observations[0]?.receivedAt ?? "1970-01-01T00:00:00.000Z";
  const clock = new ReplayClock(startedAt);
  const store = options.state_dir
    ? new core.AppendOnlyFileCuratorStore(path.resolve(options.state_dir))
    : new core.InMemoryCuratorStore();
  if (options.interval_events !== undefined && options.interval_seconds !== undefined) {
    throw new Error("--interval-events and --interval-seconds are mutually exclusive.");
  }
  const intervalPolicy = options.interval_seconds !== undefined
    ? {
      mode: "seconds",
      size: Number(options.interval_seconds),
      ...(options.interval_max_events !== undefined
        ? { maxEvents: Number(options.interval_max_events) }
        : { maxEvents: 90 }),
    }
    : options.interval_events !== undefined
      ? { mode: "events", size: Number(options.interval_events) }
      : undefined;
  const curator = core.createStorylineCurator({
    store,
    outcomeWorker,
    rationaleWorker,
    ...(provenanceReconciler ? { provenanceReconciler } : {}),
    ...(intervalPolicy ? { intervalPolicy } : {}),
    clock,
  });
  const audit = [
    ...normalized.diagnostics.map((diagnostic) => ({
      recordType: "adapter_diagnostic",
      ...diagnostic,
    })),
  ];
  let auditSequence = 0;

  const start = { type: "start_run", runId, userPrompt: fs.readFileSync(promptPath, "utf8"), startedAt };
  let result = await curator.process(start);
  audit.push(auditResult(++auditSequence, start, result));
  for (const observation of observations) {
    clock.advance(observation.receivedAt);
    const command = { type: "ingest_observations", runId, observations: [observation] };
    result = await curator.process(command);
    audit.push(auditResult(++auditSequence, command, result));
  }
  const finish = { type: "finish_run", runId, finishedAt: clock.now() };
  result = await curator.process(finish);
  audit.push(auditResult(++auditSequence, finish, result));
  const snapshot = await curator.read(runId);

  fs.mkdirSync(path.dirname(paths.output), { recursive: true });
  fs.writeFileSync(paths.output, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  const semanticWorkersConfigured = Boolean(recorded || options.codex_subagents);
  const curationState = !semanticWorkersConfigured || core.isStorylineCurationDegraded(snapshot)
    ? "degraded"
    : "ready";
  const rendererInput = core.projectRendererStorylineInput(snapshot, {
    curationMode: semanticWorkersConfigured ? "full" : "degraded",
    curationState,
    acceptance: "unrun",
    deliveryRevision: auditSequence,
  });
  fs.mkdirSync(path.dirname(paths.rendererOutput), { recursive: true });
  fs.writeFileSync(
    paths.rendererOutput,
    `${JSON.stringify(rendererInput, null, 2)}\n`,
    "utf8",
  );
  fs.mkdirSync(path.dirname(paths.audit), { recursive: true });
  fs.writeFileSync(paths.audit, `${audit.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
  process.stdout.write(
    `${JSON.stringify({
      runId,
      status: snapshot.status,
      throughCursor: snapshot.throughCursor,
      intents: snapshot.intents.length,
      rationales: snapshot.rationales.length,
      outcomes: snapshot.outcomes.length,
      causalRelations: snapshot.causalRelations.length,
      unresolvedEvidence: snapshot.unresolvedEvidence.length,
      // The comparable numbers when a curator rule changes: how many batches
      // the rules threw away, and whether the recorded answers still fit the
      // batches the planner produced.
      diagnostics: snapshot.diagnostics.length,
      workerFailures: snapshot.diagnostics.filter((diagnostic) =>
        diagnostic.code === "semantic_worker_error"
      ).length,
      ...(recorded ? { recordedCalls: recorded.report() } : {}),
      output: paths.output,
      rendererOutput: paths.rendererOutput,
      audit: paths.audit,
      semanticWorkerAudits: options.codex_subagents
        ? {
            outcome: paths.outcomeAudit,
            rationale: paths.rationaleAudit,
            relation: paths.relationAudit,
          }
        : undefined,
      semanticWorkerCalls: options.codex_subagents
        ? {
            outcome: paths.outcomeCallsDirectory,
            rationale: paths.rationaleCallsDirectory,
            relation: paths.relationCallsDirectory,
          }
        : undefined,
      semanticWorkersConfigured,
      curationState,
      degraded: curationState !== "ready",
    })}\n`,
  );
} finally {
  await vite.close();
}
