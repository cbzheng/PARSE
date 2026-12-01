/**
 * Stateful normalization for observations as a live runner receives them.
 *
 * Unlike the batch adapter, this module never sorts or revises prior output.
 * Calling one of the accept methods is the ordering decision: every accepted
 * record receives the next immutable cursor before it is returned.
 */
import type {
  EvidenceAtom,
  JsonValue,
  ObservationAuthority,
  ObservationEnvelope,
  ObservationKind,
  ObservationStatus,
} from "../storyline-curator/types";
import {
  classifyVerificationCommand,
  isManagedRuntimeGuidanceCommand,
} from "../storyline-curator/command-classification";

type JsonObject = Record<string, JsonValue>;

export type IncrementalObservationRawSource = "codex" | "emitter" | "runner" | "stderr";

export type IncrementalEvidenceAtomInput = Omit<
  EvidenceAtom,
  "observationId" | "cursor"
> & Partial<Pick<EvidenceAtom, "observationId" | "cursor">>;

export interface IncrementalCodexRecord {
  event: JsonObject;
  /** Receipt time from the runner, not a timestamp inferred from the event. */
  receivedAt: string;
  elapsedMs?: number;
  evidenceAtoms?: readonly IncrementalEvidenceAtomInput[];
}

export interface IncrementalEmitterRecord {
  event: JsonObject;
  /** Optional runner receipt time; a valid emitter timestamp is the fallback. */
  receivedAt?: string;
}

export interface IncrementalStderrRecord {
  line: string;
  receivedAt: string;
  agentId?: string;
}

/** A normalized observation synthesized by a runner rather than a native agent. */
export interface IncrementalRunnerRecord {
  receivedAt: string;
  kind: ObservationKind;
  status: ObservationStatus;
  summary: string;
  agentId: string;
  routine: boolean;
  payload: JsonValue;
  evidenceAtoms?: readonly IncrementalEvidenceAtomInput[];
}

export interface IncrementalObservationDiagnostic {
  source: IncrementalObservationRawSource;
  code:
    | "duplicate_emit"
    | "invalid_emit"
    | "invalid_received_at"
    | "unpaired_item_completion";
  message: string;
  eventId?: string;
}

export interface IncrementalObservationResult {
  observations: readonly ObservationEnvelope[];
  diagnostics: readonly IncrementalObservationDiagnostic[];
}

export interface IncrementalObservationAdapterOptions {
  runId: string;
}

interface ItemStart {
  cursor: number;
}

const EMITTER_COMMAND = /(?:storyline[_-]emit(?:ter)?(?:\.py)?|storyline-emitter)/i;
const EMIT_ID = /^emit-(\d{4,})$/;
const MILLISECOND_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const STDERR_ISO_PREFIX = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\s*/;
const EMITTER_FIELDS = new Set([
  "schema_version",
  "event_id",
  "timestamp",
  "kind",
  "agent_id",
  "operation",
]);

/**
 * A deep adapter over three runner inputs. The call order is the sole global
 * ordering contract. Duplicate emitter records are diagnosed and suppressed,
 * so reconnecting a file tail does not create a second semantic checkpoint.
 */
export class IncrementalObservationAdapter {
  readonly #runId: string;
  #cursor = 0;
  #codexSequence = 0;
  #emitterSequence = 0;
  #runnerSequence = 0;
  #stderrSequence = 0;
  #lastEmitterOrdinal = 0;
  #lastEmitterTimestamp = Number.NEGATIVE_INFINITY;
  readonly #seenEmitterIds = new Set<string>();
  readonly #itemStarts = new Map<string, ItemStart>();

  constructor(options: IncrementalObservationAdapterOptions) {
    if (!options.runId.trim()) throw new Error("runId must not be empty.");
    this.#runId = options.runId;
  }

  acceptCodex(record: IncrementalCodexRecord): IncrementalObservationResult {
    const diagnostics: IncrementalObservationDiagnostic[] = [];
    const sourceSequence = ++this.#codexSequence;
    const cursor = ++this.#cursor;
    const event = clone(record.event);
    const receivedAt = this.#receiptTime(
      "codex",
      record.receivedAt,
      undefined,
      cursor,
      diagnostics,
    );
    const item = asObject(event.item);
    const eventType = stringValue(event.type) ?? "unknown";
    const phase = eventType === "item.started"
      ? "started"
      : eventType === "item.completed"
        ? "completed"
        : "reported";
    const nativeKind = stringValue(item?.type) ?? eventType;
    const agentId = stringValue(event.agent_id)
      ?? stringValue(item?.agent_id)
      ?? "main";
    const itemId = stringValue(item?.id);
    const command = stringValue(item?.command) ?? "";
    const instrumentation = nativeKind === "command_execution"
      && EMITTER_COMMAND.test(command);
    const runtimeWorkflowGuidance = nativeKind === "command_execution"
      && isManagedRuntimeGuidanceCommand(command);
    const tags: string[] = [];
    if (instrumentation) tags.push("emitter_instrumentation");
    if (runtimeWorkflowGuidance) tags.push("runtime_workflow_guidance");
    if (nativeKind === "command_execution" && classifyVerificationCommand(command)) {
      tags.push("test_or_build");
    }
    if (nativeKind === "reasoning") tags.push("non_displayable_reasoning");

    let lifecycle: JsonObject | undefined;
    if (itemId && phase === "started") {
      lifecycle = {
        state: "unpaired_start",
        startedAtCursor: cursor,
      };
      this.#itemStarts.set(itemKey(agentId, itemId), { cursor });
    } else if (itemId && phase === "completed") {
      const key = itemKey(agentId, itemId);
      const start = this.#itemStarts.get(key);
      if (start) {
        lifecycle = {
          state: "completed",
          startedAtCursor: start.cursor,
          completedAtCursor: cursor,
        };
        this.#itemStarts.delete(key);
      } else {
        lifecycle = {
          state: "unpaired_completion",
          completedAtCursor: cursor,
        };
        diagnostics.push({
          source: "codex",
          code: "unpaired_item_completion",
          message: `Completed item ${itemId} arrived without a matching start.`,
        });
      }
    }

    const payload: JsonObject = {
      event,
      sourceSequence,
      receiptTimingAvailable: validIso(record.receivedAt) !== undefined,
      phase,
    };
    if (record.elapsedMs !== undefined && Number.isFinite(record.elapsedMs)) {
      payload.elapsedMs = record.elapsedMs;
    }
    if (itemId) payload.itemId = itemId;
    if (tags.length > 0) payload.tags = tags;
    if (lifecycle) payload.lifecycle = lifecycle;

    const id = `obs-codex-${padSequence(sourceSequence)}`;
    const kind = codexKind(nativeKind, phase, command);
    const channel = "trace" as const;
    const authority = traceAuthority(kind, "native");
    const observation: ObservationEnvelope = {
      id,
      runId: this.#runId,
      cursor,
      receivedAt,
      kind,
      source: "native",
      channel,
      authority,
      summary: codexSummary(event, item),
      agentId,
      status: codexStatus(item, phase),
      native: true,
      routine: instrumentation
        || runtimeWorkflowGuidance
        || nativeKind === "reasoning"
        || eventType === "thread.started"
        || eventType === "turn.started",
      payload,
      evidenceAtoms: record.evidenceAtoms?.map((atom) => ({
        ...clone(atom),
        observationId: id,
        cursor,
        channel,
        authority,
      })),
    };
    return result([deepFreeze(observation)], diagnostics);
  }

  acceptEmitter(record: IncrementalEmitterRecord): IncrementalObservationResult {
    const diagnostics: IncrementalObservationDiagnostic[] = [];
    const sourceSequence = ++this.#emitterSequence;
    const event = clone(record.event);
    const eventId = stringValue(event.event_id);

    if (eventId && this.#seenEmitterIds.has(eventId)) {
      diagnostics.push({
        source: "emitter",
        code: "duplicate_emit",
        eventId,
        message: `Emitter event ${eventId} was already accepted and was suppressed.`,
      });
      return result([], diagnostics);
    }
    if (eventId) this.#seenEmitterIds.add(eventId);

    const issues: string[] = [];
    const match = eventId?.match(EMIT_ID);
    if (!eventId || !match) {
      issues.push("event_id must use emit-NNNN form");
    } else {
      const ordinal = Number(match[1]);
      const expected = this.#lastEmitterOrdinal + 1;
      if (!Number.isSafeInteger(ordinal) || ordinal !== expected) {
        issues.push(`event_id must be emit-${String(expected).padStart(4, "0")}`);
      }
      if (Number.isSafeInteger(ordinal)) this.#lastEmitterOrdinal = ordinal;
    }

    if (event.schema_version !== 4) issues.push("schema_version must be 4");
    const timestamp = stringValue(event.timestamp);
    const validTimestamp = validEmitterTimestamp(timestamp);
    if (!validTimestamp) {
      issues.push("timestamp must be a UTC timestamp with millisecond precision");
    } else {
      const timestampMs = Date.parse(validTimestamp);
      if (timestampMs <= this.#lastEmitterTimestamp) {
        issues.push("timestamps must increase strictly in emitter order");
      }
      this.#lastEmitterTimestamp = Math.max(this.#lastEmitterTimestamp, timestampMs);
    }

    const kind = stringValue(event.kind);
    const agentId = stringValue(event.agent_id) ?? "unknown";
    const operation = asObject(event.operation);
    const op = stringValue(operation?.op);
    if (kind !== "skeleton_op") issues.push("kind must be skeleton_op");
    if (!stringValue(event.agent_id)) issues.push("agent_id is required");
    if (!operation || !op) issues.push("operation.op is required");
    if (operation && ("intents" in operation || "content" in operation || "body" in operation)) {
      issues.push("operation must not contain intents or slot body content");
    }
    const unexpected = Object.keys(event).filter((field) => !EMITTER_FIELDS.has(field));
    if (unexpected.length > 0) issues.push(`unexpected fields: ${unexpected.join(", ")}`);

    const cursor = ++this.#cursor;
    const receivedAt = this.#receiptTime(
      "emitter",
      record.receivedAt,
      validTimestamp,
      cursor,
      diagnostics,
    );
    const protocolValid = issues.length === 0;
    const tags = protocolValid ? [] : ["invalid_emit", "non_semantic_emit"];
    if (!protocolValid) {
      diagnostics.push({
        source: "emitter",
        code: "invalid_emit",
        eventId,
        message: issues.join("; "),
      });
    }
    const payload: JsonObject = {
      event,
      sourceSequence,
      receiptTimingAvailable: validIso(record.receivedAt) !== undefined
        || Boolean(validTimestamp),
      phase: "reported",
    };
    if (tags.length > 0) payload.tags = tags;
    for (const field of ["event_id", "schema_version"] as const) {
      const value = event[field];
      if (typeof value === "string" || typeof value === "number") payload[field] = value;
    }

    const observation: ObservationEnvelope = {
      id: protocolValid && eventId
        ? `obs-emitter-${eventId}`
        : `obs-emitter-${padSequence(sourceSequence)}`,
      runId: this.#runId,
      cursor,
      receivedAt,
      kind: protocolValid && kind === "skeleton_op"
        ? "skeleton_op"
        : "other",
      source: "emitter",
      channel: "skeleton",
      authority: "agent_expression",
      summary: protocolValid
        ? skeletonOperationSummary(operation)
        : "Invalid Skeleton emitter record.",
      agentId,
      status: "unknown",
      native: false,
      routine: !protocolValid,
      payload,
    };
    return result([deepFreeze(observation)], diagnostics);
  }

  acceptStderr(record: IncrementalStderrRecord): IncrementalObservationResult {
    if (!record.line.trim()) return result([], []);
    const diagnostics: IncrementalObservationDiagnostic[] = [];
    const sourceSequence = ++this.#stderrSequence;
    const cursor = ++this.#cursor;
    const prefix = record.line.match(STDERR_ISO_PREFIX)?.[1];
    const message = prefix
      ? record.line.slice(prefix.length).trimStart()
      : record.line;
    const receivedAt = this.#receiptTime(
      "stderr",
      record.receivedAt,
      validIso(prefix),
      cursor,
      diagnostics,
    );
    const agentId = record.agentId?.trim() || "main";
    const tags = stderrTags(message);
    const isError = tags.includes("error") || tags.includes("policy_or_permission");
    const observation: ObservationEnvelope = {
      id: `obs-stderr-${padSequence(sourceSequence)}`,
      runId: this.#runId,
      cursor,
      receivedAt,
      kind: isError ? "error" : "other",
      source: "runner",
      channel: "trace",
      authority: "runtime_diagnostic",
      summary: bounded(message),
      agentId,
      status: isError ? "failed" : "unknown",
      native: false,
      routine: false,
      payload: {
        event: { message },
        sourceSequence,
        receiptTimingAvailable: validIso(record.receivedAt) !== undefined
          || validIso(prefix) !== undefined,
        phase: "reported",
        ...(tags.length > 0 ? { tags } : {}),
      },
    };
    return result([deepFreeze(observation)], diagnostics);
  }

  acceptRunner(record: IncrementalRunnerRecord): IncrementalObservationResult {
    const diagnostics: IncrementalObservationDiagnostic[] = [];
    const sourceSequence = ++this.#runnerSequence;
    const cursor = ++this.#cursor;
    const receivedAt = this.#receiptTime(
      "runner",
      record.receivedAt,
      undefined,
      cursor,
      diagnostics,
    );
    const agentId = record.agentId.trim() || "main";
    const id = `obs-runner-${padSequence(sourceSequence)}`;
    const channel = "trace" as const;
    const authority = traceAuthority(record.kind, "runner");
    const observation: ObservationEnvelope = {
      id,
      runId: this.#runId,
      cursor,
      receivedAt,
      kind: record.kind,
      source: "runner",
      channel,
      authority,
      summary: bounded(record.summary),
      agentId,
      status: record.status,
      native: false,
      routine: record.routine,
      payload: clone(record.payload),
      evidenceAtoms: record.evidenceAtoms?.map((atom) => ({
        ...clone(atom),
        observationId: id,
        cursor,
        channel,
        authority,
      })),
    };
    return result([deepFreeze(observation)], diagnostics);
  }

  #receiptTime(
    source: IncrementalObservationRawSource,
    supplied: string | undefined,
    fallback: string | undefined,
    cursor: number,
    diagnostics: IncrementalObservationDiagnostic[],
  ): string {
    const validSupplied = validIso(supplied);
    if (supplied !== undefined && !validSupplied) {
      diagnostics.push({
        source,
        code: "invalid_received_at",
        message: `Invalid receipt timestamp ${JSON.stringify(supplied)}; a causal fallback was used.`,
      });
    }
    return validSupplied ?? fallback ?? new Date(cursor).toISOString();
  }
}

function codexKind(
  nativeKind: string,
  phase: "started" | "completed" | "reported",
  command: string,
): ObservationKind {
  switch (nativeKind) {
    case "file_change": return "file_change";
    case "command_execution": {
      const verificationKind = phase === "completed"
        ? classifyVerificationCommand(command)
        : undefined;
      if (verificationKind) return verificationKind;
      return "command";
    }
    case "agent_message": return "agent_message";
    case "plan_update": return "plan_update";
    case "web_search":
    case "mcp_tool_call":
    case "tool_call": return "tool_call";
    case "error": return "error";
    case "thread.started":
    case "turn.started":
    case "turn.completed": return "run_state";
    default: return "other";
  }
}

function codexStatus(
  item: JsonObject | undefined,
  phase: "started" | "completed" | "reported",
): ObservationStatus {
  const status = stringValue(item?.status);
  const exitCode = finiteNumber(item?.exit_code);
  if (status === "failed" || (exitCode !== undefined && exitCode !== 0)) return "failed";
  if (status === "blocked") return "blocked";
  if (status === "in_progress" || phase === "started") return "started";
  if (status === "completed" || phase === "completed") return "completed";
  return "unknown";
}

function traceAuthority(
  kind: ObservationKind,
  source: "native" | "runner",
): ObservationAuthority {
  if (kind === "user_message") return "user_request";
  if (kind === "agent_message" || kind === "plan_update") return "agent_expression";
  if (kind === "file_change") return "workspace_observation";
  if (
    kind === "command"
    || kind === "test_result"
    || kind === "build_result"
    || kind === "tool_call"
  ) {
    return "execution_result";
  }
  return source === "runner" ? "runtime_diagnostic" : "workspace_observation";
}

function skeletonOperationSummary(operation: JsonObject | undefined): string {
  const op = stringValue(operation?.op)?.replaceAll("_", " ") ?? "updated structure";
  const slot = stringValue(operation?.slot_id);
  return bounded(slot ? `Agent ${op}: ${slot}.` : `Agent ${op}.`) ?? "Agent revised its delivery structure.";
}

function codexSummary(event: JsonObject, item: JsonObject | undefined): string | undefined {
  return bounded(
    stringValue(event.summary)
      ?? stringValue(item?.text)
      ?? stringValue(item?.message)
      ?? stringValue(event.message)
      ?? stringValue(item?.command)
      ?? stringValue(item?.query),
  );
}

function stderrTags(message: string): string[] {
  const tags: string[] = [];
  if (/rejected|denied|policy/i.test(message)) tags.push("policy_or_permission");
  if (/error|failed|exception/i.test(message)) tags.push("error");
  if (/warn/i.test(message)) tags.push("warning");
  return tags;
}

function itemKey(agentId: string, itemId: string): string {
  return `${agentId}\u0000${itemId}`;
}

function padSequence(value: number): string {
  return String(value).padStart(6, "0");
}

function bounded(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.length <= 280 ? value : `${value.slice(0, 277)}...`;
}

function result(
  observations: ObservationEnvelope[],
  diagnostics: IncrementalObservationDiagnostic[],
): IncrementalObservationResult {
  return Object.freeze({
    observations: Object.freeze(observations),
    diagnostics: Object.freeze(diagnostics.map((diagnostic) => Object.freeze({ ...diagnostic }))),
  });
}

function asObject(value: JsonValue | undefined): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function finiteNumber(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function validIso(value: string | undefined): string | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) {
    return undefined;
  }
  return Number.isFinite(Date.parse(value)) ? value : undefined;
}

function validEmitterTimestamp(value: string | undefined): string | undefined {
  return value && MILLISECOND_UTC.test(value) && validIso(value) ? value : undefined;
}

function clone<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => clone(item)) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => [key, clone(nested)]),
  ) as T;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  return value;
}
