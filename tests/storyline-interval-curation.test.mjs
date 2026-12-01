import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let createStorylineCurator;
let InMemoryCuratorStore;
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
});

after(async () => vite?.close());

const RUN_ID = "interval-curation";

function skeleton(cursor, operation) {
  return {
    id: `emit-${cursor}`,
    runId: RUN_ID,
    cursor,
    receivedAt: `2026-08-05T00:00:0${cursor}.000Z`,
    kind: "skeleton_op",
    source: "emitter",
    channel: "skeleton",
    authority: "agent_expression",
    status: "completed",
    payload: { event: { kind: "skeleton_op", operation } },
  };
}

function fileObservation(cursor) {
  return {
    id: `file-${cursor}`,
    runId: RUN_ID,
    cursor,
    receivedAt: `2026-08-05T00:00:0${cursor}.000Z`,
    kind: "file_change",
    source: "native",
    channel: "trace",
    authority: "workspace_observation",
    status: "completed",
    summary: "Generated the cleaned demand table.",
    evidenceAtoms: [{
      id: "atom-clean-table",
      observationId: `file-${cursor}`,
      cursor,
      kind: "file_snapshot",
      channel: "trace",
      authority: "workspace_observation",
      summary: "Generated cleaned_demand.csv with validated hourly rows.",
      content: "hour,total_rides\n2026-01-01T00:00:00Z,42\n",
      locator: {
        path: "output/cleaned_demand.csv",
        sha256: "a".repeat(64),
        mediaType: "text/csv",
      },
      metadata: {
        rendererSnapshotResourceId: `resource-${"a".repeat(24)}`,
      },
    }],
  };
}

function agentObservation(cursor, text) {
  return {
    id: `agent-${cursor}`,
    runId: RUN_ID,
    cursor,
    receivedAt: `2026-08-05T00:00:0${cursor}.000Z`,
    kind: "agent_message",
    source: "native",
    channel: "trace",
    authority: "agent_expression",
    status: "progressed",
    summary: text,
  };
}

test("interval mode narrates each closed window and reconciles inside it", async () => {
  const relationRequests = [];
  let rationaleSequence = 0;
  const outcomeWorker = {
    name: "test-outcome-worker",
    version: "1",
    async propose(request) {
      const facet = request.facets.find((item) => item.logicalResourceIds.length > 0);
      if (!facet) {
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "No inspectable product in this batch.",
          outcomes: [],
          dispositions: request.facets.map((item) => ({
            facetId: item.id,
            class: "context",
            reason: "No durable product.",
          })),
        };
      }
      return {
        protocol: "storyline-outcome-delta/v1",
        summary: "Created one inspectable data product.",
        outcomes: [{
          localId: "cleaned-data",
          identityRef: "",
          name: "Cleaned demand dataset",
          result: "A cleaned hourly demand table is available for downstream modeling.",
          kind: "dataset",
          condition: "healthy",
          facetIds: [facet.id],
          evidenceIds: facet.evidenceIds,
          intentIds: [request.intents[0].id],
          slotContributions: [{
            slotId: "data",
            text: "Produced the cleaned hourly demand table for modeling.",
          }],
          presentation: {
            bindings: [{
              role: "primary",
              logicalResourceId: facet.logicalResourceIds[0],
              evidenceId: facet.evidenceIds[0],
            }],
          },
          representations: [],
        }],
        dispositions: request.facets.map((item) => item.id === facet.id
          ? { facetId: item.id, class: "outcome", outcomeRef: "cleaned-data", reason: "Durable dataset." }
          : { facetId: item.id, class: "context", reason: "Not a separate product." }),
      };
    },
  };
  const rationaleWorker = {
    name: "test-rationale-worker",
    version: "1",
    async propose(request) {
      const claim = request.signals.find((signal) =>
        signal.role === "claim" && signal.authority === "agent_expression"
      );
      if (!claim) {
        return {
          protocol: "storyline-rationale-delta/v1",
          summary: "No auditable judgment in this batch.",
          rationales: [],
          dispositions: request.signals.map((signal) => ({
            signalId: signal.id,
            disposition: "context",
            rationaleRef: "",
            note: "Supporting evidence only.",
          })),
        };
      }
      rationaleSequence += 1;
      const localId = `reason-${rationaleSequence}`;
      return {
        protocol: "storyline-rationale-delta/v1",
        summary: "Captured independently auditable task reasoning.",
        rationales: [{
          localId,
          identityRef: "",
          category: "decision",
          title: `Recorded decision ${rationaleSequence}`,
          summary: claim.summary,
          taskEffect: "This changed model input preparation.",
          attribution: "agent_declared",
          signalIds: [claim.id],
          traceObservationIds: [claim.observationId],
          evidenceIds: [...claim.evidenceIds],
          intentIds: [request.intents[0].id],
          slots: [{ slotId: "method", slotContribution: "Recorded why the method was chosen." }],
        }],
        dispositions: request.signals.map((signal) => ({
          signalId: signal.id,
          disposition: signal.id === claim.id ? "rationale" : "context",
          rationaleRef: signal.id === claim.id ? localId : "",
          note: "Dispositioned by the scripted worker.",
        })),
      };
    },
  };
  const provenanceReconciler = {
    name: "test-provenance-reconciler",
    version: "3",
    async propose(request) {
      relationRequests.push(structuredClone(request));
      const revisionById = new Map(request.revisions.map((revision) => [revision.revisionId, revision]));
      const story = [{ text: "In this window the assistant produced " }];
      request.window.entities.forEach((entity, index) => {
        if (index > 0) story.push({ text: " and " });
        story.push({ text: entity.title, entityId: entity.entityId });
      });
      story.push({ text: "." });
      return {
        protocol: "storyline-provenance-delta/v3",
        story,
        summary: "Reconciled the window.",
        decisions: request.candidates.map((candidate) => {
          const left = revisionById.get(candidate.leftRevisionId);
          const right = revisionById.get(candidate.rightRevisionId);
          const rationale = left.entityKind === "rationale" ? left : right;
          const outcome = left.entityKind === "outcome" ? left : right;
          if (
            request.window.ordinal === 1
            && rationale.entityKind === "rationale"
            && outcome.entityKind === "outcome"
          ) {
            return {
              candidateId: candidate.id,
              decision: "link",
              fromRevisionId: rationale.revisionId,
              toRevisionId: outcome.revisionId,
              role: "validation",
              summary: "The recorded method choice validates the cleaned data product.",
              evidenceIds: candidate.evidenceIds.slice(0, 1),
            };
          }
          return {
            candidateId: candidate.id,
            decision: "no_link",
            fromRevisionId: "",
            toRevisionId: "",
            role: "",
            summary: "No concrete connection evidence.",
            evidenceIds: [],
          };
        }),
      };
    },
  };

  const curator = createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker,
    rationaleWorker,
    provenanceReconciler,
    intervalPolicy: { mode: "events", size: 3 },
  });
  await curator.process({ type: "start_run", runId: RUN_ID, userPrompt: "Forecast demand." });

  const result = await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [
      skeleton(1, {
        op: "initialize_skeleton",
        reason: "Plan the work",
        slots: [
          { slot_id: "data", label: "Data", purpose: "Prepare data" },
          { slot_id: "method", label: "Method", purpose: "Explain method" },
          { slot_id: "report", label: "Report", purpose: "Deliver the report" },
        ],
      }),
      fileObservation(2),
      agentObservation(3, "I chose deterministic aggregation for output/cleaned_demand.csv because duplicate timestamps distort totals."),
      agentObservation(4, "I decided to keep the holdout split because leakage would inflate accuracy."),
    ],
  });

  // Every run starts from the conservative bootstrap intent; no model call
  // is involved in establishing it.
  assert.equal(result.snapshot.intents.length, 1);
  assert.equal(
    result.snapshot.outcomes.length,
    1,
    JSON.stringify({
      diagnostics: result.snapshot.diagnostics,
      calls: (result.snapshot.semanticWorkerCalls ?? []).map((call) => ({
        role: call.role,
        trigger: call.trigger,
        verdict: call.verdict,
        error: call.error,
      })),
    }, null, 2),
  );
  assert.ok(result.snapshot.rationales.length >= 1);

  // The window [2..4] closed, so the relation worker ran once with the
  // window context and its narrative was recorded.
  assert.equal(relationRequests.length, 1);
  assert.equal(relationRequests[0].run.trigger, "interval_boundary");
  assert.equal(relationRequests[0].window.ordinal, 1);
  assert.equal(relationRequests[0].window.fromCursor, 2);
  assert.equal(relationRequests[0].window.toCursor, 4);
  assert.ok(relationRequests[0].window.entities.length >= 2);
  assert.ok(relationRequests[0].window.slots.some((slot) => slot.id === "data"));
  assert.equal(typeof relationRequests[0].userPrompt, "string");

  assert.equal(result.snapshot.intervalStories.length, 1);
  const story = result.snapshot.intervalStories[0];
  assert.equal(story.ordinal, 1);
  assert.equal(story.origin, "worker");
  const namedEntities = story.story.filter((segment) => segment.entityId);
  assert.ok(namedEntities.some((segment) => segment.entityId === result.snapshot.outcomes[0].id));

  // The link's endpoints were named in the story, so it was accepted.
  assert.equal(result.snapshot.causalRelations.length, 1);
  const relationCall = result.snapshot.semanticWorkerCalls.find((call) => call.role === "relation");
  assert.equal(relationCall.trigger, "interval_boundary");

  // Finish: one more decision lands in the open tail, which is flushed,
  // drained, and narrated as its own window.
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [
      agentObservation(5, "I selected a seasonal baseline because demand shows weekly cycles."),
    ],
  });
  const finished = await curator.process({ type: "finish_run", runId: RUN_ID });
  assert.equal(finished.snapshot.status, "completed");
  assert.equal(relationRequests.length, 2);
  assert.equal(relationRequests[1].window.ordinal, 2);
  assert.equal(relationRequests[1].window.open, true);
  assert.equal(relationRequests[1].run.trigger, "terminal_drain");
  assert.equal(finished.snapshot.intervalStories.length, 2);
  assert.equal(finished.snapshot.intervalStories[1].open, true);
  const relationTriggers = finished.snapshot.semanticWorkerCalls
    .filter((call) => call.role === "relation")
    .map((call) => call.trigger);
  assert.deepEqual(relationTriggers, ["interval_boundary", "terminal_drain"]);
});

test("a window's revisions are stamped inside that window, not at the ingest head", async () => {
  // The board files a card by its revision cursor, and the interval narrative
  // that names it belongs to the window. A drain runs after the whole ingest
  // chunk has been read, so stamping revisions with the run's head cursor put
  // every card one period after the story describing it.
  const outcomeWorker = {
    name: "test-outcome-worker",
    version: "1",
    async propose(request) {
      const facet = request.facets.find((item) => item.logicalResourceIds.length > 0);
      if (!facet) {
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "No inspectable product in this batch.",
          outcomes: [],
          dispositions: request.facets.map((item) => ({
            facetId: item.id,
            class: "context",
            reason: "No durable product.",
          })),
        };
      }
      return {
        protocol: "storyline-outcome-delta/v1",
        summary: "Created one inspectable data product.",
        outcomes: [{
          localId: "cleaned-data",
          identityRef: "",
          name: "Cleaned demand dataset",
          result: "A cleaned hourly demand table is available for downstream modeling.",
          kind: "dataset",
          condition: "healthy",
          facetIds: [facet.id],
          evidenceIds: facet.evidenceIds,
          intentIds: request.intents.slice(0, 1).map((intent) => intent.id),
          slotContributions: [{ slotId: "data", text: "Produced the cleaned demand table." }],
          presentation: {
            bindings: [{
              role: "primary",
              logicalResourceId: facet.logicalResourceIds[0],
              evidenceId: facet.evidenceIds[0],
            }],
          },
          representations: [],
        }],
        dispositions: request.facets.map((item) => (item.id === facet.id
          ? { facetId: item.id, class: "outcome", outcomeRef: "cleaned-data", reason: "Durable dataset." }
          : { facetId: item.id, class: "context", reason: "Not a separate product." })),
      };
    },
  };
  const rationaleWorker = {
    name: "test-rationale-worker",
    version: "1",
    async propose(request) {
      return {
        protocol: "storyline-rationale-delta/v1",
        summary: "No auditable judgment in this batch.",
        rationales: [],
        dispositions: request.signals.map((signal) => ({
          signalId: signal.id,
          disposition: "context",
          rationaleRef: "",
          note: "Supporting evidence only.",
        })),
      };
    },
  };

  const curator = createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker,
    rationaleWorker,
    intervalPolicy: { mode: "events", size: 2 },
  });
  await curator.process({ type: "start_run", runId: RUN_ID, userPrompt: "Forecast demand." });
  // One ingest carrying two closed windows: [2..3] and [4..5]. The dataset is
  // written at cursor 2, so its card belongs to the first window even though
  // the run has already read up to cursor 5 by the time the drain happens.
  const result = await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [
      skeleton(1, {
        op: "initialize_skeleton",
        reason: "Plan the work",
        slots: [
          { slot_id: "data", label: "Data", purpose: "Prepare data" },
          { slot_id: "method", label: "Method", purpose: "Explain method" },
          { slot_id: "report", label: "Report", purpose: "Deliver the report" },
        ],
      }),
      fileObservation(2),
      agentObservation(3, "I chose deterministic aggregation because duplicate timestamps distort totals."),
      agentObservation(4, "I kept the holdout split because leakage would inflate accuracy."),
      agentObservation(5, "I selected a seasonal baseline because demand shows weekly cycles."),
    ],
  });

  assert.equal(result.snapshot.outcomes.length, 1);
  const revision = result.snapshot.outcomes[0].revisions.at(-1);
  assert.equal(revision.discoveredAtCursor, 2);
  assert.ok(
    revision.discoveredAtCursor <= 3,
    `revision landed at ${revision.discoveredAtCursor}, past its window [2..3]`,
  );
});
