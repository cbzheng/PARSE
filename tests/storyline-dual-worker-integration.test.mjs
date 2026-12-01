import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let createStorylineCurator;
let InMemoryCuratorStore;
let buildOutcomeWorkerRequest;
let buildRationaleWorkerRequest;
let applyOutcomeWorkerDelta;
let applyRationaleWorkerDelta;
let SemanticWorkerInvocationError;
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
  ({ buildOutcomeWorkerRequest, buildRationaleWorkerRequest, applyOutcomeWorkerDelta, applyRationaleWorkerDelta } = await vite.ssrLoadModule(
    "/src/storyline-curator/semantic-worker-integration.ts",
  ));
  ({ SemanticWorkerInvocationError } = await vite.ssrLoadModule(
    "/src/storyline-curator/semantic-worker-coordinator.ts",
  ));
});

after(async () => vite?.close());

const RUN_ID = "dual-worker-integration";
const AT = "2026-08-05T00:00:00.000Z";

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

function agentObservation(cursor) {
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
    summary: "I chose deterministic aggregation for output/cleaned_demand.csv because duplicate timestamps distort totals.",
  };
}

test("dual workers independently create fine-grained Outcomes and Rationales", async () => {
  const controller = new AbortController();
  let relationSawSameCycle = false;
  const outcomeWorker = {
    name: "test-outcome-worker",
    version: "1",
    async propose(request, context) {
      assert.equal(context.signal, controller.signal);
      const facet = request.facets.find((item) => item.logicalResourceIds.length > 0);
      assert.ok(facet);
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
        invocation: {
          callId: "outcome-call-1",
          requestHash: "outcome-request-hash",
          model: "test-model",
          reasoningEffort: "low",
          requestBytes: 100,
          promptBytes: 200,
          durationMs: 25,
        },
      };
    },
  };
  const rationaleWorker = {
    name: "test-rationale-worker",
    version: "1",
    async propose(request, context) {
      assert.equal(context.signal, controller.signal);
      return {
        protocol: "storyline-rationale-delta/v1",
        summary: "Captured independently auditable task reasoning.",
        rationales: request.signals.map((signal, index) => ({
          localId: `reason-${index + 1}`,
          identityRef: "",
          category: signal.authority === "agent_expression" ? "decision" : "insight",
          title: signal.authority === "agent_expression" ? "Aggregate duplicate timestamps" : "Cleaned data became inspectable",
          summary: signal.summary,
          taskEffect: "This changed model input preparation.",
          attribution: signal.authority === "agent_expression" ? "agent_declared" : "curator_inferred",
          signalIds: [signal.id],
          traceObservationIds: [signal.observationId],
          evidenceIds: [...signal.evidenceIds],
          intentIds: [request.intents[0].id],
          slots: [{ slotId: "method", slotContribution: "Recorded why deterministic aggregation is required." }],
        })),
        dispositions: request.signals.map((signal, index) => ({
          signalId: signal.id,
          disposition: "rationale",
          rationaleRef: `reason-${index + 1}`,
          note: "Independently auditable metacognition.",
        })),
        invocation: {
          callId: "rationale-call-1",
          requestHash: "rationale-request-hash",
          model: "test-model",
          reasoningEffort: "low",
          requestBytes: 100,
          promptBytes: 200,
          durationMs: 20,
        },
      };
    },
  };
  const provenanceReconciler = {
    name: "test-provenance-reconciler",
    version: "1",
    async propose(request) {
      const revisionById = new Map(request.revisions.map((revision) => [revision.revisionId, revision]));
      relationSawSameCycle = request.candidates.some((candidate) =>
        new Set([
          revisionById.get(candidate.leftRevisionId).entityKind,
          revisionById.get(candidate.rightRevisionId).entityKind,
        ]).size === 2
      );
      return {
        protocol: "storyline-provenance-delta/v3",
        story: [],
        summary: "Reconciled the post-cycle canonical prefix.",
        decisions: request.candidates.map((candidate) => {
          const left = revisionById.get(candidate.leftRevisionId);
          const right = revisionById.get(candidate.rightRevisionId);
          const rationale = left.entityKind === "rationale" ? left : right;
          const outcome = left.entityKind === "outcome" ? left : right;
          if (rationale.entityKind === "rationale" && outcome.entityKind === "outcome") {
            return {
              candidateId: candidate.id,
              decision: "link",
              fromRevisionId: rationale.revisionId,
              toRevisionId: outcome.revisionId,
              role: "validation",
              summary: "The recorded method choice validates the cleaned data product.",
              evidenceIds: [candidate.evidenceIds[0]],
            };
          }
          return {
            candidateId: candidate.id,
            decision: "no_link",
            fromRevisionId: "",
            toRevisionId: "",
            role: "",
            summary: "No bounded relation is established.",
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
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId: RUN_ID,
    userPrompt: "Clean the demand data and explain the modeling choices.",
    startedAt: AT,
  }, { signal: controller.signal });
  const result = await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [
      skeleton(1, {
        op: "initialize_skeleton",
        reason: "Declare the intended delivery structure.",
        slots: [
          { slot_id: "data", label: "Trustworthy data", purpose: "Prepare model-ready demand data." },
          { slot_id: "method", label: "Reviewable method", purpose: "Explain consequential analytical choices." },
          { slot_id: "report", label: "Usable report", purpose: "Present the results for review." },
        ],
      }),
      fileObservation(2),
      agentObservation(3),
      skeleton(4, { op: "mark_slot", slot_id: "data", status: "claimed_done" }),
    ],
  }, { signal: controller.signal });

  assert.deepEqual(result.triggerCalls, ["semantic_cycle"]);
  assert.equal(result.snapshot.outcomes.length, 1);
  assert.equal(
    result.snapshot.rationales.length,
    1,
    JSON.stringify(result.snapshot.semanticWorkerCalls, null, 2),
  );
  assert.equal(result.snapshot.outcomes[0].kind, "dataset");
  assert.equal(result.snapshot.outcomePresentations[result.snapshot.outcomes[0].id].length, 1);
  assert.equal(result.snapshot.outcomePresentations[result.snapshot.outcomes[0].id][0].resources[0].path, "output/cleaned_demand.csv");
  assert.equal(result.snapshot.semanticWorkerCalls.filter((call) => call.verdict === "accepted").length, 3);
  assert.equal(relationSawSameCycle, true);
  assert.equal(result.snapshot.causalRelations.length, 1);
  const outcomeCall = result.snapshot.semanticWorkerCalls.find((call) => call.role === "outcome");
  assert.match(outcomeCall.request.facets[0].excerpt, /total_rides/);
  assert.deepEqual(outcomeCall.receiptKeys.length, outcomeCall.facetIds.length);
  assert.equal(outcomeCall.childCallId, "outcome-call-1");
  assert.equal(outcomeCall.childRequestHash, "outcome-request-hash");
  assert.equal(
    result.snapshot.outcomePresentations[result.snapshot.outcomes[0].id][0].resources[0].resourceId,
    `resource-${"a".repeat(24)}`,
  );
  assert.ok(result.snapshot.workingAnswer.slots.find((slot) => slot.slotId === "data").accountRevisions.length > 0);
  assert.ok(result.snapshot.workingAnswer.slots.find((slot) => slot.slotId === "method").accountRevisions.length > 0);
});

test("finish drains every bounded Outcome batch instead of completing after twelve facets", async () => {
  let calls = 0;
  const curator = createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker: {
      name: "drain-outcomes",
      version: "1",
      async propose(request) {
        calls += 1;
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "Preserved facets that need later semantic review.",
          outcomes: [],
          dispositions: request.facets.map((facet) => ({
            facetId: facet.id,
            class: "unresolved",
            reason: "The isolated fixture does not provide enough product identity.",
          })),
        };
      },
    },
    rationaleWorker: {
      name: "unused-rationales",
      version: "1",
      async propose(request) {
        return {
          protocol: "storyline-rationale-delta/v1",
          summary: "No Rationale signal was routed.",
          rationales: [],
          dispositions: request.signals.map((signal) => ({
            signalId: signal.id,
            disposition: "unresolved",
            note: "No Rationale signal was routed.",
          })),
        };
      },
    },
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId: `${RUN_ID}-drain`,
    userPrompt: "Produce inspectable results.",
    startedAt: AT,
  });
  const observations = Array.from({ length: 13 }, (_, index) => {
    const cursor = index + 1;
    return {
      id: `drain-file-${cursor}`,
      runId: `${RUN_ID}-drain`,
      cursor,
      receivedAt: new Date(Date.parse(AT) + cursor * 1_000).toISOString(),
      kind: "file_change",
      source: "native",
      channel: "trace",
      authority: "workspace_observation",
      status: "completed",
      summary: `Generated result ${cursor}.`,
      evidenceAtoms: [{
        id: `atom-result-${cursor}`,
        observationId: `drain-file-${cursor}`,
        cursor,
        kind: "file_snapshot",
        channel: "trace",
        authority: "workspace_observation",
        summary: `Generated result-${cursor}.json.`,
        locator: {
          path: `output/result-${cursor}.json`,
          sha256: cursor.toString(16).padStart(64, "0"),
          mediaType: "application/json",
        },
      }],
    };
  });
  const pending = await curator.process({
    type: "ingest_observations",
    runId: `${RUN_ID}-drain`,
    observations,
  });
  assert.equal(pending.snapshot.pendingObservationCount, 13);
  assert.equal(calls, 0);

  const finished = await curator.process({
    type: "finish_run",
    runId: `${RUN_ID}-drain`,
    finishedAt: AT,
  });
  assert.equal(calls, 2);
  assert.equal(finished.snapshot.pendingObservationCount, 0);
  assert.equal(finished.snapshot.status, "completed");
});

test("finish drains more than 256 bounded batches instead of silently completing with a suffix", async () => {
  const runId = `${RUN_ID}-large-drain`;
  const store = new InMemoryCuratorStore();
  let calls = 0;
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "large-drain-outcomes",
      version: "1",
      async propose(request) {
        calls += 1;
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "Classified bounded fixture facets as context.",
          outcomes: [],
          dispositions: request.facets.map((facet) => ({
            facetId: facet.id,
            class: "context",
            reason: "Synthetic drain coverage only.",
          })),
        };
      },
    },
    rationaleWorker: {
      name: "unused-large-drain-rationales",
      version: "1",
      async propose(request) {
        return {
          protocol: "storyline-rationale-delta/v1",
          summary: "No rationale signals were routed.",
          rationales: [],
          dispositions: request.signals.map((signal) => ({
            signalId: signal.id,
            disposition: "context",
            note: "No rationale signal was routed.",
          })),
        };
      },
    },
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Deliver inspectable results.",
    startedAt: AT,
  });
  const state = await store.load(runId);
  const facetCount = (256 * 12) + 1;
  state.semanticPlanner.pending.outcome = Array.from({ length: facetCount }, (_, index) => {
    const id = `large-drain-facet-${index + 1}`;
    return {
      facet: {
        id,
        observationId: `synthetic-observation-${index + 1}`,
        cursor: index + 1,
        observedAt: new Date(Date.parse(AT) + index + 1).toISOString(),
        kind: "resource_change",
        authority: "workspace_observation",
        summary: `Synthetic result ${index + 1}.`,
        roles: ["outcome"],
        triggering: true,
        includeBody: true,
      },
      queuedAtMs: 0,
      receiptKey: `facet:${id}`,
      failureCount: 0,
    };
  });
  state.pendingObservationIds = state.semanticPlanner.pending.outcome
    .map((item) => item.facet.observationId);
  const expectedVersion = state.version;
  state.version += 1;
  await store.save(state, expectedVersion);

  const finished = await curator.process({
    type: "finish_run",
    runId,
    finishedAt: AT,
  });
  assert.equal(calls, 257);
  assert.equal(finished.snapshot.pendingObservationCount, 0);
  assert.equal(finished.snapshot.status, "completed");
});

test("canonical failure audit preserves typed child call joins", async () => {
  const runId = `${RUN_ID}-failure-audit`;
  const store = new InMemoryCuratorStore();
  const invocation = {
    callId: "outcome-auth-call",
    requestHash: "f".repeat(64),
    model: "gpt-5.6-terra",
    reasoningEffort: "low",
    requestBytes: 100,
    promptBytes: 200,
    durationMs: 25,
  };
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "auth-failing-outcome",
      version: "1",
      async propose() {
        throw new SemanticWorkerInvocationError(
          "shared_fatal",
          "401 authentication failed",
          { invocation },
        );
      },
    },
    rationaleWorker: {
      name: "unused-auth-rationale",
      version: "1",
      async propose(request) {
        return {
          protocol: "storyline-rationale-delta/v1",
          summary: "No rationale signals were routed.",
          rationales: [],
          dispositions: request.signals.map((signal) => ({
            signalId: signal.id,
            disposition: "context",
            note: "No rationale signal was routed.",
          })),
        };
      },
    },
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Deliver inspectable results.",
    startedAt: AT,
  });
  const authFile = fileObservation(1);
  authFile.runId = runId;
  authFile.id = "auth-file-1";
  authFile.evidenceAtoms = authFile.evidenceAtoms.map((atom) => ({
    ...atom,
    observationId: authFile.id,
  }));
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [authFile],
  });
  const finished = await curator.process({ type: "finish_run", runId, finishedAt: AT });
  const audit = finished.snapshot.semanticWorkerCalls.find((call) => call.role === "outcome");
  assert.equal(audit.verdict, "error");
  assert.equal(audit.childCallId, invocation.callId);
  assert.equal(audit.childRequestHash, invocation.requestHash);
});

test("worker requests stay bounded and an invalid first attempt retries without bodies", async () => {
  const runId = `${RUN_ID}-budgets`;
  const outcomeRequests = [];
  const rationaleRequests = [];
  const curator = createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker: {
      name: "bounded-outcomes",
      version: "1",
      async propose(request) {
        outcomeRequests.push(structuredClone(request));
        if (request.run.attempt === 1) {
          const error = new Error("The first delta needs repair.");
          error.code = "invalid_delta";
          error.validationErrors = ["Every facet needs a disposition."];
          throw error;
        }
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "Preserved all material facets for later review.",
          outcomes: [],
          dispositions: request.facets.map((facet) => ({
            facetId: facet.id,
            class: "unresolved",
            reason: "This request-budget fixture does not establish product identity.",
          })),
        };
      },
    },
    rationaleWorker: {
      name: "bounded-rationales",
      version: "1",
      async propose(request) {
        rationaleRequests.push(structuredClone(request));
        return {
          protocol: "storyline-rationale-delta/v1",
          summary: "Preserved all metacognitive signals for later review.",
          rationales: [],
          dispositions: request.signals.map((signal) => ({
            signalId: signal.id,
            disposition: "unresolved",
            note: "This request-budget fixture does not establish a stable Rationale.",
          })),
        };
      },
    },
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Inspect the completed work.",
    startedAt: AT,
  });
  const largeBody = "def transform(value):\n    return value + 1\n".repeat(300);
  const observations = [];
  for (let index = 0; index < 12; index += 1) {
    const cursor = index * 2 + 1;
    observations.push({
      id: `budget-file-${index}`,
      runId,
      cursor,
      receivedAt: new Date(Date.parse(AT) + cursor * 1_000).toISOString(),
      kind: "file_change",
      source: "native",
      channel: "trace",
      authority: "workspace_observation",
      status: "completed",
      summary: `Updated processing module ${index}.`,
      evidenceAtoms: [{
        id: `budget-atom-${index}`,
        observationId: `budget-file-${index}`,
        cursor,
        kind: "file_snapshot",
        channel: "trace",
        authority: "workspace_observation",
        summary: `Updated processing module ${index}.`,
        content: largeBody,
        locator: {
          path: `src/module-${index}.py`,
          sha256: index.toString(16).padStart(64, "0"),
          mediaType: "text/x-python",
        },
      }],
    });
    observations.push({
      id: `budget-agent-${index}`,
      runId,
      cursor: cursor + 1,
      receivedAt: new Date(Date.parse(AT) + (cursor + 1) * 1_000).toISOString(),
      kind: "agent_message",
      source: "native",
      channel: "trace",
      authority: "agent_expression",
      status: "progressed",
      summary: `I chose strategy ${index} because the observed constraint changes the implementation.`,
      payload: { content: largeBody },
    });
  }
  await curator.process({ type: "ingest_observations", runId, observations });
  const finished = await curator.process({ type: "finish_run", runId, finishedAt: AT });

  assert.equal(outcomeRequests.length, 2);
  assert.equal(outcomeRequests[0].run.attempt, 1);
  assert.ok(outcomeRequests[0].facets.some((facet) => facet.excerpt));
  assert.equal(outcomeRequests[1].run.attempt, 2);
  // The repair carries the captured bodies through. Dropping them all made the
  // worker restate every Outcome blind as the price of fixing a bookkeeping
  // error, which is how one revision came to quote a superseded total that
  // survived only on the removed side of a truncated diff summary.
  assert.ok(
    outcomeRequests[1].facets.some((facet) => facet.excerpt),
    "Outcome repair must keep the bodies the first attempt was given",
  );
  const facetEnvelope = (facet) => {
    const copy = structuredClone(facet);
    delete copy.excerpt;
    delete copy.excerptTruncated;
    return copy;
  };
  assert.deepEqual(
    outcomeRequests[1].facets.map(facetEnvelope),
    outcomeRequests[0].facets.map(facetEnvelope),
    "Outcome repair must retain the exact first-attempt facet envelope",
  );
  // Whatever the budget fitter has to shed, it only ever shortens a body from
  // the front — it never rewrites or substitutes one.
  for (const [index, facet] of outcomeRequests[1].facets.entries()) {
    if (!facet.excerpt) continue;
    assert.ok(
      outcomeRequests[0].facets[index].excerpt?.startsWith(facet.excerpt),
      `Repair facet ${facet.id} must carry a prefix of the first-attempt body`,
    );
  }
  assert.deepEqual(outcomeRequests[1].resources, outcomeRequests[0].resources);
  assert.deepEqual(outcomeRequests[1].identityCandidates, outcomeRequests[0].identityCandidates);
  assert.deepEqual(outcomeRequests[1].priorValidationErrors, [
    "Every facet needs a disposition.",
  ]);
  assert.ok(Buffer.byteLength(JSON.stringify(outcomeRequests[0]), "utf8") <= 48 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(outcomeRequests[1]), "utf8") <= 48 * 1024);
  assert.equal(rationaleRequests.length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(rationaleRequests[0]), "utf8") <= 48 * 1024);
  assert.equal(finished.snapshot.pendingObservationCount, 0);
});

test("Rationale repair preserves structured signal identity and registers the accepted claim envelope", async () => {
  const runId = "dual-worker-rationale-repair-identity";
  const store = new InMemoryCuratorStore();
  const rationaleRequests = [];
  let reusedCandidate = false;
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "unresolved-validation-outcome",
      version: "1",
      async propose(request) {
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "Retained the validation result without forcing product identity.",
          outcomes: [],
          dispositions: request.facets.map((facet) => ({
            facetId: facet.id,
            class: "unresolved",
            reason: "This test isolates Rationale identity.",
          })),
        };
      },
    },
    rationaleWorker: {
      name: "repairing-structured-rationale",
      version: "1",
      async propose(request) {
        rationaleRequests.push(structuredClone(request));
        if (rationaleRequests.length === 1) {
          const error = new Error("Repair the structured Rationale response.");
          error.code = "invalid_delta";
          error.validationErrors = ["Every signal needs a disposition."];
          throw error;
        }
        const signal = request.signals.find((candidate) =>
          candidate.facetKey.includes("baseline_mae")
        );
        assert.ok(signal, "structured baseline signal must survive request construction");
        if (rationaleRequests.length === 3) {
          reusedCandidate = request.identityCandidates.some((candidate) =>
            candidate.claimKeys?.includes(signal.claimKey)
          );
        }
        const localId = `baseline-rationale-${rationaleRequests.length}`;
        return {
          protocol: "storyline-rationale-delta/v1",
          summary: "Recorded the independently reviewable baseline finding.",
          rationales: [{
            localId,
            identityRef: "",
            category: "insight",
            title: "Baseline error remains material",
            summary: signal.summary,
            taskEffect: "Use the holdout comparison to calibrate the final claim.",
            attribution: "corroborated",
            signalIds: [signal.id],
            traceObservationIds: [signal.observationId],
            evidenceIds: [...signal.evidenceIds],
            intentIds: request.intents.map((intent) => intent.id),
            slots: [],
          }],
          dispositions: request.signals.map((candidate) => candidate.id === signal.id
            ? {
                signalId: candidate.id,
                disposition: "rationale",
                rationaleRef: localId,
                note: "This metric is an independently reviewable insight.",
              }
            : {
                signalId: candidate.id,
                disposition: "context",
                rationaleRef: "",
                note: "This signal contextualizes the selected metric.",
              }),
        };
      },
    },
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Evaluate a model without overstating its reliability.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [structuredValidationObservation(runId, 1, "a", 18.4, 12.1)],
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [structuredValidationObservation(runId, 2, "b", 18.4, 11.7)],
  });

  assert.equal(rationaleRequests.length, 3);
  assert.ok(rationaleRequests[0].signals.length >= 3);
  assert.ok(rationaleRequests[0].signals.some((signal) => signal.excerpt));
  const signalEnvelope = (signal) => {
    const copy = structuredClone(signal);
    delete copy.excerpt;
    return copy;
  };
  assert.deepEqual(
    rationaleRequests[1].signals.map(signalEnvelope),
    rationaleRequests[0].signals.map(signalEnvelope),
    "repair must retain every structured signal ID, claim key, and summary",
  );
  // A Rationale rewritten without its source states a judgement nobody made,
  // so the repair keeps the bodies and only sheds what will not fit.
  assert.ok(
    rationaleRequests[1].signals.some((signal) => signal.excerpt),
    "repair must keep the signal bodies the first attempt was given",
  );
  assert.equal(reusedCandidate, true);
  const state = await store.load(runId);
  assert.ok(state);
  assert.equal(state.rationales.length, 1);
  assert.equal(state.rationales[0].revisions.length, 2);
  const stableClaimKey = rationaleRequests[0].signals.find((signal) =>
    signal.facetKey.includes("baseline_mae")
  ).claimKey;
  assert.equal(
    state.semanticIdentityRegistry.rationaleByClaimKey[stableClaimKey],
    state.rationales[0].id,
  );
});

test("an invalid Outcome delta is retried once and cannot loop on later cycles", async () => {
  const runId = "dual-worker-invalid-bounded";
  let calls = 0;
  const outcomeWorker = {
    name: "always-invalid-outcome",
    version: "1",
    async propose() {
      calls += 1;
      const error = new Error("Invalid Outcome delta.");
      error.code = "invalid_delta";
      error.validationErrors = ["Every facet needs one disposition."];
      throw error;
    },
  };
  const curator = createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker,
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Produce a reviewable dataset.",
    startedAt: AT,
  });
  const failed = await curator.process({
    type: "ingest_observations",
    runId,
    observations: [{
      ...fileObservation(2),
      runId,
      id: "invalid-file",
      evidenceAtoms: [{
        ...fileObservation(2).evidenceAtoms[0],
        id: "invalid-atom",
        observationId: "invalid-file",
      }],
    }, {
      ...skeleton(3, { op: "mark_slot", slot_id: "data", status: "claimed_done" }),
      runId,
      id: "invalid-boundary",
    }],
  });
  assert.equal(calls, 2);
  assert.equal(failed.snapshot.pendingObservationCount, 0);
  assert.ok(failed.snapshot.unresolvedEvidence.some((item) =>
    item.status === "open" && item.evidenceAtomIds.includes("invalid-atom")
  ));

  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [{
      id: "routine-after-invalid",
      runId,
      cursor: 4,
      receivedAt: AT,
      kind: "run_state",
      source: "runner",
      channel: "trace",
      authority: "runtime_diagnostic",
      status: "progressed",
      summary: "Agent run state changed.",
    }],
  });
  assert.equal(calls, 2);
});

test("a schema-invalid batch does not suppress the wake for later recoverable evidence", async () => {
  const runId = "dual-worker-schema-recovery-wake";
  let nowMs = Date.parse(AT);
  let calls = 0;
  const outcomeWorker = {
    name: "recovering-outcome",
    version: "1",
    async propose(request) {
      calls += 1;
      if (calls <= 2) {
        const error = new Error("Invalid Outcome delta.");
        error.code = "invalid_delta";
        error.validationErrors = ["Every facet needs one disposition."];
        throw error;
      }
      const facet = request.facets[0];
      return {
        protocol: "storyline-outcome-delta/v1",
        summary: "Recovered on later evidence.",
        outcomes: [{
          localId: "recovered-product",
          identityRef: "",
          name: "Recovered data product",
          result: "The later data product was accepted after the earlier batch failed.",
          kind: "dataset",
          condition: "healthy",
          facetIds: [facet.id],
          evidenceIds: facet.evidenceIds,
          intentIds: [request.intents[0].id],
          slotContributions: [],
          presentation: {
            bindings: [{
              role: "primary",
              logicalResourceId: facet.logicalResourceIds[0],
              evidenceId: facet.evidenceIds[0],
            }],
          },
          representations: [],
        }],
        dispositions: [{
          facetId: facet.id,
          class: "outcome",
          outcomeRef: "recovered-product",
          reason: "The later facet is an inspectable dataset.",
        }],
      };
    },
  };
  const curator = createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker,
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => new Date(nowMs).toISOString() },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Produce two reviewable datasets.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [structuredValidationObservation(runId, 1, "c", 18.4, 12.1)],
  });
  assert.equal(calls, 2, "the invalid batch receives exactly one repair attempt");

  const later = fileObservation(2);
  later.runId = runId;
  later.id = "recovery-file";
  later.evidenceAtoms[0].id = "recovery-atom";
  later.evidenceAtoms[0].observationId = later.id;
  later.evidenceAtoms[0].locator.sha256 = "d".repeat(64);
  const queued = await curator.process({
    type: "ingest_observations",
    runId,
    observations: [later],
  });
  assert.equal(calls, 2);
  assert.equal(
    queued.nextWakeAt,
    new Date(nowMs + 2_000).toISOString(),
    "a prior schema error must not hide the later quiet-period wake",
  );

  nowMs += 2_000;
  const recovered = await curator.process({
    type: "ingest_observations",
    runId,
    observations: [],
  });
  assert.equal(calls, 3);
  assert.equal(recovered.snapshot.outcomes.length, 1);
  assert.equal(recovered.snapshot.pendingObservationCount, 0);
});

test("a later web asset batch keeps the earlier HTML bundle product key", async () => {
  const runId = "dual-worker-web-lineage";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "unused-outcome",
      version: "1",
      async propose() { throw new Error("The quiet period should not elapse in this test."); },
    },
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Build an inspectable web report.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      resourceObservation(runId, 1, "site/index.html", "1", "text/html"),
      resourceObservation(runId, 2, "site/styles.css", "2", "text/css"),
    ],
  });
  const state = await store.load(runId);
  assert.ok(state);
  assert.equal(state.resourceCatalog.threads.length, 2);
  const request = buildOutcomeWorkerRequest({
    state,
    batch: {
      role: "outcome",
      reason: "quiet_period",
      throughCursor: 2,
      facets: [{
        id: "web-atom-2",
        observationId: "web-file-2",
        cursor: 2,
        observedAt: AT,
        kind: "resource_change",
        authority: "workspace_observation",
        summary: "Updated the report stylesheet.",
        resourcePath: "site/styles.css",
        sha256: "2".repeat(64),
        mediaType: "text/css",
        roles: ["outcome"],
        triggering: true,
      }],
    },
  });
  const entry = state.resourceCatalog.threads.find((thread) =>
    thread.initialPath === "site/index.html"
  );
  assert.ok(entry);
  assert.equal(request.facets[0].productKey, `web-bundle:${entry.id}`);
});

test("Rationale requests include every claim from two complete structured facets", async () => {
  const runId = "dual-worker-complete-rationale-facets";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "unused-outcome",
      version: "1",
      async propose() { throw new Error("The quiet period should not elapse in this test."); },
    },
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Compare two independently reviewable evaluations.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      resourceObservation(runId, 1, "output/first.json", "1", "application/json"),
      resourceObservation(runId, 2, "output/second.json", "2", "application/json"),
    ],
  });
  const state = await store.load(runId);
  assert.ok(state);
  const request = buildRationaleWorkerRequest({
    state,
    batch: rationaleBatch(2, [
      structuredRationaleFacet("web-atom-1", "web-file-1", 1, "output/first.json"),
      structuredRationaleFacet("web-atom-2", "web-file-2", 2, "output/second.json"),
    ]),
  });
  assert.equal(request.signals.length, 16);
  assert.deepEqual(
    request.signals.filter((signal) => signal.role === "claim").map((signal) => signal.sourceId),
    ["web-atom-1", "web-atom-2"],
    "each structured facet keeps one bounded interpretive claim while rows remain support",
  );
  assert.equal(request.signals.filter((signal) => signal.role === "support").length, 14);
  assert.deepEqual(
    request.signals.reduce((counts, signal) => ({
      ...counts,
      [signal.sourceId]: (counts[signal.sourceId] ?? 0) + 1,
    }), {}),
    { "web-atom-1": 8, "web-atom-2": 8 },
  );
});

test("nested web apps use the deepest entry while independent JSON remains separate", async () => {
  const runId = "dual-worker-nested-web-products";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "unused-outcome",
      version: "1",
      async propose() { throw new Error("The quiet period should not elapse in this test."); },
    },
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Build two inspectable web apps and retain their source dataset.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      resourceObservation(runId, 1, "site/index.html", "1", "text/html"),
      resourceObservation(runId, 2, "site/admin/index.html", "2", "text/html"),
      resourceObservation(runId, 3, "site/admin/app.js", "3", "text/javascript"),
      resourceObservation(runId, 4, "site/data/records.json", "4", "application/json"),
    ],
  });
  const state = await store.load(runId);
  assert.ok(state);
  const request = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(4, [
      resourceFacet(3, "site/admin/app.js"),
      resourceFacet(4, "site/data/records.json"),
    ]),
  });
  const keys = new Map(request.facets.map((item) => [item.id, item.productKey]));
  const adminEntry = state.resourceCatalog.threads.find((thread) =>
    thread.initialPath === "site/admin/index.html"
  );
  const dataset = state.resourceCatalog.threads.find((thread) =>
    thread.initialPath === "site/data/records.json"
  );
  assert.ok(adminEntry);
  assert.ok(dataset);
  assert.equal(keys.get("facet-3"), `web-bundle:${adminEntry.id}`);
  assert.equal(keys.get("facet-4"), dataset.id);
});

test("manifest-backed software and pipeline product keys persist without co-location merging", async () => {
  const runId = "dual-worker-product-anchors";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "unused-outcome",
      version: "1",
      async propose() { throw new Error("The quiet period should not elapse in this test."); },
    },
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Build a reusable command-line package and data pipeline.",
    startedAt: AT,
  });
  const packageManifest = resourceObservation(
    runId,
    1,
    "tool/package.json",
    "1",
    "application/json",
  );
  packageManifest.evidenceAtoms[0].content = JSON.stringify({
    name: "review-tool",
    main: "src/main.ts",
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [packageManifest],
  });
  const afterManifest = await store.load(runId);
  assert.ok(afterManifest);
  const packageRequest = buildOutcomeWorkerRequest({
    state: afterManifest,
    batch: outcomeBatch(1, [resourceFacet(1, "tool/package.json")]),
  });

  const pipelineManifest = resourceObservation(
    runId,
    5,
    "workflow/pipeline.yaml",
    "5",
    "text/yaml",
  );
  pipelineManifest.evidenceAtoms[0].content = "steps:\n  prepare:\n    cmd: python scripts/prepare.py\n";
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      resourceObservation(runId, 2, "tool/src/main.ts", "2", "text/typescript"),
      resourceObservation(runId, 3, "tool/output/results.csv", "3", "text/csv"),
      resourceObservation(runId, 4, "tool/notes.md", "4", "text/markdown"),
      pipelineManifest,
      resourceObservation(runId, 6, "workflow/scripts/prepare.py", "6", "text/x-python"),
    ],
  });
  const state = await store.load(runId);
  assert.ok(state);
  const laterRequest = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(6, [
      resourceFacet(2, "tool/src/main.ts"),
      resourceFacet(3, "tool/output/results.csv"),
      resourceFacet(4, "tool/notes.md"),
      resourceFacet(5, "workflow/pipeline.yaml"),
      resourceFacet(6, "workflow/scripts/prepare.py"),
    ]),
  });
  const keys = new Map(laterRequest.facets.map((facet) => [facet.id, facet.productKey]));
  assert.match(packageRequest.facets[0].productKey, /^software-product:/);
  assert.equal(keys.get("facet-2"), packageRequest.facets[0].productKey);
  assert.notEqual(keys.get("facet-3"), packageRequest.facets[0].productKey);
  assert.notEqual(keys.get("facet-4"), packageRequest.facets[0].productKey);
  assert.notEqual(keys.get("facet-3"), keys.get("facet-4"));
  assert.match(keys.get("facet-5"), /^pipeline-product:/);
  assert.equal(keys.get("facet-6"), keys.get("facet-5"));
});

test("live delete-plus-add evidence preserves exact-hash rename lineage", async () => {
  const runId = "dual-worker-live-rename";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "unused-outcome",
      version: "1",
      async propose() { throw new Error("The quiet period should not elapse in this test."); },
    },
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Build an inspectable report.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [resourceObservation(
      runId,
      1,
      "report/draft.html",
      "a",
      "text/html",
    )],
  });
  const beforeRename = await store.load(runId);
  assert.ok(beforeRename);
  const beforeOutcome = buildOutcomeWorkerRequest({
    state: beforeRename,
    batch: outcomeBatch(1, [resourceFacet(1, "report/draft.html")]),
  });
  const beforeRationale = buildRationaleWorkerRequest({
    state: beforeRename,
    batch: rationaleBatch(1, [structuredRationaleFacet(
      "web-atom-1",
      "web-file-1",
      1,
      "report/draft.html",
    )]),
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [{
      id: "rename-boundary",
      runId,
      cursor: 2,
      receivedAt: AT,
      kind: "file_change",
      source: "native",
      channel: "trace",
      authority: "workspace_observation",
      status: "completed",
      summary: "Renamed the report entrypoint.",
      evidenceAtoms: [
        lineageAtom({
          id: "rename-delete",
          observationId: "rename-boundary",
          cursor: 2,
          path: "report/draft.html",
          hashDigit: "a",
          changeKind: "delete",
        }),
        lineageAtom({
          id: "rename-add",
          observationId: "rename-boundary",
          cursor: 2,
          path: "report/index.html",
          hashDigit: "a",
          changeKind: "add",
        }),
      ],
    }],
  });

  const state = await store.load(runId);
  assert.ok(state);
  assert.equal(state.resourceCatalog.threads.length, 1);
  assert.deepEqual(
    state.resourceCatalog.threads[0].versions.map((version) => version.change),
    ["created", "renamed"],
  );
  assert.equal(state.resourceCatalog.threads[0].versions[1].renamedFrom, "report/draft.html");
  assert.equal(state.resourceCatalog.threads[0].versions[1].path, "report/index.html");
  const afterOutcome = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(2, [{
      ...resourceFacet(2, "report/index.html"),
      id: "rename-add",
      observationId: "rename-boundary",
    }]),
  });
  const afterRationale = buildRationaleWorkerRequest({
    state,
    batch: rationaleBatch(2, [structuredRationaleFacet(
      "rename-add",
      "rename-boundary",
      2,
      "report/index.html",
    )]),
  });
  assert.equal(afterOutcome.facets[0].productKey, beforeOutcome.facets[0].productKey);
  assert.equal(
    beforeOutcome.facets[0].productKey,
    `web-bundle:${state.resourceCatalog.threads[0].id}`,
  );
  const beforeClaim = beforeRationale.signals.find((signal) =>
    signal.facetKey.includes("baseline_mae")
  );
  const afterClaim = afterRationale.signals.find((signal) =>
    signal.facetKey.includes("baseline_mae")
  );
  assert.ok(beforeClaim);
  assert.ok(afterClaim);
  assert.equal(afterClaim.claimKey, beforeClaim.claimKey);
  assert.match(afterClaim.claimKey, new RegExp(state.resourceCatalog.threads[0].id));
  assert.match(afterClaim.claimKey, /:[a-f0-9]{12}$/);
  assert.doesNotMatch(afterClaim.claimKey, /draft\.html|index\.html/);
});

test("host product identity revises across batches and retains evidence-only bindings", async () => {
  const runId = "dual-worker-presentation-bindings";
  const store = new InMemoryCuratorStore();
  let calls = 0;
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "presentation-outcome",
      version: "1",
      async propose(request) {
        calls += 1;
        const resourceFacet = request.facets.find((facet) => facet.logicalResourceIds.length > 0);
        assert.ok(resourceFacet);
        if (calls > 1) {
          assert.ok(request.identityCandidates.some((candidate) =>
            candidate.productKeys?.includes(resourceFacet.productKey)
          ));
        }
        const ref = "model-evaluation";
        const evidenceIds = [...new Set(request.facets.flatMap((facet) => facet.evidenceIds))];
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "Updated the inspectable evaluation.",
          outcomes: [{
            localId: "model-evaluation",
            // Deliberately omit identity on every call. The host-owned product
            // registry, not a model name guess, must force the later revision.
            identityRef: "",
            name: "Demand model evaluation",
            result: calls === 1
              ? "The first evaluation includes a metric and visual result."
              : "The evaluation visual now reflects the latest run.",
            kind: "evaluation",
            condition: "healthy",
            facetIds: request.facets.map((facet) => facet.id),
            evidenceIds,
            intentIds: request.intents.map((intent) => intent.id),
            slotContributions: [{
              slotId: calls === 1 ? "evaluate" : "report",
              text: "Kept the model evaluation inspectable and current.",
            }],
            presentation: {
              bindings: [
                ...(calls === 1 ? [{ role: "supporting", evidenceId: evidenceIds[0] }] : []),
                {
                  role: "primary",
                  logicalResourceId: resourceFacet.logicalResourceIds[0],
                  evidenceId: resourceFacet.evidenceIds[0],
                },
              ],
            },
            representations: [],
          }],
          dispositions: request.facets.map((facet) => ({
            facetId: facet.id,
            class: "outcome",
            outcomeRef: ref,
            reason: "The facet updates the persisted evaluation.",
          })),
        };
      },
    },
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Evaluate a demand model and present the result.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      skeletonFor(runId, 1, {
        op: "initialize_skeleton",
        reason: "Declare the delivery structure.",
        slots: [
          { slot_id: "prepare", label: "Prepare data", purpose: "Prepare trustworthy inputs." },
          { slot_id: "evaluate", label: "Evaluate model", purpose: "Measure model performance." },
          { slot_id: "report", label: "Present results", purpose: "Present the current result." },
        ],
      }),
      resourceObservation(runId, 2, "charts/evaluation.png", "b", "image/png"),
      skeletonFor(runId, 3, { op: "mark_slot", slot_id: "evaluate", status: "claimed_done" }),
    ],
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      resourceObservation(runId, 4, "charts/evaluation.png", "c", "image/png"),
      skeletonFor(runId, 5, { op: "mark_slot", slot_id: "report", status: "claimed_done" }),
    ],
  });

  const state = await store.load(runId);
  assert.ok(state);
  assert.equal(calls, 2);
  assert.equal(state.outcomes.length, 1);
  assert.equal(state.outcomes[0].revisions.length, 2);
  assert.deepEqual(
    [...new Set(Object.values(state.semanticIdentityRegistry.outcomeByProductKey))],
    [state.outcomes[0].id],
  );
  const presentations = state.outcomePresentations[state.outcomes[0].id];
  assert.ok(presentations.length >= 2);
  const latest = presentations.at(-1);
  assert.deepEqual(
    latest.bindings.map((binding) => binding.role),
    ["supporting", "primary"],
  );
  assert.equal(latest.bindings[0].evidenceId, "web-atom-2");
  assert.equal(latest.bindings[1].evidenceId, "web-atom-4");
  assert.deepEqual(latest.evidenceIds, ["web-atom-2", "web-atom-4"]);
  assert.equal(latest.resources[0].sha256, "c".repeat(64));
});

test("an Outcome accumulates the product keys of every file it is made from", async () => {
  // The host used to blank an identityRef whenever the proposal brought a key
  // that identity did not already own, so one Outcome could never be more than
  // one file. That is what turned a folder of forty research notes into forty
  // cards. Grouping is the worker's judgement now; what the host still
  // guarantees is only that a key resolves to one Outcome.
  const runId = "dual-worker-independent-product-keys";
  const store = new InMemoryCuratorStore();
  let calls = 0;
  let reusedUnrelatedCandidate = false;
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "misleading-product-identity",
      version: "1",
      async propose(request) {
        calls += 1;
        const facet = request.facets.find((candidate) => candidate.productKey);
        assert.ok(facet);
        const candidate = calls > 1 ? request.identityCandidates[0] : undefined;
        reusedUnrelatedCandidate = reusedUnrelatedCandidate || Boolean(candidate);
        const localId = `independent-product-${calls}`;
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "Recorded one independently inspectable data product.",
          outcomes: [{
            localId,
            identityRef: candidate?.id ?? "",
            name: `Independent dataset ${calls}`,
            result: `A separately inspectable dataset ${calls} was produced.`,
            kind: "dataset",
            condition: "healthy",
            facetIds: [facet.id],
            evidenceIds: [...facet.evidenceIds],
            intentIds: request.intents.map((intent) => intent.id),
            slotContributions: [],
            presentation: {
              bindings: [{
                role: "primary",
                logicalResourceId: facet.logicalResourceIds[0],
                evidenceId: facet.evidenceIds[0],
              }],
            },
            representations: [],
          }],
          dispositions: request.facets.map((candidateFacet) => ({
            facetId: candidateFacet.id,
            class: "outcome",
            outcomeRef: localId,
            reason: "This facet is the persisted dataset.",
          })),
        };
      },
    },
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Produce two independently inspectable datasets.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      skeletonFor(runId, 1, {
        op: "initialize_skeleton",
        reason: "Declare independent dataset deliveries.",
        slots: [
          { slot_id: "first", label: "First dataset", purpose: "Produce the first dataset." },
          { slot_id: "second", label: "Second dataset", purpose: "Produce the second dataset." },
          { slot_id: "review", label: "Review datasets", purpose: "Review both datasets." },
        ],
      }),
      resourceObservation(runId, 2, "output/first.csv", "d", "text/csv"),
      skeletonFor(runId, 3, { op: "mark_slot", slot_id: "first", status: "claimed_done" }),
    ],
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      resourceObservation(runId, 4, "output/second.csv", "e", "text/csv"),
      skeletonFor(runId, 5, { op: "mark_slot", slot_id: "second", status: "claimed_done" }),
    ],
  });

  const state = await store.load(runId);
  assert.ok(state);
  assert.equal(calls, 2);
  assert.equal(reusedUnrelatedCandidate, true);
  assert.equal(state.outcomes.length, 1, "the second file joined the identity the worker named");
  const registry = state.semanticIdentityRegistry.outcomeByProductKey;
  assert.equal(Object.keys(registry).length, 2, "both files are registered");
  assert.equal(
    new Set(Object.values(registry)).size,
    1,
    "and both resolve to the one Outcome that holds them",
  );
  assert.equal(state.outcomes[0].revisions.length, 2, "the second file is a revision, not a card");
});

test("a revision that renames its Outcome moves the title and keeps the old one", async () => {
  // A check recorded as "Failed comparison check" at v1 kept that heading after
  // v2 recorded it passing, because the name the worker restates on every
  // proposal was discarded for existing identities.
  const runId = "dual-worker-outcome-rename";
  const store = new InMemoryCuratorStore();
  const names = ["Failed comparison check", "Comparison check"];
  let calls = 0;
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "renaming-outcome",
      version: "1",
      async propose(request) {
        const facet = request.facets.find((candidate) => candidate.productKey);
        assert.ok(facet);
        const candidate = calls > 0 ? request.identityCandidates[0] : undefined;
        const localId = `renamed-check-${calls}`;
        const name = names[calls] ?? names[names.length - 1];
        calls += 1;
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "Recorded the comparison check and what it now reports.",
          outcomes: [{
            localId,
            identityRef: candidate?.id ?? "",
            name,
            result: candidate
              ? "All ten cost lines now meet the recorded validation requirements."
              : "Five cost lines lack an acceptable supporting source, so the comparison fails.",
            kind: "validation",
            condition: "healthy",
            changeReason: candidate
              ? "The previously failing check was rerun and every cost line passed."
              : "The first validation run recorded which cost lines were unsupported.",
            facetIds: [facet.id],
            evidenceIds: [...facet.evidenceIds],
            intentIds: request.intents.map((intent) => intent.id),
            slotContributions: [],
            presentation: {
              bindings: [{
                role: "primary",
                logicalResourceId: facet.logicalResourceIds[0],
                evidenceId: facet.evidenceIds[0],
              }],
            },
            representations: [],
          }],
          dispositions: request.facets.map((candidateFacet) => ({
            facetId: candidateFacet.id,
            class: "outcome",
            outcomeRef: localId,
            reason: "This facet is the recorded check output.",
          })),
        };
      },
    },
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Check the comparison and rerun the check once it is fixed.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      skeletonFor(runId, 1, {
        op: "initialize_skeleton",
        reason: "Declare the checking work.",
        slots: [
          { slot_id: "check", label: "Check the comparison", purpose: "Validate the comparison." },
          { slot_id: "review", label: "Review the check", purpose: "Review the check output." },
        ],
      }),
      resourceObservation(runId, 2, "analysis/check.txt", "f", "text/plain"),
      skeletonFor(runId, 3, { op: "mark_slot", slot_id: "check", status: "claimed_done" }),
    ],
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      resourceObservation(runId, 4, "analysis/check.txt", "g", "text/plain"),
      skeletonFor(runId, 5, { op: "mark_slot", slot_id: "review", status: "claimed_done" }),
    ],
  });

  const state = await store.load(runId);
  assert.ok(state);
  assert.equal(calls, 2);
  assert.equal(state.outcomes.length, 1, "the rerun revises one identity");
  const [outcome] = state.outcomes;
  assert.equal(outcome.revisions.length, 2);
  assert.equal(outcome.name, "Comparison check");
  assert.equal(outcome.initialName, "Failed comparison check");
  assert.ok(
    outcome.aliases.includes("Failed comparison check"),
    "the superseded name stays searchable",
  );
});

test("host claim identity revises the same Rationale across batches", async () => {
  const runId = "dual-worker-rationale-identity";
  const store = new InMemoryCuratorStore();
  const claimKeys = [];
  let calls = 0;
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "empty-outcome",
      version: "1",
      async propose(request) {
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "No independently inspectable product was present.",
          outcomes: [],
          dispositions: request.facets.map((facet) => ({
            facetId: facet.id,
            class: "context",
            reason: "This facet is not a work product.",
          })),
        };
      },
    },
    rationaleWorker: {
      name: "identity-rationale",
      version: "1",
      async propose(request) {
        calls += 1;
        const signal = request.signals.find((item) =>
          item.summary.includes("chronological evaluation")
        );
        assert.ok(signal);
        claimKeys.push(signal.claimKey);
        if (calls > 1) {
          assert.ok(request.identityCandidates.some((candidate) =>
            candidate.claimKeys?.includes(signal.claimKey)
          ));
        }
        const localId = `chronology-${calls}`;
        return {
          protocol: "storyline-rationale-delta/v1",
          summary: "Recorded the evaluation decision.",
          rationales: [{
            localId,
            // Deliberately omit identity. The exact claim registry must turn
            // the second proposal into a revision of the first Rationale.
            identityRef: "",
            category: "decision",
            title: "Use chronological evaluation",
            summary: signal.summary,
            taskEffect: "Evaluate later periods without future leakage.",
            attribution: "agent_declared",
            signalIds: [signal.id],
            traceObservationIds: [signal.observationId],
            evidenceIds: [...signal.evidenceIds],
            intentIds: request.intents.map((intent) => intent.id),
            slots: [{
              slotId: "method",
              slotContribution: "Used chronological evaluation to avoid future leakage.",
            }],
          }],
          dispositions: request.signals.map((item) => item.id === signal.id
            ? {
                signalId: item.id,
                disposition: "rationale",
                rationaleRef: localId,
                note: "This is an independently auditable decision.",
              }
            : {
                signalId: item.id,
                disposition: "context",
                rationaleRef: "",
                note: "This signal is context for the decision.",
              }),
        };
      },
    },
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Build a trustworthy demand forecast.",
    startedAt: AT,
  });
  const message = (cursor) => ({
    id: `agent-rationale-${cursor}`,
    runId,
    cursor,
    receivedAt: new Date(Date.parse(AT) + cursor * 1_000).toISOString(),
    kind: "agent_message",
    source: "native",
    channel: "trace",
    authority: "agent_expression",
    status: "progressed",
    summary: "I chose chronological evaluation because random splits would leak future demand.",
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      skeletonFor(runId, 1, {
        op: "initialize_skeleton",
        reason: "Declare the forecast structure.",
        slots: [
          { slot_id: "method", label: "Forecast method", purpose: "Choose a valid evaluation method." },
          { slot_id: "model", label: "Forecast model", purpose: "Build the demand forecast." },
          { slot_id: "report", label: "Forecast report", purpose: "Present the result." },
        ],
      }),
      message(2),
      skeletonFor(runId, 3, { op: "mark_slot", slot_id: "method", status: "claimed_done" }),
    ],
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      message(4),
      skeletonFor(runId, 5, { op: "mark_slot", slot_id: "model", status: "claimed_done" }),
    ],
  });

  const state = await store.load(runId);
  assert.ok(state);
  assert.equal(calls, 2);
  assert.equal(claimKeys[0], claimKeys[1]);
  assert.equal(state.rationales.length, 1);
  assert.equal(state.rationales[0].revisions.length, 2);
  assert.equal(
    state.semanticIdentityRegistry.rationaleByClaimKey[claimKeys[0]],
    state.rationales[0].id,
  );
});

test("a revision the Rationale call proposes on new evidence is recorded as a new version", async () => {
  const runId = "dual-worker-rationale-revision";
  const store = new InMemoryCuratorStore();
  let calls = 0;
  let revisedExistingCandidate = false;
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "empty-outcome",
      version: "1",
      async propose(request) {
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "No work product was present.",
          outcomes: [],
          dispositions: request.facets.map((facet) => ({
            facetId: facet.id,
            class: "unresolved",
            reason: "This fixture contains only metacognitive evidence.",
          })),
        };
      },
    },
    rationaleWorker: {
      name: "revising-rationale",
      version: "1",
      async propose(request) {
        calls += 1;
        const signal = request.signals[0];
        assert.ok(signal);
        const candidate = calls > 1 ? request.identityCandidates[0] : undefined;
        revisedExistingCandidate = revisedExistingCandidate || Boolean(candidate);
        const localId = `independent-claim-${calls}`;
        return {
          protocol: "storyline-rationale-delta/v1",
          summary: "Recorded one independently auditable decision.",
          rationales: [{
            localId,
            identityRef: candidate?.id ?? "",
            category: "decision",
            title: `Independent decision ${calls}`,
            summary: signal.summary,
            taskEffect: `Applied decision ${calls} without merging it into another claim.`,
            attribution: "agent_declared",
            signalIds: [signal.id],
            traceObservationIds: [signal.observationId],
            evidenceIds: [...signal.evidenceIds],
            intentIds: request.intents.map((intent) => intent.id),
            slots: [],
          }],
          dispositions: request.signals.map((candidateSignal) => candidateSignal.id === signal.id
            ? {
                signalId: candidateSignal.id,
                disposition: "rationale",
                rationaleRef: localId,
                note: "This signal records the independent decision.",
              }
            : {
                signalId: candidateSignal.id,
                disposition: "context",
                rationaleRef: "",
                note: "This signal is contextual.",
              }),
        };
      },
    },
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Make and explain two independent implementation decisions.",
    startedAt: AT,
  });
  const decision = (cursor, summary) => ({
    id: `independent-decision-${cursor}`,
    runId,
    cursor,
    receivedAt: new Date(Date.parse(AT) + cursor * 1_000).toISOString(),
    kind: "agent_message",
    source: "native",
    channel: "trace",
    authority: "agent_expression",
    status: "progressed",
    summary,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      skeletonFor(runId, 1, {
        op: "initialize_skeleton",
        reason: "Declare the decision work.",
        slots: [
          { slot_id: "first", label: "First decision", purpose: "Make the first decision." },
          { slot_id: "second", label: "Second decision", purpose: "Make the second decision." },
          { slot_id: "review", label: "Review decisions", purpose: "Review both decisions." },
        ],
      }),
      decision(2, "I chose chronological splitting because future observations must not leak backward."),
      skeletonFor(runId, 3, { op: "mark_slot", slot_id: "first", status: "claimed_done" }),
    ],
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      decision(4, "I selected robust scaling because extreme values would dominate the distance metric."),
      skeletonFor(runId, 5, { op: "mark_slot", slot_id: "second", status: "claimed_done" }),
    ],
  });

  const state = await store.load(runId);
  assert.ok(state);
  assert.equal(calls, 2);
  assert.equal(revisedExistingCandidate, true);
  // The call named the existing Rationale as the one it revises, so the second
  // statement becomes its second version and both pieces of evidence belong to it.
  assert.equal(state.rationales.length, 1);
  assert.equal(state.rationales[0].revisions.length, 2);
  assert.equal(Object.keys(state.semanticIdentityRegistry.rationaleByClaimKey).length, 2);
  assert.equal(
    new Set(Object.values(state.semanticIdentityRegistry.rationaleByClaimKey)).size,
    1,
  );
});

function resourceObservation(runId, cursor, path, hashDigit, mediaType) {
  return {
    id: `web-file-${cursor}`,
    runId,
    cursor,
    receivedAt: AT,
    kind: "file_change",
    source: "native",
    channel: "trace",
    authority: "workspace_observation",
    status: "completed",
    summary: `Updated ${path}.`,
    evidenceAtoms: [{
      id: `web-atom-${cursor}`,
      observationId: `web-file-${cursor}`,
      cursor,
      kind: "file_snapshot",
      channel: "trace",
      authority: "workspace_observation",
      summary: `Updated ${path}.`,
      content: path.endsWith(".html") ? "<html><link rel=\"stylesheet\" href=\"styles.css\"></html>" : "body{}",
      locator: { path, sha256: hashDigit.repeat(64), mediaType },
    }],
  };
}

function structuredValidationObservation(runId, cursor, hashDigit, baselineMae, holdoutMae) {
  const observationId = `structured-validation-${cursor}`;
  return {
    id: observationId,
    runId,
    cursor,
    receivedAt: new Date(Date.parse(AT) + cursor * 1_000).toISOString(),
    kind: "test_result",
    source: "native",
    channel: "trace",
    authority: "execution_result",
    status: "completed",
    summary: `Validated baseline and holdout metrics at revision ${cursor}.`,
    evidenceAtoms: [{
      id: `structured-validation-atom-${cursor}`,
      observationId,
      cursor,
      kind: "test_result",
      channel: "trace",
      authority: "execution_result",
      summary: "Baseline MAE, holdout MAE, and alert threshold comparison.",
      content: JSON.stringify({
        baseline_mae: baselineMae,
        holdout_mae: holdoutMae,
        alert_threshold: 0.8,
      }),
      locator: {
        path: "output/model-evaluation.json",
        sha256: hashDigit.repeat(64),
        mediaType: "application/json",
      },
    }],
  };
}

function skeletonFor(runId, cursor, operation) {
  return {
    id: `skeleton-${runId}-${cursor}`,
    runId,
    cursor,
    receivedAt: AT,
    kind: "skeleton_op",
    source: "emitter",
    channel: "skeleton",
    authority: "agent_expression",
    status: "completed",
    payload: { event: { kind: "skeleton_op", operation } },
  };
}

function lineageAtom({ id, observationId, cursor, path, hashDigit, changeKind }) {
  return {
    id,
    observationId,
    cursor,
    kind: "file_snapshot",
    channel: "trace",
    authority: "workspace_observation",
    summary: `${changeKind} ${path}.`,
    locator: {
      path,
      sha256: hashDigit.repeat(64),
      mediaType: "text/html",
    },
    metadata: {
      changeKind,
      rendererSnapshotResourceId: `resource-${hashDigit.repeat(24)}`,
    },
  };
}

function resourceFacet(cursor, resourcePath) {
  return {
    id: `facet-${cursor}`,
    observationId: `web-file-${cursor}`,
    cursor,
    observedAt: AT,
    kind: "resource_change",
    authority: "workspace_observation",
    summary: `Updated ${resourcePath}.`,
    resourcePath,
    sha256: String(cursor).repeat(64),
    roles: ["outcome"],
    triggering: true,
  };
}

function outcomeBatch(throughCursor, facets) {
  return {
    role: "outcome",
    reason: "quiet_period",
    throughCursor,
    facets,
  };
}

function rationaleBatch(throughCursor, facets) {
  return {
    role: "rationale",
    reason: "quiet_period",
    throughCursor,
    facets,
  };
}

function structuredRationaleFacet(id, observationId, cursor, resourcePath) {
  return {
    id,
    observationId,
    cursor,
    observedAt: AT,
    kind: "structured_result",
    authority: "execution_result",
    summary: "Validated the baseline and holdout metric families.",
    resourcePath,
    roles: ["rationale"],
    triggering: true,
    payload: {
      content: JSON.stringify({
        baseline_mae: 18.4,
        holdout_mae: 11.7,
        alert_threshold: 0.812,
        coverage_rate: 0.91,
        false_alert_rate: 0.12,
        cohort_count: 7000,
        review_required: true,
      }),
    },
  };
}

function emptyRationaleWorker() {
  return {
    name: "empty-rationale",
    version: "1",
    async propose(request) {
      return {
        protocol: "storyline-rationale-delta/v1",
        summary: "No independently auditable metacognition was present.",
        rationales: [],
        dispositions: request.signals.map((signal) => ({
          signalId: signal.id,
          disposition: "context",
          note: "No auditable metacognitive claim.",
        })),
      };
    },
  };
}

function emptyOutcomeWorker() {
  return {
    name: "empty-outcome",
    version: "1",
    async propose(request) {
      return {
        protocol: "storyline-outcome-delta/v1",
        summary: "No independently inspectable work product was present.",
        outcomes: [],
        dispositions: request.facets.map((facet) => ({
          facetId: facet.id,
          class: "context",
          reason: "This facet is contextual rather than a work product.",
        })),
      };
    },
  };
}

test("context-only Rationale dispositions settle without legacy artifact-coverage errors", async () => {
  const runId = "dual-worker-context-settles";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: emptyOutcomeWorker(),
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Inspect a durable result without inventing a rationale.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [resourceObservation(runId, 1, "output/result.json", "a", "application/json")],
  });
  const state = await store.load(runId);
  assert.ok(state);
  const batch = rationaleBatch(1, [structuredRationaleFacet(
    "web-atom-1",
    "web-file-1",
    1,
    "output/result.json",
  )]);
  const request = buildRationaleWorkerRequest({ state, batch });
  const delta = {
    protocol: "storyline-rationale-delta/v1",
    summary: "The evidence contains no independently auditable metacognition.",
    rationales: [],
    dispositions: request.signals.map((signal) => ({
      signalId: signal.id,
      disposition: "context",
      rationaleRef: "",
      note: "This is factual context rather than task reasoning.",
    })),
  };

  assert.doesNotThrow(() => applyRationaleWorkerDelta(state, batch, delta, request));
  assert.equal(state.rationales.length, 0);
  assert.equal(state.unresolvedEvidence.length, 0);
});

test("Boston method narration keeps the judgment and treats its consequence as support", async () => {
  const runId = "dual-worker-boston-rationale-shape";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: emptyOutcomeWorker(),
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Compare Boston rents for a general renter.",
    startedAt: AT,
  });
  const summary = "The reproducible run exposed an important nuance: the one-bedroom pages show a current snapshot that does not exactly equal the last point in their monthly history chart. I’m preserving both instead of silently choosing one—the current budget check will use the dated snapshot, while trend calculations will use the monthly series.";
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [{
      id: "boston-rent-measures",
      runId,
      cursor: 1,
      receivedAt: AT,
      kind: "agent_message",
      source: "native",
      channel: "trace",
      authority: "agent_expression",
      status: "progressed",
      summary,
    }],
  });
  const state = await store.load(runId);
  assert.ok(state);
  const request = buildRationaleWorkerRequest({
    state,
    batch: rationaleBatch(1, [{
      id: "boston-rent-measures:expression",
      observationId: "boston-rent-measures",
      cursor: 1,
      observedAt: AT,
      kind: "agent_expression",
      authority: "agent_expression",
      summary,
      roles: ["rationale"],
      triggering: true,
    }]),
  });

  assert.equal(request.signals.filter((signal) => signal.role === "claim").length, 1);
  assert.ok(request.signals.some((signal) =>
    signal.role === "support" && /preserving both|budget check/iu.test(signal.summary)
  ));
});

test("Boston next-artifact prose is removed from Rationale signals", async () => {
  const runId = "dual-worker-boston-rationale-workflow-prose";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: emptyOutcomeWorker(),
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({ type: "start_run", runId, userPrompt: "Compare rents.", startedAt: AT });
  const summary = "I’ve kept the listing history separate from the broader rent index because they answer different questions. The next artifact will calculate both views and a screening score so the judgment is inspectable.";
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [{
      id: "boston-rent-plan",
      runId,
      cursor: 1,
      receivedAt: AT,
      kind: "agent_message",
      source: "native",
      channel: "trace",
      authority: "agent_expression",
      status: "progressed",
      summary,
    }],
  });
  const state = await store.load(runId);
  assert.ok(state);
  const request = buildRationaleWorkerRequest({
    state,
    batch: rationaleBatch(1, [{
      id: "boston-rent-plan:expression",
      observationId: "boston-rent-plan",
      cursor: 1,
      observedAt: AT,
      kind: "agent_expression",
      authority: "agent_expression",
      summary,
      roles: ["rationale"],
      triggering: true,
    }]),
  });

  assert.equal(request.signals.length, 1);
  assert.match(request.signals[0].summary, /answer different questions/iu);
});

test("Outcome Worker text accepted at its 160-character boundary commits atomically", async () => {
  const runId = "dual-worker-public-outcome-copy";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: emptyOutcomeWorker(),
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Create a plain-language neighborhood comparison.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      {
        ...skeleton(1, {
          op: "initialize_skeleton",
          reason: "Declare the public comparison.",
          slots: [
            { slot_id: "report", label: "Neighborhood comparison", purpose: "Explain the choice in ordinary language." },
            { slot_id: "evidence", label: "Supporting evidence", purpose: "Preserve the checked evidence." },
            { slot_id: "review", label: "Decision review", purpose: "Check the comparison before delivery." },
          ],
        }),
        runId,
      },
      resourceObservation(runId, 2, "report/comparison.md", "c", "text/markdown"),
    ],
  });
  const state = await store.load(runId);
  assert.ok(state);
  const batch = outcomeBatch(2, [resourceFacet(2, "report/comparison.md")]);
  const request = buildOutcomeWorkerRequest({ state, batch });
  const facet = request.facets[0];
  const result = "A reusable neighborhood comparison now combines rent, commute reliability, and flood exposure so renters can weigh all three areas before choosing.";
  const slotText = "The comparison gives renters one clear place to weigh price, travel reliability, and flood exposure before deciding where to focus their search.";
  const changeReason = "Added after the wider evidence review showed that price alone could not support a dependable neighborhood choice for an ordinary renter.";
  assert.ok([...result].length > 120 && [...result].length <= 160);
  assert.ok([...slotText].length > 120 && [...slotText].length <= 160);
  assert.ok([...changeReason].length <= 160);

  assert.doesNotThrow(() => applyOutcomeWorkerDelta(state, batch, {
    protocol: "storyline-outcome-delta/v2",
    summary: "Created a public neighborhood comparison.",
    outcomes: [{
      localId: "neighborhood-comparison",
      identityRef: "",
      name: "Neighborhood Comparison",
      result,
      kind: "report",
      condition: "healthy",
      changeReason,
      facetIds: [facet.id],
      evidenceIds: [...facet.evidenceIds],
      intentIds: [request.intents[0].id],
      slotContributions: [{ slotId: "report", text: slotText }],
      presentation: {
        title: "",
        bindings: [{
          role: "primary",
          logicalResourceId: facet.logicalResourceIds[0],
          evidenceId: "",
          label: "",
        }],
      },
      representations: [],
    }],
    identityDecisions: [],
    dispositions: [{
      facetId: facet.id,
      class: "outcome",
      outcomeRef: "neighborhood-comparison",
      reason: "The report is an independently useful comparison.",
    }],
    relations: [],
  }));
  assert.equal(state.outcomes.length, 1);
  assert.equal(state.outcomes[0].revisions[0].result, result);
});

test("repeated validation results reuse the identity of the product they check", async () => {
  const runId = "dual-worker-validation-product-identity";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: emptyOutcomeWorker(),
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Build and verify a public route-status page.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      resourceObservation(runId, 1, "index.html", "a", "text/html"),
      {
        id: "page-content-check",
        runId,
        cursor: 2,
        receivedAt: new Date(Date.parse(AT) + 2_000).toISOString(),
        kind: "test_result",
        source: "native",
        channel: "trace",
        authority: "execution_result",
        status: "completed",
        summary: "Checked that index.html contains every required route status.",
        evidenceAtoms: [{
          id: "page-content-check:test-result",
          observationId: "page-content-check",
          cursor: 2,
          kind: "test_result",
          channel: "trace",
          authority: "execution_result",
          summary: "Checked that index.html contains every required route status.",
          locator: {
            command: "python3 -c 'from pathlib import Path; text = Path(\"index.html\").read_text(); assert \"Museum Gardens\" in text'",
          },
          metadata: { status: "completed", exitCode: 0 },
        }],
      },
      {
        id: "page-script-check",
        runId,
        cursor: 3,
        receivedAt: new Date(Date.parse(AT) + 3_000).toISOString(),
        kind: "test_result",
        source: "native",
        channel: "trace",
        authority: "execution_result",
        status: "completed",
        summary: "Checked that the inline script in index.html parses.",
        evidenceAtoms: [{
          id: "page-script-check:test-result",
          observationId: "page-script-check",
          cursor: 3,
          kind: "test_result",
          channel: "trace",
          authority: "execution_result",
          summary: "Checked that the inline script in index.html parses.",
          locator: {
            command: "node -e 'const html = fs.readFileSync(\"index.html\", \"utf8\"); new Function(html)'",
          },
          metadata: { status: "completed", exitCode: 0 },
        }],
      },
    ],
  });
  const state = await store.load(runId);
  assert.ok(state);
  assert.match(
    state.evidenceAtoms.find((atom) => atom.id === "page-content-check:test-result")?.locator?.command ?? "",
    /index\.html/,
  );

  const pageRequest = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(3, [resourceFacet(1, "index.html")]),
  });
  const validationRequest = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(3, [
      {
        id: "page-content-check:test-result",
        observationId: "page-content-check",
        cursor: 2,
        observedAt: new Date(Date.parse(AT) + 2_000).toISOString(),
        kind: "validation_result",
        authority: "execution_result",
        summary: "Checked that index.html contains every required route status.",
        roles: ["outcome"],
        triggering: true,
      },
      {
        id: "page-script-check:test-result",
        observationId: "page-script-check",
        cursor: 3,
        observedAt: new Date(Date.parse(AT) + 3_000).toISOString(),
        kind: "validation_result",
        authority: "execution_result",
        summary: "Checked that the inline script in index.html parses.",
        roles: ["outcome"],
        triggering: true,
      },
    ]),
  });

  assert.equal(validationRequest.facets[0].productKey, pageRequest.facets[0].productKey);
  assert.equal(validationRequest.facets[1].productKey, pageRequest.facets[0].productKey);
});

test("an archived exact-hash webpage copy stays in the original product lineage", async () => {
  const runId = "dual-worker-archived-web-version";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: emptyOutcomeWorker(),
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Build a page and preserve its first version.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      resourceObservation(runId, 1, "index.html", "a", "text/html"),
      resourceObservation(runId, 2, "versions/route-status-v0.html", "a", "text/html"),
    ],
  });
  const state = await store.load(runId);
  assert.ok(state);

  const original = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(2, [resourceFacet(1, "index.html")]),
  });
  const archived = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(2, [resourceFacet(2, "versions/route-status-v0.html")]),
  });

  assert.equal(archived.facets[0].productKey, original.facets[0].productKey);
});

test("a main webpage continues a recent archived first-pass lineage", async () => {
  const runId = "dual-worker-first-pass-before-main-page";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: emptyOutcomeWorker(),
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Save a first pass, then publish its revised main page.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      resourceObservation(runId, 1, "versions/route-status-v0-first-pass.html", "a", "text/html"),
      resourceObservation(runId, 6, "index.html", "b", "text/html"),
    ],
  });
  const state = await store.load(runId);
  assert.ok(state);

  const firstPass = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(1, [resourceFacet(1, "versions/route-status-v0-first-pass.html")]),
  });
  const mainPage = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(6, [resourceFacet(6, "index.html")]),
  });

  assert.equal(mainPage.facets[0].productKey, firstPass.facets[0].productKey);
});

test("a version note that links the main page stays in its webpage lineage", async () => {
  const runId = "dual-worker-version-note-companion";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: emptyOutcomeWorker(),
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Publish a revised page and preserve its version note.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      resourceObservation(runId, 1, "versions/route-v0-first-pass.html", "a", "text/html"),
      resourceObservation(runId, 6, "index.html", "b", "text/html"),
      {
        ...resourceObservation(runId, 7, "versions/route-v1-revised.md", "c", "text/markdown"),
        evidenceAtoms: [{
          id: "web-atom-7",
          observationId: "web-file-7",
          cursor: 7,
          kind: "file_snapshot",
          channel: "trace",
          authority: "workspace_observation",
          summary: "Updated versions/route-v1-revised.md.",
          content: "# Revised version\n\nThe browser-facing revised page is [index](../index.html).",
          locator: {
            path: "versions/route-v1-revised.md",
            sha256: "c".repeat(64),
            mediaType: "text/markdown",
          },
        }],
      },
    ],
  });
  const state = await store.load(runId);
  assert.ok(state);

  const mainPage = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(7, [resourceFacet(6, "index.html")]),
  });
  const versionNote = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(7, [resourceFacet(7, "versions/route-v1-revised.md")]),
  });

  assert.equal(versionNote.facets[0].productKey, mainPage.facets[0].productKey);
});

test("archived report drafts, the final report, and its HTML edition share one product", async () => {
  const runId = "dual-worker-versioned-report-product";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: emptyOutcomeWorker(),
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Compare Boston neighborhoods, revise the analysis, and publish the report.",
    startedAt: AT,
  });
  const withContent = (cursor, path, hashDigit, mediaType, content) => ({
    ...resourceObservation(runId, cursor, path, hashDigit, mediaType),
    evidenceAtoms: [{
      ...resourceObservation(runId, cursor, path, hashDigit, mediaType).evidenceAtoms[0],
      content,
    }],
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      withContent(1, "versions/first_version.md", "a", "text/markdown", "@@ -1,0 +1,3 @@\n+# First version — Boston rent decision\n+\n+Initial comparison."),
      withContent(2, "versions/revised_version.md", "b", "text/markdown", "@@ -1,0 +1,3 @@\n+# Revised Boston rent decision\n+\n+Broader evidence revision."),
      withContent(3, "report.md", "c", "text/markdown", "@@ -1,0 +1,3 @@\n+# Where should I rent around Boston?\n+\n+Final recommendation."),
      withContent(4, "boston_rent_decision.html", "d", "text/html", "@@ -1,0 +1,2 @@\n+<title>Where should I rent around Boston?</title>\n+<a href=\"report.md\">Report</a><a href=\"versions/first_version.md\">First</a>"),
      withContent(5, "data/rent_snapshot_1br.csv", "e", "text/csv", "area,rent\nJP,2500\n"),
    ],
  });
  const state = await store.load(runId);
  assert.ok(state);

  const keys = [
    [1, "versions/first_version.md"],
    [2, "versions/revised_version.md"],
    [3, "report.md"],
    [4, "boston_rent_decision.html"],
  ].map(([cursor, path]) => buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(5, [resourceFacet(cursor, path)]),
  }).facets[0].productKey);
  assert.equal(new Set(keys).size, 1, JSON.stringify(keys));

  const datasetKey = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(5, [resourceFacet(5, "data/rent_snapshot_1br.csv")]),
  }).facets[0].productKey;
  assert.notEqual(datasetKey, keys[0]);
});

test("long command validations inherit referenced product identities", async () => {
  const runId = "dual-worker-long-command-validation";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: emptyOutcomeWorker(),
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Build and validate a public page.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [
      resourceObservation(runId, 1, "index.html", "a", "text/html"),
      {
        id: "long-page-check",
        runId,
        cursor: 2,
        receivedAt: new Date(Date.parse(AT) + 2_000).toISOString(),
        kind: "command",
        source: "native",
        channel: "trace",
        authority: "execution_result",
        status: "completed",
        summary: "A deliberately truncated validation summary that omits the target path...",
        evidenceAtoms: [{
          id: "long-page-check:command-result",
          observationId: "long-page-check",
          cursor: 2,
          kind: "command_result",
          channel: "trace",
          authority: "execution_result",
          summary: "A deliberately truncated validation summary that omits the target path...",
          locator: {
            command: "python3 -c 'from pathlib import Path; text=Path(\"index.html\").read_text(); assert \"Museum Gardens\" in text'",
          },
          metadata: { status: "completed", exitCode: 0 },
        }],
      },
    ],
  });
  const state = await store.load(runId);
  assert.ok(state);
  const page = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(2, [resourceFacet(1, "index.html")]),
  });
  const check = buildOutcomeWorkerRequest({
    state,
    batch: outcomeBatch(2, [{
      id: "long-page-check:command-result",
      observationId: "long-page-check",
      cursor: 2,
      observedAt: new Date(Date.parse(AT) + 2_000).toISOString(),
      kind: "execution_result",
      authority: "execution_result",
      summary: "A deliberately truncated validation summary that omits the target path...",
      roles: ["outcome"],
      triggering: true,
    }]),
  });

  assert.equal(check.facets[0].productKey, page.facets[0].productKey);
});

test("one artifact can support a Rationale without also becoming unresolved", async () => {
  const runId = "dual-worker-shared-rationale-evidence";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: emptyOutcomeWorker(),
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Interpret a validated evaluation result.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [structuredValidationObservation(runId, 1, "b", 18.4, 11.7)],
  });
  const state = await store.load(runId);
  assert.ok(state);
  const batch = rationaleBatch(1, [structuredRationaleFacet(
    "structured-validation-atom-1",
    "structured-validation-1",
    1,
    "output/model-evaluation.json",
  )]);
  const request = buildRationaleWorkerRequest({ state, batch });
  assert.ok(request.signals.length > 1);
  const selected = request.signals[0];
  const delta = {
    protocol: "storyline-rationale-delta/v1",
    summary: "Captured one bounded interpretation while leaving sibling signals undecided.",
    rationales: [{
      localId: "evaluation-interpretation",
      identityRef: "",
      category: "insight",
      title: "Holdout error improved",
      summary: selected.summary,
      taskEffect: "The stronger model remains worth presenting against the baseline.",
      attribution: "curator_inferred",
      signalIds: [selected.id],
      traceObservationIds: [selected.observationId],
      evidenceIds: [...selected.evidenceIds],
      intentIds: request.intents.slice(0, 1).map((intent) => intent.id),
      slots: [],
    }],
    dispositions: request.signals.map((signal) => signal.id === selected.id
      ? {
          signalId: signal.id,
          disposition: "rationale",
          rationaleRef: "evaluation-interpretation",
          note: "This bounded result changed the task interpretation.",
        }
      : {
          signalId: signal.id,
          disposition: "unresolved",
          rationaleRef: "",
          note: "This sibling claim is not independently interpretable yet.",
        }),
  };

  assert.doesNotThrow(() => applyRationaleWorkerDelta(state, batch, delta, request));
  assert.equal(state.rationales.length, 1);
  assert.equal(
    state.unresolvedEvidence.some((item) =>
      item.evidenceAtomIds.includes("structured-validation-atom-1")
    ),
    false,
  );
});

test("a large facet body is trimmed to the excerpt the signal schema accepts", async () => {
  // createRationaleSignals rejects the whole request when one facet excerpt
  // passes 4096 characters, and a rejected request cannot be repaired — its
  // batch fails both attempts and every signal in it is lost. A live run lost
  // six rationale batches this way after the per-facet budget was raised past
  // the bound the validator enforces.
  const runId = "rationale-excerpt-bound";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "unused-outcome",
      version: "1",
      async propose() { throw new Error("No cycle should fire in this test."); },
    },
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Record what the long validation output established.",
    startedAt: AT,
  });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [resourceObservation(runId, 1, "output/metrics.json", "1", "application/json")],
  });
  const state = await store.load(runId);
  const facet = structuredRationaleFacet("big-atom", "big-file", 1, "output/metrics.json");
  facet.payload = {
    content: `${JSON.stringify({ baseline_mae: 18.4, holdout_mae: 11.7 })}\n${"x".repeat(40_000)}`,
  };
  const request = buildRationaleWorkerRequest({
    state,
    batch: rationaleBatch(1, [facet]),
  });
  const excerpts = request.signals
    .map((signal) => signal.excerpt)
    .filter((excerpt) => typeof excerpt === "string");
  assert.ok(excerpts.length > 0, "the oversized body must still reach the Worker as an excerpt");
  for (const excerpt of excerpts) {
    assert.ok(
      excerpt.length <= 4096,
      `excerpt of ${excerpt.length} characters exceeds the bound the validator enforces`,
    );
  }
});

test("evidence already carried as unresolved is not recorded a second time", async () => {
  // The canonical validator rejects a proposal that re-records an open
  // unresolved atom, and a rejected proposal takes its whole batch with it — a
  // live run lost its finish drain that way. This pins the invariant the host
  // now guards (one open record per atom, no error across cycles or at
  // finish); it does not reproduce that run's path, which needed several
  // facets of one observation to fall back to the same synthesized atom.
  const runId = "unresolved-repeat";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "always-unresolved-outcome",
      version: "1",
      async propose(request) {
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "Nothing here is a delivery.",
          outcomes: [],
          dispositions: request.facets.map((facet) => ({
            facetId: facet.id,
            class: "unresolved",
            reason: "Machinery with no task meaning.",
          })),
        };
      },
    },
    rationaleWorker: {
      name: "always-unresolved-rationale",
      version: "1",
      async propose(request) {
        return {
          protocol: "storyline-rationale-delta/v1",
          summary: "Nothing here is an auditable judgment.",
          rationales: [],
          dispositions: request.signals.map((signal) => ({
            signalId: signal.id,
            disposition: "unresolved",
            note: "No auditable judgment.",
          })),
        };
      },
    },
    clock: { now: () => AT },
    intervalPolicy: { mode: "events", size: 1 },
  });
  await curator.process({
    type: "start_run",
    runId,
    userPrompt: "Build something.",
    startedAt: AT,
  });
  const first = await curator.process({
    type: "ingest_observations",
    runId,
    observations: [resourceObservation(runId, 1, "output/metrics.json", "1", "application/json")],
  });
  const second = await curator.process({
    type: "ingest_observations",
    runId,
    observations: [resourceObservation(runId, 2, "output/metrics.json", "2", "application/json")],
  });
  const finished = await curator.process({ type: "finish_run", runId });

  const errors = [first, second, finished]
    .flatMap((result) => result.snapshot.diagnostics)
    .filter((item) => item.severity === "error");
  assert.deepEqual(
    errors.map((item) => item.code),
    [],
    JSON.stringify(errors.map((item) => item.summary)),
  );
  const atomIds = finished.snapshot.unresolvedEvidence.flatMap((item) => item.evidenceAtomIds);
  assert.ok(atomIds.length > 0, "the fixture must actually produce unresolved evidence");
  assert.equal(new Set(atomIds).size, atomIds.length, "an atom is carried by one unresolved record");
});

test("a source note offers its judgement as a claim and drops its bookkeeping", async () => {
  // Verbatim from family-reunion-chicago-v3: forty notes of this shape produced
  // 288 per-line signals, every one of them "support", and the worker answered
  // "no new independently auditable rationale is warranted" — 485 signal slots
  // across the run for one Rationale. The judgement was in the file all along.
  const note = [
    "@@ -1,0 +1,6 @@",
    "+# Garfield Park Conservatory adult group visits",
    "+",
    "+- Source date: current web page; accessed 2026-08-20.",
    "+- URL: https://garfieldconservatory.org/group-visits/adult-group-visits/",
    "+- Taken from it: Groups may be up to 65 people. Private guided tours require a request at least two weeks ahead and are limited to 20 people per start.",
    "+- Use in this work: Call/request deadline and the decision not to count a lunchroom or guided-tour fee.",
  ].join("\n");

  const runId = "dual-worker-source-note-claims";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "unused-outcome",
      version: "1",
      async propose() { throw new Error("The quiet period should not elapse in this test."); },
    },
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({ type: "start_run", runId, userPrompt: "Research venues.", startedAt: AT });
  await curator.process({
    type: "ingest_observations",
    runId,
    observations: [resourceObservation(runId, 1, "sources/garfield_conservatory_adult_groups.md", "1", "text/markdown")],
  });
  const state = await store.load(runId);
  assert.ok(state);

  const request = buildRationaleWorkerRequest({
    state,
    batch: rationaleBatch(1, [{
      id: "note-atom-1",
      observationId: "note-obs-1",
      cursor: 1,
      observedAt: AT,
      kind: "structured_result",
      authority: "workspace_observation",
      // For a file change the facet summary is the diff header. It is never
      // rationale-bearing, and it used to decide the role of every line under it.
      summary: "add sources/garfield_conservatory_adult_groups.md (observer receipt",
      resourcePath: "sources/garfield_conservatory_adult_groups.md",
      roles: ["rationale"],
      triggering: true,
      payload: { content: note },
    }]),
  });

  const summaries = request.signals.map((signal) => signal.summary);
  assert.ok(
    !summaries.some((summary) => /^@@|^# |Source date:|^URL:/.test(summary)),
    `hunk headers, headings and trace fields are not judgements: ${JSON.stringify(summaries)}`,
  );
  const claims = request.signals.filter((signal) => signal.role === "claim");
  assert.ok(
    claims.some((signal) => /decision not to count a lunchroom/.test(signal.summary)),
    `the line stating the decision is offered as a claim: ${JSON.stringify(summaries)}`,
  );
  assert.ok(request.signals.length <= 5, `four lines plus the summary, not twelve: ${request.signals.length}`);
});

test("the request sheds its Outcome index before it shortens an excerpt", async () => {
  // The index is the cheapest thing here to lose and the excerpts the dearest:
  // a worker that cannot see a file's contents restates it from a
  // 240-character summary, which is how one recorded run reported a total that
  // only existed on a diff's removed side.
  const runId = "dual-worker-index-budget";
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "unused-outcome",
      version: "1",
      async propose() { throw new Error("The quiet period should not elapse in this test."); },
    },
    rationaleWorker: emptyRationaleWorker(),
    clock: { now: () => AT },
  });
  await curator.process({ type: "start_run", runId, userPrompt: "Record many sources.", startedAt: AT });
  // Enough Outcomes that the index cannot be a rounding error, each with a
  // long name so it costs real bytes.
  const observations = [];
  for (let index = 0; index < 60; index += 1) {
    observations.push(resourceObservation(
      runId,
      index + 1,
      `sources/venue_${String(index).padStart(3, "0")}_accessibility_and_group_booking.md`,
      String(index),
      "text/markdown",
    ));
  }
  await curator.process({ type: "ingest_observations", runId, observations });
  const state = await store.load(runId);
  assert.ok(state);

  const request = buildOutcomeWorkerRequest({
    state,
    batch: {
      role: "outcome",
      reason: "quiet_period",
      throughCursor: 60,
      facets: [{
        id: "big-atom",
        observationId: "big-obs",
        cursor: 60,
        observedAt: AT,
        kind: "resource_change",
        authority: "workspace_observation",
        summary: "add sources/venue_000_accessibility_and_group_booking.md",
        resourcePath: "sources/venue_000_accessibility_and_group_booking.md",
        roles: ["outcome"],
        triggering: true,
        payload: { content: "x".repeat(40 * 1024) },
      }],
    },
  });

  const bytes = Buffer.byteLength(JSON.stringify(request), "utf8");
  assert.ok(bytes <= 48 * 1024, `request fits its budget: ${bytes}`);
  assert.ok(request.facets[0].excerpt, "the file's contents survived");
  const indexBytes = Buffer.byteLength(JSON.stringify(request.outcomeIndex ?? []), "utf8");
  assert.ok(indexBytes <= 12 * 1024, `the index stays inside its own cap: ${indexBytes}`);
});
