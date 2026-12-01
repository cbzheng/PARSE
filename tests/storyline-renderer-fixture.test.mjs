import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const fixtureUrl = new URL(
  "../src/storyline-renderer/fixtures/collaboration-ready.json",
  import.meta.url,
);

test("tracked SLI-010 fixture separates Intent, Skeleton structure, and semantic evidence", async () => {
  const fixture = JSON.parse(await readFile(fixtureUrl, "utf8"));

  assert.equal(fixture.schemaVersion, 6);
  assert.equal(fixture.designIterationId, "SLI-010");
  assert.equal(fixture.skeleton.currentRevision, 4);
  assert.equal(fixture.workingAnswer.skeletonRevision, 4);
  assert.equal(fixture.workingAnswer.slots.length, 3);
  assert.ok(fixture.workingAnswer.slots.every((slot) =>
    slot.agentStatus === "claimed_done" && slot.evidenceState === "evidenced"
  ));
  assert.ok(fixture.workingAnswer.slots.flatMap((slot) =>
    [...slot.outcomes, ...slot.rationales]
  ).length > 0);
  assert.equal(fixture.run.status, "completed");
  assert.equal(fixture.run.curation.mode, "full");
  assert.equal(fixture.run.curation.state, "ready");
  assert.equal(fixture.intents.length, 4);
  assert.equal(fixture.rationales.length, 2);
  assert.equal(fixture.outcomes.length, 3);
  assert.equal(fixture.causalRelations.length, 4);

  const intentIds = new Set(fixture.intents.map((intent) => intent.id));
  const rationaleIds = new Set(fixture.rationales.map((rationale) => rationale.id));
  const outcomeIds = new Set(fixture.outcomes.map((outcome) => outcome.id));
  const representationIds = new Set(Object.keys(fixture.representationIndex));
  const revisionIds = new Set([
    ...fixture.rationales.flatMap((rationale) =>
      rationale.revisions.map((revision) => revision.id)
    ),
    ...fixture.outcomes.flatMap((outcome) =>
      outcome.revisions.map((revision) => revision.id)
    ),
  ]);
  for (const slot of fixture.workingAnswer.slots) {
    for (const reference of [...slot.outcomes, ...slot.rationales]) {
      assert.ok(revisionIds.has(reference.revisionId));
    }
  }

  for (const intent of fixture.intents) {
    assert.ok(intent.summary.length <= 48);
    assert.ok(intent.summary.trim().split(/\s+/).length <= 7);
  }
  for (const rationale of fixture.rationales) {
    assert.ok(revisionIds.has(rationale.currentRevisionId));
    rationale.currentIntentIds.forEach((id) => assert.ok(intentIds.has(id)));
    rationale.revisionIds.forEach((id) => assert.ok(revisionIds.has(id)));
    rationale.outcomeIds.forEach((id) => assert.ok(outcomeIds.has(id)));
    assert.ok(rationale.question.length > 0);
    assert.ok(["motivation", "insight", "decision", "constraint", "uncertainty"].includes(
      rationale.category,
    ));
    assert.ok(rationale.currentState.contribution.length > 0);
    assert.ok(rationale.revisions.every((revision) =>
      revision.contribution.length > 0
    ));
  }
  for (const outcome of fixture.outcomes) {
    assert.ok(outcome.revisions.some((revision) =>
      revision.id === outcome.currentRevisionId
    ));
    assert.ok(outcome.revisions.every((revision) => revision.result.length > 0));
    outcome.representationIds.forEach((id) => assert.ok(representationIds.has(id)));
  }
  for (const relation of fixture.causalRelations) {
    assert.ok(revisionIds.has(relation.from.revisionId));
    assert.ok(revisionIds.has(relation.to.revisionId));
    assert.ok(relation.to.entityKind === "outcome");
    if (relation.kind === "rationale_shapes_outcome") {
      assert.ok(rationaleIds.has(relation.from.entityId));
      assert.ok(["insight", "constraint", "validation"].includes(relation.role));
    } else {
      assert.ok(outcomeIds.has(relation.from.entityId));
      assert.ok(["enables", "composes", "validates"].includes(relation.role));
    }
    assert.ok(outcomeIds.has(relation.to.entityId));
  }
  for (const moment of fixture.moments) {
    moment.rationaleIds.forEach((id) => assert.ok(rationaleIds.has(id)));
    moment.outcomeIds.forEach((id) => assert.ok(outcomeIds.has(id)));
    moment.intentIds.forEach((id) => assert.ok(intentIds.has(id)));
  }

  const serialized = JSON.stringify(fixture);
  assert.doesNotMatch(serialized, /judgeCalls|judgeRequest|rawEvidence|evidenceBodies/);
  assert.doesNotMatch(serialized, /"artifacts":|"artifactIds":|"artifactId":/i);
  assert.doesNotMatch(serialized, /"deliveries":|"deliveryIds":|"deliveryId":/i);
});
