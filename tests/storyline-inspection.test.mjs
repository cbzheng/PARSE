import assert from "node:assert/strict";
import test from "node:test";

import { buildStorylineInspection } from "../scripts/storyline-inspection.mjs";
import {
  attachBaselineTraceAtoms,
  deriveEvidenceSourceCountsForAtoms,
  evidenceSourceLabel,
} from "../src/storyline-renderer/evidence-sources.ts";

const RUN_ID = "inspection-run";

test("inspection projects every normalized observation and reconstructs physical file history", () => {
  const observations = [
    observation(1, "agent_message", "Starting work", { routine: true }),
    observation(2, "file_change", "Added report", {
      evidenceAtoms: [fileAtom("atom-add", 2, "report/output.md", "add")],
    }),
    observation(3, "command", "Ran validation", {
      evidenceAtoms: [{
        id: "atom-command",
        observationId: "obs-3",
        cursor: 3,
        kind: "command_result",
        summary: "Validation passed",
        locator: { command: "node verify.mjs" },
      }],
    }),
    observation(4, "file_change", "Removed report", {
      evidenceAtoms: [fileAtom("atom-delete", 4, "report/output.md", "delete")],
    }),
  ].map(JSON.stringify).join("\n") + "\n";
  const workspaceEvidence = [
    workspaceRecord(2, "report/output.md", "add", {
      kind: "file",
      sizeBytes: 12,
      mediaType: "text/markdown",
      contentStatus: "captured",
      contentExcerpt: "# Report\n\nSafe preview.\n",
    }),
    workspaceRecord(4, "report/output.md", "delete", { kind: "missing", sizeBytes: 0 }, { kind: "file", sizeBytes: 12, mediaType: "text/markdown" }),
  ].map(JSON.stringify).join("\n") + "\n";

  const inspection = buildStorylineInspection({
    runId: RUN_ID,
    observationsText: observations,
    baseline: { files: [
      { path: ".storyline-run-root", kind: "file", sizeBytes: 0, mediaType: "application/octet-stream" },
      { path: "input.csv", kind: "file", sizeBytes: 20, mediaType: "text/csv" },
    ] },
    semanticEvidenceIndex: {
      "obs-3:tool-result": {
        kind: "runtime_observation",
        cursor: 3,
        summary: "Validation passed",
      },
    },
    workspaceEvidenceText: workspaceEvidence,
  });

  assert.equal(inspection.traceEntries.length, 4, "routine observations remain visible");
  assert.equal(inspection.traceEntries[0].routine, true);
  assert.deepEqual(inspection.traceEntries[2].details, [
    { label: "Command", value: "node verify.mjs" },
    { label: "Command result", value: "Validation passed" },
  ]);
  assert.deepEqual(
    inspection.traceEntries[2].evidenceAtomIds,
    ["atom-command", "obs-3:tool-result"],
    "semantic evidence derived after observation capture remains joined to its trace",
  );
  assert.deepEqual(inspection.files.map((file) => file.path), ["input.csv", "report/output.md"]);
  assert.equal(inspection.files[1].changes.at(-1).state, "deleted");
  assert.equal(inspection.files[1].changes[0].textExcerpt, "# Report\n\nSafe preview.\n");
  assert.deepEqual(
    inspection.files[1].changes.flatMap((change) => change.evidenceAtomIds),
    ["atom-add", "atom-delete"],
  );
});

test("inspection rejects unsafe and instrumentation paths", () => {
  const observations = [
    observation(1, "file_change", "Unsafe", {
      evidenceAtoms: [
        fileAtom("atom-parent", 1, "../secret.txt", "add"),
        fileAtom("atom-run", 1, "run/private.json", "add"),
      ],
    }),
  ].map(JSON.stringify).join("\n") + "\n";
  const inspection = buildStorylineInspection({ runId: RUN_ID, observationsText: observations });
  assert.deepEqual(inspection.traceEntries[0].fileChanges, []);
  assert.deepEqual(inspection.files, []);
});

test("inspection collapses native lifecycles and presents Codex activity in readable terms", () => {
  const observations = [
    observation(1, "agent_message", "I found the relevant public dataset."),
    observation(2, "tool_call", undefined, {
      status: "started",
      payload: nativeEvent("item.started", {
        id: "search-1",
        type: "web_search",
        query: "",
        action: { type: "other" },
      }, "started"),
    }),
    observation(3, "tool_call", "heat resilience government dataset", {
      status: "completed",
      payload: nativeEvent("item.completed", {
        id: "search-1",
        type: "web_search",
        query: "heat resilience government dataset",
        action: { type: "search", query: "heat resilience government dataset" },
      }, "completed"),
    }),
    observation(4, "command", "python3 analyse.py", {
      status: "completed",
      payload: nativeEvent("item.completed", {
        id: "command-1",
        type: "command_execution",
        command: "python3 analyse.py",
        exit_code: 0,
        status: "completed",
      }, "completed"),
    }),
  ].map(JSON.stringify).join("\n") + "\n";

  const inspection = buildStorylineInspection({
    runId: RUN_ID,
    observationsText: observations,
    semanticEvidenceIndex: {
      "search-start-evidence": { cursor: 2, kind: "runtime_observation" },
    },
  });

  assert.equal(inspection.traceEntries.length, 3, "a completed action replaces its empty start event");
  assert.equal(inspection.traceEntries[0].summary, "I found the relevant public dataset.");
  assert.equal(inspection.traceEntries[1].summary, "Searched for heat resilience government dataset");
  assert.deepEqual(
    inspection.traceEntries[1].evidenceAtomIds,
    ["search-start-evidence"],
    "provenance pointing at the collapsed start cursor follows the readable completed action",
  );
  assert.equal(inspection.traceEntries[2].summary, "Ran python3 analyse.py");
  assert.deepEqual(inspection.traceEntries[2].details, [
    { label: "Command", value: "python3 analyse.py" },
    { label: "Exit code", value: "0" },
  ]);
});

test("inspection preserves the complete native Agent answer instead of its bounded observation summary", () => {
  const fullAnswer = [
    "Completed the requested analysis.",
    "\n\n",
    "A".repeat(900),
    "\n\n",
    "The complete report is available in output/report.md.",
  ].join("");
  const observations = [observation(1, "agent_message", `${fullAnswer.slice(0, 277)}...`, {
    payload: nativeEvent("item.completed", {
      id: "final-answer",
      type: "agent_message",
      text: fullAnswer,
    }, "completed"),
  }), observation(2, "run_state", "Agent run state changed", {
    payload: { event: { type: "turn.completed" } },
  })].map(JSON.stringify).join("\n") + "\n";

  const inspection = buildStorylineInspection({ runId: RUN_ID, observationsText: observations });

  assert.equal(inspection.traceEntries[0].summary, fullAnswer);
  assert.equal(inspection.traceEntries[0].isFinalAnswer, true);
});

test("the agent view folds PWR's own instrumentation into the action that triggered it", () => {
  const observations = [
    observation(1, "file_change", undefined, {
      payload: nativeEvent("item.completed", {
        id: "patch-1",
        type: "file_change",
        changes: [{ path: "/abs/run-root/report/output.md", kind: "add" }],
      }, "completed"),
    }),
    {
      ...observation(2, "file_change", "Captured the workspace after apply_patch.", {
        evidenceAtoms: [fileAtom("atom-add", 2, "report/output.md", "add")],
      }),
      source: "runner",
      payload: { hookEventName: "PostToolUse", toolName: "apply_patch" },
    },
    observation(3, "command", undefined, {
      payload: nativeEvent("item.completed", {
        id: "emit-1",
        type: "command_execution",
        command: "python3 .agents/skills/storyline-emitter/scripts/storyline_emit.py mark-slot --slot-id inputs",
        exit_code: 0,
      }, "completed"),
    }),
    observation(4, "error", "`--dangerously-bypass-hook-trust` is enabled.", {}),
    observation(5, "other", undefined, {
      payload: nativeEvent("item.updated", {
        id: "todo-1",
        type: "todo_list",
        items: [{ text: "Model the costs", completed: true }, { text: "Write the report", completed: false }],
      }, "updated"),
    }),
  ].map(JSON.stringify).join("\n") + "\n";
  const workspaceEvidence = [workspaceRecord(2, "report/output.md", "add", {
    kind: "file",
    sizeBytes: 12,
    contentStatus: "captured",
    contentExcerpt: "# Report\n",
  })].map(JSON.stringify).join("\n") + "\n";

  const agent = buildStorylineInspection({
    runId: RUN_ID,
    observationsText: observations,
    workspaceEvidenceText: workspaceEvidence,
  });

  assert.deepEqual(
    agent.traceEntries.map((entry) => entry.summary),
    ["Added report/output.md", "Plan: 1 of 2 steps done"],
    "the recorder tick, the emitter command and the hook warning are ours, not the agent's",
  );
  assert.deepEqual(
    agent.traceEntries[0].evidenceAtomIds,
    ["atom-add"],
    "the capture's evidence still reaches a trace the reader can open",
  );
  assert.deepEqual(agent.traceEntries[0].fileChanges, [
    { path: "report/output.md", changeKind: "add", evidenceAtomIds: ["atom-add"] },
  ]);
});

function observation(cursor, kind, summary, extra = {}) {
  return {
    id: `obs-${cursor}`,
    runId: RUN_ID,
    cursor,
    receivedAt: `2026-08-07T00:00:0${cursor}.000Z`,
    kind,
    source: "native",
    authority: "workspace_observation",
    summary,
    ...extra,
  };
}

function fileAtom(id, cursor, path, changeKind) {
  return {
    id,
    observationId: `obs-${cursor}`,
    cursor,
    kind: "file_change",
    summary: `${changeKind} ${path}`,
    locator: { path },
    metadata: { changeKind },
  };
}

function workspaceRecord(cursor, path, changeKind, after, before = { kind: "missing", sizeBytes: 0 }) {
  return {
    captureStatus: "captured",
    evidenceSequence: cursor,
    cursor,
    path,
    changeKind,
    before,
    after,
  };
}

function nativeEvent(type, item, phase) {
  return {
    event: { type, item },
    phase,
    itemId: item.id,
  };
}

test("a baseline sentence citing a collapsed call resolves to the row that absorbed it", () => {
  // The call at cursor 4 collapsed into its result at 5; the observation at 9
  // was folded out of the trace panel altogether.
  const entries = [
    { id: "obs-1", cursor: 1, evidenceAtomIds: ["obs-1:command-result"] },
    { id: "obs-3", cursor: 5, evidenceAtomIds: ["obs-3:command-result"] },
    { id: "obs-5", cursor: 12, evidenceAtomIds: [] },
  ];
  const evidenceIndex = {
    "obs-1:command-result": { cursor: 1 },
    "obs-2:baseline-trace": { cursor: 4 },
    "obs-4:baseline-trace": { cursor: 9 },
  };
  const attached = attachBaselineTraceAtoms(entries, evidenceIndex);
  assert.deepEqual(attached[1].evidenceAtomIds, ["obs-3:command-result", "obs-2:baseline-trace"]);
  assert.deepEqual(entries[1].evidenceAtomIds, ["obs-3:command-result"], "the source rows are left alone");
  assert.equal(
    evidenceSourceLabel(deriveEvidenceSourceCountsForAtoms(["obs-2:baseline-trace"], attached, [])),
    "@ 1 trace",
  );
  // Nothing absorbed the folded observation, so its sentence still says only
  // that evidence exists.
  assert.equal(
    evidenceSourceLabel(deriveEvidenceSourceCountsForAtoms(["obs-4:baseline-trace"], attached, [])),
    "@ 1 evidence",
  );
  assert.equal(attachBaselineTraceAtoms(entries, undefined), entries);
});
