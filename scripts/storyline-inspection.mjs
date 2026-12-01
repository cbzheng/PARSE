const MAX_TRACE_SUMMARY_CODEPOINTS = 600;
const MAX_TRACE_DETAIL_CODEPOINTS = 2_000;
const MAX_TRACE_DETAILS = 8;
const MAX_FILE_PREVIEW_CODEPOINTS = 64_000;

export function buildStorylineInspection({
  runId,
  observationsText = "",
  baseline,
  semanticEvidenceIndex,
  workspaceEvidenceText = "",
}) {
  // The trace reads as the agent's own event stream: entries that exist only
  // because PARSE is watching are folded into the action that triggered them,
  // and generic "Observed <kind>" fillers are replaced by what the agent did.
  const observations = committedJsonl(observationsText)
    .filter((item) => item?.runId === runId)
    .sort((left, right) => left.cursor - right.cursor || String(left.id).localeCompare(String(right.id)));
  const collapsed = collapseObservationLifecycles(observations);
  const instrumentationIds = new Set();
  const traceEntries = collapsed.observations.flatMap((observation) => {
    const projected = projectTraceEntry(observation);
    if (projected.length && ownInstrumentation(observation)) {
      instrumentationIds.add(projected[0].id);
    }
    return projected;
  });
  markFinalAgentAnswer(traceEntries, collapsed.observations);
  joinSemanticEvidence(traceEntries, semanticEvidenceIndex, collapsed.cursorAliases);
  const evidenceByCursorAndPath = new Map();
  for (const entry of traceEntries) {
    for (const change of entry.fileChanges) {
      evidenceByCursorAndPath.set(`${entry.cursor}\u0000${change.path}`, change.evidenceAtomIds);
    }
  }

  const files = new Map();
  for (const candidate of Array.isArray(baseline?.files) ? baseline.files : []) {
    const path = safeRelativePath(candidate?.path);
    if (!path || candidate.kind === "directory" || candidate.kind === "missing") continue;
    files.set(path, {
      path,
      baseline: fileVersion(candidate, 0, "baseline", []),
      changes: [],
    });
  }
  for (const record of committedJsonl(workspaceEvidenceText)) {
    if (record?.captureStatus !== "captured") continue;
    const path = safeRelativePath(record.path);
    if (!path) continue;
    const item = files.get(path) ?? { path, changes: [] };
    const snapshot = record.after?.kind === "missing" ? record.before : record.after;
    const state = record.after?.kind === "missing" ? "deleted" : "present";
    const evidenceAtomIds = evidenceByCursorAndPath.get(`${record.cursor}\u0000${path}`) ?? [];
    item.changes.push(fileVersion(
      snapshot,
      record.cursor,
      boundedText(record.changeKind || (state === "deleted" ? "delete" : "update"), 32),
      evidenceAtomIds,
      state,
    ));
    files.set(path, item);
  }

  // Path-only native observations remain useful even if the workspace recorder
  // could not capture bytes for that event.
  for (const entry of traceEntries) {
    for (const change of entry.fileChanges) {
      const item = files.get(change.path) ?? { path: change.path, changes: [] };
      const known = item.changes.some((version) => version.cursor === entry.cursor);
      if (!known) {
        item.changes.push({
          cursor: entry.cursor,
          changeKind: change.changeKind,
          state: change.changeKind === "delete" ? "deleted" : "present",
          kind: "file",
          sizeBytes: 0,
          evidenceAtomIds: [...change.evidenceAtomIds],
        });
      }
      files.set(change.path, item);
    }
  }

  // Fold last: the file history above is keyed by the cursor that captured each
  // version, so it has to be built while every observation still has its own
  // entry.
  const presented = foldOwnInstrumentation(traceEntries, instrumentationIds);
  nameWorkspaceActions(presented);

  return {
    schemaVersion: 1,
    runId,
    throughCursor: observations.at(-1)?.cursor ?? 0,
    traceEntries: presented,
    files: [...files.values()]
      .map((file) => ({
        ...file,
        changes: file.changes.sort((left, right) => left.cursor - right.cursor),
      }))
      .sort((left, right) => left.path.localeCompare(right.path)),
  };
}

const EMITTER_SCRIPT = "storyline-emitter/scripts/storyline_emit.py";
const HOOK_TRUST_WARNING = "--dangerously-bypass-hook-trust";

/**
 * True for observations that exist only because PWR is watching the run: the
 * workspace recorder's own PostToolUse tick, the shell command that drives the
 * emitter skill (whose declaration already arrives as its own skeleton entry),
 * and the runtime's complaint about the hook we injected. The pane is read as
 * the agent's raw event stream, so listing our bookkeeping there misreports who
 * did what — and in a recent live run it was 40% of the entries, which buried
 * the work the agent actually did.
 */
function ownInstrumentation(observation) {
  if (observation?.payload?.hookEventName) return true;
  const command = observation?.payload?.event?.item?.command;
  if (typeof command === "string" && command.includes(EMITTER_SCRIPT)) return true;
  const message = observation?.payload?.event?.message ?? observation?.summary;
  return typeof message === "string" && message.includes(HOOK_TRUST_WARNING);
}

/**
 * The recorder's tick is not an event in the run; it is our observation of one.
 * Its evidence still has to reach the reader, so it moves onto the agent action
 * that triggered it. The capture hook is synchronous, so that action is always
 * the entry immediately before it.
 */
function foldOwnInstrumentation(traceEntries, instrumentationIds) {
  if (!instrumentationIds.size) return traceEntries;
  const kept = [];
  for (const entry of traceEntries) {
    if (!instrumentationIds.has(entry.id)) {
      kept.push(entry);
      continue;
    }
    const host = kept.at(-1);
    if (!host) continue;
    for (const atomId of entry.evidenceAtomIds) {
      if (host.evidenceAtomIds.length >= 64) break;
      if (!host.evidenceAtomIds.includes(atomId)) host.evidenceAtomIds.push(atomId);
    }
    host.fileChanges = dedupeFileChanges([...host.fileChanges, ...entry.fileChanges]);
  }
  return kept;
}

/**
 * Codex reports a patch as a bare `file_change` item, which left the entry
 * reading "Observed file change" — indistinguishable from something the system
 * noticed on its own. Once the capture that followed it has been folded in, the
 * entry knows which files moved, so it can say so.
 */
function nameWorkspaceActions(traceEntries) {
  for (const entry of traceEntries) {
    if (entry.summary !== defaultSummary(entry.kind) || !entry.fileChanges.length) continue;
    const paths = entry.fileChanges.map((change) => change.path);
    const kinds = new Set(entry.fileChanges.map((change) => change.changeKind));
    const verb = kinds.size === 1 && kinds.has("add") ? "Added"
      : kinds.size === 1 && kinds.has("delete") ? "Deleted"
      : "Edited";
    entry.summary = boundedText(
      paths.length <= 3
        ? `${verb} ${paths.join(", ")}`
        : `${verb} ${paths.length} files: ${paths.slice(0, 3).join(", ")}, …`,
      MAX_TRACE_SUMMARY_CODEPOINTS,
    );
  }
}

function markFinalAgentAnswer(traceEntries, observations) {
  const completedTurn = [...observations].reverse().find((observation) =>
    observation?.payload?.event?.type === "turn.completed"
  );
  if (!completedTurn) return;
  const finalAnswer = [...traceEntries].reverse().find((entry) =>
    entry.kind === "agent_message" && entry.cursor < completedTurn.cursor
  );
  if (finalAnswer) finalAnswer.isFinalAnswer = true;
}

function joinSemanticEvidence(traceEntries, evidenceIndex, cursorAliases = new Map()) {
  if (!evidenceIndex || typeof evidenceIndex !== "object" || Array.isArray(evidenceIndex)) return;
  const traceByCursor = new Map(traceEntries.map((entry) => [entry.cursor, entry]));
  for (const [sourceCursor, targetCursor] of cursorAliases) {
    const target = traceByCursor.get(targetCursor);
    if (target) traceByCursor.set(sourceCursor, target);
  }
  for (const [atomId, candidate] of Object.entries(evidenceIndex)) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    if (typeof atomId !== "string" || atomId.length === 0 || atomId.length > 160) continue;
    if (!Number.isSafeInteger(candidate.cursor) || candidate.cursor < 1) continue;
    const trace = traceByCursor.get(candidate.cursor);
    if (!trace || trace.evidenceAtomIds.includes(atomId) || trace.evidenceAtomIds.length >= 64) continue;
    trace.evidenceAtomIds.push(atomId);
    const path = safeRelativePath(candidate.locator?.path);
    if (path && String(candidate.kind).startsWith("file_")) {
      trace.fileChanges.push({
        path,
        changeKind: boundedText(candidate.changeKind || "update", 32),
        evidenceAtomIds: [atomId],
      });
      trace.fileChanges = dedupeFileChanges(trace.fileChanges);
    }
  }
}

function collapseObservationLifecycles(observations) {
  const completedByItemId = new Map();
  const startedByItemId = new Map();
  for (const observation of observations) {
    const itemId = nativeItemId(observation);
    if (!itemId) continue;
    if (observation?.payload?.phase === "completed") completedByItemId.set(itemId, observation);
    if (observation?.payload?.phase === "started") startedByItemId.set(itemId, observation);
  }
  const cursorAliases = new Map();
  const collapsed = observations.flatMap((observation) => {
    const itemId = nativeItemId(observation);
    if (itemId && observation?.payload?.phase === "started" && completedByItemId.has(itemId)) {
      cursorAliases.set(observation.cursor, completedByItemId.get(itemId).cursor);
      return [];
    }
    if (itemId && observation?.payload?.phase === "completed" && startedByItemId.has(itemId)) {
      const started = startedByItemId.get(itemId);
      const evidenceAtoms = dedupeEvidenceAtoms([
        ...(Array.isArray(started.evidenceAtoms) ? started.evidenceAtoms : []),
        ...(Array.isArray(observation.evidenceAtoms) ? observation.evidenceAtoms : []),
      ]);
      return [{ ...observation, ...(evidenceAtoms.length ? { evidenceAtoms } : {}) }];
    }
    return [observation];
  });
  return { observations: collapsed, cursorAliases };
}

function dedupeEvidenceAtoms(atoms) {
  const byId = new Map();
  for (const atom of atoms) {
    if (atom && typeof atom.id === "string" && !byId.has(atom.id)) byId.set(atom.id, atom);
  }
  return [...byId.values()];
}

function projectTraceEntry(observation) {
  if (!observation || !Number.isSafeInteger(observation.cursor) || observation.cursor < 1) return [];
  if (typeof observation.id !== "string" || !observation.id) return [];
  const atoms = Array.isArray(observation.evidenceAtoms)
    ? observation.evidenceAtoms.filter((atom) => atom && typeof atom.id === "string")
    : [];
  const item = nativeItem(observation);
  // Native Agent messages include the ordinary progress updates and the final
  // answer. Keep that authored text byte-for-byte at the inspection seam so an
  // expanded trace is a faithful record rather than another summary. Other
  // event kinds remain bounded because command output and diagnostics have
  // dedicated detail/file surfaces.
  const summary = observation.kind === "agent_message" && typeof item?.text === "string"
    ? item.text
    : boundedText(readableTraceSummary(observation, item), MAX_TRACE_SUMMARY_CODEPOINTS);
  const details = [];
  const seenDetails = new Set();
  const addDetail = (label, value) => {
    if (details.length >= MAX_TRACE_DETAILS) return;
    const text = boundedText(value, MAX_TRACE_DETAIL_CODEPOINTS);
    if (!text || text === summary) return;
    const key = `${label}\u0000${text}`;
    if (seenDetails.has(key)) return;
    seenDetails.add(key);
    details.push({ label, value: text });
  };
  for (const atom of atoms) {
    if (atom.locator?.command) addDetail("Command", atom.locator.command);
    if (atom.summary) addDetail(detailLabel(atom.kind), atom.summary);
  }
  if (item?.type === "web_search") {
    const queries = Array.isArray(item.action?.queries)
      ? item.action.queries
      : typeof item.action?.query === "string"
        ? [item.action.query]
        : [];
    for (const [index, query] of queries.slice(0, 4).entries()) addDetail(`Query ${index + 1}`, query);
  }
  if (item?.type === "command_execution") {
    addDetail("Command", item.command);
    if (Number.isSafeInteger(item.exit_code)) addDetail("Exit code", String(item.exit_code));
  }
  const fileChanges = atoms.flatMap((atom) => {
    const path = safeRelativePath(atom.locator?.path);
    if (!path || !String(atom.kind).startsWith("file_")) return [];
    return [{
      path,
      changeKind: boundedText(atom.metadata?.changeKind || "update", 32),
      evidenceAtomIds: [atom.id],
    }];
  });
  return [{
    id: observation.id,
    cursor: observation.cursor,
    observedAt: boundedText(observation.receivedAt, 80),
    kind: boundedText(observation.kind || "other", 48),
    ...(observation.status ? { status: boundedText(observation.status, 32) } : {}),
    ...(observation.agentId ? { agentId: boundedText(observation.agentId, 128) } : {}),
    source: boundedText(observation.source || "derived", 32),
    authority: boundedText(observation.authority || "runtime_diagnostic", 48),
    routine: Boolean(observation.routine),
    summary,
    evidenceAtomIds: atoms.map((atom) => atom.id).slice(0, 64),
    details,
    fileChanges: dedupeFileChanges(fileChanges),
  }];
}

function readableTraceSummary(observation, item) {
  const original = observation.summary;
  if (observation.kind === "agent_message") return original || item?.text || "Agent update";
  if (item?.type === "web_search") {
    const queries = Array.isArray(item.action?.queries)
      ? item.action.queries.filter((query) => typeof query === "string" && query.trim())
      : [];
    const query = original || item.action?.query || item.query || queries[0];
    if (typeof query === "string" && query.trim()) {
      return queries.length > 1
        ? `Searched ${queries.length} queries: ${query}`
        : `Searched for ${query}`;
    }
    return observation.status === "started" ? "Searching the web…" : "Web search completed";
  }
  if (observation.kind === "command") {
    const command = unwrapShellCommand(original || item?.command);
    if (command) {
      if (/^(Ran|Command failed)\b/u.test(command)) return command;
      return `${observation.status === "failed" ? "Command failed" : "Ran"} ${command}`;
    }
  }
  if (observation.kind === "test_result") {
    const command = unwrapShellCommand(original || item?.command);
    if (command) {
      if (/^(Checked|Check failed)\b/u.test(command)) return command;
      return `${observation.status === "failed" ? "Check failed" : "Checked"} ${command}`;
    }
  }
  if (observation.kind === "file_change" && original?.startsWith("Captured")) {
    return original.replace(/^Captured(?: the)? workspace/, "Checked workspace changes");
  }
  // The agent's own plan and the run's lifecycle both arrived as "Observed
  // other" / "Observed run state", which reads like a system note rather than
  // the agent keeping its own list.
  if (item?.type === "todo_list") {
    const steps = Array.isArray(item.items) ? item.items : [];
    if (!steps.length) return original || "Updated its plan";
    const done = steps.filter((step) => step?.completed).length;
    return `Plan: ${done} of ${steps.length} steps done`;
  }
  if (observation.kind === "run_state") {
    const type = observation?.payload?.event?.type;
    if (type === "thread.started") return "Session started";
    if (type === "turn.started") return "Turn started";
    if (type === "turn.completed") return "Turn completed";
  }
  return original || defaultSummary(observation.kind);
}

function unwrapShellCommand(value) {
  if (typeof value !== "string") return "";
  const prefix = "/bin/zsh -lc ";
  if (!value.startsWith(prefix)) return value;
  const command = value.slice(prefix.length);
  const quote = command[0];
  return (quote === "\"" || quote === "'") && command.at(-1) === quote
    ? command.slice(1, -1)
    : command;
}

function nativeItem(observation) {
  const item = observation?.payload?.event?.item;
  return item && typeof item === "object" && !Array.isArray(item) ? item : undefined;
}

function nativeItemId(observation) {
  const candidate = observation?.payload?.itemId || nativeItem(observation)?.id;
  return typeof candidate === "string" && candidate ? candidate : undefined;
}

function fileVersion(snapshot, cursor, changeKind, evidenceAtomIds, state = "present") {
  const preview = boundedRawText(snapshot?.contentExcerpt, MAX_FILE_PREVIEW_CODEPOINTS);
  return {
    cursor,
    changeKind,
    state,
    kind: boundedText(snapshot?.kind || "file", 24),
    sizeBytes: Number.isSafeInteger(snapshot?.sizeBytes) && snapshot.sizeBytes >= 0
      ? snapshot.sizeBytes
      : 0,
    ...(typeof snapshot?.mediaType === "string"
      ? { mediaType: boundedText(snapshot.mediaType, 128) }
      : {}),
    ...(preview.text !== undefined ? {
      textExcerpt: preview.text,
      textTruncated: preview.truncated || snapshot?.contentStatus === "truncated",
    } : {}),
    evidenceAtomIds: [...evidenceAtomIds],
  };
}

function dedupeFileChanges(changes) {
  const byPath = new Map();
  for (const change of changes) {
    const prior = byPath.get(change.path);
    if (!prior) byPath.set(change.path, change);
    else prior.evidenceAtomIds.push(...change.evidenceAtomIds.filter((id) => !prior.evidenceAtomIds.includes(id)));
  }
  return [...byPath.values()];
}

function committedJsonl(text) {
  if (typeof text !== "string" || !text) return [];
  const finalNewline = text.lastIndexOf("\n");
  if (finalNewline < 0) return [];
  return text.slice(0, finalNewline).split(/\r?\n/).flatMap((line) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

function safeRelativePath(value) {
  if (typeof value !== "string") return undefined;
  const path = value.trim().replaceAll("\\", "/");
  if (!path || path.startsWith("/") || path.includes("\0")) return undefined;
  if (path === ".storyline-run-root") return undefined;
  const segments = path.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return undefined;
  if (segments.some((segment) => [".git", "run", ".agents", ".codex", "node_modules"].includes(segment))) {
    return undefined;
  }
  return path;
}

function boundedText(value, maxCodePoints) {
  if (typeof value !== "string") return "";
  const normalized = value.replace(/\s+/gu, " ").trim();
  const points = [...normalized];
  return points.length <= maxCodePoints
    ? normalized
    : `${points.slice(0, Math.max(0, maxCodePoints - 1)).join("").trimEnd()}…`;
}

function boundedRawText(value, maxCodePoints) {
  if (typeof value !== "string") return { text: undefined, truncated: false };
  const normalized = value.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const points = [...normalized];
  return points.length <= maxCodePoints
    ? { text: normalized, truncated: false }
    : { text: points.slice(0, maxCodePoints).join(""), truncated: true };
}

function detailLabel(kind) {
  if (kind === "test_result") return "Test";
  if (kind === "build_result") return "Build";
  if (String(kind).startsWith("file_")) return "Workspace evidence";
  if (kind === "command_result") return "Command result";
  return "Evidence";
}

function defaultSummary(kind) {
  return `Observed ${String(kind || "other").replaceAll("_", " ")}`;
}
