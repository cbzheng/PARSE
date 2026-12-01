import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let createStorylineCurator;
let InMemoryCuratorStore;
let InMemoryObservationJournal;
let InMemoryStorylineDeliverySink;
let InMemoryObservationSource;
let LiveStorylineSession;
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
  ({ createStorylineCurator, InMemoryCuratorStore } =
    await vite.ssrLoadModule("/src/storyline-curator/index.ts"));
  ({
    InMemoryObservationJournal,
    InMemoryStorylineDeliverySink,
    InMemoryObservationSource,
    LiveStorylineSession,
  } = await vite.ssrLoadModule("/src/storyline-live/index.ts"));
});

after(async () => vite?.close());

const RUN_ID = "live-skeleton-v5";
const AT = "2026-08-01T00:00:00.000Z";

/** Scripted workers: record every request and establish no semantics unless told to. */
function recordingWorkers(outcomeDelta = emptyOutcomeDelta) {
  const outcomeRequests = [];
  const rationaleRequests = [];
  return {
    outcomeRequests,
    rationaleRequests,
    outcomeWorker: {
      name: "scripted-outcome",
      version: "1",
      async propose(request) {
        outcomeRequests.push(structuredClone(request));
        return outcomeDelta(request);
      },
    },
    rationaleWorker: {
      name: "scripted-rationale",
      version: "1",
      async propose(request) {
        rationaleRequests.push(structuredClone(request));
        return {
          protocol: "storyline-rationale-delta/v1",
          summary: "No independently auditable Rationale was supplied.",
          rationales: [],
          dispositions: request.signals.map((signal) => ({
            signalId: signal.id,
            disposition: "context",
            note: "The signal remains visible as context.",
          })),
        };
      },
    },
  };
}

function emptyOutcomeDelta(request) {
  return {
    protocol: "storyline-outcome-delta/v1",
    summary: "No independent product was established.",
    outcomes: [],
    dispositions: request.facets.map((facet) => ({
      facetId: facet.id,
      class: "context",
      reason: "The fixture establishes no product from this facet.",
    })),
  };
}

test("live session streams Skeleton testimony before artifact-backed semantic completion", async () => {
  const atomId = "evidence-live-report";
  const workers = recordingWorkers((request) => {
    const facet = request.facets[0];
    assert.ok(facet, "the Outcome Worker needs the checked result as a product facet");
    return {
      protocol: "storyline-outcome-delta/v1",
      summary: "Attached the checked delivery.",
      outcomes: [{
        localId: "report",
        identityRef: "",
        name: "Reviewable result",
        result: "The reviewable result passed its browser check.",
        kind: "webpage",
        condition: "healthy",
        facetIds: [facet.id],
        evidenceIds: [...facet.evidenceIds],
        intentIds: [request.intents[0].id],
        slotContributions: [{
          slotId: "deliver",
          text: "The delivery now provides a browser-checked result that can be reviewed directly.",
        }],
        presentation: {
          bindings: [{ role: "primary", evidenceId: facet.evidenceIds[0], label: "Checked page" }],
        },
        representations: [],
      }],
      dispositions: request.facets.map((item) => ({
        facetId: item.id,
        class: "outcome",
        outcomeRef: "report",
        reason: "The checked page establishes the delivery.",
      })),
    };
  });
  const curator = createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker: workers.outcomeWorker,
    rationaleWorker: workers.rationaleWorker,
    clock: { now: () => AT },
  });
  const sink = new InMemoryStorylineDeliverySink();
  const journal = new InMemoryObservationJournal();
  const source = new InMemoryObservationSource([
    {
      id: "obs-skeleton",
      runId: RUN_ID,
      cursor: 1,
      receivedAt: "2026-08-01T00:00:01.000Z",
      kind: "skeleton_op",
      source: "emitter",
      channel: "skeleton",
      authority: "agent_expression",
      status: "unknown",
      payload: { event: { schema_version: 4, event_id: "emit-0001", timestamp: "2026-08-01T00:00:01.000Z", kind: "skeleton_op", agent_id: "main", operation: {
        op: "initialize_skeleton",
        reason: "Declare expected work before evidence arrives.",
        slots: [
          { slot_id: "inspect", label: "Inspect evidence", purpose: "Understand available evidence." },
          { slot_id: "evaluate", label: "Evaluate result", purpose: "Check the central result." },
          { slot_id: "deliver", label: "Deliver review", purpose: "Provide a reviewable result." },
        ],
      } } },
    },
    {
      id: "obs-artifact",
      runId: RUN_ID,
      cursor: 2,
      receivedAt: "2026-08-01T00:00:02.000Z",
      kind: "test_result",
      source: "native",
      channel: "trace",
      authority: "workspace_observation",
      status: "completed",
      summary: "Browser validation completed.",
      evidenceAtoms: [{
        id: atomId,
        observationId: "obs-artifact",
        cursor: 2,
        channel: "trace",
        authority: "workspace_observation",
        kind: "test_result",
        summary: "Browser validation completed.",
        locator: { path: "site/index.html" },
        metadata: { exactEventVersion: true },
      }],
    },
  ]);
  const session = new LiveStorylineSession({
    curator,
    sink,
    journal,
    clock: { now: () => AT },
  });

  const result = await session.run({
    runId: RUN_ID,
    userPrompt: "Give me a reviewable checked result.",
    source,
    startedAt: AT,
  });

  const snapshots = sink.events.filter((event) => event.type === "snapshot");
  assert.ok(snapshots.length >= 3);
  assert.ok(snapshots.some((event) =>
    event.storyline.skeleton.currentRevision === 1
    && event.storyline.workingAnswer.slots.every((slot) => slot.evidenceState === "empty")
  ));
  const final = snapshots.at(-1).storyline;
  assert.equal(final.schemaVersion, 6);
  assert.equal(final.designIterationId, "SLI-010");
  assert.equal(final.workingAnswer.slots.find((slot) => slot.slotId === "deliver").evidenceState, "evidenced");
  assert.equal(final.workingAnswer.slots.find((slot) => slot.slotId === "deliver").outcomes.length, 1);
  const semanticSnapshotIndex = sink.events.findIndex((event) =>
    event.type === "snapshot"
    && event.storyline.workingAnswer.slots.some((slot) =>
      slot.slotId === "deliver"
      && slot.outcomes.length === 1
      && slot.accountRevisions?.length === 1
    )
  );
  const terminalStatusIndex = sink.events.findIndex((event) =>
    event.type === "status"
    && ["completed", "degraded", "failed"].includes(event.state)
  );
  assert.ok(semanticSnapshotIndex >= 0, "Outcome and account must stream as an intermediate snapshot");
  assert.ok(
    semanticSnapshotIndex < terminalStatusIndex,
    "semantic cards must arrive before the terminal run status",
  );
  assert.equal(workers.outcomeRequests.length, 1);
  assert.equal(result.state, "completed");
  assert.deepEqual(sink.events.map((event) => event.deliveryRevision),
    sink.events.map((_, index) => index + 1));
});

test("operational-only diagnostics stay visible in live activity without degrading semantics", async () => {
  const workers = recordingWorkers();
  const curator = createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker: workers.outcomeWorker,
    rationaleWorker: workers.rationaleWorker,
    clock: { now: () => AT },
  });
  const sink = new InMemoryStorylineDeliverySink();
  const source = new InMemoryObservationSource([{
    id: "obs-cache-warning",
    runId: RUN_ID,
    cursor: 1,
    receivedAt: "2026-08-01T00:00:01.000Z",
    kind: "error",
    source: "native",
    channel: "trace",
    authority: "workspace_observation",
    status: "completed",
    summary: "ERROR codex_models_manager::manager: failed to renew cache TTL: missing field `supports_reasoning_summaries`.",
    routine: false,
  }]);
  const session = new LiveStorylineSession({
    curator,
    sink,
    journal: new InMemoryObservationJournal(),
    clock: { now: () => AT },
  });

  const result = await session.run({
    runId: RUN_ID,
    userPrompt: "Give me a reviewable result.",
    source,
    startedAt: AT,
  });
  const activity = sink.events.find((event) =>
    event.type === "activity" && event.operational.recentActivity.some((item) =>
      item.summary.includes("cache TTL")
    )
  );
  assert.ok(activity, "The diagnostic should remain inspectable in Other Activity");
  assert.equal(result.state, "completed");
  assert.equal(result.finalSnapshot.pendingObservationCount, 0);
  assert.deepEqual(result.finalSnapshot.evidenceAtoms, []);
  assert.equal(workers.outcomeRequests.length, 0, "an operational notice must not reach the Outcome Worker");
  assert.equal(workers.rationaleRequests.length, 0, "an operational notice must not reach the Rationale Worker");
});

test("semantic drain deadline aborts a curator invocation that ignores cancellation", async () => {
  const never = new Promise(() => undefined);
  const runId = `${RUN_ID}-drain-timeout`;
  const workers = recordingWorkers();
  const curator = createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker: { name: "never-outcome", version: "1", async propose() { return never; } },
    rationaleWorker: workers.rationaleWorker,
    clock: { now: () => AT },
  });
  const sink = new InMemoryStorylineDeliverySink();
  const session = new LiveStorylineSession({
    curator,
    sink,
    journal: new InMemoryObservationJournal(),
    clock: { now: () => AT },
    drainTimeoutMs: 25,
  });

  await assert.rejects(session.run({
    runId,
    userPrompt: "Give me one checked result.",
    source: new InMemoryObservationSource([{
      id: "obs-never-file",
      runId,
      cursor: 1,
      receivedAt: "2026-08-01T00:00:01.000Z",
      kind: "file_change",
      source: "native",
      channel: "trace",
      authority: "workspace_observation",
      status: "completed",
      summary: "Generated output/result.json.",
      evidenceAtoms: [{
        id: "atom-never-file",
        observationId: "obs-never-file",
        cursor: 1,
        kind: "file_snapshot",
        channel: "trace",
        authority: "workspace_observation",
        summary: "Generated output/result.json.",
        locator: { path: "output/result.json", sha256: "e".repeat(64), mediaType: "application/json" },
      }],
    }]),
    startedAt: AT,
  }), /Semantic drain exceeded 25ms/);
  assert.equal(sink.events.at(-1).type, "status");
  assert.equal(sink.events.at(-1).state, "failed");
});

test("a timed-out dual-worker drain never saves a completed Curator state", async () => {
  const runId = `${RUN_ID}-dual-drain-timeout`;
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "slow-outcome",
      version: "1",
      async propose(request) {
        // Deliberately ignore the host AbortSignal to exercise the post-cycle
        // guard in the Curator/coordinator boundary.
        await new Promise((resolve) => setTimeout(resolve, 80));
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "No independent product was established.",
          outcomes: [],
          dispositions: request.facets.map((facet) => ({
            facetId: facet.id,
            class: "context",
            reason: "The fixture only exercises cancellation.",
          })),
        };
      },
    },
    rationaleWorker: {
      name: "unused-rationale",
      version: "1",
      async propose(request) {
        return {
          protocol: "storyline-rationale-delta/v1",
          summary: "No rationale signals were supplied.",
          rationales: [],
          dispositions: request.signals.map((signal) => ({
            signalId: signal.id,
            disposition: "context",
            note: "No rationale claim was supplied.",
          })),
        };
      },
    },
    clock: { now: () => AT },
  });
  const session = new LiveStorylineSession({
    curator,
    sink: new InMemoryStorylineDeliverySink(),
    journal: new InMemoryObservationJournal(),
    clock: { now: () => AT },
    drainTimeoutMs: 15,
  });
  const source = new InMemoryObservationSource([{
    id: "obs-delayed-file",
    runId,
    cursor: 1,
    receivedAt: "2026-08-01T00:00:01.000Z",
    kind: "file_change",
    source: "native",
    channel: "trace",
    authority: "workspace_observation",
    status: "completed",
    summary: "Generated output/result.json.",
    evidenceAtoms: [{
      id: "atom-delayed-file",
      observationId: "obs-delayed-file",
      cursor: 1,
      kind: "file_snapshot",
      channel: "trace",
      authority: "workspace_observation",
      summary: "Generated output/result.json.",
      locator: {
        path: "output/result.json",
        sha256: "d".repeat(64),
        mediaType: "application/json",
      },
    }],
  }]);

  await assert.rejects(session.run({
    runId,
    userPrompt: "Produce one checked result.",
    source,
    startedAt: AT,
  }), /Semantic drain exceeded 15ms/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const stored = await store.load(runId);
  assert.ok(stored);
  assert.equal(stored.status, "active");
  assert.ok(stored.semanticPlanner.pending.outcome.length > 0);
});
