import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

// The answer an assistant states to the user is a delivery — often the only
// place the answer exists — but nothing about it can be opened or rerun. It is
// therefore admitted as an Outcome and carried through the whole vertical
// slice as *claimed*: derived from evidence authority by the host, projected as
// its own renderer status, and marked on the v2 card so a reader can tell what
// they are taking on the assistant's word.

let compileStorylineScene;
let createStorylineCurator;
let InMemoryCuratorStore;
let projectRendererStorylineInput;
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
  ({ projectRendererStorylineInput } = await vite.ssrLoadModule(
    "/src/storyline-curator/renderer-input.ts",
  ));
  ({ compileStorylineScene } = await vite.ssrLoadModule(
    "/src/storyline-renderer/presentation.ts",
  ));
});

after(async () => vite?.close());

const RUN_ID = "claimed-outcome";

function skeleton(cursor) {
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
    payload: {
      event: {
        kind: "skeleton_op",
        operation: {
          op: "initialize_skeleton",
          reason: "Plan the work",
          slots: [
            { slot_id: "data", label: "Data", purpose: "Prepare data" },
            { slot_id: "method", label: "Method", purpose: "Explain method" },
            { slot_id: "answer", label: "Answer", purpose: "Deliver the answer" },
          ],
        },
      },
    },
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
    summary: "Generated the cost comparison table.",
    evidenceAtoms: [{
      id: `atom-comparison-${cursor}`,
      observationId: `file-${cursor}`,
      cursor,
      kind: "file_snapshot",
      channel: "trace",
      authority: "workspace_observation",
      summary: "Generated comparison.csv with the one-year totals.",
      content: "scenario,annual_cost\nkeep,8477\n",
      locator: {
        path: "output/comparison.csv",
        sha256: "b".repeat(64),
        mediaType: "text/csv",
      },
      metadata: { rendererSnapshotResourceId: `resource-${"b".repeat(24)}` },
    }],
  };
}

function answerObservation(cursor) {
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
    summary: "## Recommendation Sell the car now, after three real sale offers and one rehearsal trip by train.",
  };
}

/**
 * One Outcome per batch: the stated answer when the batch carries one,
 * otherwise the saved file. With `restateSavedProduct`, the stated answer
 * instead revises the already-saved product, which is how an outcome that was
 * observed can later be handed evidence that is only the assistant's word.
 */
function scriptedOutcomeWorker({ restateSavedProduct = false } = {}) {
  const ANSWER_NAME = "Recommendation on the car";
  const SAVED_NAME = "One-year cost comparison";
  return {
    name: "scripted-outcome-worker",
    version: "1",
    async propose(request) {
      const answerFacet = request.facets.find((facet) => facet.id.endsWith(":expression"));
      const fileFacet = request.facets.find((facet) => facet.logicalResourceIds.length > 0);
      const savedIdentity = (request.identityCandidates ?? [])
        .find((candidate) => candidate.name === SAVED_NAME);
      const restating = Boolean(restateSavedProduct && answerFacet && savedIdentity);
      const facet = answerFacet ?? fileFacet;
      const unchanged = (request.identityCandidates ?? []).map((candidate) => ({
        identityRef: candidate.id,
        decision: "unchanged",
        reason: "No fresh evidence for this identity.",
      }));
      if (!facet) {
        return {
          protocol: "storyline-outcome-delta/v1",
          summary: "Nothing delivered in this batch.",
          outcomes: [],
          identityDecisions: unchanged,
          dispositions: request.facets.map((item) => ({
            facetId: item.id,
            class: "context",
            outcomeRef: "",
            reason: "Not a delivery.",
          })),
          relations: [],
        };
      }
      const isAnswer = Boolean(answerFacet) && !restating;
      return {
        protocol: "storyline-outcome-delta/v1",
        summary: "Recorded one delivery.",
        outcomes: [{
          localId: "delivery",
          identityRef: restating ? savedIdentity.id : "",
          name: isAnswer ? ANSWER_NAME : SAVED_NAME,
          result: isAnswer
            ? "The assistant recommends selling the car after three sale offers and a rehearsal trip."
            : "A one-year comparison of keeping the car against selling it.",
          kind: isAnswer ? "report" : "dataset",
          condition: "healthy",
          changeReason: restating
            ? "The assistant restated what the saved comparison shows."
            : isAnswer ? "The answer was stated to the user." : "First comparison saved.",
          facetIds: [facet.id],
          evidenceIds: facet.evidenceIds,
          intentIds: request.intents.slice(0, 1).map((intent) => intent.id),
          slotContributions: [{
            slotId: isAnswer ? "answer" : "data",
            text: isAnswer ? "Stated the recommendation." : "Saved the comparison.",
          }],
          presentation: {
            title: "",
            bindings: facet.logicalResourceIds.length > 0
              ? [{
                role: "primary",
                logicalResourceId: facet.logicalResourceIds[0],
                evidenceId: "",
                label: "",
              }]
              : [{
                role: "primary",
                logicalResourceId: "",
                evidenceId: facet.evidenceIds[0],
                label: "",
              }],
          },
          representations: [],
        }],
        identityDecisions: unchanged
          .filter((decision) => !restating || decision.identityRef !== savedIdentity.id),
        dispositions: request.facets.map((item) => (item.id === facet.id
          ? { facetId: item.id, class: "outcome", outcomeRef: "delivery", reason: "The delivery." }
          : { facetId: item.id, class: "context", outcomeRef: "", reason: "Supporting." })),
        relations: [],
      };
    },
  };
}

/** Records nothing: this test is about the Outcome lane. */
function silentRationaleWorker() {
  return {
    name: "silent-rationale-worker",
    version: "1",
    async propose(request) {
      return {
        protocol: "storyline-rationale-delta/v1",
        summary: "No auditable judgment in this batch.",
        rationales: [],
        identityDecisions: (request.identityCandidates ?? []).map((candidate) => ({
          identityRef: candidate.identityRef,
          decision: "unchanged",
          reason: "No fresh signal.",
        })),
        dispositions: request.signals.map((signal) => ({
          signalId: signal.id,
          disposition: "context",
          rationaleRef: "",
          note: "Supporting evidence only.",
        })),
        relations: [],
      };
    },
  };
}

async function curateAnswerRun(options = {}) {
  const curator = createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker: scriptedOutcomeWorker(options),
    rationaleWorker: silentRationaleWorker(),
    // One window per trace event, so the saved file and the stated answer are
    // curated as separate deliveries.
    intervalPolicy: { mode: "events", size: 1 },
  });
  await curator.process({ type: "start_run", runId: RUN_ID, userPrompt: "Should we sell the car?" });
  const result = await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [skeleton(1), fileObservation(2), answerObservation(3)],
  });
  return { curator, result };
}

test("an answer with only the assistant's word behind it is recorded as claimed", async () => {
  const { result } = await curateAnswerRun();
  const outcomes = result.snapshot.outcomes;
  assert.ok(outcomes.length >= 2, JSON.stringify(result.snapshot.diagnostics));

  const stated = outcomes.find((outcome) => outcome.name === "Recommendation on the car");
  const saved = outcomes.find((outcome) => outcome.name === "One-year cost comparison");
  assert.ok(stated, "the stated answer must become an Outcome");
  assert.ok(saved, "the saved file must still become an Outcome");

  const statedRevision = stated.revisions.at(-1);
  assert.equal(statedRevision.formation, "claimed");
  assert.equal(statedRevision.assurance, "agent_reported");

  // Nothing changes for work that was actually observed.
  const savedRevision = saved.revisions.at(-1);
  assert.equal(savedRevision.formation, "materialized");
  assert.equal(savedRevision.assurance, "observed");
});

test("an observed Outcome is never regressed to claimed by a later restatement", async () => {
  const curator = createStorylineCurator({
    store: new InMemoryCuratorStore(),
    outcomeWorker: scriptedOutcomeWorker({ restateSavedProduct: true }),
    rationaleWorker: silentRationaleWorker(),
    intervalPolicy: { mode: "events", size: 1 },
  });
  await curator.process({ type: "start_run", runId: RUN_ID, userPrompt: "Should we sell the car?" });
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [skeleton(1), fileObservation(2)],
  });
  // The assistant now states the answer, and the Worker revises the saved
  // product citing only that message. Formation may only advance, so the
  // revision must stay materialized — `rules.ts` rejects the regression
  // outright, which would discard the whole delta.
  const result = await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [answerObservation(3)],
  });
  assert.deepEqual(result.snapshot.diagnostics ?? [], []);
  const saved = result.snapshot.outcomes.find((outcome) =>
    outcome.name === "One-year cost comparison"
  );
  assert.equal(saved.revisions.length, 2);
  assert.deepEqual(
    saved.revisions.map((revision) => revision.formation),
    ["materialized", "materialized"],
  );
  // The evidence for the newest revision really is only the assistant's word:
  // assurance still records that, even though formation cannot move back.
  assert.equal(saved.revisions.at(-1).assurance, "agent_reported");
});

test("claimed reaches the v2 card as its own status and marker flag", async () => {
  const { result } = await curateAnswerRun();
  const rendererInput = projectRendererStorylineInput(result.snapshot, {
    curationMode: "full",
    curationState: "ready",
    acceptance: "passed",
    deliveryRevision: 1,
  });
  const stated = rendererInput.outcomes.find((outcome) =>
    outcome.title === "Recommendation on the car"
  );
  const saved = rendererInput.outcomes.find((outcome) =>
    outcome.title === "One-year cost comparison"
  );
  assert.equal(stated.revisions.at(-1).status, "claimed");
  assert.equal(saved.revisions.at(-1).status, "materialized");

  const scene = compileStorylineScene({ storyline: rendererInput });
  const cards = Object.values(scene.revisionCards);
  const statedCard = cards.find((card) => card.title === "Recommendation on the car");
  const savedCard = cards.find((card) => card.title === "One-year cost comparison");
  assert.equal(statedCard.claimed, true);
  assert.equal(savedCard.claimed, undefined);
  // A stated answer is delivered, not half-built.
  assert.equal(statedCard.status, "complete");
});
