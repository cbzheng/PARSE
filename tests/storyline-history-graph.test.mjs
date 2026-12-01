import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const rootUrl = new URL("../", import.meta.url);
let compileStorylineHistoryGraph;
let projectStorylinePortalConnectors;
let projectStorylineHistoryConnectors;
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
  ({
    compileStorylineHistoryGraph,
    projectStorylineHistoryConnectors,
    projectStorylinePortalConnectors,
  } = await vite.ssrLoadModule(
    "/src/storyline-renderer/history-graph.ts",
  ));
});

after(async () => vite?.close());

const revisions = [
  { entityKind: "outcome", entityId: "o1", revisionId: "o1-r1", revision: 1, cursor: 50, code: "O01", title: "Dataset" },
  { entityKind: "outcome", entityId: "o1", revisionId: "o1-r2", revision: 2, cursor: 70, code: "O01", title: "Dataset" },
  { entityKind: "outcome", entityId: "o2", revisionId: "o2-r1", revision: 1, cursor: 60, code: "O02", title: "Independent result" },
  { entityKind: "rationale", entityId: "r1", revisionId: "r1-r1", revision: 1, cursor: 10, code: "R01", title: "Constraint" },
];

function event(id, entityKind, entityId, revisionId, change, cursor, ordinal, reason = "") {
  return {
    id,
    itemId: `${entityKind}:${entityId}`,
    entityKey: `${entityKind}:${entityId}`,
    entityKind,
    entityId,
    revisionId,
    change,
    accountText: "",
    reason,
    ordinal,
    cursor,
  };
}

function timeline(events, current = []) {
  return {
    current,
    columns: events.map((item, index) => ({
      id: `legacy-update-${index + 1}`,
      ordinal: index + 1,
      cursor: item.cursor,
      events: [item],
    })),
    eventCount: events.length,
  };
}

function relation(id, from, to, summary = "The source directly shapes the target.") {
  return {
    id,
    kind: "outcome_informs_rationale",
    from: { entityKind: "outcome", entityId: "o1", revisionId: from },
    to: { entityKind: "rationale", entityId: "r1", revisionId: to },
    role: "informs",
    summary,
    discoveredAtCursor: 80,
    evidenceLinks: [],
  };
}

test("history columns encode exact-revision causality inside the slot", () => {
  const graph = compileStorylineHistoryGraph({
    revisions,
    relations: [relation("causal-1", "o1-r1", "r1-r1")],
    slots: [{
      id: "slot-a",
      label: "Analysis",
      timeline: timeline([
        event("r1", "rationale", "r1", "r1-r1", "added", 10, 1),
        event("o1", "outcome", "o1", "o1-r1", "added", 50, 1),
        event("o2", "outcome", "o2", "o2-r1", "added", 60, 1),
        event("o1-v2", "outcome", "o1", "o1-r2", "updated", 70, 2, "Fresh validation changes the reusable result."),
      ], [
        { itemId: "o1", entityKey: "outcome:o1", entityKind: "outcome", entityId: "o1", revisionId: "o1-r2", accountText: "", ordinal: 2, cursor: 70 },
      ]),
    }],
  });
  const byRevision = new Map(graph.slots["slot-a"].nodes.map((node) => [node.revisionId, node]));

  assert.equal(byRevision.get("o1-r1").column, 1);
  assert.equal(byRevision.get("o2-r1").column, 1);
  assert.ok(byRevision.get("r1-r1").column > byRevision.get("o1-r1").column);
  // A version takes its own column: causal relations bind to exact revisions,
  // so only a revision-level column can put an edge on v1 rather than on v2.
  assert.equal(byRevision.get("o1-r2").column, byRevision.get("o1-r1").column + 1);
  assert.equal(byRevision.get("o1-r2").reason, "Fresh validation changes the reusable result.");
});

test("a relation to v1 is unaffected by how many later versions the source gains", () => {
  const sourceRevisions = [1, 2, 3].map((revision) => ({
    entityKind: "outcome",
    entityId: "src",
    revisionId: `src-r${revision}`,
    revision,
    cursor: 10 * revision,
    code: "O01",
    title: "Dataset",
  }));
  const graph = compileStorylineHistoryGraph({
    revisions: [
      ...sourceRevisions,
      { entityKind: "outcome", entityId: "dep", revisionId: "dep-r1", revision: 1, cursor: 45, code: "O02", title: "Pipeline" },
    ],
    relations: [{
      id: "causal-1",
      kind: "outcome_supports_outcome",
      from: { entityKind: "outcome", entityId: "src", revisionId: "src-r1" },
      to: { entityKind: "outcome", entityId: "dep", revisionId: "dep-r1" },
      role: "enables",
      summary: "The first version already enables the pipeline.",
      discoveredAtCursor: 46,
      evidenceLinks: [],
    }],
    slots: [{
      id: "slot-a",
      label: "Analysis",
      timeline: timeline([
        event("src-1", "outcome", "src", "src-r1", "added", 10, 1),
        event("src-2", "outcome", "src", "src-r2", "updated", 20, 2),
        event("src-3", "outcome", "src", "src-r3", "updated", 30, 3),
        event("dep-1", "outcome", "dep", "dep-r1", "added", 45, 1),
      ]),
    }],
  });
  const byRevision = new Map(graph.slots["slot-a"].nodes.map((node) => [node.revisionId, node]));

  assert.deepEqual(
    ["src-r1", "src-r2", "src-r3"].map((id) => byRevision.get(id).column),
    [1, 2, 3],
  );
  // The dependant sits one column right of v1 — not right of the whole chain.
  assert.equal(byRevision.get("dep-r1").column, byRevision.get("src-r1").column + 1);
  assert.notEqual(byRevision.get("dep-r1").row, byRevision.get("src-r1").row);
});

test("a slot with no internal causal edges keeps every first version in column 1", () => {
  const graph = compileStorylineHistoryGraph({
    revisions,
    relations: [relation("causal-1", "o1-r1", "r1-r1")],
    slots: [
      {
        id: "source",
        label: "Source review",
        timeline: timeline([event("o1", "outcome", "o1", "o1-r1", "added", 50, 1)]),
      },
      {
        id: "risk",
        label: "Risk review",
        timeline: timeline([
          event("r1", "rationale", "r1", "r1-r1", "added", 10, 1),
          event("o2", "outcome", "o2", "o2-r1", "added", 60, 1),
        ]),
      },
    ],
  });
  const risk = graph.slots.risk;

  // r1 depends on o1 across the slot boundary. That relation renders as a portal,
  // so it must not push r1 into a column the canvas gives no visible reason for.
  assert.equal(risk.columnCount, 1);
  assert.deepEqual(risk.nodes.map((node) => node.column), [1, 1]);
  assert.ok(risk.nodes.find((node) => node.entityId === "r1").globalRank > 0);
  assert.equal(risk.entityDepth["outcome:o2"], 0);
  assert.ok(risk.entityDepth["rationale:r1"] > 0);
});

test("two relations from one revision to one delivery merge into a single counted chip", () => {
  const second = {
    id: "causal-2",
    kind: "outcome_informs_rationale",
    from: { entityKind: "outcome", entityId: "o1", revisionId: "o1-r1" },
    to: { entityKind: "rationale", entityId: "r1", revisionId: "r1-r1" },
    role: "qualifies",
    summary: "The same source also qualifies the constraint.",
    discoveredAtCursor: 85,
    evidenceLinks: [],
  };
  const graph = compileStorylineHistoryGraph({
    revisions,
    relations: [relation("causal-1", "o1-r1", "r1-r1"), second],
    slots: [
      {
        id: "source",
        label: "Source review",
        timeline: timeline([event("o1", "outcome", "o1", "o1-r1", "added", 50, 1)]),
      },
      {
        id: "risk",
        label: "Risk review",
        timeline: timeline([event("r1", "rationale", "r1", "r1-r1", "added", 10, 1)]),
      },
    ],
  });
  const downstream = graph.slots.source.portals.filter((portal) => portal.edgeKind === "causal");

  assert.equal(downstream.length, 1);
  assert.equal(downstream[0].count, 2);
  assert.equal(downstream[0].targetEntityId, "r1");
  assert.equal(downstream[0].relationId, "causal-1");
});

test("one delivery owns one stable row for its complete slot history", () => {
  const graph = compileStorylineHistoryGraph({
    revisions,
    relations: [relation("causal-1", "o1-r1", "r1-r1")],
    slots: [{
      id: "slot-a",
      label: "Analysis",
      timeline: timeline([
        event("o1", "outcome", "o1", "o1-r1", "added", 50, 1),
        event("r1", "rationale", "r1", "r1-r1", "added", 10, 1),
        event("o2", "outcome", "o2", "o2-r1", "added", 60, 1),
        event("o1-v2", "outcome", "o1", "o1-r2", "updated", 70, 2),
      ]),
    }],
  });
  const nodes = graph.slots["slot-a"].nodes.filter((node) => !node.terminal);
  const rowsByEntity = new Map();
  for (const node of nodes) {
    const rows = rowsByEntity.get(node.entityKey) ?? new Set();
    rows.add(node.row);
    rowsByEntity.set(node.entityKey, rows);
  }

  assert.ok([...rowsByEntity.values()].every((rows) => rows.size === 1));
  assert.equal(new Set([...rowsByEntity.values()].map((rows) => [...rows][0])).size, rowsByEntity.size);
});

test("causal edges remain exact-revision while entity lineage connects adjacent versions", () => {
  const graph = compileStorylineHistoryGraph({
    revisions,
    relations: [relation("causal-1", "o1-r1", "r1-r1")],
    slots: [{
      id: "slot-a",
      label: "Analysis",
      timeline: timeline([
        event("o1", "outcome", "o1", "o1-r1", "added", 50, 1),
        event("o1-v2", "outcome", "o1", "o1-r2", "updated", 70, 2),
        event("r1", "rationale", "r1", "r1-r1", "added", 10, 1),
      ]),
    }],
  });
  const edges = graph.slots["slot-a"].edges;

  assert.ok(edges.some((edge) =>
    edge.kind === "lineage" && edge.fromNodeId === "o1" && edge.toNodeId === "o1-v2"
  ));
  assert.ok(edges.some((edge) =>
    edge.kind === "causal" && edge.fromNodeId === "o1" && edge.toNodeId === "r1"
  ));
  assert.equal(edges.some((edge) =>
    edge.kind === "causal" && edge.fromNodeId === "o1-v2"
  ), false);
});

test("cross-slot dependencies become paired boundary portals instead of board-spanning edges", () => {
  const graph = compileStorylineHistoryGraph({
    revisions,
    relations: [relation("causal-1", "o1-r1", "r1-r1")],
    slots: [
      {
        id: "source",
        label: "Source review",
        timeline: timeline([event("o1", "outcome", "o1", "o1-r1", "added", 50, 1)]),
      },
      {
        id: "risk",
        label: "Risk review",
        timeline: timeline([event("r1", "rationale", "r1", "r1-r1", "added", 10, 1)]),
      },
    ],
  });

  assert.equal(graph.slots.source.edges.filter((edge) => edge.kind === "causal").length, 0);
  assert.deepEqual(
    graph.slots.source.portals
      .filter((portal) => portal.relationId === "causal-1")
      .map((portal) => [portal.direction, portal.targetSlotId, portal.targetRevisionId, portal.targetTitle]),
    [["downstream", "risk", "r1-r1", "Constraint"]],
  );
  assert.deepEqual(
    graph.slots.risk.portals
      .filter((portal) => portal.relationId === "causal-1")
      .map((portal) => [portal.direction, portal.targetSlotId, portal.targetRevisionId]),
    [["upstream", "source", "o1-r1"]],
  );
});

test("malformed causal cycles are omitted with a renderer diagnostic", () => {
  const reverse = {
    id: "causal-reverse",
    kind: "rationale_informs_rationale",
    from: { entityKind: "rationale", entityId: "r1", revisionId: "r1-r1" },
    to: { entityKind: "outcome", entityId: "o1", revisionId: "o1-r1" },
    role: "informs",
    summary: "Malformed replay relation.",
    discoveredAtCursor: 90,
    evidenceLinks: [],
  };
  const graph = compileStorylineHistoryGraph({
    revisions,
    relations: [relation("causal-1", "o1-r1", "r1-r1"), reverse],
    slots: [{
      id: "slot-a",
      label: "Analysis",
      timeline: timeline([
        event("o1", "outcome", "o1", "o1-r1", "added", 50, 1),
        event("r1", "rationale", "r1", "r1-r1", "added", 10, 1),
      ]),
    }],
  });

  assert.equal(graph.slots["slot-a"].edges.filter((edge) => edge.kind === "causal").length, 1);
  assert.match(graph.diagnostics.join("\n"), /creates a cycle/u);
});

test("connector projection preserves edge kind and curves between unequal rows", () => {
  const connectors = projectStorylineHistoryConnectors([
    { id: "lineage", kind: "lineage", fromNodeId: "a", toNodeId: "b" },
    { id: "causal", kind: "causal", fromNodeId: "a", toNodeId: "c", role: "informs", summary: "A informs C." },
  ], [
    { nodeId: "a", inX: 0, outX: 100, y: 40 },
    { nodeId: "b", inX: 400, outX: 500, y: 40 },
    { nodeId: "c", inX: 400, outX: 500, y: 140 },
  ]);

  assert.equal(connectors[0].path, "M 100 40 L 400 40");
  assert.match(connectors[1].path, /^M 100 40 C /u);
  assert.equal(connectors[1].kind, "causal");
  assert.equal(connectors[1].summary, "A informs C.");
});

test("cross-slot connectors fan between the card port and stacked chips in real pixels", () => {
  const geometry = { chipWidth: 150, chipHeight: 44, chipGap: 8, leadWidth: 40 };
  const downstream = projectStorylinePortalConnectors({
    ...geometry,
    direction: "downstream",
    count: 3,
  });
  const upstream = projectStorylinePortalConnectors({
    ...geometry,
    direction: "upstream",
    count: 2,
  });

  assert.equal(downstream.width, 190);
  assert.equal(downstream.height, 3 * 44 + 2 * 8);
  // Every downstream curve leaves the single shared card port at mid-height.
  assert.ok(downstream.paths.every((path) => path.startsWith("M 0 74 C ")));
  assert.equal(new Set(downstream.paths).size, 3);
  // Every upstream curve arrives at that same port from its own chip.
  assert.ok(upstream.paths.every((path) => path.endsWith(" 190 48")));
  assert.deepEqual(upstream.paths.map((path) => path.split(" ")[2]), ["22", "74"]);
});

test("an empty portal side projects no geometry at all", () => {
  const projection = projectStorylinePortalConnectors({
    direction: "upstream",
    count: 0,
    chipWidth: 150,
    chipHeight: 44,
    chipGap: 8,
    leadWidth: 40,
  });

  assert.equal(projection.height, 0);
  assert.deepEqual(projection.paths, []);
});
