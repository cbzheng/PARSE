import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let createStorylineCurator;
let InMemoryCuratorStore;
let applyJudgeProposal;
let currentIntentView;
let snapshotAt;
let validateJudgeProposal;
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
  ({ createStorylineCurator } =
    await vite.ssrLoadModule("/src/storyline-curator/index.ts"));
  ({ applyJudgeProposal, currentIntentView, snapshotAt, validateJudgeProposal } =
    await vite.ssrLoadModule("/src/storyline-curator/rules.ts"));
  ({ InMemoryCuratorStore } = await vite.ssrLoadModule(
    "/src/storyline-curator/stores.ts",
  ));
});

after(async () => vite?.close());

const RUN_ID = "skeleton-v5";
const AT = "2026-08-01T00:00:00.000Z";

// The internal commit format: every worker delta is translated into one of
// these proposals, then validated and applied by the Curator rules.
const proposal = (operations, summary = "Reconciled the frozen batch.") => ({
  protocol: "storyline-semantic-judge/v3",
  summary,
  operations,
});

const slotAccount = (slotId, itemId, text, entityKind, entityRef, revisionRef = "") => ({
  kind: "revise_slot_account",
  slotId,
  reason: "Refresh the slot account after attached semantic work changed.",
  items: [{
    itemId,
    text,
    revision: { entityKind, entityRef, revisionRef },
  }],
});

function emitter(cursor, operation) {
  return {
    id: `emit-observation-${cursor}`,
    runId: RUN_ID,
    cursor,
    receivedAt: `2026-08-01T00:00:${String(cursor).padStart(2, "0")}.000Z`,
    kind: "skeleton_op",
    source: "emitter",
    channel: "skeleton",
    authority: "agent_expression",
    status: "unknown",
    payload: {
      event: {
        schema_version: 4,
        event_id: `emit-${String(cursor).padStart(4, "0")}`,
        timestamp: `2026-08-01T00:00:${String(cursor).padStart(2, "0")}.000Z`,
        kind: "skeleton_op",
        agent_id: "main",
        operation,
      },
    },
  };
}

function artifact(cursor, kind, atomKind, id) {
  const observationId = `artifact-observation-${cursor}`;
  return {
    id: observationId,
    runId: RUN_ID,
    cursor,
    receivedAt: `2026-08-01T00:00:${String(cursor).padStart(2, "0")}.000Z`,
    kind,
    source: "native",
    channel: "trace",
    authority: "workspace_observation",
    status: "completed",
    summary: `Observed ${id}.`,
    evidenceAtoms: [{
      id,
      observationId,
      cursor,
      channel: "trace",
      authority: "workspace_observation",
      kind: atomKind,
      summary: `Artifact evidence ${id}.`,
      locator: { path: "report/index.html" },
      metadata: { exactEventVersion: true },
    }],
  };
}

function initialize() {
  return emitter(1, {
    op: "initialize_skeleton",
    reason: "Declare expected delivery structure before evidence arrives.",
    slots: [
      { slot_id: "investigate", label: "Investigate evidence", purpose: "Establish the evidence needed to answer the question." },
      { slot_id: "evaluate", label: "Evaluate result", purpose: "Check the central result against observable evidence." },
      { slot_id: "deliver", label: "Deliver review", purpose: "Provide a reviewable result and its limitations." },
    ],
  });
}
/**
 * A Curator driven by scripted workers that record their requests and
 * establish no semantics, so each test controls exactly what is committed.
 */
async function harness() {
  const outcomeRequests = [];
  const rationaleRequests = [];
  const store = new InMemoryCuratorStore();
  const curator = createStorylineCurator({
    store,
    outcomeWorker: {
      name: "scripted-outcome",
      version: "1",
      async propose(request) {
        outcomeRequests.push(structuredClone(request));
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
    clock: { now: () => AT },
  });
  await curator.process({
    type: "start_run",
    runId: RUN_ID,
    userPrompt: "Investigate the evidence and give me a reviewable result.",
    startedAt: AT,
  });
  return { curator, store, outcomeRequests, rationaleRequests };
}

/**
 * Validate one proposal against the stored run and apply it only when valid,
 * exactly as the Curator commits a translated worker delta. Returns the
 * validation result and the snapshot of the (possibly unchanged) state.
 * `artifactIds` narrows the batch to the evidence this proposal dispositions;
 * `state` continues from an earlier commit instead of the stored run.
 */
async function commit(store, candidate, options = {}) {
  const state = options.state ?? await store.load(RUN_ID);
  const latestSkeleton = state.skeletonRevisions.at(-1);
  const request = {
    protocol: "storyline-semantic-judge/v3",
    mode: "semantic_cycle",
    runId: state.runId,
    trigger: "semantic_cycle",
    attempt: 1,
    throughCursor: state.lastCursor,
    intents: state.intents.map(currentIntentView),
    skeleton: {
      revision: latestSkeleton?.revision ?? 0,
      slots: (latestSkeleton?.slots ?? []).map((slot) => ({
        id: slot.slotId,
        label: slot.label,
        purpose: slot.purpose,
        status: slot.status,
        intentIds: [...(state.slotIntentMap[slot.slotId] ?? [])],
        attachedCount: state.skeletonAttachments.filter((item) => item.slotId === slot.slotId).length,
        accountRevision: state.slotAccountRevisions.filter((item) => item.slotId === slot.slotId).at(-1)?.ordinal ?? 0,
        accountItems: structuredClone(
          state.slotAccountRevisions.filter((item) => item.slotId === slot.slotId).at(-1)?.items ?? [],
        ),
      })),
      recentStructuralChanges: [],
    },
    testimony: [],
    artifact: state.evidenceAtoms.filter((atom) =>
      atom.channel === "trace" && (!options.artifactIds || options.artifactIds.includes(atom.id))
    ),
    identityCandidates: [],
    openItems: { unattributed: [], unsupported: [] },
  };
  const validation = validateJudgeProposal(state, request, candidate);
  if (validation.valid) applyJudgeProposal(state, request, candidate);
  return { state, validation, snapshot: snapshotAt(structuredClone(state)) };
}

test("Skeleton testimony is versioned and claimed work stays unevidenced", async () => {
  const { curator, outcomeRequests, rationaleRequests } = await harness();
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [
      initialize(),
      emitter(2, { op: "mark_slot", slot_id: "investigate", status: "claimed_done", note: "Investigation finished." }),
    ],
  });

  const snapshot = await curator.read(RUN_ID);
  assert.equal(snapshot.schemaVersion, 6);
  assert.equal(snapshot.skeletonRevisions.length, 2);
  assert.equal(snapshot.skeletonRevisions[0].slots.length, 3);
  assert.equal(snapshot.workingAnswer.skeletonRevision, 2);
  assert.equal(snapshot.workingAnswer.slots[0].agentStatus, "claimed_done");
  assert.equal(snapshot.workingAnswer.slots[0].evidenceState, "claimed_unevidenced");
  assert.equal(
    outcomeRequests.length + rationaleRequests.length,
    0,
    "Skeleton testimony must not invoke semantic reconciliation",
  );
});

test("an artifact-backed proposal is committed and deterministically projected", async () => {
  const resultAtomId = "obs-codex-000014:tool-result";
  const { curator, store } = await harness();
  const candidate = proposal([
    {
      kind: "create_outcome",
      outcome: {
        ref: "review-result",
        name: "Reviewable evidence result",
        purpose: "Make the checked result available for review.",
        kind: "webpage",
        revision: {
          result: "A browser-facing result passed its validation check.",
          formation: "materialized",
          condition: "healthy",
          assurance: "verified",
          evidenceLinks: [{ atomId: resultAtomId, relation: "verifies", reason: "The page validation completed successfully." }],
          intentRefs: ["intent-0001"],
          representations: [],
        },
      },
    },
    {
      kind: "attach",
      revision: { entityKind: "outcome", entityRef: "review-result", revisionRef: "" },
      slotId: "deliver",
      role: "outcome",
    },
    {
      kind: "revise_slot_account",
      slotId: "deliver",
      reason: "The validated review surface now establishes the delivery.",
      items: [{
        itemId: "review-surface",
        text: "The review now has a browser-facing surface whose validation is inspectable.",
        revision: { entityKind: "outcome", entityRef: "review-result", revisionRef: "" },
      }],
    },
    {
      kind: "reconcile",
      slotId: "deliver",
      class: "corroborate",
      evidenceIds: [resultAtomId],
      note: "The checked page supports the declared delivery.",
    },
    { kind: "map_slot_intent", slotId: "deliver", intentIds: ["intent-0001"] },
  ]);
  await curator.process({ type: "ingest_observations", runId: RUN_ID, observations: [initialize()] });
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [artifact(2, "test_result", "test_result", resultAtomId)],
  });

  const { validation, snapshot } = await commit(store, candidate);
  assert.deepEqual(validation.errors, [], "The exact colon-suffixed atom ID must validate");
  const delivery = snapshot.workingAnswer.slots.find((slot) => slot.slotId === "deliver");
  assert.equal(delivery.evidenceState, "evidenced");
  assert.equal(delivery.outcomes.length, 1);
  assert.equal(delivery.accountRevisions.length, 1);
  assert.equal(
    delivery.accountRevisions[0].items[0].text,
    "The review now has a browser-facing surface whose validation is inspectable.",
  );
  assert.equal(
    delivery.accountRevisions[0].items[0].revision.revisionId,
    delivery.outcomes[0].revisionId,
  );
  assert.equal(snapshot.slotAccountRevisions.length, 1);
  assert.equal(snapshot.skeletonAttachments.length, 1);
  assert.equal(snapshot.reconciliations.some((item) => item.class === "corroborate"), true);
});

test("one proposal commits semantic entities, attachments, and account references atomically", async () => {
  const atomId = "v5-account-result";
  const semanticProposal = proposal([
    {
      kind: "create_outcome",
      outcome: {
        ref: "district-result",
        name: "District supply result",
        purpose: "Provide an inspectable district-level result.",
        kind: "table",
        revision: {
          result: "A district-level vulnerability and supply result is available for review.",
          formation: "materialized",
          condition: "healthy",
          assurance: "observed",
          evidenceLinks: [{ atomId, relation: "supports", reason: "The observed result contains the district measures." }],
          intentRefs: ["intent-0001"],
          representations: [],
        },
      },
    },
    {
      kind: "create_rationale",
      rationale: {
        ref: "district-judgment",
        name: "Supply relationship is uneven",
        definition: "Interpret the observed district supply relationship.",
        purpose: "State the bounded implication of the district result.",
        revision: {
          contribution: "District vulnerability alone does not characterize the observed supply pattern.",
          formation: "materialized",
          condition: "healthy",
          assurance: "observed",
          evidenceLinks: [{ atomId, relation: "supports", reason: "The result contains independently reviewable district comparisons." }],
          intentRefs: ["intent-0001"],
        },
      },
    },
    {
      kind: "attach",
      revision: { entityKind: "outcome", entityRef: "district-result", revisionRef: "" },
      slotId: "deliver",
      role: "outcome",
    },
    {
      kind: "attach",
      revision: { entityKind: "rationale", entityRef: "district-judgment", revisionRef: "" },
      slotId: "deliver",
      role: "rationale",
    },
    {
      kind: "revise_slot_account",
      slotId: "deliver",
      reason: "The result and its bounded interpretation now establish the delivery.",
      items: [
        {
          itemId: "district-result",
          text: "The delivery includes an inspectable district-level vulnerability and supply result.",
          revision: { entityKind: "outcome", entityRef: "district-result", revisionRef: "" },
        },
        {
          itemId: "district-judgment",
          text: "Its district comparisons do not support vulnerability alone as a supply explanation.",
          revision: { entityKind: "rationale", entityRef: "district-judgment", revisionRef: "" },
        },
      ],
    },
    {
      kind: "reconcile",
      slotId: "deliver",
      class: "corroborate",
      evidenceIds: [atomId],
      note: "The observed result supports the bounded delivery account.",
    },
    { kind: "map_slot_intent", slotId: "deliver", intentIds: ["intent-0001"] },
  ]);
  const { curator, store } = await harness();
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [initialize()],
  });
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [artifact(2, "test_result", "test_result", atomId)],
  });

  const { validation, snapshot } = await commit(store, semanticProposal);
  assert.deepEqual(validation.errors, []);
  const delivery = snapshot.workingAnswer.slots.find((slot) => slot.slotId === "deliver");
  assert.equal(snapshot.outcomes.length, 1);
  assert.equal(snapshot.rationales.length, 1);
  assert.equal(snapshot.skeletonAttachments.length, 2);
  assert.equal(snapshot.slotAccountRevisions.length, 1);
  assert.equal(delivery.outcomes.length, 1);
  assert.equal(delivery.rationales.length, 1);
  assert.equal(delivery.accountRevisions.length, 1);
  assert.deepEqual(
    delivery.accountRevisions[0].items.map((item) => item.revision),
    [delivery.outcomes[0], delivery.rationales[0]],
  );
});

test("one semantic entity cannot be assigned to two delivery Slots", async () => {
  const atomId = "single-home-evidence";
  const outcome = {
    kind: "create_outcome",
    outcome: {
      ref: "shared-result",
      name: "Shared result",
      purpose: "Provide one inspectable result.",
      kind: "report",
      revision: {
        result: "One inspectable report exists.",
        formation: "materialized",
        condition: "healthy",
        assurance: "observed",
        evidenceLinks: [{ atomId, relation: "supports", reason: "The report was observed." }],
        intentRefs: ["intent-0001"],
        representations: [],
      },
    },
  };
  const attach = (slotId) => ({
    kind: "attach",
    revision: { entityKind: "outcome", entityRef: "shared-result", revisionRef: "" },
    slotId,
    role: "outcome",
  });
  const account = (slotId) => ({
    kind: "revise_slot_account",
    slotId,
    reason: "Record the proposed assignment.",
    items: [{
      itemId: "outcome:shared-result",
      text: "The report is assigned here.",
      revision: { entityKind: "outcome", entityRef: "shared-result", revisionRef: "" },
    }],
  });
  const { curator, store } = await harness();
  await curator.process({ type: "ingest_observations", runId: RUN_ID, observations: [initialize()] });
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [artifact(2, "test_result", "test_result", atomId)],
  });
  const { validation, snapshot } = await commit(store, proposal([
    outcome,
    attach("investigate"),
    attach("deliver"),
    account("investigate"),
    account("deliver"),
  ]));
  assert.equal(validation.valid, false);
  assert.equal(snapshot.outcomes.length, 0, "the invalid proposal must be rejected atomically");
  assert.ok(
    validation.errors.some((error) => /both .*detach or split/i.test(error)),
    JSON.stringify(validation.errors),
  );
});

test("a Slot account preserves more than four supported semantic entities", async () => {
  const atomIds = Array.from({ length: 6 }, (_, index) => `unbounded-account-evidence-${index + 1}`);
  const operations = [];
  const items = [];
  for (let index = 1; index <= 6; index += 1) {
    const ref = `result-${index}`;
    operations.push({
      kind: "create_outcome",
      outcome: {
        ref,
        name: `Result ${index}`,
        purpose: `Keep result ${index} inspectable.`,
        kind: "report",
        revision: {
          result: `Inspectable result ${index} is available.`,
          formation: "materialized",
          condition: "healthy",
          assurance: "observed",
          evidenceLinks: [{ atomId: atomIds[index - 1], relation: "supports", reason: `The evidence supports result ${index}.` }],
          intentRefs: ["intent-0001"],
          representations: [],
        },
      },
    }, {
      kind: "attach",
      revision: { entityKind: "outcome", entityRef: ref, revisionRef: "" },
      slotId: "deliver",
      role: "outcome",
    });
    items.push({
      itemId: `outcome:${ref}`,
      text: `Result ${index} remains supported in this Slot.`,
      revision: { entityKind: "outcome", entityRef: ref, revisionRef: "" },
    });
  }
  operations.push({
    kind: "revise_slot_account",
    slotId: "deliver",
    reason: "Preserve every supported result without count truncation.",
    items,
  });
  const { curator, store } = await harness();
  await curator.process({ type: "ingest_observations", runId: RUN_ID, observations: [initialize()] });
  const observed = artifact(2, "test_result", "test_result", atomIds[0]);
  observed.evidenceAtoms = atomIds.map((atomId, index) => ({
    ...observed.evidenceAtoms[0],
    id: atomId,
    summary: `Independent evidence for result ${index + 1}.`,
    locator: { path: `result-${index + 1}.md` },
  }));
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [observed],
  });
  const { validation, snapshot } = await commit(store, proposal(operations));
  const delivery = snapshot.workingAnswer.slots.find((slot) => slot.slotId === "deliver");
  assert.equal(
    delivery.accountRevisions.at(-1)?.items.length,
    6,
    JSON.stringify(validation.errors),
  );
  assert.equal(delivery.outcomes.length, 6);
});

test("slot account prose cannot cite a semantic revision that is not attached to that slot", async () => {
  const atomId = "unattached-account-evidence";
  const invalid = proposal([
    {
      kind: "create_outcome",
      outcome: {
        ref: "unattached-result",
        name: "Unattached review result",
        purpose: "Exercise account citation validation.",
        kind: "report",
        revision: {
          result: "A review result exists but is not attached to the declared delivery.",
          formation: "materialized",
          condition: "healthy",
          assurance: "observed",
          evidenceLinks: [{ atomId, relation: "supports", reason: "The artifact records the result." }],
          intentRefs: ["intent-0001"],
          representations: [],
        },
      },
    },
    {
      kind: "revise_slot_account",
      slotId: "deliver",
      reason: "Attempt to describe an unattached result.",
      items: [{
        itemId: "unattached-result",
        text: "The delivery contains an inspectable review result.",
        revision: { entityKind: "outcome", entityRef: "unattached-result", revisionRef: "" },
      }],
    },
  ]);
  const { curator, store } = await harness();
  await curator.process({ type: "ingest_observations", runId: RUN_ID, observations: [initialize()] });
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [artifact(2, "test_result", "test_result", atomId)],
  });

  const { validation, snapshot } = await commit(store, invalid);
  assert.equal(validation.valid, false);
  assert.equal(snapshot.outcomes.length, 0, "atomic rejection must not partially commit the valid Outcome");
  assert.equal(snapshot.skeletonAttachments.length, 0, "atomic rejection must not leave an orphan attachment");
  assert.equal(snapshot.slotAccountRevisions.length, 0);
  assert.ok(
    validation.errors.some((error) => error.includes("must be attached to slot deliver")),
    JSON.stringify(validation.errors),
  );
});

test("runner diagnostics remain activity-only and never enter semantic reconciliation", async () => {
  const { curator, outcomeRequests, rationaleRequests } = await harness();
  const diagnostics = [
    {
      id: "diagnostic-full-auto",
      summary: "warning: `--full-auto` is deprecated; use `--sandbox workspace-write` instead.",
      kind: "other",
    },
    {
      id: "diagnostic-hook-trust",
      summary: "`--dangerously-bypass-hook-trust` is enabled. Enabled hooks may run without review for this invocation.",
      kind: "error",
    },
    {
      id: "diagnostic-model-cache",
      summary: "ERROR codex_models_manager::manager: failed to renew cache TTL: missing field `supports_reasoning_summaries`.",
      kind: "error",
    },
  ].map((item, index) => ({
    id: item.id,
    runId: RUN_ID,
    cursor: index + 2,
    receivedAt: `2026-08-01T00:00:0${index + 2}.000Z`,
    kind: item.kind,
    source: "native",
    channel: "trace",
    authority: "workspace_observation",
    status: "completed",
    summary: item.summary,
    routine: false,
    evidenceAtoms: [{
      id: `${item.id}:runtime-error`,
      observationId: item.id,
      cursor: index + 2,
      channel: "trace",
      authority: "workspace_observation",
      kind: "runtime_observation",
      summary: item.summary,
    }],
  }));

  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [initialize(), ...diagnostics],
  });
  const snapshot = await curator.read(RUN_ID);
  assert.equal(snapshot.pendingObservationCount, 0);
  assert.deepEqual(snapshot.evidenceAtoms, []);
  assert.equal(
    outcomeRequests.length + rationaleRequests.length,
    0,
    "Operational notices must not invoke a semantic worker",
  );
});

test("a blocked slot hands its accumulated failure evidence to the workers before run completion", async () => {
  const atomId = "obs-codex-000020:command-result";
  const { curator, outcomeRequests, rationaleRequests } = await harness();
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [
      initialize(),
      artifact(2, "command", "command_result", atomId),
      emitter(3, {
        op: "mark_slot",
        slot_id: "investigate",
        status: "blocked",
        note: "The required source could not be acquired.",
      }),
    ],
  });

  assert.equal(outcomeRequests.length, 1);
  assert.equal(rationaleRequests.length, 0);
  assert.equal(outcomeRequests[0].run.trigger, "terminal_skeleton_boundary");
  assert.equal(outcomeRequests[0].run.throughCursor, 2);
  assert.deepEqual(outcomeRequests[0].facets.flatMap((facet) => facet.evidenceIds), [atomId]);
});

test("off-plan evidence remains visible instead of being force-fit", async () => {
  const atomId = "evidence-off-plan";
  const { curator, store } = await harness();
  await curator.process({ type: "ingest_observations", runId: RUN_ID, observations: [initialize()] });
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [artifact(2, "build_result", "build_result", atomId)],
  });
  const { validation, snapshot } = await commit(store, proposal([
    { kind: "unattributed", evidenceIds: [atomId], note: "This build output serves no declared slot." },
  ]));
  assert.deepEqual(validation.errors, []);
  assert.deepEqual(snapshot.workingAnswer.unattributed, [{
    evidenceAtomId: atomId,
    summary: `Artifact evidence ${atomId}.`,
  }]);
});

test("a guessed Outcome revision ID is rejected before apply instead of crashing the run", async () => {
  const firstAtomId = "obs-codex-000040:test-result";
  const secondAtomId = "obs-codex-000041:test-result";
  const create = proposal([
    {
      kind: "create_outcome",
      outcome: {
        ref: "review-result",
        name: "Reviewable result",
        purpose: "Expose the checked result for review.",
        kind: "report",
        revision: {
          result: "The first checked result is available.",
          formation: "materialized",
          condition: "healthy",
          assurance: "verified",
          evidenceLinks: [{
            atomId: firstAtomId,
            relation: "verifies",
            reason: "The first successful check verifies the result.",
          }],
          intentRefs: ["intent-0001"],
          representations: [],
        },
      },
    },
    {
      kind: "attach",
      revision: { entityKind: "outcome", entityRef: "review-result", revisionRef: "" },
      slotId: "deliver",
      role: "outcome",
    },
    slotAccount(
      "deliver",
      "review-result",
      "The delivery now contains the first checked result for review.",
      "outcome",
      "review-result",
    ),
    {
      kind: "reconcile",
      slotId: "deliver",
      class: "corroborate",
      evidenceIds: [firstAtomId],
      note: "The successful check supports the review delivery.",
    },
  ]);
  const revise = (revisionRef) => proposal([
    {
      kind: "append_outcome_revision",
      outcomeRef: "outcome-0001",
      revision: {
        result: "The checked result now includes the second validation.",
        formation: "materialized",
        condition: "healthy",
        assurance: "verified",
        evidenceLinks: [{
          atomId: secondAtomId,
          relation: "verifies",
          reason: "The second successful check verifies the revision.",
        }],
        intentRefs: ["intent-0001"],
        representations: [],
      },
    },
    {
      kind: "attach",
      revision: { entityKind: "outcome", entityRef: "outcome-0001", revisionRef },
      slotId: "deliver",
      role: "outcome",
    },
    slotAccount(
      "deliver",
      "review-result",
      "The delivery now includes a second validation of the same reviewable result.",
      "outcome",
      "outcome-0001",
      revisionRef,
    ),
    {
      kind: "reconcile",
      slotId: "deliver",
      class: "corroborate",
      evidenceIds: [secondAtomId],
      note: "The second check supports the revised delivery.",
    },
  ]);
  const { curator, store } = await harness();
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [initialize()],
  });
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [artifact(2, "test_result", "test_result", firstAtomId)],
  });
  await curator.process({
    type: "ingest_observations",
    runId: RUN_ID,
    observations: [artifact(3, "test_result", "test_result", secondAtomId)],
  });

  const created = await commit(store, create, { artifactIds: [firstAtomId] });
  assert.deepEqual(created.validation.errors, []);
  const guessed = await commit(store, revise("revision-0002"), {
    state: created.state,
    artifactIds: [secondAtomId],
  });
  assert.equal(guessed.validation.valid, false);
  assert.match(
    guessed.validation.errors.join(" "),
    /unknown or not-yet-visible revision revision-0002/,
  );
  assert.equal(guessed.snapshot.outcomes[0].revisions.length, 1, "the rejected proposal must not be applied");
  const revised = await commit(store, revise(""), {
    state: created.state,
    artifactIds: [secondAtomId],
  });
  assert.deepEqual(revised.validation.errors, []);

  assert.equal(revised.snapshot.status, "active");
  assert.equal(revised.snapshot.outcomes[0].revisions.length, 2);
  assert.equal(revised.snapshot.skeletonAttachments.at(-1).revisionId, "revision-0002");
});
