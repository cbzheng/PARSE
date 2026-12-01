import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const rootUrl = new URL("../", import.meta.url);
const fixtureUrl = new URL(
  "../src/storyline-renderer/fixtures/collaboration-ready.json",
  import.meta.url,
);

let compileVerticalStoryScene;
let deriveEvidenceSourceCounts;
let projectCuratedSkeletonAccountHistory;
let projectSkeletonAccountHistory;
let vite;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(rootUrl),
    configFile: false,
    cacheDir: "node_modules/.vite-scripts",
    appType: "custom",
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false },
  });
  ({ compileVerticalStoryScene } = await vite.ssrLoadModule(
    "/src/storyline-renderer/presentation.ts",
  ));
  ({ projectCuratedSkeletonAccountHistory, projectSkeletonAccountHistory } = await vite.ssrLoadModule(
    "/src/storyline-renderer/skeleton-presentation.ts",
  ));
  ({ deriveEvidenceSourceCounts } = await vite.ssrLoadModule(
    "/src/storyline-renderer/evidence-sources.ts",
  ));
});

after(async () => {
  await vite?.close();
});

test("an attached current revision exposes prefix-safe account evolution", () => {
  const history = projectSkeletonAccountHistory("slot-1", [
    { entityKind: "rationale", entityId: "rationale-1", revisionId: "rationale-r2" },
    { entityKind: "outcome", entityId: "outcome-1", revisionId: "outcome-r2" },
  ], [
    {
      entityKind: "rationale",
      entityId: "rationale-1",
      code: "R01",
      revisions: [
        { id: "rationale-r1", ordinal: 1, cursor: 10, statement: "Initial finding." },
        { id: "rationale-r2", ordinal: 2, cursor: 20, statement: "Corrected finding." },
        { id: "rationale-r3", ordinal: 3, cursor: 50, statement: "Future finding." },
      ],
    },
    {
      entityKind: "outcome",
      entityId: "outcome-1",
      code: "O01",
      revisions: [
        { id: "outcome-r1", ordinal: 1, cursor: 30, statement: "Initial result." },
        { id: "outcome-r2", ordinal: 2, cursor: 40, statement: "Checked result." },
        { id: "outcome-r3", ordinal: 3, cursor: 60, statement: "Future result." },
      ],
    },
  ]);

  assert.deepEqual(history.map((version) => version.cursor), [10, 20, 30, 40]);
  assert.deepEqual(
    history.at(-1).lines.map((line) => [line.code, line.revision, line.statement]),
    [
      ["R01", 2, "Corrected finding."],
      ["O01", 2, "Checked result."],
    ],
  );
  assert.deepEqual(
    history[1].removed.map((line) => [line.code, line.revision]),
    [["R01", 1]],
  );
  assert.deepEqual(
    history[3].removed.map((line) => [line.code, line.revision]),
    [["O01", 1]],
  );
  assert.doesNotMatch(JSON.stringify(history), /Future/);
});

test("curated slot accounts preserve coherent prose and expose local revision diffs", () => {
  const history = projectCuratedSkeletonAccountHistory("slot-1", [
    {
      id: "account-r1",
      slotId: "slot-1",
      ordinal: 1,
      discoveredAtCursor: 20,
      items: [{
        itemId: "review-surface",
        text: "The review has a first inspectable browser surface.",
        revision: { entityKind: "outcome", entityId: "outcome-1", revisionId: "outcome-r1" },
      }],
    },
    {
      id: "account-r2",
      slotId: "slot-1",
      ordinal: 2,
      discoveredAtCursor: 40,
      items: [{
        itemId: "review-surface",
        text: "The review surface now includes the checked limitations and decision evidence.",
        revision: { entityKind: "outcome", entityId: "outcome-1", revisionId: "outcome-r2" },
      }],
    },
  ], [{
    entityKind: "outcome",
    entityId: "outcome-1",
    code: "O01",
    revisions: [
      { id: "outcome-r1", ordinal: 1, cursor: 18, statement: "Raw result one." },
      { id: "outcome-r2", ordinal: 2, cursor: 38, statement: "Raw result two." },
    ],
  }]);

  assert.equal(history.length, 2);
  assert.equal(history[0].lines[0].statement, "The review has a first inspectable browser surface.");
  assert.equal(history[1].lines[0].change, "added");
  assert.equal(history[1].removed[0].statement, "The review has a first inspectable browser surface.");
  assert.equal(history[1].lines[0].code, "O01");
  assert.doesNotMatch(JSON.stringify(history), /Raw result/);
});

test("the tracked fixture projects R01 and O01 revisions into one change-only slot timeline", async () => {
  const fixture = JSON.parse(await readFile(fixtureUrl, "utf8"));
  const scene = compileVerticalStoryScene({ storyline: fixture });
  const slot = scene.skeleton.slots.find((candidate) => candidate.id === "drivers");

  assert.ok(slot);
  assert.deepEqual(slot.timeline.columns.map((column) => column.cursor), [18, 31, 45, 58]);
  assert.deepEqual(
    slot.timeline.current.map((item) => [item.entityKind, item.ordinal]),
    [["outcome", 2], ["rationale", 2]],
  );
  assert.deepEqual(
    slot.timeline.columns.at(-1).events.map((event) => [event.change, event.entityKind, event.ordinal]),
    [["updated", "outcome", 2]],
  );
});

test("evidence source summaries count matching traces and files without conflating evidence atoms", () => {
  const counts = deriveEvidenceSourceCounts({
    evidence: [{ atomId: "e1" }, { atomId: "e1" }, { atomId: "e2" }],
  }, [
    { evidenceAtomIds: ["e1"] },
    { evidenceAtomIds: ["e1", "e2"] },
    { evidenceAtomIds: ["unrelated"] },
  ], [
    { historicalEvidenceAtomIds: ["e2"] },
    { historicalEvidenceAtomIds: ["unrelated"] },
  ]);

  assert.deepEqual(counts, { traces: 2, files: 1, evidence: 2 });
});
