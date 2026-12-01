import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let applyProvenanceDelta;
let buildProvenanceRequest;
let createEmptyRunState;
let snapshotAt;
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
  ({ createEmptyRunState, snapshotAt } = await vite.ssrLoadModule("/src/storyline-curator/rules.ts"));
  ({
    applyProvenanceDelta,
    buildProvenanceRequest,
    PROVENANCE_DELTA_PROTOCOL,
    PROVENANCE_RECONCILER_PROTOCOL,
  } = await vite.ssrLoadModule("/src/storyline-curator/provenance-reconciler.ts"));
});

after(async () => vite?.close());

function atom(id, cursor) {
  return {
    id,
    observationId: `obs-${id}`,
    cursor,
    kind: "command_result",
    channel: "trace",
    authority: "execution_result",
    summary: `Evidence ${id}`,
  };
}

function outcome(id, revisionId, discoveredAtCursor, atomId) {
  return {
    id,
    initialName: id,
    name: id,
    purpose: "Test product",
    kind: "file",
    discoveredAtCursor,
    revisions: [{
      id: revisionId,
      outcomeId: id,
      ordinal: 1,
      discoveredAtCursor,
      result: `${id} exists.`,
      formation: "materialized",
      condition: "healthy",
      assurance: "observed",
      evidenceLinks: [{ atomId, relation: "supports", reason: "Observed output." }],
      intentLinks: [],
      representationIds: [],
    }],
    representations: [],
    intentLinks: [],
    rationaleLinks: [],
    aliases: [],
    supersededBy: [],
  };
}

function rationale(id, revisionId, discoveredAtCursor, atomId) {
  return {
    id,
    initialName: id,
    name: id,
    definition: "A bounded judgment.",
    purpose: "Shape the product",
    discoveredAtCursor,
    revisions: [{
      id: revisionId,
      rationaleId: id,
      ordinal: 1,
      discoveredAtCursor,
      contribution: `${id} changes the implementation.`,
      formation: "materialized",
      condition: "healthy",
      assurance: "observed",
      evidenceLinks: [{ atomId, relation: "supports", reason: "Observed finding." }],
      intentLinks: [],
    }],
    evidenceAttachments: [],
    intentLinks: [],
    aliases: [],
    supersededBy: [],
  };
}

function reconcileRequest(state, legacyCandidates) {
  const revisions = [...new Map(legacyCandidates.flatMap((candidate) => [candidate.left, candidate.right])
    .map((revision) => [revision.revisionId, {
      ordinal: 1,
      resourceIds: [],
      observationIds: [],
      ...revision,
    }])).values()];
  return {
    protocol: PROVENANCE_RECONCILER_PROTOCOL,
    run: { id: state.runId, trigger: "semantic_cycle", attempt: 1, throughCursor: state.lastCursor },
    revisions,
    evidence: [],
    resources: [],
    observations: [],
    hints: [],
    candidates: legacyCandidates.map(({ left, right, ...candidate }) => ({
      ...candidate,
      leftRevisionId: left.revisionId,
      rightRevisionId: right.revisionId,
      signals: ["semantic_fallback"],
      hintIds: [],
    })),
  };
}

test("relation reconciliation salvages valid links and retains only invalid links as debt", () => {
  const state = createEmptyRunState("run-provenance", "Build a report.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 70;
  state.evidenceAtoms.push(atom("early", 20), atom("insight", 10), atom("late", 50), atom("validation", 60), atom("contradiction", 70));
  state.outcomes.push(
    outcome("outcome-early", "outcome-revision-early", 20, "early"),
    outcome("outcome-late", "outcome-revision-late", 50, "late"),
    outcome("outcome-validator", "outcome-revision-validator", 60, "validation"),
  );
  state.rationales.push(
    rationale("rationale-late", "rationale-revision-late", 40, "insight"),
    rationale("rationale-contradiction", "rationale-revision-contradiction", 70, "contradiction"),
  );

  const candidates = [
    {
      id: "candidate-insight",
      left: { entityKind: "rationale", entityId: "rationale-late", revisionId: "rationale-revision-late", title: "Insight", summary: "Insight", evidenceIds: ["insight"], evidenceCursor: 10 },
      right: { entityKind: "outcome", entityId: "outcome-early", revisionId: "outcome-revision-early", title: "Early", summary: "Early", evidenceIds: ["early"], evidenceCursor: 20 },
      allowedRoles: ["insight", "constraint", "validation", "informs", "qualifies", "contradicts"],
      evidenceIds: ["insight", "early"],
      candidateReason: "Bounded pair.",
    },
    {
      id: "candidate-invalid-production",
      left: { entityKind: "outcome", entityId: "outcome-late", revisionId: "outcome-revision-late", title: "Late", summary: "Late", evidenceIds: ["late"], evidenceCursor: 50 },
      right: { entityKind: "outcome", entityId: "outcome-early", revisionId: "outcome-revision-early", title: "Early", summary: "Early", evidenceIds: ["early"], evidenceCursor: 20 },
      allowedRoles: ["enables", "produces", "composes", "validates"],
      evidenceIds: ["late", "early"],
      candidateReason: "Bounded pair.",
    },
    {
      id: "candidate-retrospective-validation",
      left: { entityKind: "outcome", entityId: "outcome-validator", revisionId: "outcome-revision-validator", title: "Validator", summary: "Validator", evidenceIds: ["validation"], evidenceCursor: 60 },
      right: { entityKind: "outcome", entityId: "outcome-early", revisionId: "outcome-revision-early", title: "Early", summary: "Early", evidenceIds: ["early"], evidenceCursor: 20 },
      allowedRoles: ["enables", "produces", "composes", "validates"],
      evidenceIds: ["validation", "early"],
      candidateReason: "Bounded pair.",
    },
    {
      id: "candidate-rationale-contradiction",
      left: { entityKind: "rationale", entityId: "rationale-contradiction", revisionId: "rationale-revision-contradiction", title: "Contradiction", summary: "Contradiction", evidenceIds: ["contradiction"], evidenceCursor: 70 },
      right: { entityKind: "rationale", entityId: "rationale-late", revisionId: "rationale-revision-late", title: "Insight", summary: "Insight", evidenceIds: ["insight"], evidenceCursor: 10 },
      allowedRoles: ["informs", "qualifies", "contradicts"],
      evidenceIds: ["contradiction", "insight"],
      candidateReason: "Bounded pair.",
    },
  ];
  const request = reconcileRequest(state, candidates);
  const delta = {
    protocol: PROVENANCE_DELTA_PROTOCOL,
    summary: "Three independent decisions.",
    decisions: [
      { candidateId: "candidate-insight", decision: "link", fromRevisionId: "rationale-revision-late", toRevisionId: "outcome-revision-early", role: "insight", summary: "The earlier evidence informed the product.", evidenceIds: ["insight"] },
      { candidateId: "candidate-invalid-production", decision: "link", fromRevisionId: "outcome-revision-late", toRevisionId: "outcome-revision-early", role: "produces", summary: "Incorrect prospective order.", evidenceIds: ["late"] },
      { candidateId: "candidate-retrospective-validation", decision: "link", fromRevisionId: "outcome-revision-validator", toRevisionId: "outcome-revision-early", role: "validates", summary: "A later check validates the earlier product.", evidenceIds: ["validation"] },
      { candidateId: "candidate-rationale-contradiction", decision: "link", fromRevisionId: "rationale-revision-contradiction", toRevisionId: "rationale-revision-late", role: "contradicts", summary: "Later evidence contradicts the earlier judgment.", evidenceIds: ["contradiction"] },
    ],
  };

  const result = applyProvenanceDelta(state, request, delta);
  assert.deepEqual(result, { accepted: 3, deferred: 0, rejected: 1, undecided: 0, diagnostics: [] });
  assert.equal(state.causalRelations.length, 3);
  assert.deepEqual(state.causalRelations.map((relation) => relation.role).sort(), ["contradicts", "insight", "validates"]);
  assert.equal(state.provenanceRelationDebt.length, 1);
  assert.equal(state.provenanceRelationDebt[0].candidateId, "candidate-invalid-production");
});

test("a no_link that echoes the candidate endpoints does not discard sibling links", () => {
  // Reproduces the SLI-014 Brisbane regression: the Terra-low reconciler
  // returned correct links but also emitted no_link decisions that carried the
  // candidate's revision IDs. Whole-delta validation threw on those stray
  // fields, so every accepted link in the cycle was discarded to relation debt
  // and causalRelations stayed at zero. A no_link's endpoints/evidence must be
  // tolerated, not fatal.
  const state = createEmptyRunState("run-provenance-nolink", "Build a report.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 50;
  state.evidenceAtoms.push(atom("insight", 10), atom("early", 20), atom("late", 50));
  state.outcomes.push(
    outcome("outcome-early", "outcome-revision-early", 20, "early"),
    outcome("outcome-late", "outcome-revision-late", 50, "late"),
  );
  state.rationales.push(
    rationale("rationale-late", "rationale-revision-late", 40, "insight"),
  );

  const candidates = [
    {
      id: "candidate-insight",
      left: { entityKind: "rationale", entityId: "rationale-late", revisionId: "rationale-revision-late", title: "Insight", summary: "Insight", evidenceIds: ["insight"], evidenceCursor: 10 },
      right: { entityKind: "outcome", entityId: "outcome-early", revisionId: "outcome-revision-early", title: "Early", summary: "Early", evidenceIds: ["early"], evidenceCursor: 20 },
      allowedRoles: ["insight", "constraint", "validation", "informs", "qualifies", "contradicts"],
      evidenceIds: ["insight", "early"],
      candidateReason: "Bounded pair.",
    },
    {
      id: "candidate-declined",
      left: { entityKind: "outcome", entityId: "outcome-late", revisionId: "outcome-revision-late", title: "Late", summary: "Late", evidenceIds: ["late"], evidenceCursor: 50 },
      right: { entityKind: "outcome", entityId: "outcome-early", revisionId: "outcome-revision-early", title: "Early", summary: "Early", evidenceIds: ["early"], evidenceCursor: 20 },
      allowedRoles: ["enables", "produces", "composes", "validates"],
      evidenceIds: ["late", "early"],
      candidateReason: "Bounded pair.",
    },
  ];
  const request = reconcileRequest(state, candidates);
  const delta = {
    protocol: PROVENANCE_DELTA_PROTOCOL,
    summary: "One link and one declined pair.",
    decisions: [
      { candidateId: "candidate-insight", decision: "link", fromRevisionId: "rationale-revision-late", toRevisionId: "outcome-revision-early", role: "insight", summary: "The earlier evidence informed the product.", evidenceIds: ["insight"] },
      // no_link, yet the model echoed both endpoints and the shared evidence.
      { candidateId: "candidate-declined", decision: "no_link", fromRevisionId: "outcome-revision-late", toRevisionId: "outcome-revision-early", role: "produces", summary: "No production relation is established.", evidenceIds: ["late", "early"] },
    ],
  };

  const result = applyProvenanceDelta(state, request, delta);
  assert.deepEqual(result, { accepted: 1, deferred: 0, rejected: 0, undecided: 0, diagnostics: [] });
  assert.equal(state.causalRelations.length, 1);
  assert.equal(state.causalRelations[0].role, "insight");
  assert.equal((state.provenanceRelationDebt ?? []).length, 0);
});

test("a decision naming a candidate that does not exist costs that decision, not the batch", () => {
  // Measured on five recorded runs: about one relation batch in ten arrived
  // with exactly one bad decision — a mistyped candidate id, a role the
  // candidate did not allow — and whole-delta validation threw away the
  // window's narrative and every good link with it. On the van-retirement run
  // that cost five correct links and left the board showing the deterministic
  // "In this period the assistant worked on …" fallback.
  const state = createEmptyRunState("run-provenance-typo", "Build a report.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 50;
  state.evidenceAtoms.push(atom("insight", 10), atom("early", 20), atom("late", 50));
  state.outcomes.push(
    outcome("outcome-early", "outcome-revision-early", 20, "early"),
    outcome("outcome-late", "outcome-revision-late", 50, "late"),
  );
  state.rationales.push(rationale("rationale-late", "rationale-revision-late", 40, "insight"));

  const candidates = [
    {
      id: "candidate-insight",
      left: { entityKind: "rationale", entityId: "rationale-late", revisionId: "rationale-revision-late", title: "Insight", summary: "Insight", evidenceIds: ["insight"], evidenceCursor: 10 },
      right: { entityKind: "outcome", entityId: "outcome-early", revisionId: "outcome-revision-early", title: "Early", summary: "Early", evidenceIds: ["early"], evidenceCursor: 20 },
      allowedRoles: ["insight", "constraint", "validation", "informs", "qualifies", "contradicts"],
      evidenceIds: ["insight", "early"],
      candidateReason: "Bounded pair.",
    },
    {
      id: "candidate-production",
      left: { entityKind: "outcome", entityId: "outcome-early", revisionId: "outcome-revision-early", title: "Early", summary: "Early", evidenceIds: ["early"], evidenceCursor: 20 },
      right: { entityKind: "outcome", entityId: "outcome-late", revisionId: "outcome-revision-late", title: "Late", summary: "Late", evidenceIds: ["late"], evidenceCursor: 50 },
      allowedRoles: ["enables", "produces", "composes", "validates"],
      evidenceIds: ["early", "late"],
      candidateReason: "Bounded pair.",
    },
  ];
  const request = reconcileRequest(state, candidates);
  const delta = {
    protocol: PROVENANCE_DELTA_PROTOCOL,
    summary: "One good link and one mistyped candidate id.",
    decisions: [
      { candidateId: "candidate-insight", decision: "link", fromRevisionId: "rationale-revision-late", toRevisionId: "outcome-revision-early", role: "insight", summary: "The earlier evidence informed the product.", evidenceIds: ["insight"] },
      // The worker meant candidate-production and lost a character on the way.
      { candidateId: "candidate-productionn", decision: "link", fromRevisionId: "outcome-revision-early", toRevisionId: "outcome-revision-late", role: "produces", summary: "The early product produced the late one.", evidenceIds: ["early"] },
    ],
  };

  const result = applyProvenanceDelta(state, request, delta);
  assert.equal(result.accepted, 1);
  assert.equal(result.undecided, 1);
  assert.equal(state.causalRelations.length, 1);
  assert.equal(state.causalRelations[0].role, "insight");
  assert.deepEqual(result.diagnostics, [
    "Dropped decisions[1]: unknown or duplicate candidate.",
    "1 of 2 candidates were left undecided.",
  ]);
  // The candidate the typo pointed at is carried as debt and is not receipted
  // away, so the next window is offered it again.
  assert.deepEqual(
    (state.provenanceRelationDebt ?? []).map((item) => item.candidateId),
    ["candidate-production"],
  );
  assert.ok(!(state.provenanceRelationReceipts ?? []).includes("candidate-production"));
});

test("a link whose role the candidate does not allow costs that link, not the window's story", () => {
  const state = createEmptyRunState("run-provenance-role", "Build a report.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 50;
  state.evidenceAtoms.push(atom("insight", 10), atom("early", 20));
  state.outcomes.push(outcome("outcome-early", "outcome-revision-early", 20, "early"));
  state.rationales.push(rationale("rationale-late", "rationale-revision-late", 40, "insight"));

  const candidates = [{
    id: "candidate-insight",
    left: { entityKind: "rationale", entityId: "rationale-late", revisionId: "rationale-revision-late", title: "Insight", summary: "Insight", evidenceIds: ["insight"], evidenceCursor: 10 },
    right: { entityKind: "outcome", entityId: "outcome-early", revisionId: "outcome-revision-early", title: "Early", summary: "Early", evidenceIds: ["early"], evidenceCursor: 20 },
    allowedRoles: ["insight", "constraint", "validation"],
    evidenceIds: ["insight", "early"],
    candidateReason: "Bounded pair.",
  }];
  const request = reconcileRequest(state, candidates);
  const delta = {
    protocol: PROVENANCE_DELTA_PROTOCOL,
    summary: "One link with a role this candidate does not offer.",
    story: [
      { text: "Recorded " },
      { text: "the early product", entityId: "outcome-early" },
      { text: "." },
    ],
    decisions: [
      { candidateId: "candidate-insight", decision: "link", fromRevisionId: "rationale-revision-late", toRevisionId: "outcome-revision-early", role: "produces", summary: "The judgment produced the product.", evidenceIds: ["insight"] },
    ],
  };

  const result = applyProvenanceDelta(state, request, delta);
  assert.equal(result.accepted, 0);
  assert.equal(result.undecided, 1);
  assert.equal(state.causalRelations.length, 0);
  assert.deepEqual(result.diagnostics, [
    "Dropped decisions[0]: role is incompatible.",
    "1 of 1 candidates were left undecided.",
  ]);
});

test("an updated revision's digest carries its delta (changeSummary + changed) so the reconciler judges the update, not the whole entity", () => {
  const state = createEmptyRunState("run-provenance-delta", "Build a report.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 60;
  state.evidenceAtoms.push(
    { ...atom("insight", 10), summary: "Prepared data/scoring.csv for the scoring rationale." },
    { ...atom("update-evidence", 55), summary: "Retuned the pipeline using data/scoring.csv." },
  );
  // Outcome with two revisions: creation (ordinal 1) and a later update (ordinal 2)
  // whose changeReason is the delta description.
  state.outcomes.push({
    id: "outcome-scoring",
    initialName: "Scoring pipeline",
    name: "Scoring pipeline",
    purpose: "Test product",
    kind: "file",
    discoveredAtCursor: 20,
    revisions: [
      {
        id: "outcome-scoring-revision-1", outcomeId: "outcome-scoring", ordinal: 1, discoveredAtCursor: 20,
        result: "Scoring pipeline exists.", formation: "materialized", condition: "healthy", assurance: "observed",
        evidenceLinks: [{ atomId: "insight", relation: "supports", reason: "Initial build." }],
        intentLinks: [], representationIds: [],
      },
      {
        id: "outcome-scoring-revision-2", outcomeId: "outcome-scoring", ordinal: 2, discoveredAtCursor: 55,
        result: "Scoring pipeline exists.", formation: "materialized", condition: "healthy", assurance: "observed",
        evidenceLinks: [{ atomId: "update-evidence", relation: "supports", reason: "Tuned weights." }],
        intentLinks: [], representationIds: [],
        changeReason: "Retuned scoring weights after the leakage fix.",
      },
    ],
    representations: [], intentLinks: [], rationaleLinks: [], aliases: [], supersededBy: [],
  });
  state.rationales.push(rationale("rationale-early", "rationale-early-revision-1", 10, "insight"));

  const request = buildProvenanceRequest({
    state,
    changedRevisionIds: ["outcome-scoring-revision-2"],
    finish: false,
  });
  assert.ok(request, "a candidate pairing the update with the prior rationale should be generated");

  const candidate = request.candidates.find((item) =>
    [item.leftRevisionId, item.rightRevisionId].includes("outcome-scoring-revision-2")
  );
  assert.ok(candidate, "the updated revision should appear in a candidate");
  const updated = request.revisions.find((digest) => digest.revisionId === "outcome-scoring-revision-2");
  const otherId = candidate.leftRevisionId === updated.revisionId ? candidate.rightRevisionId : candidate.leftRevisionId;
  const other = request.revisions.find((digest) => digest.revisionId === otherId);

  // The updated endpoint is delta-scoped.
  assert.equal(updated.ordinal, 2);
  assert.equal(updated.changed, true);
  assert.equal(updated.changeSummary, "Retuned scoring weights after the leakage fix.");
  // The untouched neighbor (a creation) carries no delta.
  assert.equal(other.ordinal, 1);
  assert.equal(other.changed, undefined);
  assert.equal(other.changeSummary, undefined);
});

test("an oversized reconciler request is trimmed to fit rather than thrown (must not crash the live session)", () => {
  const state = createEmptyRunState("run-provenance-fit", "Build a report.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 200;
  const longText = "delta ".repeat(60); // > the 160/220 digest caps
  const changedIds = [];
  // Many entities, all updated (ordinal 2) with maximal delta + result text, each
  // with its own evidence atom, so every top candidate embeds two large digests.
  for (let index = 0; index < 8; index += 1) {
    const outcomeAtom = `outcome-atom-${index}`;
    const rationaleAtom = `rationale-atom-${index}`;
    state.evidenceAtoms.push(
      { ...atom(outcomeAtom, 10 + index), summary: "Updated from data/shared-source.csv." },
      { ...atom(rationaleAtom, 20 + index), summary: "Judged results from data/shared-source.csv." },
    );
    state.outcomes.push({
      id: `outcome-${index}`, initialName: `Outcome ${index}`, name: `Outcome ${index}`,
      purpose: "Test product", kind: "file", discoveredAtCursor: 10 + index,
      revisions: [
        { id: `outcome-${index}-r1`, outcomeId: `outcome-${index}`, ordinal: 1, discoveredAtCursor: 10 + index,
          result: "seed", formation: "materialized", condition: "healthy", assurance: "observed",
          evidenceLinks: [{ atomId: outcomeAtom, relation: "supports", reason: "seed" }], intentLinks: [], representationIds: [] },
        { id: `outcome-${index}-r2`, outcomeId: `outcome-${index}`, ordinal: 2, discoveredAtCursor: 100 + index,
          result: `Outcome ${index} ${longText}`, formation: "materialized", condition: "healthy", assurance: "observed",
          evidenceLinks: [{ atomId: outcomeAtom, relation: "supports", reason: "update" }], intentLinks: [], representationIds: [],
          changeReason: `Outcome ${index} change ${longText}` },
      ],
      representations: [], intentLinks: [], rationaleLinks: [], aliases: [], supersededBy: [],
    });
    state.rationales.push({
      id: `rationale-${index}`, initialName: `Rationale ${index}`, name: `Rationale ${index}`,
      definition: "A bounded judgment.", purpose: "Shape the product", discoveredAtCursor: 20 + index,
      revisions: [
        { id: `rationale-${index}-r1`, rationaleId: `rationale-${index}`, ordinal: 1, discoveredAtCursor: 20 + index,
          contribution: "seed", formation: "materialized", condition: "healthy", assurance: "observed",
          evidenceLinks: [{ atomId: rationaleAtom, relation: "supports", reason: "seed" }], intentLinks: [] },
        { id: `rationale-${index}-r2`, rationaleId: `rationale-${index}`, ordinal: 2, discoveredAtCursor: 120 + index,
          contribution: `Rationale ${index} ${longText}`, formation: "materialized", condition: "healthy", assurance: "observed",
          evidenceLinks: [{ atomId: rationaleAtom, relation: "supports", reason: "update" }], intentLinks: [],
          changeReason: `Rationale ${index} change ${longText}` },
      ],
      evidenceAttachments: [], intentLinks: [], aliases: [], supersededBy: [],
    });
    changedIds.push(`outcome-${index}-r2`, `rationale-${index}-r2`);
  }

  let request;
  assert.doesNotThrow(() => {
    request = buildProvenanceRequest({ state, changedRevisionIds: changedIds, finish: false });
  });
  assert.ok(request, "a bounded request should still be produced");
  assert.ok(request.candidates.length >= 1 && request.candidates.length <= 36);
  const bytes = Buffer.byteLength(JSON.stringify(request), "utf8");
  assert.ok(bytes <= 48 * 1024, `request must fit the 48 KiB ceiling, got ${bytes} bytes`);
});

test("Slot assignment has no effect on connection candidate membership or order", () => {
  const base = createEmptyRunState("run-slot-free", "Build connected products.", "2026-08-06T00:00:00.000Z");
  base.lastCursor = 40;
  base.evidenceAtoms.push(
    { ...atom("source", 10), summary: "Collected data/shared-source.csv." },
    { ...atom("product", 20), summary: "Processed data/shared-source.csv." },
    { ...atom("report", 30), summary: "Reported from data/shared-source.csv." },
  );
  base.outcomes.push(
    outcome("source", "source-r1", 10, "source"),
    outcome("product", "product-r1", 20, "product"),
    outcome("report", "report-r1", 30, "report"),
  );
  const withoutSlots = structuredClone(base);
  const withSlots = structuredClone(base);
  withSlots.skeletonAttachments.push(
    { id: "a1", slotId: "same", role: "outcome", entityId: "source", revisionId: "source-r1", evidenceAtomIds: [], discoveredAtCursor: 30 },
    { id: "a2", slotId: "same", role: "outcome", entityId: "product", revisionId: "product-r1", evidenceAtomIds: [], discoveredAtCursor: 30 },
    { id: "a3", slotId: "other", role: "outcome", entityId: "report", revisionId: "report-r1", evidenceAtomIds: [], discoveredAtCursor: 30 },
  );
  const left = buildProvenanceRequest({ state: withoutSlots, changedRevisionIds: ["source-r1"] });
  const right = buildProvenanceRequest({ state: withSlots, changedRevisionIds: ["source-r1"] });
  assert.deepEqual(left.candidates.map((item) => item.id), right.candidates.map((item) => item.id));
  assert.equal(JSON.stringify(left).includes("slotId"), false);
  assert.equal(JSON.stringify(right).includes("slotId"), false);
});

test("rich requests deduplicate revision context, trim excerpts first, and retain overflow in the queue", () => {
  const state = createEmptyRunState("run-rich-context", "Build many connected products.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 100;
  const changed = [];
  for (let index = 0; index < 10; index += 1) {
    const evidenceId = `rich-${index}`;
    const evidence = atom(evidenceId, index + 1);
    evidence.summary = `Generated output/${index}.csv from data/shared-source.csv.`;
    evidence.content = `${"bounded context ".repeat(100)}data/shared-source.csv output/${index}.csv`;
    state.evidenceAtoms.push(evidence);
    state.observations.push({
      id: evidence.observationId,
      runId: state.runId,
      cursor: index + 1,
      receivedAt: "2026-08-06T00:00:00.000Z",
      kind: "command",
      source: "native",
      channel: "trace",
      authority: "execution_result",
      status: "completed",
      summary: `Built output/${index}.csv`,
      evidenceAtoms: [evidence],
    });
    const revisionId = `rich-${index}-r1`;
    state.outcomes.push(outcome(`rich-${index}`, revisionId, index + 1, evidenceId));
    changed.push(revisionId);
  }
  const request = buildProvenanceRequest({ state, changedRevisionIds: changed });
  assert.equal(request.candidates.length, 36);
  assert.ok(state.provenanceCandidateQueue.length > request.candidates.length);
  assert.equal(new Set(request.revisions.map((item) => item.revisionId)).size, request.revisions.length);
  assert.ok(request.evidence.every((item) => !item.excerpt || item.excerpt.length <= 600));
  assert.ok(Buffer.byteLength(JSON.stringify(request), "utf8") <= 48 * 1024);
});

test("overflow candidates drain in subsequent terminal batches instead of disappearing", () => {
  const state = createEmptyRunState("run-relation-drain", "Build many connected products.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 100;
  const changed = [];
  for (let index = 0; index < 10; index += 1) {
    const evidenceId = `drain-${index}`;
    state.evidenceAtoms.push({
      ...atom(evidenceId, index + 1),
      summary: `Produced output/${index}.csv from data/shared-source.csv.`,
    });
    const revisionId = `drain-${index}-r1`;
    state.outcomes.push(outcome(`drain-${index}`, revisionId, index + 1, evidenceId));
    changed.push(revisionId);
  }
  const first = buildProvenanceRequest({ state, changedRevisionIds: changed, finish: true });
  applyProvenanceDelta(state, first, {
    protocol: PROVENANCE_DELTA_PROTOCOL,
    summary: "First terminal batch declined.",
    decisions: first.candidates.map((candidate) => ({
      candidateId: candidate.id, decision: "no_link", fromRevisionId: "", toRevisionId: "",
      role: "", summary: "No relation established.", evidenceIds: [],
    })),
  });
  const second = buildProvenanceRequest({ state, changedRevisionIds: [], finish: true });
  assert.ok(second, "overflow must remain available to a later terminal batch");
  assert.equal(second.candidates.length, 9);
  applyProvenanceDelta(state, second, {
    protocol: PROVENANCE_DELTA_PROTOCOL,
    summary: "Second terminal batch declined.",
    decisions: second.candidates.map((candidate) => ({
      candidateId: candidate.id, decision: "no_link", fromRevisionId: "", toRevisionId: "",
      role: "", summary: "No relation established.", evidenceIds: [],
    })),
  });
  assert.equal(state.provenanceCandidateQueue.length, 0);
  assert.equal(buildProvenanceRequest({ state, changedRevisionIds: [], finish: true }), undefined);
});

test("generic lineage signals connect search, data, pipeline, report, and validation candidates without Slot heuristics", () => {
  const state = createEmptyRunState("run-generic-lineage", "Research and build a report.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 50;
  const evidence = [
    { ...atom("search", 10), summary: "Found https://data.example.org/source.csv in the public catalogue." },
    { ...atom("raw", 20), summary: "Downloaded https://data.example.org/source.csv to data/raw.csv." },
    { ...atom("processed", 30), observationId: "obs-transform", summary: "Wrote data/processed.csv from data/raw.csv." },
    { ...atom("pipeline", 30), observationId: "obs-transform", summary: "python scripts/build.py data/raw.csv data/processed.csv output/report.html" },
    { ...atom("report", 40), summary: "Published output/report.html from data/processed.csv." },
    { ...atom("validation", 50), summary: "Validated output/report.html against processed totals." },
  ];
  state.evidenceAtoms.push(...evidence);
  const ids = ["search", "raw", "processed", "pipeline", "report", "validation"];
  ids.forEach((id, index) => state.outcomes.push(outcome(id, `${id}-r1`, (index + 1) * 10, id)));
  const request = buildProvenanceRequest({ state, changedRevisionIds: ids.map((id) => `${id}-r1`) });
  const signalsFor = (leftId, rightId) => request.candidates.find((candidate) =>
    new Set([candidate.leftRevisionId, candidate.rightRevisionId]).has(`${leftId}-r1`)
      && new Set([candidate.leftRevisionId, candidate.rightRevisionId]).has(`${rightId}-r1`)
  )?.signals ?? [];
  assert.ok(signalsFor("search", "raw").includes("matching_reference"));
  assert.ok(signalsFor("processed", "pipeline").includes("shared_observation"));
  assert.ok(signalsFor("pipeline", "report").includes("matching_reference"));
  assert.ok(signalsFor("report", "validation").includes("matching_reference"));
});

test("evidence-backed but unrelated products do not create all-pairs relation debt", () => {
  const state = createEmptyRunState("run-unrelated-products", "Build unrelated products.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 30;
  state.evidenceAtoms.push(
    { ...atom("rent-data", 10), summary: "Saved housing/rents.csv from the housing source." },
    { ...atom("weather-data", 20), summary: "Saved weather/forecast.json from the weather source." },
    { ...atom("route-page", 30), summary: "Published routes/status.html from the route source." },
  );
  state.outcomes.push(
    outcome("rent", "rent-r1", 10, "rent-data"),
    outcome("weather", "weather-r1", 20, "weather-data"),
    outcome("route", "route-r1", 30, "route-page"),
  );

  const request = buildProvenanceRequest({
    state,
    changedRevisionIds: ["rent-r1", "weather-r1", "route-r1"],
  });
  assert.equal(request, undefined);
  assert.equal(state.provenanceCandidateQueue.length, 0);
});

test("prefix projection keeps Outcome-to-Rationale relations when both typed endpoints are visible", () => {
  const state = createEmptyRunState("run-projection", "Explain the result.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 30;
  state.evidenceAtoms.push(atom("result", 10), atom("judgment", 20));
  state.outcomes.push(outcome("result", "result-r1", 10, "result"));
  state.rationales.push(rationale("judgment", "judgment-r1", 20, "judgment"));
  state.causalRelations.push({
    id: "relation-outcome-rationale",
    kind: "outcome_informs_rationale",
    from: { entityKind: "outcome", entityId: "result", revisionId: "result-r1" },
    to: { entityKind: "rationale", entityId: "judgment", revisionId: "judgment-r1" },
    role: "informs",
    summary: "The result informs the judgment.",
    discoveredAtCursor: 25,
    evidenceLinks: [{ atomId: "result", relation: "supports", reason: "Observed result." }],
  });
  assert.equal(snapshotAt(state).causalRelations.length, 1);
  assert.equal(snapshotAt(state).causalRelations[0].to.entityKind, "rationale");
});

// A window that produced no Outcome and no Rationale used to build no request
// at all, so no interval story was written and the WOT board dropped the
// period — the run in work/codex-runs/marathon-plan-and-execute-both-20260819-163202
// opened at "Summary 03" because its first two windows held only skeleton
// setup and four searches. The window is now narrated from its own events.
test("a window with no entities is still narrated, from the window's own observations", () => {
  const state = createEmptyRunState("run-quiet-window", "Plan a marathon block.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 25;
  state.observations.push(
    { id: "obs-1", cursor: 1, kind: "run_state", channel: "trace", authority: "execution_result" },
    { id: "obs-2", cursor: 5, kind: "agent_message", channel: "trace", authority: "agent_expression",
      summary: "I'm initializing the delivery skeleton before any writing." },
    // The adapter reports a command twice, on issue and on completion.
    { id: "obs-3", cursor: 6, kind: "command", channel: "trace", authority: "execution_result",
      summary: "storyline_emit.py initialize" },
    { id: "obs-4", cursor: 7, kind: "command", channel: "trace", authority: "execution_result",
      summary: "storyline_emit.py initialize" },
    { id: "obs-5", cursor: 20, kind: "tool_call", channel: "trace", authority: "execution_result",
      summary: "weekly running mileage increase 10 percent rule" },
    // Outside the window: it belongs to the next period's story, not this one.
    { id: "obs-6", cursor: 40, kind: "file_change", channel: "trace", authority: "execution_result",
      summary: "add plan/inputs.json" },
  );

  const request = buildProvenanceRequest({
    state,
    changedRevisionIds: [],
    finish: false,
    window: { ordinal: 1, fromCursor: 1, toCursor: 25, eventCount: 25 },
  });

  assert.ok(request, "a window with no entities must still produce a narration request");
  assert.equal(request.window.ordinal, 1);
  assert.equal(request.window.entities.length, 0);
  assert.equal(request.candidates.length, 0, "there is nothing to link, so the call narrates only");
  assert.deepEqual(
    request.observations.map((item) => item.id),
    ["obs-2", "obs-3", "obs-5"],
    "empty events drop, the repeated command collapses, and the next window's event stays out",
  );
});

test("a request with neither a window nor candidates is still not built", () => {
  const state = createEmptyRunState("run-no-window", "Plan a marathon block.", "2026-08-06T00:00:00.000Z");
  state.lastCursor = 25;
  state.observations.push(
    { id: "obs-1", cursor: 5, kind: "command", channel: "trace", authority: "execution_result",
      summary: "mkdir -p plan scripts data" },
  );
  assert.equal(
    buildProvenanceRequest({ state, changedRevisionIds: [], finish: false }),
    undefined,
  );
});
