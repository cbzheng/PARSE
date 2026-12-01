import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const replayScript = path.join(repoRoot, "scripts", "replay-storyline-curator.mjs");
const temporaryRoots = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) =>
      fs.rm(root, { recursive: true, force: true })
    ),
  );
});

function jsonl(values) {
  return `${values.map((value) => JSON.stringify(value)).join("\n")}\n`;
}

async function fixtureRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "storyline-replay-"));
  temporaryRoots.push(root);
  const runDir = path.join(root, "run");
  await fs.mkdir(runDir);
  await fs.writeFile(
    path.join(root, "TASK.md"),
    "Build a trustworthy public-data explorer and explain its limitations.\n",
  );
  return { root, runDir };
}

function fileChangeEvent() {
  return {
    type: "item.completed",
    item: {
      id: "change-1",
      type: "file_change",
      status: "completed",
      changes: [
        { path: "project/explorer.js", kind: "update" },
        { path: "project/unchanged.js", kind: "update" },
        { path: "project/chart.png", kind: "update" },
      ],
    },
  };
}

function workspaceEvidence() {
  return [
    {
      schema_version: 1,
      evidence_sequence: 1,
      source_event_sequence: 1,
      path: "project/explorer.js",
      change_kind: "update",
      capture_status: "captured",
      before: { kind: "file", size_bytes: 20, sha256: "before-explorer" },
      after: {
        kind: "file",
        size_bytes: 48,
        sha256: "after-explorer",
        content_status: "captured",
        redaction_count: 0,
        symbol_candidates: [
          { kind: "declaration", name: "renderExplorer", line: 1 },
        ],
      },
      diff: {
        format: "bounded-line-delta",
        common_prefix_lines: 0,
        common_suffix_lines: 0,
        removed_line_count: 1,
        added_line_count: 2,
        text: "@@ -1,1 +1,2 @@\n-export const ready = false;\n+export function renderExplorer() {}\n+export const ready = true;",
        truncated: false,
      },
    },
    {
      schema_version: 1,
      evidence_sequence: 2,
      source_event_sequence: 1,
      path: "project/unchanged.js",
      change_kind: "update",
      capture_status: "captured",
      before: { kind: "file", size_bytes: 24, sha256: "same-content" },
      after: {
        kind: "file",
        size_bytes: 24,
        sha256: "same-content",
        content_status: "captured",
        redaction_count: 0,
        symbol_candidates: [
          { kind: "declaration", name: "staleMarker", line: 1 },
        ],
      },
      diff: {
        format: "bounded-line-delta",
        common_prefix_lines: 1,
        common_suffix_lines: 0,
        removed_line_count: 0,
        added_line_count: 0,
        text: "@@ -2,0 +2,0 @@",
        truncated: false,
      },
    },
    {
      schema_version: 1,
      evidence_sequence: 3,
      source_event_sequence: 1,
      path: "project/chart.png",
      change_kind: "update",
      capture_status: "captured",
      before: {
        kind: "file",
        size_bytes: 100,
        sha256: "before-chart",
        content_status: "binary",
      },
      after: {
        kind: "file",
        size_bytes: 120,
        sha256: "after-chart",
        content_status: "binary",
      },
      diff: null,
    },
  ];
}

// The Outcome answer a finished run would have recorded for the file-change
// fixture: one batch at cursor 1 holding the diff, its changed declaration,
// and the binary capture.
const recordedOutcomeFacetIds = [
  "atom-capture-000001",
  "atom-capture-000001-symbol-01",
  "atom-capture-000003",
];

function recordedOutcomeAnswer() {
  return {
    protocol: "storyline-outcome-delta/v2",
    summary: "Recorded the explorer implementation.",
    outcomes: [{
      localId: "explorer-code",
      identityRef: "",
      name: "Public-data explorer implementation",
      result: "The explorer implementation now supports public-data inspection.",
      kind: "software",
      condition: "healthy",
      changeReason: "Created the explorer implementation.",
      facetIds: [...recordedOutcomeFacetIds],
      evidenceIds: [...recordedOutcomeFacetIds],
      intentIds: ["intent-0001"],
      slotContributions: [],
      presentation: {
        title: "",
        bindings: [{
          role: "primary",
          logicalResourceId: "",
          evidenceId: "atom-capture-000001",
          label: "",
        }],
      },
      representations: [],
    }],
    identityDecisions: [],
    dispositions: recordedOutcomeFacetIds.map((facetId) => ({
      facetId,
      class: "outcome",
      outcomeRef: "explorer-code",
      reason: "The captured change belongs to the explorer implementation.",
    })),
    relations: [],
  };
}

async function runReplay({ root, runDir, recordedCalls }) {
  const args = [
    replayScript,
    "--run-dir", runDir,
    "--prompt", path.join(root, "TASK.md"),
    "--run-id", "golden-replay",
  ];
  if (recordedCalls) args.push("--recorded-calls");
  const result = await execFileAsync(process.execPath, args, {
    cwd: repoRoot,
    maxBuffer: 2 * 1024 * 1024,
  });
  return JSON.parse(result.stdout.trim());
}

test("replay CLI produces a semantic graph from recorded answers and preserves causal evidence", async () => {
  const { root, runDir } = await fixtureRoot();
  const callDir = path.join(runDir, "semantic-calls", "outcome", "outcome-0001");
  await Promise.all([
    fs.writeFile(path.join(runDir, "codex-trace.jsonl"), jsonl([fileChangeEvent()])),
    fs.writeFile(path.join(runDir, "workspace-evidence.jsonl"), jsonl(workspaceEvidence())),
    fs.mkdir(callDir, { recursive: true }),
  ]);
  await Promise.all([
    fs.writeFile(
      path.join(callDir, "request.json"),
      JSON.stringify({
        run: { throughCursor: 1, attempt: 1 },
        facets: recordedOutcomeFacetIds.map((id) => ({ id })),
      }),
    ),
    fs.writeFile(path.join(callDir, "output.json"), JSON.stringify(recordedOutcomeAnswer())),
  ]);

  const result = await runReplay({ root, runDir, recordedCalls: true });
  const graph = JSON.parse(await fs.readFile(result.output, "utf8"));
  const renderer = JSON.parse(await fs.readFile(result.rendererOutput, "utf8"));
  const audit = (await fs.readFile(result.audit, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

  assert.equal(result.degraded, false);
  assert.equal(result.semanticWorkersConfigured, true);
  assert.equal(result.curationState, "ready");
  assert.equal(result.recordedCalls.served, 1);
  assert.deepEqual(result.recordedCalls.misses, []);
  assert.deepEqual(result.recordedCalls.facetDrift, []);
  assert.equal(graph.status, "completed");
  assert.equal(graph.intents.length, 1);
  assert.equal(graph.rationales.length, 0);
  assert.equal(graph.outcomes.length, 1);
  assert.equal(graph.outcomes[0].name, "Public-data explorer implementation");
  assert.equal(renderer.run.curation.state, "ready");
  assert.equal(renderer.schemaVersion, 6);
  assert.equal(renderer.rationales.length, 0);
  assert.equal(renderer.outcomes.length, 1);
  assert.equal(renderer.outcomes[0].title, "Public-data explorer implementation");
  assert.equal(renderer.moments.some((moment) => moment.kind === "outcome_revision"), true);
  assert.equal("judgeCalls" in renderer, false);

  assert.equal(graph.evidenceAtoms.some((atom) => atom.kind === "file_snapshot"), false);
  assert.equal(
    graph.evidenceAtoms.find((atom) => atom.locator?.path === "project/explorer.js")?.kind,
    "file_diff",
  );
  const unchanged = graph.evidenceAtoms.find(
    (atom) => atom.locator?.path === "project/unchanged.js",
  );
  assert.equal(unchanged.kind, "file_change");
  assert.equal(unchanged.metadata.semanticEffect, "none");
  assert.equal(unchanged.metadata.contentDisposition, "no_effect");
  assert.equal(unchanged.content, undefined);
  assert.equal(graph.evidenceAtoms.some((atom) => atom.locator?.symbol === "staleMarker"), false);

  const binary = graph.evidenceAtoms.find(
    (atom) => atom.locator?.path === "project/chart.png",
  );
  assert.equal(binary.kind, "file_change");
  assert.equal(binary.metadata.semanticEffect, "observed_or_unknown");
  assert.equal(binary.metadata.contentDisposition, "binary_hash_only");
  assert.equal(binary.content, undefined);

  assert.deepEqual(
    graph.semanticWorkerCalls.map((call) => [call.role, call.verdict]),
    [["outcome", "accepted"]],
  );
  assert.deepEqual(
    audit.filter((entry) => entry.recordType === "curator_process").map((entry) => entry.commandType),
    ["start_run", "ingest_observations", "finish_run"],
  );
});

test("recorded-call replay refuses a directory it cannot answer from", async () => {
  const { root, runDir } = await fixtureRoot();
  await fs.writeFile(path.join(runDir, "codex-trace.jsonl"), jsonl([fileChangeEvent()]));

  await assert.rejects(
    runReplay({ root, runDir, recordedCalls: true }),
    /no recorded semantic calls/,
    "an absent call directory must fail loudly, never fall back to a live model",
  );

  // A call the run started but never got an answer for — the shape left behind
  // when a drain deadline aborts the child — is not an answer to serve.
  await fs.mkdir(path.join(runDir, "semantic-calls", "outcome", "outcome-0001"), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(runDir, "semantic-calls", "outcome", "outcome-0001", "request.json"),
    JSON.stringify({ run: { throughCursor: 1, attempt: 1 }, facets: [] }),
  );
  await assert.rejects(
    runReplay({ root, runDir, recordedCalls: true }),
    /holds no answered calls/,
  );
});

test("recorded-call replay reports the calls it could not answer instead of inventing one", async () => {
  const { root, runDir } = await fixtureRoot();
  await Promise.all([
    fs.writeFile(path.join(runDir, "codex-trace.jsonl"), jsonl([fileChangeEvent()])),
    fs.writeFile(path.join(runDir, "workspace-evidence.jsonl"), jsonl(workspaceEvidence())),
    fs.mkdir(path.join(runDir, "semantic-calls", "outcome", "outcome-0001"), { recursive: true }),
  ]);
  // Deliberately keyed to a cursor this replay never reaches: the harness must
  // account for the gap rather than serve this answer to a different batch.
  await Promise.all([
    fs.writeFile(
      path.join(runDir, "semantic-calls", "outcome", "outcome-0001", "request.json"),
      JSON.stringify({ run: { throughCursor: 9_999, attempt: 1 }, facets: [] }),
    ),
    fs.writeFile(
      path.join(runDir, "semantic-calls", "outcome", "outcome-0001", "output.json"),
      JSON.stringify({ protocol: "storyline.outcome.delta.v1", summary: "none", outcomes: [] }),
    ),
  ]);

  const result = await runReplay({ root, runDir, recordedCalls: true });

  assert.equal(result.recordedCalls.recorded, 1);
  assert.equal(result.recordedCalls.served, 0);
  assert.deepEqual(result.recordedCalls.unused, ["outcome@9999#1"]);
  assert.equal(result.outcomes, 0, "an unanswerable batch fails; it never borrows another answer");
});

test("replay CLI has an explicit deterministic degraded output when no semantic worker is configured", async () => {
  const { root, runDir } = await fixtureRoot();
  await fs.writeFile(
    path.join(runDir, "codex-trace.jsonl"),
    jsonl([{ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }]),
  );

  const result = await runReplay({ root, runDir });
  const graph = JSON.parse(await fs.readFile(result.output, "utf8"));
  const renderer = JSON.parse(await fs.readFile(result.rendererOutput, "utf8"));

  assert.equal(result.degraded, true);
  assert.equal(result.semanticWorkersConfigured, false);
  assert.equal(result.curationState, "degraded");
  assert.equal(graph.status, "completed");
  assert.ok(graph.intents.length > 0);
  assert.equal(graph.rationales.length, 0);
  assert.equal(renderer.run.curation.state, "degraded");
  assert.equal(renderer.run.curation.mode, "degraded");
});

