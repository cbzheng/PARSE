import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let IntervalWindowCounter;
let isTraceWindowEvent;
let SemanticBatchPlanner;
let createBaselineProgressSummarizer;
let createStorylineCurator;
let InMemoryCuratorStore;
let createEmptyRunState;
let applyProvenanceDelta;
let extractIntervalStory;
let PROVENANCE_DELTA_PROTOCOL;
let PROVENANCE_RECONCILER_PROTOCOL;
let vite;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    cacheDir: "node_modules/.vite-scripts",
    appType: "custom",
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false },
  });
  ({ IntervalWindowCounter, isTraceWindowEvent } = await vite.ssrLoadModule(
    "/src/storyline-curator/interval-window.ts",
  ));
  ({ SemanticBatchPlanner } = await vite.ssrLoadModule(
    "/src/storyline-curator/semantic-batch-planner.ts",
  ));
  ({ createBaselineProgressSummarizer } = await vite.ssrLoadModule(
    "/src/storyline-baseline/summarizer.ts",
  ));
  ({ createStorylineCurator, InMemoryCuratorStore } = await vite.ssrLoadModule(
    "/src/storyline-curator/index.ts",
  ));
  ({ createEmptyRunState } = await vite.ssrLoadModule("/src/storyline-curator/rules.ts"));
  ({
    applyProvenanceDelta,
    extractIntervalStory,
    PROVENANCE_DELTA_PROTOCOL,
    PROVENANCE_RECONCILER_PROTOCOL,
  } = await vite.ssrLoadModule("/src/storyline-curator/provenance-reconciler.ts"));
});

after(async () => vite?.close());

const RUN_ID = "interval-window-run";

function trace(cursor, second = cursor) {
  return {
    kind: "command",
    channel: "trace",
    cursor,
    receivedAt: new Date(Date.UTC(2026, 7, 5, 0, 0, second)).toISOString(),
  };
}

test("events-mode windows close at exact multiples and exclude non-window events", () => {
  const counter = new IntervalWindowCounter({ policy: { mode: "events", size: 3 } });
  const closed = [];
  closed.push(...counter.ingest(trace(1)));
  closed.push(...counter.ingest({ ...trace(2), kind: "user_message" }));
  closed.push(...counter.ingest({ ...trace(3), channel: "skeleton", kind: "skeleton_op" }));
  closed.push(...counter.ingest(trace(4)));
  assert.equal(closed.length, 0);
  closed.push(...counter.ingest(trace(5)));
  assert.deepEqual(closed, [{ ordinal: 1, fromCursor: 1, toCursor: 5, eventCount: 3 }]);
  assert.deepEqual(counter.ingest(trace(6)), []);
  const flushed = counter.flush();
  assert.deepEqual(flushed, { ordinal: 2, fromCursor: 6, toCursor: 6, eventCount: 1, open: true });
  assert.equal(counter.flush(), undefined);
  assert.equal(isTraceWindowEvent({ channel: "trace", kind: "user_message" }), false);
});

test("seconds-mode windows close lazily on the next qualifying observation", () => {
  const counter = new IntervalWindowCounter({ policy: { mode: "seconds", size: 60 } });
  assert.deepEqual(counter.ingest(trace(1, 0)), []);
  assert.deepEqual(counter.ingest(trace(2, 10)), []);
  // Arrives 70s after the window opened: closes the pending window without
  // itself, then opens the next window.
  const closed = counter.ingest(trace(3, 70));
  assert.deepEqual(closed, [{ ordinal: 1, fromCursor: 1, toCursor: 2, eventCount: 2 }]);
  assert.deepEqual(counter.flush(), {
    ordinal: 2,
    fromCursor: 3,
    toCursor: 3,
    eventCount: 1,
    open: true,
  });
});

test("a timed window closes early once it reaches its event ceiling", () => {
  // A burst of tool activity must not build a window whose baseline summary
  // request no longer fits its byte budget.
  const counter = new IntervalWindowCounter({ policy: { mode: "seconds", size: 600, maxEvents: 3 } });
  assert.deepEqual(counter.ingest(trace(1, 0)), []);
  assert.deepEqual(counter.ingest(trace(2, 1)), []);
  assert.deepEqual(counter.ingest(trace(3, 2)), [
    { ordinal: 1, fromCursor: 1, toCursor: 3, eventCount: 3 },
  ]);
  // The ceiling is part of the policy, so a resumed counter keeps applying it.
  const resumed = new IntervalWindowCounter({ state: counter.snapshot() });
  resumed.ingest(trace(4, 3));
  resumed.ingest(trace(5, 4));
  assert.deepEqual(resumed.ingest(trace(6, 5)), [
    { ordinal: 2, fromCursor: 4, toCursor: 6, eventCount: 3 },
  ]);
});

test("counter state round-trips through its serializable snapshot", () => {
  const counter = new IntervalWindowCounter({ policy: { mode: "events", size: 3 } });
  counter.ingest(trace(1));
  counter.ingest(trace(2));
  const resumed = new IntervalWindowCounter({ state: counter.snapshot() });
  assert.deepEqual(resumed.ingest(trace(3)), [
    { ordinal: 1, fromCursor: 1, toCursor: 3, eventCount: 3 },
  ]);
});

test("the refactored baseline summarizer keeps the counter's exact boundaries", async () => {
  const states = new Map();
  const summarizer = createBaselineProgressSummarizer({
    author: {
      async summarize(request) {
        return {
          protocol: "storyline-baseline-summary-delta/v1",
          title: `Window ${request.run.fromCursor}-${request.run.toCursor}`,
          items: [{ text: "Progress.", evidenceAtomIds: [request.evidence[0].id] }],
        };
      },
    },
    store: {
      async load(runId) {
        return states.get(runId) ? structuredClone(states.get(runId)) : undefined;
      },
      async save(state) {
        states.set(state.runId, structuredClone(state));
      },
    },
    auditSink: { append() {} },
    windowEventCount: 30,
  });
  await summarizer.process({ type: "start_run", runId: RUN_ID, userPrompt: "Do the task." });
  const observations = [];
  for (let cursor = 1; cursor <= 65; cursor += 1) {
    observations.push({
      id: `obs-${cursor}`,
      runId: RUN_ID,
      cursor,
      receivedAt: new Date(Date.UTC(2026, 7, 5, 0, 0, 0) + cursor * 1000).toISOString(),
      kind: "command",
      source: "native",
      channel: "trace",
      authority: "execution_result",
      status: "completed",
      summary: `Ran step ${cursor}.`,
    });
  }
  const midway = await summarizer.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations,
  });
  const finished = await summarizer.process({ type: "finish_run", runId: RUN_ID });

  const counter = new IntervalWindowCounter({ policy: { mode: "events", size: 30 } });
  const expected = observations.flatMap((observation) => counter.ingest(observation));
  const tail = counter.flush();
  assert.equal(midway.snapshot.summaries.length, expected.length);
  for (const [index, window] of expected.entries()) {
    const card = midway.snapshot.summaries[index];
    assert.equal(card.ordinal, window.ordinal);
    assert.equal(card.fromCursor, window.fromCursor);
    assert.equal(card.toCursor, window.toCursor);
    assert.equal(card.eventCount, window.eventCount);
  }
  const finalCard = finished.snapshot.summaries.at(-1);
  assert.equal(finalCard.ordinal, tail.ordinal);
  assert.equal(finalCard.fromCursor, tail.fromCursor);
  assert.equal(finalCard.toCursor, tail.toCursor);
  assert.equal(finalCard.eventCount, tail.eventCount);
  // Windows tile the trace contiguously, which the WOT board requires.
  for (let index = 1; index < finished.snapshot.summaries.length; index += 1) {
    assert.equal(
      finished.snapshot.summaries[index].fromCursor,
      finished.snapshot.summaries[index - 1].toCursor + 1,
    );
  }
});

function plannerObservation(cursor, text) {
  return {
    id: `agent-${cursor}`,
    cursor,
    receivedAt: new Date(Date.UTC(2026, 7, 5, 0, 0, cursor)).toISOString(),
    kind: "agent_message",
    channel: "trace",
    source: "native",
    summary: text,
    payload: { event: { item: { text } } },
  };
}

const DECISION_TEXT = "I chose deterministic aggregation because duplicate timestamps distort totals.";

test("interval mode fires only at closed boundaries and gates batches by boundary cursor", () => {
  const planner = new SemanticBatchPlanner({ intervalPolicy: { mode: "events", size: 2 } });
  const at = (second) => new Date(Date.UTC(2026, 7, 5, 0, 10, second)).toISOString();
  planner.ingest([plannerObservation(1, DECISION_TEXT)], at(0));
  // Debounce reasons are inert: minutes later, still no boundary, no batch.
  let plan = planner.plan(at(50));
  assert.deepEqual(plan.batches, []);
  assert.equal(plan.nextWakeAt, undefined);
  planner.ingest([plannerObservation(2, "Ran a routine directory listing.")], at(51));
  assert.deepEqual(planner.headBoundary(), {
    ordinal: 1,
    fromCursor: 1,
    toCursor: 2,
    eventCount: 2,
  });
  // A facet beyond the head boundary waits for its own window.
  planner.ingest([plannerObservation(3, DECISION_TEXT)], at(52));
  plan = planner.plan(at(53));
  assert.equal(plan.batches.length, 1);
  assert.equal(plan.batches[0].reason, "interval_boundary");
  assert.deepEqual(plan.batches[0].facets.map((facet) => facet.cursor), [1]);
  planner.settle([{
    role: "rationale",
    facetIds: plan.batches[0].facets.map((facet) => facet.id),
    status: "accepted",
  }], at(54));
  assert.deepEqual(planner.plan(at(55)).batches, []);
  planner.popHeadBoundary();
  assert.equal(planner.headBoundary(), undefined);
  // After the pop, the cursor-3 facet waits for the next boundary again.
  assert.deepEqual(planner.plan(at(60)).batches, []);
  const flushed = planner.flushBoundaries();
  assert.deepEqual(flushed, { ordinal: 2, fromCursor: 3, toCursor: 3, eventCount: 1, open: true });
  const flushedPlan = planner.plan(at(61));
  assert.equal(flushedPlan.batches.length, 1);
  assert.deepEqual(flushedPlan.batches[0].facets.map((facet) => facet.cursor), [3]);
});

function windowContext(entities) {
  return {
    ordinal: 1,
    fromCursor: 1,
    toCursor: 30,
    eventCount: 30,
    slots: [],
    entities,
    priorStories: [],
  };
}

test("extractIntervalStory salvages worker segments and falls back deterministically", () => {
  const entities = [
    {
      entityId: "outcome-1",
      revisionId: "outcome-1-r1",
      entityKind: "outcome",
      title: "Cleaned demand dataset",
      summary: "The dataset exists.",
    },
    {
      entityId: "rationale-1",
      revisionId: "rationale-1-r1",
      entityKind: "rationale",
      title: "Aggregation choice",
      summary: "Deterministic aggregation was chosen.",
    },
  ];
  const valid = new Set(["outcome-1", "rationale-1"]);
  const worker = extractIntervalStory(windowContext(entities), {
    protocol: PROVENANCE_DELTA_PROTOCOL,
    story: [
      { text: "Built the " },
      { text: "cleaned dataset", entityId: "outcome-1" },
      { text: "linked nowhere", entityId: "unknown-entity" },
      { text: "   " },
    ],
    summary: "s",
    decisions: [],
  }, valid);
  assert.equal(worker.origin, "worker");
  assert.deepEqual(worker.story, [
    { text: "Built the " },
    { text: "cleaned dataset", entityId: "outcome-1", revisionId: "outcome-1-r1" },
    { text: "linked nowhere" },
  ]);

  const fallback = extractIntervalStory(windowContext(entities), undefined, valid);
  assert.equal(fallback.origin, "fallback");
  const linked = fallback.story.filter((segment) => segment.entityId);
  assert.deepEqual(linked.map((segment) => segment.entityId), ["outcome-1", "rationale-1"]);

  assert.equal(extractIntervalStory(windowContext([]), undefined, valid), undefined);
});

test("a story segment tagged with a revision id resolves to its entity", () => {
  // Observed with a real worker: the decisions below the story are addressed by
  // revision, so the model sometimes tags the narrative the same way. Dropping
  // those links would send an otherwise good story to the fallback.
  const entities = [{
    entityId: "outcome-1",
    revisionId: "outcome-1-r2",
    entityKind: "outcome",
    title: "Cleaned demand dataset",
    summary: "The dataset exists.",
  }];
  const story = extractIntervalStory(
    windowContext(entities),
    {
      protocol: PROVENANCE_DELTA_PROTOCOL,
      story: [
        { text: "Rebuilt the " },
        { text: "cleaned dataset", entityId: "outcome-1-r1" },
        { text: " from the raw feed." },
      ],
      summary: "s",
      decisions: [],
    },
    new Set(["outcome-1"]),
    new Map([["outcome-1-r1", "outcome-1"], ["outcome-1-r2", "outcome-1"]]),
  );
  assert.equal(story.origin, "worker");
  // The revision the worker named wins over the window's latest revision.
  assert.deepEqual(story.story[1], {
    text: "cleaned dataset",
    entityId: "outcome-1",
    revisionId: "outcome-1-r1",
  });
});

test("a link whose endpoints are not named by the story is demoted to relation debt", () => {
  const state = createEmptyRunState(RUN_ID, "Build a report.", "2026-08-05T00:00:00.000Z");
  state.lastCursor = 30;
  const revision = (entityKind, entityId, revisionId) => ({
    entityKind,
    entityId,
    revisionId,
    title: entityId,
    summary: `${entityId} exists.`,
    ordinal: 1,
    evidenceIds: [],
    resourceIds: [],
    observationIds: [],
  });
  const request = {
    protocol: PROVENANCE_RECONCILER_PROTOCOL,
    run: { id: RUN_ID, trigger: "interval_boundary", attempt: 1, throughCursor: 30 },
    revisions: [
      revision("rationale", "rationale-1", "rationale-1-r1"),
      revision("outcome", "outcome-1", "outcome-1-r1"),
    ],
    evidence: [],
    resources: [],
    observations: [],
    hints: [],
    candidates: [{
      id: "candidate-1",
      leftRevisionId: "rationale-1-r1",
      rightRevisionId: "outcome-1-r1",
      allowedRoles: ["insight", "constraint", "validation"],
      evidenceIds: ["atom-shared"],
      signals: ["shared_evidence"],
      hintIds: [],
      candidateReason: "Shared evidence.",
    }],
  };
  const delta = {
    protocol: PROVENANCE_DELTA_PROTOCOL,
    story: [],
    summary: "Linked the pair.",
    decisions: [{
      candidateId: "candidate-1",
      decision: "link",
      fromRevisionId: "rationale-1-r1",
      toRevisionId: "outcome-1-r1",
      role: "insight",
      summary: "The choice shaped the dataset.",
      evidenceIds: ["atom-shared"],
    }],
  };
  const demoted = applyProvenanceDelta(state, structuredClone(request), structuredClone(delta), {
    storyEntityIds: new Set(["outcome-1"]),
  });
  assert.deepEqual(demoted, { accepted: 0, deferred: 0, rejected: 1, undecided: 0, diagnostics: [] });
  assert.equal(state.causalRelations.length, 0);
  assert.equal(state.provenanceRelationDebt.length, 1);
  assert.match(state.provenanceRelationDebt[0].reason, /named in the interval story/);
});
