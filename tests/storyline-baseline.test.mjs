import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import test from "node:test";

import { createServer } from "vite";

let baseline;
let renderer;
let server;

test.before(async () => {
  const hmrServer = createHttpServer();
  server = await createServer({ configFile: false, cacheDir: "node_modules/.vite-scripts", appType: "custom", server: { middlewareMode: true, hmr: { server: hmrServer } } });
  baseline = await server.ssrLoadModule("/src/storyline-baseline/index.ts");
  renderer = await server.ssrLoadModule("/src/storyline-renderer/index.ts");
});

test.after(async () => { await server?.close(); });

function trace(runId, cursor, overrides = {}) {
  const id = overrides.id ?? `observation-${cursor}`;
  return {
    id, runId, cursor,
    receivedAt: `2026-08-09T00:00:${String(cursor).padStart(2, "0")}.000Z`,
    kind: overrides.kind ?? "agent_message",
    source: overrides.source ?? "native",
    channel: overrides.channel ?? "trace",
    authority: overrides.authority ?? "agent_expression",
    status: overrides.status ?? "completed",
    summary: overrides.summary ?? `Agent activity ${cursor}`,
    routine: overrides.routine,
    payload: overrides.payload,
    evidenceAtoms: overrides.noEvidence ? [] : [{
      id: `evidence-${cursor}`, observationId: id, cursor,
      kind: overrides.evidenceKind ?? "agent_message",
      channel: "trace", authority: overrides.authority ?? "agent_expression",
      summary: overrides.summary ?? `Evidence ${cursor}`,
      ...(overrides.path ? { locator: { path: overrides.path } } : {}),
    }],
  };
}

function author(calls) {
  return { async summarize(request) {
    calls.push(structuredClone(request));
    const ids = request.evidence.map((item) => item.id);
    return {
      protocol: "storyline-baseline-summary-delta/v1",
      title: `Window ${request.run.fromCursor}-${request.run.toCursor}`,
      items: [
        { text: "The Agent made observable progress.", evidenceAtomIds: [ids[0]] },
        { text: "The Agent continued with another captured action.", evidenceAtomIds: [ids.at(-1)] },
      ],
    };
  } };
}

test("fixed trace windows are immutable and finish flushes the remainder", async () => {
  const calls = [];
  const processor = baseline.createBaselineProgressSummarizer({
    author: author(calls), store: new baseline.InMemoryBaselineStore(),
    auditSink: new baseline.InMemoryBaselineAuditSink(), windowEventCount: 3,
    now: () => "2026-08-09T01:00:00.000Z",
  });
  await processor.process({ type: "start_run", runId: "baseline-windows", userPrompt: "Do the work." });
  const ingest = await processor.process({
    type: "ingest_observations", runId: "baseline-windows",
    observations: Array.from({ length: 7 }, (_, index) => trace("baseline-windows", index + 1)),
  });
  assert.deepEqual(ingest.snapshot.summaries.map((card) => [card.fromCursor, card.toCursor]), [[1, 3], [4, 6]]);
  assert.equal(ingest.snapshot.pendingTraceEventCount, 1);
  const firstBefore = structuredClone(ingest.snapshot.summaries[0]);
  const finished = await processor.process({ type: "finish_run", runId: "baseline-windows" });
  assert.deepEqual(finished.snapshot.summaries.map((card) => card.eventCount), [3, 3, 1]);
  assert.deepEqual(finished.snapshot.summaries[0], firstBefore);
  assert.equal(finished.snapshot.status, "completed");
  assert.equal(calls.length, 3);
});

test("external baseline requests minimize local home-directory disclosure", async () => {
  const calls = [];
  const observation = trace("baseline-redaction", 1, {
    summary: "Read /Users/alice/private/report.md",
    path: "/Users/alice/private/report.md",
  });
  observation.evidenceAtoms[0].content = "Opened C:\\Users\\alice\\private\\report.md";
  observation.evidenceAtoms[0].locator.command = "python /home/alice/private/tool.py";
  const processor = baseline.createBaselineProgressSummarizer({
    author: author(calls), store: new baseline.InMemoryBaselineStore(),
    auditSink: new baseline.InMemoryBaselineAuditSink(), windowEventCount: 1,
  });
  await processor.process({ type: "start_run", runId: "baseline-redaction", userPrompt: "Inspect /Users/alice/private." });
  await processor.process({ type: "ingest_observations", runId: "baseline-redaction", observations: [observation] });
  const serialized = JSON.stringify(calls[0]);
  assert.doesNotMatch(serialized, /alice/);
  assert.match(serialized, /\$HOME/);
});

test("Skeleton operations update current Todo without consuming a summary event", async () => {
  const calls = [];
  const processor = baseline.createBaselineProgressSummarizer({
    author: author(calls), store: new baseline.InMemoryBaselineStore(),
    auditSink: new baseline.InMemoryBaselineAuditSink(), windowEventCount: 2,
  });
  await processor.process({ type: "start_run", runId: "baseline-todo", userPrompt: "Do the work." });
  const skeleton = trace("baseline-todo", 1, {
    kind: "skeleton_op", source: "emitter", channel: "skeleton", noEvidence: true,
    payload: { op: "initialize_skeleton", reason: "Initial plan.", slots: [
      { slot_id: "one", label: "First", purpose: "Do first work." },
      { slot_id: "two", label: "Second", purpose: "Do second work." },
      { slot_id: "three", label: "Third", purpose: "Do third work." },
    ] },
  });
  const result = await processor.process({
    type: "ingest_observations", runId: "baseline-todo",
    observations: [skeleton, trace("baseline-todo", 2), trace("baseline-todo", 3)],
  });
  assert.deepEqual(result.snapshot.todos.map((todo) => todo.label), ["First", "Second", "Third"]);
  assert.equal(result.snapshot.summaries.length, 1);
  assert.deepEqual([result.snapshot.summaries[0].fromCursor, result.snapshot.summaries[0].toCursor], [2, 3]);
});

test("out-of-window citations are rejected and repaired without excerpts", async () => {
  const calls = [];
  const audit = new baseline.InMemoryBaselineAuditSink();
  const processor = baseline.createBaselineProgressSummarizer({
    author: { async summarize(request) {
      calls.push(structuredClone(request));
      if (request.run.attempt === 1) return {
        protocol: "storyline-baseline-summary-delta/v1", title: "Bad",
        items: [
          { text: "Bad reference.", evidenceAtomIds: ["outside"] },
          { text: "Still bad.", evidenceAtomIds: ["outside"] },
        ],
      };
      return {
        protocol: "storyline-baseline-summary-delta/v1", title: "Repaired",
        items: [
          { text: "First action.", evidenceAtomIds: ["evidence-1"] },
          { text: "Second action.", evidenceAtomIds: ["evidence-2"] },
        ],
      };
    } },
    store: new baseline.InMemoryBaselineStore(), auditSink: audit, windowEventCount: 2,
  });
  await processor.process({ type: "start_run", runId: "baseline-repair", userPrompt: "Work." });
  const result = await processor.process({
    type: "ingest_observations", runId: "baseline-repair",
    observations: [trace("baseline-repair", 1), trace("baseline-repair", 2)],
  });
  assert.equal(result.snapshot.summaries[0].title, "Repaired");
  assert.equal(calls[1].run.attempt, 2);
  assert.ok(calls[1].evidence.every((item) => item.excerpt === undefined));
  assert.deepEqual(audit.records.map((record) => record.verdict), ["rejected", "accepted"]);
});

test("one bad citation cannot erase two valid summary sentences", async () => {
  const processor = baseline.createBaselineProgressSummarizer({
    author: { async summarize() {
      return {
        protocol: "storyline-baseline-summary-delta/v1",
        title: "Mostly valid summary",
        items: [
          { text: "First supported action.", evidenceAtomIds: ["evidence-1"] },
          { text: "Second supported action.", evidenceAtomIds: ["evidence-2"] },
          { text: "Unsupported action.", evidenceAtomIds: ["outside-window"] },
        ],
      };
    } },
    store: new baseline.InMemoryBaselineStore(),
    auditSink: new baseline.InMemoryBaselineAuditSink(),
    windowEventCount: 2,
  });
  await processor.process({ type: "start_run", runId: "baseline-partial", userPrompt: "Work." });
  const result = await processor.process({
    type: "ingest_observations", runId: "baseline-partial",
    observations: [trace("baseline-partial", 1), trace("baseline-partial", 2)],
  });
  assert.equal(result.snapshot.summaries[0].status, "ready");
  assert.deepEqual(
    result.snapshot.summaries[0].items.map((item) => item.text),
    ["First supported action.", "Second supported action."],
  );
});

test("baseline summaries accept one to three ordered sentences and reject a fourth", async () => {
  const calls = [];
  const processor = baseline.createBaselineProgressSummarizer({
    author: { async summarize(request) {
      calls.push(structuredClone(request));
      if (request.run.attempt === 1) return {
        protocol: "storyline-baseline-summary-delta/v1",
        title: "Too long",
        items: [
          { text: "First supported action.", evidenceAtomIds: ["evidence-1"] },
          { text: "Second supported action.", evidenceAtomIds: ["evidence-2"] },
          { text: "Third supported action.", evidenceAtomIds: ["evidence-3"] },
          { text: "Fourth supported action.", evidenceAtomIds: ["evidence-4"] },
        ],
      };
      return {
        protocol: "storyline-baseline-summary-delta/v1",
        title: "Concise ordered summary",
        items: [
          { text: "The Agent inspected the input.", evidenceAtomIds: ["evidence-1"] },
          { text: "It then produced and checked the result.", evidenceAtomIds: ["evidence-4"] },
        ],
      };
    } },
    store: new baseline.InMemoryBaselineStore(),
    auditSink: new baseline.InMemoryBaselineAuditSink(),
    windowEventCount: 4,
  });
  await processor.process({ type: "start_run", runId: "baseline-three-sentences", userPrompt: "Work." });
  const result = await processor.process({
    type: "ingest_observations", runId: "baseline-three-sentences",
    observations: Array.from({ length: 4 }, (_, index) => trace("baseline-three-sentences", index + 1)),
  });

  assert.equal(calls.length, 2, "the four-sentence proposal must be repaired");
  assert.match(calls[1].priorValidationErrors[0], /1-3 ordered summary sentences/);
  assert.deepEqual(
    result.snapshot.summaries[0].items.map((item) => item.text),
    ["The Agent inspected the input.", "It then produced and checked the result."],
  );
});

test("baseline summary prose is explicitly written for the general public", async () => {
  const { ACTIVITY_SUMMARY_PROMPT } = await server.ssrLoadModule("/src/prompts/activity-summary.ts");
  assert.match(ACTIVITY_SUMMARY_PROMPT, /general-public reader with no assumed technical knowledge/i);
  assert.match(ACTIVITY_SUMMARY_PROMPT, /plain, concrete, self-contained language/i);
  assert.match(ACTIVITY_SUMMARY_PROMPT, /never expose those IDs/i);
});

test("a one-sentence baseline summary is valid", async () => {
  const processor = baseline.createBaselineProgressSummarizer({
    author: { async summarize(request) {
      return {
        protocol: "storyline-baseline-summary-delta/v1",
        title: "One concise update",
        items: [{
          text: "The Agent created the requested report.",
          evidenceAtomIds: [request.evidence[0].id],
        }],
      };
    } },
    store: new baseline.InMemoryBaselineStore(),
    auditSink: new baseline.InMemoryBaselineAuditSink(),
    windowEventCount: 1,
  });
  await processor.process({ type: "start_run", runId: "baseline-one-sentence", userPrompt: "Work." });
  const result = await processor.process({
    type: "ingest_observations", runId: "baseline-one-sentence",
    observations: [trace("baseline-one-sentence", 1)],
  });

  assert.equal(result.snapshot.summaries[0].items.length, 1);
  assert.equal(result.snapshot.summaries[0].items[0].text, "The Agent created the requested report.");
});

test("invalid worker citations fall back to evidence-backed window sentences", async () => {
  const processor = baseline.createBaselineProgressSummarizer({
    author: { async summarize() {
      return {
        protocol: "storyline-baseline-summary-delta/v1",
        title: "Invalid worker output",
        items: [
          { text: "Unsupported first action.", evidenceAtomIds: ["observation-1"] },
          { text: "Unsupported second action.", evidenceAtomIds: ["observation-2"] },
        ],
      };
    } },
    store: new baseline.InMemoryBaselineStore(),
    auditSink: new baseline.InMemoryBaselineAuditSink(),
    windowEventCount: 2,
  });
  await processor.process({ type: "start_run", runId: "baseline-fallback", userPrompt: "Work." });
  const result = await processor.process({
    type: "ingest_observations", runId: "baseline-fallback",
    observations: [
      trace("baseline-fallback", 1, { summary: "Downloaded the borough rent table." }),
      trace("baseline-fallback", 2, { summary: "Saved the source notes file." }),
    ],
  });
  const [card] = result.snapshot.summaries;
  assert.equal(card.status, "ready");
  assert.deepEqual(card.items, [
    { text: "Downloaded the borough rent table.", evidenceAtomIds: ["evidence-1"] },
    { text: "Saved the source notes file.", evidenceAtomIds: ["evidence-2"] },
  ]);
});

test("trace events without native atoms receive citable baseline handles", async () => {
  const calls = [];
  const processor = baseline.createBaselineProgressSummarizer({
    author: author(calls),
    store: new baseline.InMemoryBaselineStore(),
    auditSink: new baseline.InMemoryBaselineAuditSink(), windowEventCount: 2,
  });
  await processor.process({ type: "start_run", runId: "baseline-empty", userPrompt: "Work." });
  const result = await processor.process({
    type: "ingest_observations", runId: "baseline-empty",
    observations: [
      trace("baseline-empty", 1, { noEvidence: true, routine: true }),
      trace("baseline-empty", 2, { noEvidence: true, routine: true }),
    ],
  });
  assert.equal(result.snapshot.summaries[0].status, "ready");
  assert.deepEqual(
    calls[0].evidence.map((item) => item.id),
    ["observation-1:baseline-trace", "observation-2:baseline-trace"],
  );
  assert.ok(calls[0].events.every((event) => event.observationId === undefined));
});

test("baseline snapshots cross the renderer source seam and reduce independently", () => {
  const snapshot = {
    schemaVersion: 1,
    runId: "baseline-renderer",
    userPrompt: "Work.",
    status: "active",
    version: 1,
    throughCursor: 30,
    startedAt: "2026-08-09T00:00:00.000Z",
    updatedAt: "2026-08-09T00:01:00.000Z",
    windowEventCount: 30,
    todos: [],
    summaries: [],
    evidenceIndex: {},
    pendingTraceEventCount: 0,
    diagnostics: [],
  };
  const event = renderer.parseStorylineStreamEvent({
    schemaVersion: 1,
    type: "baseline_snapshot",
    runId: "baseline-renderer",
    deliveryRevision: 4,
    deliveredAt: "2026-08-09T00:01:00.000Z",
    cause: "observation_window",
    baseline: snapshot,
  }, { expectedRunId: "baseline-renderer" });
  const state = renderer.reduceStorylineMessage(
    renderer.createInitialRuntimeState("baseline-renderer"),
    { kind: "event", event },
  );
  assert.deepEqual(state.baseline, snapshot);
  assert.equal(state.storyline, undefined);
  assert.equal(state.observedThroughCursor, 30);
});

test("the renderer rejects malformed baseline cards at the stream boundary", () => {
  assert.throws(() => renderer.parseStorylineStreamEvent({
    schemaVersion: 1,
    type: "baseline_snapshot",
    runId: "baseline-invalid",
    deliveryRevision: 1,
    deliveredAt: "2026-08-09T00:01:00.000Z",
    cause: "observation_window",
    baseline: {
      schemaVersion: 1,
      runId: "baseline-invalid",
      throughCursor: 2,
      windowEventCount: 30,
      pendingTraceEventCount: 0,
      todos: [],
      summaries: [{ id: "bad", items: "not-an-array" }],
      evidenceIndex: {},
    },
  }), /Todo and summary arrays/);
});
