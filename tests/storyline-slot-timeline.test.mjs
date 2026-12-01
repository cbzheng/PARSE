import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const rootUrl = new URL("../", import.meta.url);
let compileSlotTimeline;
let projectSlotTimelineConnectors;
let solveProgressiveSlotLayout;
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
  ({ compileSlotTimeline, projectSlotTimelineConnectors, solveProgressiveSlotLayout } = await vite.ssrLoadModule(
    "/src/storyline-renderer/slot-timeline.ts",
  ));
});

after(async () => vite?.close());

const available = [
  { entityKind: "outcome", entityId: "o1", revisionId: "o1-r1", ordinal: 1, cursor: 10 },
  { entityKind: "rationale", entityId: "r1", revisionId: "r1-r1", ordinal: 1, cursor: 20 },
  { entityKind: "outcome", entityId: "o1", revisionId: "o1-r2", ordinal: 2, cursor: 30 },
  { entityKind: "outcome", entityId: "o2", revisionId: "o2-r1", ordinal: 1, cursor: 30 },
];

test("slot timeline keeps only change cards and projects the latest current account", () => {
  const timeline = compileSlotTimeline({
    slotId: "evidence",
    references: available,
    availableRevisions: available,
    accountRevisions: [
      {
        id: "account-1", ordinal: 1, cursor: 10,
        items: [{
          itemId: "source", text: "Acquired the source.",
          revision: { entityKind: "outcome", entityId: "o1", revisionId: "o1-r1" },
        }],
      },
      {
        id: "account-2", ordinal: 2, cursor: 20,
        items: [
          {
            itemId: "source", text: "Acquired the source.",
            revision: { entityKind: "outcome", entityId: "o1", revisionId: "o1-r1" },
          },
          {
            itemId: "constraint", text: "The source constrains coverage.",
            revision: { entityKind: "rationale", entityId: "r1", revisionId: "r1-r1" },
          },
        ],
      },
      {
        id: "account-3", ordinal: 3, cursor: 30,
        items: [
          {
            itemId: "source", text: "Validated and expanded the source.",
            revision: { entityKind: "outcome", entityId: "o1", revisionId: "o1-r2" },
          },
          {
            itemId: "new-result", text: "Produced a second result.",
            revision: { entityKind: "outcome", entityId: "o2", revisionId: "o2-r1" },
          },
        ],
      },
    ],
  });

  assert.deepEqual(
    timeline.columns.map((column) => column.events.map((event) => [event.change, event.revisionId])),
    [
      [["added", "o1-r1"]],
      [["added", "r1-r1"]],
      [["added", "o2-r1"], ["updated", "o1-r2"], ["removed", "r1-r1"]],
    ],
  );
  assert.deepEqual(
    timeline.current.map((item) => item.revisionId),
    ["o1-r2", "o2-r1"],
  );
  assert.equal(timeline.eventCount, 5);
});

test("fallback history remains prefix-safe and revisions update one entity", () => {
  const timeline = compileSlotTimeline({
    slotId: "fallback",
    references: available.slice(0, 3),
    availableRevisions: available,
  });
  assert.deepEqual(timeline.columns.map((column) => column.cursor), [10, 20, 30]);
  assert.deepEqual(timeline.current.map((item) => item.revisionId), ["o1-r2", "r1-r1"]);
  assert.doesNotMatch(JSON.stringify(timeline), /o2-r1/);
});

test("explicit entity history never interprets worker silence as removal", () => {
  const availableRevisions = [
    { entityKind: "outcome", entityId: "o1", revisionId: "o1-r1", ordinal: 1, cursor: 10 },
    { entityKind: "outcome", entityId: "o1", revisionId: "o1-r2", ordinal: 2, cursor: 30 },
  ];
  const timeline = compileSlotTimeline({
    slotId: "delivery",
    references: [{ entityKind: "outcome", entityId: "o1", revisionId: "o1-r2" }],
    accountRevisions: [{ id: "silent-update", ordinal: 2, cursor: 20, items: [] }],
    entityEvents: [
      {
        id: "event-add",
        slotId: "delivery",
        entityKind: "outcome",
        entityId: "o1",
        change: "added",
        cursor: 10,
        reason: "The result first became inspectable.",
        revisionId: "o1-r1",
      },
      {
        id: "event-revise",
        slotId: "delivery",
        entityKind: "outcome",
        entityId: "o1",
        change: "revised",
        cursor: 30,
        reason: "Fresh validation revised the result.",
        revisionId: "o1-r2",
      },
    ],
    availableRevisions,
  });

  assert.deepEqual(timeline.columns.map((column) => column.cursor), [10, 30]);
  assert.deepEqual(timeline.columns.flatMap((column) => column.events.map((event) => event.change)), [
    "added",
    "updated",
  ]);
  assert.equal(timeline.current[0].revisionId, "o1-r2");
  assert.equal(timeline.columns[1].events[0].reason, "Fresh validation revised the result.");
});

test("progressive layout stays bounded by the densest update and highlights surviving terminal cards", () => {
  const timeline = compileSlotTimeline({
    slotId: "evidence",
    references: available,
    availableRevisions: available,
    accountRevisions: [
      {
        id: "account-1", ordinal: 1, cursor: 10,
        items: [{
          itemId: "source", text: "Initial source.",
          revision: { entityKind: "outcome", entityId: "o1", revisionId: "o1-r1" },
        }],
      },
      {
        id: "account-3", ordinal: 3, cursor: 30,
        items: [
          {
            itemId: "constraint", text: "New rationale.",
            revision: { entityKind: "rationale", entityId: "r1", revisionId: "r1-r1" },
          },
          {
            itemId: "new-result", text: "New outcome.",
            revision: { entityKind: "outcome", entityId: "o2", revisionId: "o2-r1" },
          },
        ],
      },
    ],
  });
  const layout = solveProgressiveSlotLayout({ timeline });

  assert.equal(layout.rowCount, 3);
  for (const column of [1, 2]) {
    const rows = layout.cells.filter((cell) => cell.column === column).map((cell) => cell.row);
    assert.equal(new Set(rows).size, rows.length, `column ${column} must not reuse a row`);
    assert.ok(rows.every((row) => row >= 1 && row <= layout.rowCount));
  }
  assert.deepEqual(
    layout.cells.filter((cell) => cell.current).map((cell) => cell.event.entityKey),
    ["outcome:o2", "rationale:r1"],
  );
  assert.ok(layout.crossingCount >= 0);
  assert.ok(layout.bendCount >= 0);

  const connectors = projectSlotTimelineConnectors(layout.segments, [
    { eventId: layout.segments[0].fromEventId, entityKey: "outcome:o1", inX: 0, outX: 100, y: 80 },
    { eventId: layout.segments[0].toEventId, entityKey: "outcome:o1", inX: 400, outX: 500, y: 180 },
  ]);
  assert.equal(connectors.length, 1);
  assert.match(connectors[0].path, /^M 100 80 C /);
});

test("connector projection links only solver-declared adjacent events", () => {
  const connectors = projectSlotTimelineConnectors([
    { id: "o1:a1:a2", entityKey: "outcome:o1", fromEventId: "a1", toEventId: "a2", fromColumn: 1, toColumn: 2, fromRow: 1, toRow: 1 },
    { id: "o1:a2:a3", entityKey: "outcome:o1", fromEventId: "a2", toEventId: "a3", fromColumn: 2, toColumn: 3, fromRow: 1, toRow: 1 },
  ], [
    { eventId: "a1", entityKey: "outcome:o1", inX: 0, outX: 100, y: 40 },
    { eventId: "b", entityKey: "rationale:r1", inX: 200, outX: 300, y: 100 },
    { eventId: "a2", entityKey: "outcome:o1", inX: 400, outX: 500, y: 40 },
    { eventId: "a3", entityKey: "outcome:o1", inX: 800, outX: 900, y: 40 },
  ]);
  assert.equal(connectors.length, 2);
  assert.deepEqual(connectors.map((item) => [item.fromEventId, item.toEventId]), [
    ["a1", "a2"],
    ["a2", "a3"],
  ]);
  assert.equal(connectors[0].path, "M 100 40 L 400 40");
});

test("each semantic entity keeps one stable row across a longer prefix", () => {
  const makeEvent = (id, entityId, revisionId, change, cursor) => ({
    id,
    itemId: entityId,
    entityKey: `outcome:${entityId}`,
    entityKind: "outcome",
    entityId,
    revisionId,
    change,
    accountText: id,
    ordinal: 1,
    cursor,
  });
  const timeline = {
    current: [
      { itemId: "b", entityKey: "outcome:b", entityKind: "outcome", entityId: "b", revisionId: "b2", accountText: "b2", ordinal: 2, cursor: 30 },
      { itemId: "c", entityKey: "outcome:c", entityKind: "outcome", entityId: "c", revisionId: "c2", accountText: "c2", ordinal: 2, cursor: 30 },
    ],
    columns: [
      { id: "u1", ordinal: 1, cursor: 10, events: [
        makeEvent("a1", "a", "a1", "added", 10),
        makeEvent("b1", "b", "b1", "added", 10),
      ] },
      { id: "u2", ordinal: 2, cursor: 20, events: [
        makeEvent("a2", "a", "a2", "updated", 20),
        makeEvent("c1", "c", "c1", "added", 20),
      ] },
      { id: "u3", ordinal: 3, cursor: 30, events: [
        makeEvent("b2", "b", "b2", "updated", 30),
        makeEvent("c2", "c", "c2", "updated", 30),
      ] },
    ],
    eventCount: 6,
  };
  const first = solveProgressiveSlotLayout({ timeline });
  const replayed = solveProgressiveSlotLayout({
    timeline,
    previousRows: Object.fromEntries(first.cells.map((cell) => [cell.event.id, cell.row])),
  });

  assert.equal(first.rowCount, 3);
  assert.equal(replayed.rowCount, 3);
  assert.equal(first.crossingCount, 0);
  assert.deepEqual(
    replayed.cells.map((cell) => [cell.event.id, cell.row]),
    first.cells.map((cell) => [cell.event.id, cell.row]),
  );
  for (const column of [1, 2, 3]) {
    const cells = replayed.cells.filter((cell) => cell.column === column);
    assert.equal(new Set(cells.map((cell) => cell.row)).size, cells.length);
  }
});
