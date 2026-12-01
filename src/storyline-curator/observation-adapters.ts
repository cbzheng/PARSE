/**
 * Adapters from append-only runner logs to the Curator's observation stream.
 *
 * This module deliberately retains the source payload.  Normalization adds
 * ordering and lifecycle; it does not reinterpret observations
 * as rationales.
 */
import type {
  JsonValue,
  ObservationEnvelope,
  ObservationKind,
  ObservationSource as CuratorObservationSource,
  ObservationStatus,
} from "./types";
import {
  classifyVerificationCommand,
  isManagedRuntimeGuidanceCommand,
} from "./command-classification";

type JsonObject = Record<string, unknown>;

export type RawObservationSource = "codex" | "emitter" | "stderr";

export interface ObservationSources {
  runId: string;
  codexJsonl?: string | readonly string[];
  timedCodexJsonl?: string | readonly string[];
  emitterJsonl?: string | readonly string[];
  stderr?: string | readonly string[];
}

export interface ObservationAdapterDiagnostic {
  source: RawObservationSource;
  line: number;
  code:
    | "invalid_json"
    | "invalid_timed_envelope"
    | "raw_timed_length_mismatch"
    | "raw_timed_payload_mismatch"
    | "invalid_emit";
  message: string;
}

export interface NormalizedObservationResult {
  observations: readonly ObservationEnvelope[];
  diagnostics: readonly ObservationAdapterDiagnostic[];
}

interface MutableObservation {
  runId: string;
  cursor: number;
  source: RawObservationSource;
  sourceSequence: number;
  capturedAt?: string;
  elapsedMs?: number;
  kind: string;
  phase?: "started" | "completed" | "reported";
  agentId: string;
  itemId?: string;
  instrumentation: boolean;
  tags: string[];
  payload: JsonObject;
  lifecycle?: {
    startedAtCursor?: number;
    completedAtCursor?: number;
    state: "started" | "completed" | "unpaired_start" | "unpaired_completion";
  };
  sortTime: number;
  sortPriority: number;
}

interface ParsedLine {
  value?: JsonObject;
  raw: string;
  line: number;
}

const EMITTER_COMMAND = /(?:storyline[_-]emit(?:ter)?(?:\.py)?|storyline-emitter)/i;
const ISO_PREFIX = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\s*/;

/**
 * Normalize all available logs.  When both raw and timed Codex logs are
 * supplied, the timed envelope provides receipt timing while the raw payload
 * is checked as the source of truth instead of being emitted a second time.
 */
export function normalizeObservationSources(
  sources: ObservationSources,
): NormalizedObservationResult {
  const diagnostics: ObservationAdapterDiagnostic[] = [];
  const candidates: MutableObservation[] = [];

  const raw = parseJsonl(sources.codexJsonl, "codex", diagnostics);
  const timed = parseJsonl(sources.timedCodexJsonl, "codex", diagnostics);

  if (timed.length > 0) {
    if (raw.length > 0 && raw.length !== timed.length) {
      diagnostics.push({
        source: "codex",
        line: Math.min(raw.length, timed.length) + 1,
        code: "raw_timed_length_mismatch",
        message: `Raw Codex log has ${raw.length} lines but timed log has ${timed.length}.`,
      });
    }

    for (let index = 0; index < timed.length; index += 1) {
      const parsed = timed[index];
      if (!parsed.value) {
        const rawEvent = raw[index]?.value;
        if (rawEvent) candidates.push(codexCandidate(sources.runId, rawEvent, index + 1));
        continue;
      }
      const envelope = parsed.value;
      const event = asObject(envelope.event);
      const sequence = finiteNumber(envelope.sequence) ?? index + 1;
      const capturedAt = validIso(envelope.captured_at);
      if (!event || !capturedAt) {
        diagnostics.push({
          source: "codex",
          line: parsed.line,
          code: "invalid_timed_envelope",
          message: "Timed Codex line must contain an object event and UTC captured_at.",
        });
        const rawEvent = raw[index]?.value;
        if (rawEvent) {
          candidates.push(codexCandidate(sources.runId, rawEvent, sequence, capturedAt, finiteNumber(envelope.elapsed_ms)));
        }
        continue;
      }

      const rawEvent = raw[index]?.value;
      if (rawEvent && stableJson(rawEvent) !== stableJson(event)) {
        diagnostics.push({
          source: "codex",
          line: parsed.line,
          code: "raw_timed_payload_mismatch",
          message: "Timed event payload does not match the corresponding raw JSONL line.",
        });
      }

      candidates.push(
        // Raw JSONL remains the source of truth. The timed envelope contributes
        // receipt timing and sequence only; it cannot overwrite raw evidence.
        codexCandidate(sources.runId, rawEvent ?? event, sequence, capturedAt, finiteNumber(envelope.elapsed_ms)),
      );
    }
    // A truncated timed sidecar cannot erase additional raw source events.
    for (let index = timed.length; index < raw.length; index += 1) {
      const rawEvent = raw[index]?.value;
      if (rawEvent) candidates.push(codexCandidate(sources.runId, rawEvent, index + 1));
    }
  } else {
    for (let index = 0; index < raw.length; index += 1) {
      const parsed = raw[index];
      if (!parsed.value) continue;
      candidates.push(codexCandidate(sources.runId, parsed.value, index + 1));
    }
  }
  if (timed.length > 0) alignUntimedCodexToTimed(candidates);

  const emits = parseJsonl(sources.emitterJsonl, "emitter", diagnostics);
  candidates.push(...normalizeEmitterCandidates(sources.runId, emits, diagnostics));

  if (timed.length === 0 && raw.length > 0) alignEmitsToUntimedCodex(candidates);

  const stderrLines = toLines(sources.stderr);
  for (let index = 0; index < stderrLines.length; index += 1) {
    const rawLine = stderrLines[index];
    if (!rawLine.trim()) continue;
    const timestamp = rawLine.match(ISO_PREFIX)?.[1];
    const message = timestamp ? rawLine.slice(timestamp.length).trimStart() : rawLine;
    candidates.push({
      runId: sources.runId,
      cursor: 0,
      source: "stderr",
      sourceSequence: index + 1,
      capturedAt: timestamp,
      kind: "stderr",
      phase: "reported",
      agentId: "main",
      instrumentation: false,
      tags: classifyStderr(message),
      payload: { message },
      sortTime: timestamp ? Date.parse(timestamp) : Number.POSITIVE_INFINITY,
      sortPriority: 2,
    });
  }

  candidates.sort(compareCandidates);
  for (let index = 0; index < candidates.length; index += 1) {
    candidates[index].cursor = index + 1;
  }

  pairItems(candidates);
  const observations = candidates.map(toEnvelope);

  return {
    observations: Object.freeze(observations),
    diagnostics: Object.freeze(diagnostics.map((diagnostic) => Object.freeze({ ...diagnostic }))),
  };
}

/** Convenience interface for callers that only need the ordered envelopes. */
export function normalizeObservations(sources: ObservationSources): readonly ObservationEnvelope[] {
  return normalizeObservationSources(sources).observations;
}

function parseJsonl(
  input: string | readonly string[] | undefined,
  source: RawObservationSource,
  diagnostics: ObservationAdapterDiagnostic[],
): ParsedLine[] {
  return toLines(input).flatMap((raw, index) => {
    if (!raw.trim()) return [];
    try {
      const value: unknown = JSON.parse(raw);
      if (!asObject(value)) throw new Error("JSON value is not an object");
      return [{ value, raw, line: index + 1 }];
    } catch (error) {
      diagnostics.push({
        source,
        line: index + 1,
        code: "invalid_json",
        message: error instanceof Error ? error.message : "Invalid JSON",
      });
      return [{ raw, line: index + 1 }];
    }
  });
}

function codexCandidate(
  runId: string,
  event: JsonObject,
  sourceSequence: number,
  capturedAt?: string,
  elapsedMs?: number,
): MutableObservation {
  const item = asObject(event.item);
  const eventType = stringValue(event.type) ?? "unknown";
  const phase = eventType === "item.started"
    ? "started"
    : eventType === "item.completed"
      ? "completed"
      : "reported";
  const kind = stringValue(item?.type) ?? eventType;
  const command = stringValue(item?.command) ?? "";
  const instrumentation = kind === "command_execution" && EMITTER_COMMAND.test(command);
  const tags: string[] = [];
  if (instrumentation) tags.push("emitter_instrumentation");
  if (kind === "command_execution" && isManagedRuntimeGuidanceCommand(command)) {
    tags.push("runtime_workflow_guidance");
  }
  if (kind === "command_execution" && classifyVerificationCommand(command)) tags.push("test_or_build");
  if (kind === "reasoning") tags.push("non_displayable_reasoning");

  return {
    runId,
    cursor: 0,
    source: "codex",
    sourceSequence,
    capturedAt,
    elapsedMs,
    kind,
    phase,
    agentId: stringValue(event.agent_id) ?? stringValue(item?.agent_id) ?? "main",
    itemId: stringValue(item?.id),
    instrumentation,
    tags,
    payload: event,
    sortTime: capturedAt ? Date.parse(capturedAt) : sourceSequence,
    sortPriority: 0,
  };
}

function normalizeEmitterCandidates(
  runId: string,
  lines: ParsedLine[],
  diagnostics: ObservationAdapterDiagnostic[],
): MutableObservation[] {
  const result: MutableObservation[] = [];
  let previousEventOrdinal: number | undefined;
  let previousTimestamp = Number.NEGATIVE_INFINITY;

  for (let index = 0; index < lines.length; index += 1) {
    const parsed = lines[index];
    if (!parsed.value) continue;
    const event = parsed.value;
    const issues: string[] = [];
    const eventId = stringValue(event.event_id);
    const eventOrdinal = eventId?.match(/^emit-(\d+)$/)?.[1];
    const numericOrdinal = eventOrdinal ? Number(eventOrdinal) : undefined;
    if (!eventId || numericOrdinal === undefined || !Number.isSafeInteger(numericOrdinal)) {
      issues.push("event_id must use emit-NNNN form");
    } else {
      if (previousEventOrdinal !== undefined && numericOrdinal !== previousEventOrdinal + 1) {
        issues.push(`event_id must follow emit-${String(previousEventOrdinal).padStart(4, "0")} sequentially`);
      }
      previousEventOrdinal = numericOrdinal;
    }

    const capturedAt = validIso(event.timestamp);
    if (!capturedAt) {
      issues.push("timestamp must be a valid UTC ISO-8601 value");
    } else {
      const timestamp = Date.parse(capturedAt);
      if (timestamp < previousTimestamp) issues.push("timestamps must be nondecreasing in emitter order");
      previousTimestamp = Math.max(previousTimestamp, timestamp);
    }

    const rawKind = stringValue(event.kind);
    const kind = rawKind ?? "invalid_emit";
    const agentId = stringValue(event.agent_id) ?? "unknown";
    const operation = asObject(event.operation);
    if (event.schema_version !== 4) issues.push("schema_version must be 4");
    if (!rawKind || kind !== "skeleton_op") issues.push("kind must be skeleton_op");
    if (!stringValue(event.agent_id)) issues.push("agent_id is required");
    if (!operation || !stringValue(operation.op)) issues.push("operation.op is required");
    if (operation && ("intents" in operation || "content" in operation || "body" in operation)) {
      issues.push("operation must not contain intents or slot body content");
    }
    const allowed = new Set(["schema_version", "event_id", "timestamp", "kind", "agent_id", "operation"]);
    const unexpected = Object.keys(event).filter((field) => !allowed.has(field));
    if (unexpected.length > 0) issues.push(`unexpected fields: ${unexpected.join(", ")}`);

    const tags: string[] = [];
    if (issues.length > 0) {
      tags.push("invalid_emit", "non_semantic_emit");
      diagnostics.push({
        source: "emitter",
        line: parsed.line,
        code: "invalid_emit",
        message: issues.join("; "),
      });
    }
    result.push({
      runId,
      cursor: 0,
      source: "emitter",
      sourceSequence: index + 1,
      capturedAt,
      kind,
      phase: "reported",
      agentId,
      instrumentation: false,
      tags,
      payload: event,
      sortTime: capturedAt ? Date.parse(capturedAt) : Number.POSITIVE_INFINITY,
      sortPriority: 1,
    });
  }
  return result;
}

function pairItems(observations: MutableObservation[]): void {
  const starts = new Map<string, MutableObservation>();
  for (const observation of observations) {
    if (observation.source !== "codex" || !observation.itemId) continue;
    const key = `${observation.agentId}\u0000${observation.itemId}`;
    if (observation.phase === "started") {
      starts.set(key, observation);
      observation.lifecycle = { state: "unpaired_start", startedAtCursor: observation.cursor };
      continue;
    }
    if (observation.phase !== "completed") continue;
    const start = starts.get(key);
    if (!start) {
      observation.lifecycle = { state: "unpaired_completion", completedAtCursor: observation.cursor };
      continue;
    }
    const lifecycle = {
      state: "completed" as const,
      startedAtCursor: start.cursor,
      completedAtCursor: observation.cursor,
    };
    start.lifecycle = lifecycle;
    observation.lifecycle = lifecycle;
    starts.delete(key);
  }
}

function alignUntimedCodexToTimed(observations: MutableObservation[]): void {
  const codex = observations
    .filter((observation) => observation.source === "codex")
    .sort((left, right) => left.sourceSequence - right.sourceSequence);
  for (let index = 0; index < codex.length; index += 1) {
    const observation = codex[index];
    if (observation.capturedAt) continue;
    const previous = codex.slice(0, index).findLast((candidate) => Boolean(candidate.capturedAt));
    const next = codex.slice(index + 1).find((candidate) => Boolean(candidate.capturedAt));
    if (previous && next) {
      const span = Math.max(0, next.sortTime - previous.sortTime);
      const sequenceSpan = Math.max(1, next.sourceSequence - previous.sourceSequence);
      observation.sortTime = previous.sortTime
        + span * ((observation.sourceSequence - previous.sourceSequence) / sequenceSpan);
    } else if (previous) {
      observation.sortTime = previous.sortTime + Math.max(1, observation.sourceSequence - previous.sourceSequence);
    } else if (next) {
      observation.sortTime = next.sortTime - Math.max(1, next.sourceSequence - observation.sourceSequence);
    }
    observation.tags.push("receipt_timing_unavailable");
  }
}

/**
 * A raw Codex log has ordering but no receipt clock. Emitter commands echo the
 * append result, so place each explicit emit inside its native command
 * lifecycle. This preserves causal placement without inventing wall time.
 */
function alignEmitsToUntimedCodex(observations: MutableObservation[]): void {
  const instrumentationCompletions = observations.filter((observation) =>
    observation.source === "codex"
    && observation.instrumentation
    && observation.phase === "completed"
  );
  const emits = observations.filter((observation) => observation.source === "emitter");
  const grouped = new Map<number, MutableObservation[]>();

  for (const emit of emits) {
    const eventId = stringValue(emit.payload.event_id);
    const completion = eventId
      ? instrumentationCompletions.find((candidate) => {
          const item = asObject(candidate.payload.item);
          const output = stringValue(item?.aggregated_output) ?? "";
          return output.includes(eventId);
        })
      : undefined;
    if (!completion) {
      emit.tags.push("receipt_timing_unavailable");
      emit.sortTime = Number.POSITIVE_INFINITY;
      continue;
    }
    const group = grouped.get(completion.sourceSequence) ?? [];
    group.push(emit);
    grouped.set(completion.sourceSequence, group);
  }

  for (const [completionSequence, group] of grouped) {
    group.sort((left, right) => left.sourceSequence - right.sourceSequence);
    for (let index = 0; index < group.length; index += 1) {
      // Keep the native command start before, and its completion after, all
      // emits echoed by that completion.
      group[index].sortTime = completionSequence - 0.75 + ((index + 1) / (group.length + 1)) * 0.5;
      group[index].tags.push("ordered_by_emitter_command");
    }
  }
}

function classifyStderr(message: string): string[] {
  const tags: string[] = [];
  if (/rejected|denied|policy/i.test(message)) tags.push("policy_or_permission");
  if (/error|failed|exception/i.test(message)) tags.push("error");
  if (/warn/i.test(message)) tags.push("warning");
  return tags;
}

function compareCandidates(left: MutableObservation, right: MutableObservation): number {
  const leftFinite = Number.isFinite(left.sortTime);
  const rightFinite = Number.isFinite(right.sortTime);
  if (leftFinite && rightFinite && left.sortTime !== right.sortTime) return left.sortTime - right.sortTime;
  if (leftFinite !== rightFinite) return leftFinite ? -1 : 1;
  if (left.sortPriority !== right.sortPriority) return left.sortPriority - right.sortPriority;
  return left.sourceSequence - right.sourceSequence;
}

function toEnvelope(candidate: MutableObservation): ObservationEnvelope {
  const payload: Record<string, JsonValue> = {
    event: candidate.payload as JsonValue,
    sourceSequence: candidate.sourceSequence,
    receiptTimingAvailable: Boolean(candidate.capturedAt),
  };
  if (candidate.elapsedMs !== undefined) payload.elapsedMs = candidate.elapsedMs;
  if (candidate.itemId) payload.itemId = candidate.itemId;
  if (candidate.phase) payload.phase = candidate.phase;
  if (candidate.tags.length > 0) payload.tags = candidate.tags;
  if (candidate.lifecycle) payload.lifecycle = candidate.lifecycle;
  if (candidate.source === "emitter") {
    for (const field of ["event_id", "schema_version"] as const) {
      const value = candidate.payload[field];
      if (typeof value === "string" || typeof value === "number") payload[field] = value;
    }
  }

  const envelope: ObservationEnvelope = {
    id: observationId(candidate),
    runId: candidate.runId,
    cursor: candidate.cursor,
    // Raw-only Codex and un-timestamped stderr inputs have no receipt clock.
    // Epoch+ordinal is an explicit deterministic sentinel, never runtime time.
    receivedAt: candidate.capturedAt ?? new Date(candidate.sourceSequence).toISOString(),
    kind: curatorKind(candidate),
    source: curatorSource(candidate.source),
    channel: curatorChannel(candidate),
    authority: curatorAuthority(candidate),
    summary: observationSummary(candidate),
    agentId: candidate.agentId,
    status: curatorStatus(candidate),
    native: candidate.source === "codex",
    routine: candidate.instrumentation
      || candidate.tags.includes("runtime_workflow_guidance")
      || candidate.tags.includes("non_displayable_reasoning")
      || candidate.tags.includes("invalid_emit")
      || isRoutineKind(candidate.kind),
    payload,
  };
  return deepFreeze(envelope);
}

function observationId(candidate: MutableObservation): string {
  const explicit = candidate.tags.includes("invalid_emit") ? undefined : stringValue(candidate.payload.event_id);
  const suffix = explicit ?? String(candidate.sourceSequence).padStart(6, "0");
  return `obs-${candidate.source}-${suffix}`;
}

function curatorSource(source: RawObservationSource): CuratorObservationSource {
  if (source === "codex") return "native";
  if (source === "stderr") return "runner";
  return "emitter";
}

function curatorChannel(candidate: MutableObservation): "trace" | "skeleton" {
  return candidate.source === "emitter" ? "skeleton" : "trace";
}

function curatorAuthority(
  candidate: MutableObservation,
): ObservationEnvelope["authority"] {
  const kind = curatorKind(candidate);
  if (candidate.source === "emitter" || kind === "agent_message" || kind === "plan_update") {
    return "agent_expression";
  }
  if (kind === "user_message") return "user_request";
  if (kind === "file_change") return "workspace_observation";
  if (
    kind === "command"
    || kind === "test_result"
    || kind === "build_result"
    || kind === "tool_call"
  ) {
    return "execution_result";
  }
  return "runtime_diagnostic";
}

function curatorKind(candidate: MutableObservation): ObservationKind {
  if (candidate.source === "emitter") {
    if (candidate.tags.includes("invalid_emit")) return "other";
    if (candidate.kind === "skeleton_op") return "skeleton_op";
    return "other";
  }
  if (candidate.source === "stderr") return /error|failed|exception|rejected|denied/i.test(stringValue(candidate.payload.message) ?? "") ? "error" : "other";
  switch (candidate.kind) {
    case "file_change": return "file_change";
    case "command_execution": {
      const item = asObject(candidate.payload.item);
      const command = stringValue(item?.command) ?? "";
      const verificationKind = candidate.phase === "completed"
        ? classifyVerificationCommand(command)
        : undefined;
      if (verificationKind) return verificationKind;
      return "command";
    }
    case "agent_message": return "agent_message";
    case "plan_update":
    // Codex renamed plan_update to todo_list; both carry the agent's plan.
    case "todo_list": return "plan_update";
    case "web_search":
    case "mcp_tool_call":
    case "collab_tool_call":
    case "tool_call": return "tool_call";
    case "error":
    case "turn.failed": return "error";
    case "thread.started":
    case "turn.started":
    case "turn.completed": return "run_state";
    default: return "other";
  }
}

function curatorStatus(candidate: MutableObservation): ObservationStatus {
  const item = asObject(candidate.payload.item);
  const status = stringValue(item?.status);
  const exitCode = finiteNumber(item?.exit_code);
  if (status === "failed" || (exitCode !== undefined && exitCode !== 0)) return "failed";
  if (status === "in_progress") return "started";
  if (status === "completed") return "completed";
  if (status === "blocked") return "blocked";
  if (candidate.phase === "started") return "started";
  if (candidate.phase === "completed") return "completed";
  return "unknown";
}

function observationSummary(candidate: MutableObservation): string | undefined {
  if (candidate.source === "emitter") {
    const operation = asObject(candidate.payload.operation);
    const op = stringValue(operation?.op)?.replaceAll("_", " ") ?? "updated structure";
    const slotId = stringValue(operation?.slot_id);
    return slotId ? `Agent ${op}: ${slotId}.` : `Agent ${op}.`;
  }
  const item = asObject(candidate.payload.item);
  const summary = stringValue(candidate.payload.summary)
    ?? stringValue(item?.text)
    ?? stringValue(item?.message)
    ?? stringValue(candidate.payload.message)
    ?? stringValue(item?.command)
    ?? stringValue(item?.query)
    ?? todoListSummary(item);
  if (!summary) return undefined;
  return summary.length <= 280 ? summary : `${summary.slice(0, 277)}...`;
}

/** Render a codex todo_list item as prose so the plan reaches the workers. */
function todoListSummary(item: JsonObject | undefined): string | undefined {
  if (stringValue(item?.type) !== "todo_list" || !Array.isArray(item?.items)) return undefined;
  const entries = item.items.flatMap((raw) => {
    const entry = asObject(raw);
    const text = stringValue(entry?.text);
    if (!text) return [];
    return [`${entry?.completed === true ? "[done]" : "[todo]"} ${text}`];
  });
  return entries.length > 0 ? `Plan update: ${entries.join("; ")}.` : undefined;
}

function isRoutineKind(kind: string): boolean {
  return kind === "reasoning" || kind === "thread.started" || kind === "turn.started";
}

function toLines(input: string | readonly string[] | undefined): string[] {
  if (!input) return [];
  if (typeof input !== "string") return [...input];
  return input.split(/\r?\n/);
}

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function validIso(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/);
  if (!match || !Number.isFinite(Date.parse(value))) return undefined;
  const instant = new Date(value);
  const expected = match.slice(1, 7).map(Number);
  const actual = [
    instant.getUTCFullYear(),
    instant.getUTCMonth() + 1,
    instant.getUTCDate(),
    instant.getUTCHours(),
    instant.getUTCMinutes(),
    instant.getUTCSeconds(),
  ];
  if (actual.some((component, index) => component !== expected[index])) return undefined;
  return value;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const object = asObject(value);
  if (!object) return JSON.stringify(value);
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  return value;
}
