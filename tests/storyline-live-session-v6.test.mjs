import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let createStorylineCurator;
let InMemoryCuratorStore;
let InMemoryObservationJournal;
let InMemoryStorylineDeliverySink;
let JsonlStorylineDeliverySink;
let LiveStorylineSession;
let PushObservationSource;
let createBaselineProgressSummarizer;
let InMemoryBaselineStore;
let InMemoryBaselineAuditSink;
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
  ({ createStorylineCurator, InMemoryCuratorStore } = await vite.ssrLoadModule(
    "/src/storyline-curator/index.ts",
  ));
  ({
    InMemoryObservationJournal,
    InMemoryStorylineDeliverySink,
    JsonlStorylineDeliverySink,
    LiveStorylineSession,
    PushObservationSource,
  } = await vite.ssrLoadModule("/src/storyline-live/index.ts"));
  ({
    createBaselineProgressSummarizer,
    InMemoryBaselineStore,
    InMemoryBaselineAuditSink,
  } = await vite.ssrLoadModule("/src/storyline-baseline/index.ts"));
});

after(async () => vite?.close());

const AT = "2026-08-05T00:00:00.000Z";

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function advancingTime(startedAt = AT) {
  let nowMs = Date.parse(startedAt);
  const waits = [];
  return {
    clock: { now: () => new Date(nowMs).toISOString() },
    waits,
    wait: async (milliseconds) => {
      waits.push(milliseconds);
      nowMs += milliseconds;
    },
  };
}

function contextRationaleWorker() {
  return {
    name: "live-v6-rationales",
    version: "1",
    async propose(request) {
      return {
        protocol: "storyline-rationale-delta/v1",
        summary: "No independently auditable Rationale was required by this fixture.",
        rationales: [],
        dispositions: request.signals.map((signal) => ({
          signalId: signal.id,
          disposition: "context",
          note: "The signal remains visible as context without creating a Rationale.",
        })),
      };
    },
  };
}

function unresolvedOutcomeDelta(request) {
  return {
    protocol: "storyline-outcome-delta/v1",
    summary: "Preserved material products for later semantic review.",
    outcomes: [],
    dispositions: request.facets.map((facet) => ({
      facetId: facet.id,
      class: "unresolved",
      reason: "This session fixture intentionally leaves product meaning unresolved.",
    })),
  };
}

function oneOutcomeDelta(request, slotId) {
  const facet = request.facets[0];
  assert.ok(facet, "the Outcome Worker needs one routed product facet");
  const outcomeRef = "inspectable-result";
  return {
    protocol: "storyline-outcome-delta/v1",
    summary: "Established one inspectable work product.",
    outcomes: [{
      localId: outcomeRef,
      identityRef: "",
      name: "Inspectable result",
      result: "A durable result file is available for direct review.",
      kind: "other",
      condition: "healthy",
      facetIds: [facet.id],
      evidenceIds: [...facet.evidenceIds],
      intentIds: request.intents.length > 0 ? [request.intents[0].id] : [],
      slotContributions: slotId
        ? [{ slotId, text: "Produced the durable result file for review." }]
        : [],
      presentation: {
        bindings: [{
          role: "primary",
          evidenceId: facet.evidenceIds[0],
          label: "Result file",
        }],
      },
      representations: [],
    }],
    dispositions: request.facets.map((item) => ({
      facetId: item.id,
      class: "outcome",
      outcomeRef,
      reason: "The facet establishes the durable result product.",
    })),
  };
}

function dualCurator({ clock, outcomeWorker }) {
  return createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker,
    rationaleWorker: contextRationaleWorker(),
    clock,
  });
}

function skeletonObservation(runId, cursor, operation) {
  return {
    id: `${runId}-skeleton-${cursor}`,
    runId,
    cursor,
    receivedAt: new Date(Date.parse(AT) + cursor * 1_000).toISOString(),
    kind: "skeleton_op",
    source: "emitter",
    channel: "skeleton",
    authority: "agent_expression",
    status: "completed",
    summary: "Agent updated its delivery Skeleton.",
    payload: { event: { kind: "skeleton_op", operation } },
  };
}

function resultFileObservation(runId, cursor, file = `output/result-${cursor}.txt`) {
  const observationId = `${runId}-file-${cursor}`;
  return {
    id: observationId,
    runId,
    cursor,
    receivedAt: new Date(Date.parse(AT) + cursor * 1_000).toISOString(),
    kind: "file_change",
    source: "native",
    channel: "trace",
    authority: "workspace_observation",
    status: "completed",
    summary: `Generated ${file}.`,
    evidenceAtoms: [{
      id: `${observationId}:snapshot`,
      observationId,
      cursor,
      kind: "file_snapshot",
      channel: "trace",
      authority: "workspace_observation",
      summary: `Generated ${file}.`,
      content: `result ${cursor}\n`,
      locator: {
        path: file,
        sha256: cursor.toString(16).padStart(64, "0"),
        mediaType: "text/plain",
      },
    }],
  };
}

function agentObservation(runId, cursor, summary) {
  return {
    id: `${runId}-agent-${cursor}`,
    runId,
    cursor,
    receivedAt: new Date(Date.parse(AT) + cursor * 1_000).toISOString(),
    kind: "agent_message",
    source: "native",
    channel: "trace",
    authority: "agent_expression",
    status: "progressed",
    summary,
  };
}

async function waitFor(predicate, message, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${message}.`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
}

test("schema-v6 streams an Outcome snapshot while PushObservationSource remains open", async () => {
  const runId = "live-v6-open-outcome";
  const clock = { now: () => AT };
  const curator = dualCurator({
    clock,
    outcomeWorker: {
      name: "live-v6-outcome",
      version: "1",
      async propose(request) {
        return oneOutcomeDelta(request, "delivery");
      },
    },
  });
  const sink = new InMemoryStorylineDeliverySink();
  const source = new PushObservationSource();
  const session = new LiveStorylineSession({
    curator,
    sink,
    journal: new InMemoryObservationJournal(),
    clock,
  });
  const running = session.run({
    runId,
    userPrompt: "Create one inspectable result.",
    source,
    startedAt: AT,
  });

  source.push(skeletonObservation(runId, 1, {
    op: "initialize_skeleton",
    reason: "Declare the reviewable delivery before work begins.",
    slots: [
      { slot_id: "delivery", label: "Reviewable delivery", purpose: "Provide an inspectable result." },
      { slot_id: "verification", label: "Verification", purpose: "Check the delivered result." },
      { slot_id: "handoff", label: "Handoff", purpose: "Explain how to reuse the result." },
    ],
  }));
  source.push(resultFileObservation(runId, 2, "output/result.txt"));
  source.push(skeletonObservation(runId, 3, {
    op: "mark_slot",
    slot_id: "delivery",
    status: "claimed_done",
    note: "The result file is ready for review.",
  }));

  await waitFor(
    () => sink.events.some((event) =>
      event.type === "snapshot" && event.storyline.outcomes.length === 1
    ),
    "an active Outcome snapshot",
  );
  const liveOutcome = sink.events.find((event) =>
    event.type === "snapshot" && event.storyline.outcomes.length === 1
  );
  assert.equal(liveOutcome.storyline.schemaVersion, 6);
  assert.equal(liveOutcome.storyline.designIterationId, "SLI-010");
  assert.equal(liveOutcome.storyline.run.status, "active");
  assert.equal(liveOutcome.storyline.outcomes[0].title, "Inspectable result");
  assert.equal(
    sink.events.some((event) => event.type === "status" && event.state === "draining"),
    false,
    "the semantic result must be live, not a finish-only projection",
  );

  source.close();
  const result = await running;
  assert.equal(result.finalSnapshot.outcomes.length, 1);
});

test("both mode fans one journal into independent Storyline and baseline snapshots", async () => {
  const runId = "live-v6-both-representations";
  const clock = { now: () => AT };
  const curator = dualCurator({
    clock,
    outcomeWorker: {
      name: "live-v6-both-outcome",
      version: "1",
      async propose(request) {
        return oneOutcomeDelta(request, "delivery");
      },
    },
  });
  const baseline = createBaselineProgressSummarizer({
    store: new InMemoryBaselineStore(),
    auditSink: new InMemoryBaselineAuditSink(),
    windowEventCount: 1,
    now: clock.now,
    author: {
      async summarize(request) {
        const evidenceId = request.evidence[0].id;
        return {
          protocol: "storyline-baseline-summary-delta/v1",
          title: "Captured one activity window",
          items: [
            { text: "The Agent created an inspectable result.", evidenceAtomIds: [evidenceId] },
            { text: "The captured activity is linked to its evidence.", evidenceAtomIds: [evidenceId] },
          ],
        };
      },
    },
  });
  const sink = new InMemoryStorylineDeliverySink();
  const journal = new InMemoryObservationJournal();
  const source = new PushObservationSource();
  const running = new LiveStorylineSession({ curator, baseline, sink, journal, clock }).run({
    runId,
    userPrompt: "Create one inspectable result.",
    source,
    startedAt: AT,
  });

  source.push(skeletonObservation(runId, 1, {
    op: "initialize_skeleton",
    reason: "Declare the reviewable delivery before work begins.",
    slots: [
      { slot_id: "delivery", label: "Reviewable delivery", purpose: "Provide an inspectable result." },
      { slot_id: "verification", label: "Verification", purpose: "Check the delivered result." },
      { slot_id: "handoff", label: "Handoff", purpose: "Explain how to reuse the result." },
    ],
  }));
  source.push(resultFileObservation(runId, 2, "output/both-result.txt"));
  source.close();
  const result = await running;

  assert.equal(journal.observations.length, 2, "capture must be journaled once");
  assert.equal(result.finalSnapshot.outcomes.length, 1);
  assert.equal(result.finalBaselineSnapshot.summaries.length, 1);
  assert.deepEqual(result.finalBaselineSnapshot.todos.map((todo) => todo.slotId), [
    "delivery", "verification", "handoff",
  ]);
  assert.ok(sink.events.some((event) => event.type === "snapshot"));
  assert.ok(sink.events.some((event) => event.type === "baseline_snapshot"));
  assert.deepEqual(
    sink.events.map((event) => event.deliveryRevision),
    sink.events.map((_, index) => index + 1),
  );
});

test("interval stories are grafted onto the matching baseline summary cards", async () => {
  const runId = "live-v6-wot-story-graft";
  const clock = { now: () => AT };
  const provenanceReconciler = {
    name: "live-v6-relation",
    version: "3",
    async propose(request) {
      return {
        protocol: "storyline-provenance-delta/v3",
        story: [
          { text: "The assistant produced " },
          ...request.window.entities.map((entity) => ({
            text: entity.title,
            entityId: entity.entityId,
          })),
          { text: "." },
        ],
        summary: "Narrated the window.",
        decisions: request.candidates.map((candidate) => ({
          candidateId: candidate.id,
          decision: "no_link",
          fromRevisionId: "",
          toRevisionId: "",
          role: "",
          summary: "No connection evidence in this fixture.",
          evidenceIds: [],
        })),
      };
    },
  };
  const curator = createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker: {
      name: "live-v6-graft-outcome",
      version: "1",
      async propose(request) {
        return oneOutcomeDelta(request, "delivery");
      },
    },
    rationaleWorker: contextRationaleWorker(),
    provenanceReconciler,
    intervalPolicy: { mode: "events", size: 1 },
    clock,
  });
  const baseline = createBaselineProgressSummarizer({
    store: new InMemoryBaselineStore(),
    auditSink: new InMemoryBaselineAuditSink(),
    windowEventCount: 1,
    now: clock.now,
    author: {
      async summarize(request) {
        return {
          protocol: "storyline-baseline-summary-delta/v1",
          title: "Captured one activity window",
          items: [{
            text: "The Agent created an inspectable result.",
            evidenceAtomIds: [request.evidence[0].id],
          }],
        };
      },
    },
  });
  const sink = new InMemoryStorylineDeliverySink();
  const source = new PushObservationSource();
  const running = new LiveStorylineSession({
    curator,
    baseline,
    sink,
    journal: new InMemoryObservationJournal(),
    clock,
  }).run({ runId, userPrompt: "Create one inspectable result.", source, startedAt: AT });

  source.push(skeletonObservation(runId, 1, {
    op: "initialize_skeleton",
    reason: "Declare the reviewable delivery before work begins.",
    slots: [
      { slot_id: "delivery", label: "Reviewable delivery", purpose: "Provide an inspectable result." },
      { slot_id: "verification", label: "Verification", purpose: "Check the delivered result." },
      { slot_id: "handoff", label: "Handoff", purpose: "Explain how to reuse the result." },
    ],
  }));
  source.push(resultFileObservation(runId, 2, "output/graft-result.txt"));
  source.close();
  const result = await running;

  const outcomeId = result.finalSnapshot.outcomes[0].id;
  // The curator narrated the shared window and the session grafted the story
  // onto the matching baseline card, both in the stream and in the final
  // snapshot handed back to the runner.
  const finalCard = result.finalBaselineSnapshot.summaries[0];
  assert.ok(finalCard.wotStory, "the final baseline card must carry the interval story");
  assert.ok(finalCard.wotStory.some((segment) => segment.entityId === outcomeId));
  const lastBaselineEvent = sink.events.filter((event) => event.type === "baseline_snapshot").at(-1);
  const streamedCard = lastBaselineEvent.baseline.summaries[0];
  assert.ok(streamedCard.wotStory, "the streamed baseline card must carry the interval story");
  assert.ok(streamedCard.wotStory.some((segment) => segment.entityId === outcomeId));
});

test("raw journal and activity continue while the Outcome Worker is in flight", async () => {
  const runId = "live-v6-worker-in-flight";
  const entered = deferred();
  const gate = deferred();
  const timing = advancingTime();
  const curator = dualCurator({
    clock: timing.clock,
    outcomeWorker: {
      name: "slow-live-v6-outcome",
      version: "1",
      async propose(request) {
        entered.resolve();
        await gate.promise;
        return unresolvedOutcomeDelta(request);
      },
    },
  });
  const sink = new InMemoryStorylineDeliverySink();
  const journal = new InMemoryObservationJournal();
  const source = new PushObservationSource();
  const session = new LiveStorylineSession({
    curator,
    sink,
    journal,
    clock: timing.clock,
    wait: timing.wait,
  });
  const running = session.run({
    runId,
    userPrompt: "Create one inspectable result.",
    source,
    startedAt: AT,
  });

  source.push(resultFileObservation(runId, 1));
  await entered.promise;
  source.push(agentObservation(
    runId,
    2,
    "I chose a smaller review surface because the captured result must remain inspectable.",
  ));
  source.push(agentObservation(
    runId,
    3,
    "The result is limited to the available evidence, so the handoff records that constraint.",
  ));

  await waitFor(() => journal.observations.length === 3, "raw observations to reach the journal");
  await waitFor(
    () => sink.events.filter((event) => event.type === "activity").length >= 3,
    "activity events to stream during semantic work",
  );
  assert.equal(
    sink.events.some((event) => event.type === "snapshot" && event.storyline.outcomes.length > 0),
    false,
  );
  assert.deepEqual(
    sink.events
      .filter((event) => event.type === "activity")
      .map((event) => event.cursor)
      .slice(-3),
    [1, 2, 3],
  );
  assert.equal(sink.events.findLast((event) => event.type === "activity").operational.sourceState, "open");

  gate.resolve();
  source.close();
  const result = await running;
  assert.equal(result.observationCount, 3);
  assert.deepEqual(
    sink.events.map((event) => event.deliveryRevision),
    sink.events.map((_, index) => index + 1),
  );
});

test("live backlog uses bounded intake and worker batches with visible draining status", async () => {
  const runId = "live-v6-bounded-backlog";
  const startEntered = deferred();
  const startGate = deferred();
  const outcomeRequests = [];
  const base = dualCurator({
    clock: { now: () => AT },
    outcomeWorker: {
      name: "bounded-live-v6-outcomes",
      version: "1",
      async propose(request) {
        outcomeRequests.push(structuredClone(request));
        return unresolvedOutcomeDelta(request);
      },
    },
  });
  const ingestSizes = [];
  const curator = {
    async process(command, context) {
      if (command.type === "start_run") {
        // Hold the Curator at start so the whole backlog queues behind it.
        startEntered.resolve();
        await startGate.promise;
      }
      if (command.type === "ingest_observations" && command.observations.length > 0) {
        ingestSizes.push(command.observations.length);
      }
      return base.process(command, context);
    },
  };
  const sink = new InMemoryStorylineDeliverySink();
  const journal = new InMemoryObservationJournal();
  const source = new PushObservationSource();
  const session = new LiveStorylineSession({
    curator,
    sink,
    journal,
    clock: { now: () => AT },
  });
  const running = session.run({
    runId,
    userPrompt: "Produce inspectable results.",
    source,
    startedAt: AT,
  });
  await startEntered.promise;
  for (let cursor = 1; cursor <= 13; cursor += 1) {
    source.push(resultFileObservation(runId, cursor));
  }
  source.close();
  await waitFor(
    () => journal.observations.length === 13,
    "the complete raw backlog to reach the journal while the Curator start is blocked",
  );
  startGate.resolve();

  const result = await running;
  assert.deepEqual(ingestSizes, [5, 5, 3]);
  assert.deepEqual(outcomeRequests.map((request) => request.facets.length), [12, 1]);
  assert.ok(outcomeRequests.every((request) => request.facets.length <= 12));
  const drainingWithBacklog = sink.events.filter((event) =>
    event.type === "status"
    && event.state === "draining"
    && (event.operational?.queuedObservationCount ?? 0) > 0
  );
  assert.ok(drainingWithBacklog.length > 0, "queued work must remain visible during drain");
  assert.equal(
    Math.max(...drainingWithBacklog.map((event) => event.operational.queuedObservationCount)),
    13,
  );
  assert.equal(result.observationCount, 13);
  assert.equal(result.finalSnapshot.pendingObservationCount, 0);
});

test("injected wait reaches planner nextWakeAt without creating a heartbeat observation", async () => {
  const runId = "live-v6-planner-wake";
  const timing = advancingTime();
  const requests = [];
  const workerCalled = deferred();
  const curator = dualCurator({
    clock: timing.clock,
    outcomeWorker: {
      name: "wake-live-v6-outcome",
      version: "1",
      async propose(request) {
        requests.push(structuredClone(request));
        workerCalled.resolve();
        return unresolvedOutcomeDelta(request);
      },
    },
  });
  const sink = new InMemoryStorylineDeliverySink();
  const journal = new InMemoryObservationJournal();
  const source = new PushObservationSource();
  const session = new LiveStorylineSession({
    curator,
    sink,
    journal,
    clock: timing.clock,
    wait: timing.wait,
  });
  const running = session.run({
    runId,
    userPrompt: "Create one inspectable result.",
    source,
    startedAt: AT,
  });
  source.push(resultFileObservation(runId, 1));

  await workerCalled.promise;
  source.close();
  const result = await running;
  assert.deepEqual(timing.waits, [2_000]);
  assert.equal(requests[0].run.trigger, "quiet_period");
  assert.equal(journal.observations.length, 1, "the wake-up is scheduling state, not an observation");
  assert.equal(result.observationCount, 1);
  assert.equal(result.finalSnapshot.pendingObservationCount, 0);
});

test("schema-v6 JSONL sink atomically publishes latest and reconstructs it on resume", async (t) => {
  const runId = "live-v6-jsonl";
  const directory = await mkdtemp(path.join(os.tmpdir(), "storyline-live-v6-jsonl-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const streamPath = path.join(directory, "storyline-stream.jsonl");
  const latestSnapshotPath = path.join(directory, "storyline-latest.json");
  const storyline = minimalRendererInput(runId, 2);
  const first = statusEvent(runId, 1, "running");
  const snapshot = {
    schemaVersion: 1,
    type: "snapshot",
    runId,
    deliveryRevision: 2,
    deliveredAt: AT,
    cause: "semantic_cycle",
    storyline,
  };
  const sink = new JsonlStorylineDeliverySink({ streamPath, latestSnapshotPath });
  await sink.append(first);
  await sink.append(snapshot);
  await sink.close();

  assert.deepEqual(JSON.parse(await readFile(latestSnapshotPath, "utf8")), storyline);
  assert.deepEqual(
    (await readFile(streamPath, "utf8")).trimEnd().split("\n").map(JSON.parse),
    [first, snapshot],
  );
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.includes(".tmp-")),
    [],
    "the atomic latest replacement must not leave a temporary file",
  );
  await writeFile(latestSnapshotPath, '{"stale":true}\n', "utf8");

  const resumed = new JsonlStorylineDeliverySink({
    streamPath,
    latestSnapshotPath,
    existing: "resume",
    runId,
  });
  assert.equal(await resumed.lastRevision(), 2);
  assert.deepEqual(
    JSON.parse(await readFile(latestSnapshotPath, "utf8")),
    storyline,
    "resume reconstructs latest from the last committed snapshot record",
  );
  await assert.rejects(() => resumed.append(statusEvent(runId, 2, "draining")), /greater than 2/);
  await assert.rejects(
    () => resumed.append(statusEvent("different-run", 3, "completed")),
    /not live-v6-jsonl/,
  );
  await resumed.append(statusEvent(runId, 3, "completed"));
  await resumed.close();
  assert.deepEqual(
    (await readFile(streamPath, "utf8")).trimEnd().split("\n").map(JSON.parse)
      .map((event) => event.deliveryRevision),
    [1, 2, 3],
  );
});

test("schema-v6 JSONL resume truncates a torn final record", async (t) => {
  const runId = "live-v6-torn-jsonl";
  const directory = await mkdtemp(path.join(os.tmpdir(), "storyline-live-v6-torn-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const streamPath = path.join(directory, "storyline-stream.jsonl");
  const latestSnapshotPath = path.join(directory, "storyline-latest.json");
  const first = statusEvent(runId, 1, "running");
  await writeFile(streamPath, `${JSON.stringify(first)}\n{"schemaVersion":1`, "utf8");

  const resumed = new JsonlStorylineDeliverySink({
    streamPath,
    latestSnapshotPath,
    existing: "resume",
    runId,
  });
  await resumed.append(statusEvent(runId, 2, "completed"));
  await resumed.close();
  assert.deepEqual(
    (await readFile(streamPath, "utf8")).trimEnd().split("\n").map(JSON.parse)
      .map((event) => event.deliveryRevision),
    [1, 2],
  );
});

function statusEvent(runId, deliveryRevision, state) {
  return {
    schemaVersion: 1,
    type: "status",
    runId,
    deliveryRevision,
    deliveredAt: AT,
    state,
  };
}

function minimalRendererInput(runId, deliveryRevision) {
  return {
    schemaVersion: 6,
    designIterationId: "SLI-010",
    run: {
      id: runId,
      status: "active",
      throughCursor: 0,
      deliveryRevision,
      snapshotHash: "sha256:live-v6-test",
      startedAt: AT,
      updatedAt: AT,
      curation: { mode: "full", state: "ready", acceptance: "unrun" },
    },
    intents: [],
    rationales: [],
    outcomes: [],
    moments: [],
    relations: [],
    causalRelations: [],
    lineage: [],
    skeleton: { revisions: [], currentRevision: 0 },
    evidenceIndex: {},
    diagnostics: [],
    operational: {
      pendingObservationCount: 0,
      activeSlotIds: [],
      observedThroughCursor: 0,
      queuedObservationCount: 0,
      activityCount: 0,
      phase: "caught_up",
      phaseStartedAt: AT,
      sourceState: "open",
      recentActivity: [],
    },
    workingAnswer: {
      skeletonRevision: 0,
      slots: [],
      unattributed: [],
      coverage: [],
    },
  };
}
