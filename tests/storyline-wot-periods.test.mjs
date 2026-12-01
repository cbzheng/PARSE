import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const rootUrl = new URL("../", import.meta.url);
let compileWotPeriods;
let wotVersionPreviews;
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
  ({ compileWotPeriods, wotVersionPreviews } = await vite.ssrLoadModule(
    "/src/storyline-renderer/wot-periods.ts",
  ));
});

after(async () => vite?.close());

function makeCard(overrides) {
  return {
    id: `card-${overrides.revisionId}`,
    entityKind: "outcome",
    revision: 1,
    revisionCount: 1,
    code: "O01",
    title: "A result",
    statement: "The result.",
    status: "complete",
    resources: [],
    evidence: [],
    causalRelations: [],
    provenance: { evidenceGroups: [], sources: [], upstream: [], downstream: [] },
    semanticKey: overrides.entityId ?? "o1",
    ...overrides,
  };
}

/**
 * A scene with two slots and one unassigned entity:
 *   costs slot   — outcome o1 with three revisions (cursors 10, 40, 70)
 *   trips slot   — rationale r1 (cursor 40) and outcome o2 (cursor 33)
 *   unassigned   — outcome o3 (cursor 100, past the last window)
 * Windows: 1-32 (S1), 33-64 (S2), 65-96 (S3, unavailable).
 */
function fixture() {
  const revisions = [
    { entityId: "o1", entityKind: "outcome", code: "O01", cursors: [10, 40, 70] },
    { entityId: "o2", entityKind: "outcome", code: "O02", cursors: [33] },
    { entityId: "r1", entityKind: "rationale", code: "R01", cursors: [40] },
    { entityId: "o3", entityKind: "outcome", code: "O03", cursors: [100] },
  ];
  const entries = [];
  const revisionCards = {};
  for (const spec of revisions) {
    const revs = spec.cursors.map((cursor, index) => ({
      id: `${spec.entityId}-r${index + 1}`,
      ordinal: index + 1,
      cursor,
      statement: "…",
      status: "complete",
    }));
    entries.push({
      id: spec.entityId,
      entityKind: spec.entityKind,
      entityId: spec.entityId,
      code: spec.code,
      revisions: revs,
      latestRevisionId: revs[revs.length - 1].id,
      revisionCount: revs.length,
    });
    for (const rev of revs) {
      revisionCards[rev.id] = makeCard({
        entityKind: spec.entityKind,
        entityId: spec.entityId,
        revisionId: rev.id,
        revision: rev.ordinal,
        revisionCount: revs.length,
        code: spec.code,
        cursor: rev.cursor,
      });
    }
  }
  const slotRef = (spec) => ({
    entityKind: spec.entityKind,
    entityId: spec.entityId,
    revisionId: `${spec.entityId}-r1`,
    code: spec.code,
    revision: 1,
  });
  return {
    summaries: [
      { id: "s1", ordinal: 1, fromCursor: 1, toCursor: 32, status: "ready" },
      { id: "s2", ordinal: 2, fromCursor: 33, toCursor: 64, status: "ready" },
      { id: "s3", ordinal: 3, fromCursor: 65, toCursor: 96, status: "unavailable" },
    ],
    slotOrder: ["costs", "trips"],
    scene: {
      entries,
      revisionCards,
      skeleton: {
        revision: 1,
        slots: [
          {
            id: "costs",
            outcomes: [slotRef({ entityKind: "outcome", entityId: "o1", code: "O01" })],
            rationales: [],
          },
          {
            id: "trips",
            outcomes: [slotRef({ entityKind: "outcome", entityId: "o2", code: "O02" })],
            rationales: [slotRef({ entityKind: "rationale", entityId: "r1", code: "R01" })],
          },
        ],
        unattributed: [],
        uncoveredIntentIds: [],
      },
    },
  };
}

test("revisions land in the window whose cursor range contains them", () => {
  const periods = compileWotPeriods(fixture());
  assert.deepEqual(
    periods.map((period) => period.key),
    ["s1", "s2", "s3", "wot-trailing"],
  );
  const byKey = new Map(periods.map((period) => [period.key, period]));
  assert.deepEqual(
    byKey.get("s1").rows.flatMap((row) => row.outcomes.map((item) => item.card.revisionId)),
    ["o1-r1"],
  );
  // Cursor 33 === fromCursor of the second window: lands there, not in the first.
  const s2Cards = byKey.get("s2").rows.flatMap((row) =>
    [...row.rationales, ...row.outcomes].map((item) => item.card.revisionId),
  );
  assert.deepEqual(new Set(s2Cards), new Set(["o1-r2", "o2-r1", "r1-r1"]));
  assert.deepEqual(
    byKey.get("s3").rows.flatMap((row) => row.outcomes.map((item) => item.card.revisionId)),
    ["o1-r3"],
  );
});

test("a boundary cursor equal to toCursor stays in that window", () => {
  const input = fixture();
  input.scene.entries[1].revisions[0].cursor = 32;
  input.scene.revisionCards["o2-r1"].cursor = 32;
  const periods = compileWotPeriods(input);
  const s1 = periods.find((period) => period.key === "s1");
  assert.ok(
    s1.rows.some((row) => row.outcomes.some((item) => item.card.revisionId === "o2-r1")),
    "cursor 32 belongs to window 1-32",
  );
});

test("revisions past the last window form an open trailing period", () => {
  const periods = compileWotPeriods(fixture());
  const tail = periods.at(-1);
  assert.equal(tail.key, "wot-trailing");
  assert.equal(tail.ordinal, undefined);
  assert.equal(tail.fromCursor, 97);
  assert.equal(tail.toCursor, undefined);
  assert.deepEqual(
    tail.rows.map((row) => row.slotId),
    [undefined],
    "the unassigned row carries no slotId",
  );
  assert.deepEqual(
    tail.rows[0].outcomes.map((item) => item.card.revisionId),
    ["o3-r1"],
  );
});

test("no trailing period appears when nothing outlives the last window", () => {
  const input = fixture();
  input.scene.entries = input.scene.entries.filter((entry) => entry.entityId !== "o3");
  const periods = compileWotPeriods(input);
  assert.ok(!periods.some((period) => period.key === "wot-trailing"));
});

test("a cursor below the first window clamps into the first period", () => {
  const input = fixture();
  input.summaries = input.summaries.map((summary, index) =>
    index === 0 ? { ...summary, fromCursor: 5 } : summary,
  );
  // o1-r1 sits at cursor 10 which is fine; push one below the floor.
  input.scene.entries[0].revisions[0].cursor = 2;
  input.scene.revisionCards["o1-r1"].cursor = 2;
  const periods = compileWotPeriods(input);
  assert.ok(
    periods[0].rows.some((row) => row.outcomes.some((item) => item.card.revisionId === "o1-r1")),
  );
});

test("multi-revision entities are labelled per appearance, latest unlabelled", () => {
  const periods = compileWotPeriods(fixture());
  const appearances = periods
    .flatMap((period) => period.rows)
    .flatMap((row) => row.outcomes)
    .filter((item) => item.card.entityId === "o1");
  assert.deepEqual(
    appearances.map((item) => [
      item.card.revisionId,
      item.isLatest,
      item.versionLabel,
      item.revisionOrdinalsHere,
      item.latestRevisionId,
    ]),
    [
      ["o1-r1", false, "v1", [1], "o1-r3"],
      ["o1-r2", false, "v2", [2], "o1-r3"],
      ["o1-r3", true, undefined, [3], "o1-r3"],
    ],
  );
});

test("revisions of one entity inside one window merge into a single appearance", () => {
  const input = fixture();
  // Move o1's second revision into the first window, alongside its first.
  input.scene.entries[0].revisions[1].cursor = 20;
  input.scene.revisionCards["o1-r2"].cursor = 20;
  const periods = compileWotPeriods(input);
  const appearances = periods
    .flatMap((period) => period.rows)
    .flatMap((row) => row.outcomes)
    .filter((item) => item.card.entityId === "o1");
  assert.deepEqual(
    appearances.map((item) => [
      item.card.revisionId,
      item.isLatest,
      item.versionLabel,
      item.revisionOrdinalsHere,
    ]),
    [
      ["o1-r2", false, "v1–v2", [1, 2]],
      ["o1-r3", true, undefined, [3]],
    ],
    "the merged stub shows the newest of the window's revisions",
  );

  // And when the merged window holds the latest revision, the one appearance
  // is the full latest card with every ordinal marked as arriving here.
  const allHere = fixture();
  allHere.scene.entries[0].revisions[1].cursor = 20;
  allHere.scene.revisionCards["o1-r2"].cursor = 20;
  allHere.scene.entries[0].revisions[2].cursor = 25;
  allHere.scene.revisionCards["o1-r3"].cursor = 25;
  const merged = compileWotPeriods(allHere)
    .flatMap((period) => period.rows)
    .flatMap((row) => row.outcomes)
    .filter((item) => item.card.entityId === "o1");
  assert.deepEqual(
    merged.map((item) => [item.card.revisionId, item.isLatest, item.revisionOrdinalsHere]),
    [["o1-r3", true, [1, 2, 3]]],
  );
});

test("rows follow todo order, split rationales from outcomes, unassigned last", () => {
  const periods = compileWotPeriods(fixture());
  const s2 = periods.find((period) => period.key === "s2");
  assert.deepEqual(
    s2.rows.map((row) => row.slotId),
    ["costs", "trips"],
  );
  const trips = s2.rows[1];
  assert.deepEqual(trips.rationales.map((item) => item.card.revisionId), ["r1-r1"]);
  assert.deepEqual(trips.outcomes.map((item) => item.card.revisionId), ["o2-r1"]);

  // Reverse the todo order: rows follow it.
  const reversed = compileWotPeriods({ ...fixture(), slotOrder: ["trips", "costs"] });
  const s2Reversed = reversed.find((period) => period.key === "s2");
  assert.deepEqual(
    s2Reversed.rows.map((row) => row.slotId),
    ["trips", "costs"],
  );
});

test("an unavailable summary keeps its window but is flagged", () => {
  const periods = compileWotPeriods(fixture());
  const s3 = periods.find((period) => period.key === "s3");
  assert.equal(s3.summaryUnavailable, true);
  assert.equal(periods.find((period) => period.key === "s1").summaryUnavailable, undefined);
});

test("empty periods and empty scenes are dropped cleanly", () => {
  const input = fixture();
  // Move every revision out of window 3's range so it has no rows.
  input.scene.entries[0].revisions[2].cursor = 40;
  input.scene.revisionCards["o1-r3"].cursor = 40;
  const periods = compileWotPeriods(input);
  assert.ok(!periods.some((period) => period.key === "s3"));

  assert.deepEqual(
    compileWotPeriods({ summaries: [], slotOrder: [], scene: { entries: [], revisionCards: {}, skeleton: { revision: 0, slots: [], unattributed: [], uncoveredIntentIds: [] } } }),
    [],
  );
});

test("slots missing from the todo list still rank after listed ones", () => {
  const input = fixture();
  input.slotOrder = ["trips"]; // costs exists only in the skeleton
  const periods = compileWotPeriods(input);
  const s2 = periods.find((period) => period.key === "s2");
  assert.deepEqual(
    s2.rows.map((row) => row.slotId),
    ["trips", "costs"],
  );
});

/**
 * The version-preview strip: a comparison needs at least two versions with
 * something to draw, and only the drawable kinds count.
 */
function previewRevisions(kinds) {
  const revisions = kinds.map((_, index) => ({ id: `r${index + 1}`, ordinal: index + 1 }));
  const cards = new Map(kinds.map((kind, index) => [
    `r${index + 1}`,
    makeCard({
      revisionId: `r${index + 1}`,
      entityKind: kind === "rationale" ? "rationale" : "outcome",
      primaryRepresentation: kind === "none"
        ? undefined
        : kind === "locator"
          ? { id: `res-${index + 1}`, label: "notes.md" }
          : { id: `res-${index + 1}`, label: "chart.svg", representation: { kind } },
    }),
  ]));
  return [revisions, (id) => cards.get(id)];
}

test("the version preview strip takes the drawable versions, and only past one", () => {
  const drawable = (kinds) => wotVersionPreviews(...previewRevisions(kinds));

  assert.deepEqual(
    drawable(["table", "table", "plot"]).map((preview) => preview.ordinal),
    [1, 2, 3],
  );
  // A version with nothing to draw drops out; the rest still compare.
  assert.deepEqual(
    drawable(["table", "none", "image"]).map((preview) => preview.ordinal),
    [1, 3],
  );
  // A locator-only resource names a file without saying how to draw it.
  assert.deepEqual(drawable(["locator", "locator"]), []);
  // One drawable version is not a comparison.
  assert.deepEqual(drawable(["table", "none"]), []);
  assert.deepEqual(drawable(["table"]), []);
  // Rationales have no artifact to compare.
  assert.deepEqual(drawable(["rationale", "rationale"]), []);
  assert.deepEqual(drawable([]), []);
});
