import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let projectRendererStorylineInput;
let buildOutcomeRepresentations;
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
  ({ projectRendererStorylineInput } =
    await vite.ssrLoadModule("/src/storyline-curator/renderer-input.ts"));
  ({ buildOutcomeRepresentations } =
    await vite.ssrLoadModule("/src/storyline-curator/outcome-representation.ts"));
});

after(async () => vite?.close());

function snapshot() {
  return {
    schemaVersion: 6,
    runId: "run-render",
    userPrompt: "secretly large prompt",
    status: "completed",
    version: 9,
    throughCursor: 9,
    startedAt: "2026-07-20T00:00:00.000Z",
    updatedAt: "2026-07-20T00:01:00.000Z",
    finishedAt: "2026-07-20T00:01:00.000Z",
    intents: [{
      id: "intent-001",
      createdAtCursor: 0,
      revisions: [{ id: "intent-revision-001", ordinal: 1, kind: "established", summary: "Explore public data.", discoveredAtCursor: 0, sourceObservationIds: [] }],
    }],
    rationales: [{
      id: "analysis-001",
      initialName: "Comparable record coverage",
      name: "Comparable record coverage",
      definition: "Do the selected public records support a stable comparison?",
      purpose: "Decide whether the evidence is comparable before drawing conclusions.",
      discoveredAtCursor: 4,
      aliases: [],
      supersededBy: [],
      revisions: [{
        id: "revision-001",
        rationaleId: "analysis-001",
        ordinal: 1,
        discoveredAtCursor: 4,
        contribution: "Comparable fields are complete, so shared-field comparisons can proceed.",
        formation: "materialized",
        condition: "healthy",
        assurance: "observed",
        changeReason: "Initial comparison fields became reviewable.",
        evidenceLinks: [{ atomId: "atom-001", relation: "supports", reason: "Observed bounded diff." }],
        intentLinks: [{ intentId: "intent-001", discoveredAtCursor: 4, reason: "Advances exploration." }],
        focusIds: ["focus-001"],
      }],
      evidenceAttachments: [],
      intentLinks: [{ intentId: "intent-001", discoveredAtCursor: 4, reason: "Advances exploration." }],
    }],
    outcomes: [{
      id: "outcome-001",
      initialName: "Public-data explorer",
      name: "Public-data explorer",
      purpose: "Provide a durable interface for inspecting the comparison.",
      kind: "code",
      discoveredAtCursor: 4,
      revisions: [{
        id: "outcome-revision-001",
        outcomeId: "outcome-001",
        ordinal: 1,
        discoveredAtCursor: 4,
        result: "A usable explorer now supports inspection of the comparison.",
        formation: "materialized",
        condition: "healthy",
        assurance: "observed",
        changeReason: "Initial explorer result became inspectable.",
        evidenceLinks: [{ atomId: "atom-001", relation: "supports", reason: "Observed bounded diff." }],
        intentLinks: [{ intentId: "intent-001", discoveredAtCursor: 4, reason: "Fulfills exploration." }],
        focusIds: ["focus-001"],
        representationIds: [],
      }],
      representations: [],
      intentLinks: [{ intentId: "intent-001", discoveredAtCursor: 4, reason: "Fulfills exploration." }],
      rationaleLinks: [{
        rationaleId: "analysis-001",
        role: "insight",
        discoveredAtCursor: 4,
        reason: "The comparison judgment shaped the explorer.",
        evidenceLinks: [{ atomId: "atom-001", relation: "supports", reason: "Same bounded implementation." }],
      }],
      aliases: [],
      supersededBy: [],
    }],
    causalRelations: [{
      id: "causal-001",
      kind: "rationale_shapes_outcome",
      from: {
        entityKind: "rationale",
        entityId: "analysis-001",
        revisionId: "revision-001",
      },
      to: {
        entityKind: "outcome",
        entityId: "outcome-001",
        revisionId: "outcome-revision-001",
      },
      role: "insight",
      summary: "Comparable coverage made a single explorer view appropriate.",
      discoveredAtCursor: 4,
      evidenceLinks: [{ atomId: "atom-001", relation: "supports", reason: "The same bounded change records the link." }],
    }],
    rationaleRelations: [],
    identityCorrections: [],
    supportingWork: [],
    unresolvedEvidence: [],
    evidenceAtoms: [{
      id: "atom-001",
      observationId: "obs-001",
      cursor: 4,
      kind: "file_diff",
      summary: "Explorer source changed.",
      content: "private bounded source body",
      locator: { path: "src/app.ts" },
    }],
    focuses: [{ id: "focus-001", agentId: "agent", summary: "Build explorer", openedAtCursor: 2, closedAtCursor: 5, state: "completed" }],
    activeFocuses: [],
    now: { observationId: "obs-009", cursor: 9, observedAt: "2026-07-20T00:01:00.000Z", summary: "Done", kind: "run_state" },
    pendingObservationCount: 0,
    diagnostics: [],
    judgeCalls: [{ request: { very: "large and private" } }],
  };
}

function attachRepresentations(source, representations) {
  source.outcomes[0].representations = representations;
  source.outcomes[0].revisions[0].representationIds =
    representations.map((representation) => representation.id);
}

test("renderer projection is compact, evidence-indexed, and contains drawable semantic moments", () => {
  const input = projectRendererStorylineInput(snapshot(), {
    curationMode: "full",
    curationState: "ready",
    acceptance: "passed",
    deliveryRevision: 12,
  });
  assert.equal(input.run.deliveryRevision, 12);
  assert.match(input.run.snapshotHash, /^sha256:[a-f0-9]{64}$/);
  assert.equal(input.schemaVersion, 6);
  assert.equal(input.intents[0].summary, "Explore public data.");
  assert.equal(input.rationales[0].id, "analysis-001");
  assert.equal(
    input.rationales[0].question,
    "Do the selected public records support a stable comparison?",
  );
  assert.equal(input.rationales[0].currentRevisionId, "revision-001");
  assert.equal(input.rationales[0].revisions[0].changeReason, "Initial comparison fields became reviewable.");
  assert.equal(input.outcomes[0].revisions[0].changeReason, "Initial explorer result became inspectable.");
  const rationaleMoment = input.moments.find((moment) => moment.kind === "rationale_revision");
  assert.ok(rationaleMoment);
  assert.deepEqual(rationaleMoment.intentIds, ["intent-001"]);
  assert.equal(input.evidenceIndex["atom-001"].summary, "Explorer source changed.");
  assert.equal("content" in input.evidenceIndex["atom-001"], false);
  assert.equal("judgeCalls" in input, false);
  assert.equal("userPrompt" in input, false);
  assert.deepEqual(
    input.provenanceIndex["revision-001"].downstream.map((item) => item.revisionId),
    ["outcome-revision-001"],
  );
  assert.deepEqual(
    input.provenanceIndex["outcome-revision-001"].upstream.map((item) => item.title),
    ["Comparable record coverage"],
  );
  assert.equal(input.provenanceIndex["revision-001"].evidenceGroups[0].kind, "workspace");
});

test("renderer provenance does not inherit an upstream delivery entity's evidence sources", () => {
  const source = snapshot();
  source.evidenceAtoms.push({
    id: "atom-002",
    observationId: "obs-002",
    cursor: 5,
    kind: "file_diff",
    summary: "Outcome source changed.",
    content: "private bounded outcome body",
    locator: { path: "src/outcome.ts" },
  });
  source.outcomes[0].revisions[0].evidenceLinks = [{
    atomId: "atom-002",
    relation: "supports",
    reason: "Observed outcome diff.",
  }];

  const input = projectRendererStorylineInput(source, {
    curationMode: "full",
    curationState: "ready",
    acceptance: "passed",
    deliveryRevision: 12,
  });

  assert.deepEqual(
    input.provenanceIndex["outcome-revision-001"].sources.map((item) => item.evidenceAtomId),
    ["atom-002"],
  );
});

test("renderer hash is stable and explicit outcome revision can advance at one cursor", () => {
  const first = projectRendererStorylineInput(snapshot(), {
    curationMode: "full",
    curationState: "ready",
    deliveryRevision: 1,
  });
  const repeated = projectRendererStorylineInput(snapshot(), {
    curationMode: "full",
    curationState: "ready",
    deliveryRevision: 1,
  });
  const nextDelivery = projectRendererStorylineInput(snapshot(), {
    curationMode: "full",
    curationState: "ready",
    deliveryRevision: 2,
  });
  assert.equal(first.run.snapshotHash, repeated.run.snapshotHash);
  assert.notEqual(first.run.snapshotHash, nextDelivery.run.snapshotHash);
  assert.throws(
    () => projectRendererStorylineInput(snapshot(), {
      curationMode: "full",
      curationState: "ready",
      deliveryRevision: 0,
    }),
    /positive integer/,
  );
});

test("renderer projection keeps a refresh-safe observed overlay ahead of semantics", () => {
  const input = projectRendererStorylineInput(snapshot(), {
    curationMode: "full",
    curationState: "pending",
    deliveryRevision: 13,
    now: {
      observationId: "obs-012",
      cursor: 12,
      observedAt: "2026-07-20T00:01:03.000Z",
      summary: "Running tests",
      kind: "test_result",
      focusId: "focus-live",
    },
    operational: {
      observedThroughCursor: 12,
      queuedObservationCount: 3,
      activityCount: 2,
      phase: "processing",
      phaseStartedAt: "2026-07-20T00:01:02.000Z",
      sourceState: "open",
      activeFocusIds: ["focus-live"],
      activeFocuses: [{
        id: "focus-live",
        agentId: "main",
        summary: "Compare prediction models",
        openedAtCursor: 10,
        openedAt: "2026-07-20T00:01:01.000Z",
      }],
      recentActivity: [{
        id: "activity-tests",
        cursor: 12,
        observedAt: "2026-07-20T00:01:03.000Z",
        kind: "test_result",
        status: "started",
        summary: "Running tests",
        focusId: "focus-live",
      }],
    },
  });

  assert.equal(input.run.throughCursor, 9, "semantic cursor remains canonical");
  assert.equal(input.now.cursor, 12, "NOW reflects the latest observed activity");
  assert.equal(input.operational.observedThroughCursor, 12);
  assert.equal(input.operational.activeFocuses[0].summary, "Compare prediction models");
  assert.equal(input.operational.recentActivity[0].summary, "Running tests");
  assert.equal(JSON.stringify(input).includes("private bounded source body"), false);
});

test("renderer projection exposes only opaque resources linked by evidence", () => {
  const source = snapshot();
  source.evidenceAtoms[0].locator.mediaType = "text/typescript";
  source.evidenceAtoms[0].metadata = {
    rendererResourceId: "resource-1234567890abcdef1234567890abcdef",
    rendererResourceSha256: "a".repeat(64),
    rendererResourceStored: true,
  };
  const input = projectRendererStorylineInput(source, {
    curationMode: "full",
    curationState: "ready",
    deliveryRevision: 14,
  });

  assert.deepEqual(input.moments[0].resourceIds, [
    "resource-1234567890abcdef1234567890abcdef",
  ]);
  assert.equal(
    input.resourceIndex["resource-1234567890abcdef1234567890abcdef"].kind,
    "diff",
  );
  assert.equal(
    input.resourceIndex["resource-1234567890abcdef1234567890abcdef"].availability,
    "fetchable",
  );
  assert.equal(JSON.stringify(input.resourceIndex).includes("private bounded source body"), false);
});

test("renderer projection carries a Curator-owned compact CSV table separately from resources", () => {
  const source = snapshot();
  source.evidenceAtoms[0] = {
    ...source.evidenceAtoms[0],
    summary: "add outputs/model_metrics.csv",
    content: [
      "@@ -1,0 +1,3 @@",
      "+model,mae,rmse,r2",
      "+Linear baseline,811.0,1118.1,0.644",
      "+Tuned gradient boosting,755.1,1034.7,0.695",
    ].join("\n"),
    locator: { path: "outputs/model_metrics.csv", mediaType: "text/csv" },
    metadata: {
      changeKind: "add",
      contentDisposition: "complete_diff",
      rendererResourceId: "resource-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      rendererResourceSha256: "a".repeat(64),
      rendererResourceStored: true,
    },
  };
  const tableRepresentations = buildOutcomeRepresentations({
    outcomeId: "outcome-001",
    targetRevisionId: "outcome-revision-001",
    discoveredAtCursor: 4,
    evidenceLinks: source.outcomes[0].revisions[0].evidenceLinks,
    evidenceAtoms: source.evidenceAtoms,
  }).representations;
  attachRepresentations(source, tableRepresentations);
  source.outcomes[0].kind = "table";

  const input = projectRendererStorylineInput(source, {
    curationMode: "full",
    curationState: "ready",
    deliveryRevision: 15,
  });
  const representation = Object.values(input.representationIndex).find((item) => item.kind === "table");
  assert.equal("representation" in input.resourceIndex["resource-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], false);
  assert.equal(representation.outcomeId, "outcome-001");
  assert.equal(representation.targetRevisionId, "outcome-revision-001");
  assert.equal(representation.kind, "table");
  assert.equal(representation.role, "primary");
  assert.equal(representation.title, "model_metrics.csv");
  assert.deepEqual(representation.evidenceAtomIds, ["atom-001"]);
  assert.deepEqual(representation.columns, ["model", "mae", "rmse", "r2"]);
  assert.deepEqual(representation.rows, [
    ["Linear baseline", "811.0", "1118.1", "0.644"],
    ["Tuned gradient boosting", "755.1", "1034.7", "0.695"],
  ]);
  assert.equal(input.outcomes[0].kind, "table");
  assert.ok(input.causalRelations.some((relation) =>
    relation.kind === "rationale_shapes_outcome"
      && relation.to.entityId === representation.outcomeId
      && relation.from.entityId === "analysis-001"
  ));
});

test("changed code files remain representations of an existing Outcome", () => {
  const source = snapshot();
  source.evidenceAtoms[0] = {
    ...source.evidenceAtoms[0],
    content: "@@ -1 +1 @@\n-old\n+new",
    locator: { path: "src/app.ts", mediaType: "text/typescript" },
    metadata: {
      changeKind: "update",
      contentDisposition: "complete_diff",
      rendererResourceId: "resource-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      rendererResourceSha256: "b".repeat(64),
      rendererResourceStored: true,
    },
  };
  const fileRepresentations = buildOutcomeRepresentations({
    outcomeId: "outcome-001",
    targetRevisionId: "outcome-revision-001",
    discoveredAtCursor: 4,
    evidenceLinks: source.outcomes[0].revisions[0].evidenceLinks,
    evidenceAtoms: source.evidenceAtoms,
  }).representations;
  attachRepresentations(source, fileRepresentations);

  const input = projectRendererStorylineInput(source, {
    curationMode: "full",
    curationState: "ready",
    deliveryRevision: 16,
  });

  const representation = Object.values(input.representationIndex).find((item) => item.kind === "file_set");
  assert.equal(representation.kind, "file_set");
  assert.deepEqual(representation.files, [{
    path: "src/app.ts",
    changeWeight: 3,
    resourceId: "resource-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  }]);
  const outcome = input.outcomes.find((item) => item.id === representation.outcomeId);
  assert.equal(outcome.kind, "code");
  assert.equal(outcome.title, "Public-data explorer");
  assert.ok(outcome.representationIds.includes(representation.id));
});

test("image representations use the exact safe snapshot instead of a bounded diff resource", () => {
  const source = snapshot();
  const diffResourceId = "resource-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const imageResourceId = "resource-cccccccccccccccccccccccccccccccc";
  source.evidenceAtoms[0] = {
    ...source.evidenceAtoms[0],
    kind: "file_diff",
    content: "@@ -0,0 +1 @@\n+<svg>...</svg>",
    locator: {
      path: "rationales/charts/hourly.svg",
      mediaType: "image/svg+xml",
      sha256: "c".repeat(64),
    },
    metadata: {
      changeKind: "add",
      rendererResourceId: diffResourceId,
      rendererResourceSha256: "b".repeat(64),
      rendererResourceStored: true,
      rendererResourceContentKind: "diff",
      rendererSnapshotFidelity: "exact",
      rendererSnapshotResourceId: imageResourceId,
      rendererSnapshotResourceSha256: "c".repeat(64),
      rendererSnapshotResourceStored: true,
      rendererSnapshotResourceSizeBytes: 128,
    },
  };
  const imageRepresentations = buildOutcomeRepresentations({
    outcomeId: "outcome-001",
    targetRevisionId: "outcome-revision-001",
    discoveredAtCursor: 4,
    evidenceLinks: source.outcomes[0].revisions[0].evidenceLinks,
    evidenceAtoms: source.evidenceAtoms,
  }).representations;
  attachRepresentations(source, imageRepresentations);

  const image = source.outcomes[0].representations.find((item) => item.kind === "image");
  assert.equal(image.resourceId, imageResourceId);
  const input = projectRendererStorylineInput(source, {
    curationMode: "full",
    curationState: "ready",
    deliveryRevision: 17,
  });
  assert.equal(input.resourceIndex[diffResourceId].kind, "diff");
  assert.equal(input.resourceIndex[imageResourceId].kind, "image");
});

test("Curator derives an opaque static web preview from linked immutable HTML evidence", () => {
  const source = snapshot();
  const resourceId = "resource-cccccccccccccccccccccccccccccccc";
  source.evidenceAtoms[0] = {
    ...source.evidenceAtoms[0],
    kind: "file_diff",
    truncated: true,
    summary: "add site/index.html",
    content: "@@ -0,0 +1 @@\n+<!doctype html><title>Bike report</title>",
    locator: { path: "site/index.html", mediaType: "text/html", sha256: "c".repeat(64) },
    metadata: {
      changeKind: "add",
      contentDisposition: "complete_diff",
      rendererDiffCompleteness: "truncated",
      rendererSnapshotFidelity: "exact",
      rendererResourceId: "resource-dddddddddddddddddddddddddddddddd",
      rendererResourceSha256: "d".repeat(64),
      rendererResourceStored: true,
      rendererSnapshotResourceId: resourceId,
      rendererSnapshotResourceSha256: "c".repeat(64),
      rendererSnapshotResourceStored: true,
      rendererSnapshotResourceSizeBytes: 48,
    },
  };
  const webRepresentations = buildOutcomeRepresentations({
    outcomeId: "outcome-001",
    targetRevisionId: "outcome-revision-001",
    discoveredAtCursor: 4,
    evidenceLinks: source.outcomes[0].revisions[0].evidenceLinks,
    evidenceAtoms: source.evidenceAtoms,
  }).representations;
  attachRepresentations(source, webRepresentations);
  source.outcomes[0].kind = "webpage";

  const input = projectRendererStorylineInput(source, {
    curationMode: "full",
    curationState: "ready",
    deliveryRevision: 17,
  });
  const preview = Object.values(input.representationIndex).find((item) => item.kind === "web_preview");

  assert.match(preview.previewId, /^preview-[a-f0-9]{32}$/);
  assert.equal(preview.entryResourceId, resourceId);
  assert.deepEqual(preview.assets, [{
    path: "site/index.html",
    resourceId,
    mediaType: "text/html",
    sha256: "c".repeat(64),
    sizeBytes: 48,
  }]);
  assert.equal(input.resourceIndex[resourceId].kind, "file");
  const outcome = input.outcomes.find((item) => item.id === preview.outcomeId);
  assert.equal(outcome.kind, "webpage");
  assert.ok(input.relations.some((relation) =>
    relation.kind === "fulfills" && relation.outcomeId === outcome.id
  ));
});

test("web previews rebuild from cumulative resource evidence across asset-only revisions", () => {
  const captured = (id, cursor, path, mediaType, digit, sizeBytes) => ({
    id,
    observationId: `obs-${id}`,
    cursor,
    kind: "file_snapshot",
    channel: "trace",
    authority: "workspace_observation",
    summary: `Captured ${path}.`,
    locator: { path, mediaType, sha256: digit.repeat(64) },
    metadata: {
      rendererSnapshotFidelity: "exact",
      rendererSnapshotResourceId: `resource-${digit.repeat(32)}`,
      rendererSnapshotResourceSha256: digit.repeat(64),
      rendererSnapshotResourceStored: true,
      rendererSnapshotResourceSizeBytes: sizeBytes,
    },
  });
  const html = captured("atom-html", 4, "site/index.html", "text/html", "a", 80);
  const cssV1 = captured("atom-css-v1", 4, "site/styles.css", "text/css", "b", 40);
  const first = buildOutcomeRepresentations({
    outcomeId: "outcome-web",
    targetRevisionId: "outcome-web-revision-1",
    discoveredAtCursor: 4,
    evidenceLinks: [{ atomId: html.id, relation: "supports", reason: "The page exists." }],
    evidenceAtoms: [html, cssV1],
  }).representations;
  const firstPreview = first.find((item) => item.kind === "web_preview");
  assert.deepEqual(firstPreview.assets.map((asset) => asset.path), [
    "site/index.html",
    "site/styles.css",
  ]);

  const cssV2 = captured("atom-css-v2", 8, "site/styles.css", "text/css", "c", 48);
  const second = buildOutcomeRepresentations({
    outcomeId: "outcome-web",
    targetRevisionId: "outcome-web-revision-2",
    discoveredAtCursor: 8,
    evidenceLinks: [{ atomId: cssV2.id, relation: "supports", reason: "The page styling changed." }],
    evidenceAtoms: [html, cssV1, cssV2],
    existingRepresentations: first,
  }).representations;
  const secondPreview = second.find((item) => item.kind === "web_preview");
  assert.equal(secondPreview.version, 2);
  assert.equal(secondPreview.supersedesId, firstPreview.id);
  assert.equal(
    secondPreview.assets.find((asset) => asset.path === "site/styles.css").resourceId,
    `resource-${"c".repeat(32)}`,
  );
  assert.equal(secondPreview.entryResourceId, firstPreview.entryResourceId);
});

test("Curator carries a normalized structured plot and stable representation lineage", () => {
  const source = snapshot();
  source.evidenceAtoms[0] = {
    ...source.evidenceAtoms[0],
    kind: "file_diff",
    summary: "add analysis.json",
    locator: { path: "analysis.json", mediaType: "application/json" },
    metadata: {
      changeKind: "add",
      rendererSnapshotFidelity: "exact",
      rendererRepresentationCandidates: [{
        kind: "plot",
        sourcePath: "analysis.json",
        sourceChartId: "demand-by-weather",
        title: "Demand by weather",
        chartType: "bar",
        rows: [
          { weather: "clear", demand: 120 },
          { weather: "rain", demand: 64 },
        ],
        x: { field: "weather", type: "nominal", label: "Weather" },
        y: { field: "demand", type: "quantitative", label: "Demand" },
        totalRows: 2,
        truncated: false,
      }],
    },
  };
  const first = buildOutcomeRepresentations({
    outcomeId: "outcome-001",
    targetRevisionId: "outcome-revision-001",
    discoveredAtCursor: 4,
    evidenceLinks: source.outcomes[0].revisions[0].evidenceLinks,
    evidenceAtoms: source.evidenceAtoms,
  }).representations;
  const firstPlot = first.find((item) => item.kind === "plot");
  source.evidenceAtoms.push({
    ...source.evidenceAtoms[0],
    id: "atom-002",
    observationId: "obs-002",
    cursor: 5,
  });
  source.outcomes[0].revisions[0].evidenceLinks.push({
    atomId: "atom-002",
    relation: "supports",
    reason: "Updated chart snapshot.",
  });
  const second = buildOutcomeRepresentations({
    outcomeId: "outcome-001",
    targetRevisionId: "outcome-revision-002",
    discoveredAtCursor: 5,
    evidenceLinks: source.outcomes[0].revisions[0].evidenceLinks,
    evidenceAtoms: source.evidenceAtoms,
    existingRepresentations: first,
  }).representations;
  const secondPlot = second.find((item) => item.kind === "plot");
  source.outcomes[0].representations = [...first, ...second];
  source.outcomes[0].revisions[0].representationIds =
    first.map((representation) => representation.id);
  source.outcomes[0].revisions.push({
    ...structuredClone(source.outcomes[0].revisions[0]),
    id: "outcome-revision-002",
    ordinal: 2,
    discoveredAtCursor: 5,
    result: "The revised Outcome now carries an updated structured chart.",
    evidenceLinks: [{
      atomId: "atom-002",
      relation: "supports",
      reason: "Updated chart snapshot.",
    }],
    representationIds: second.map((representation) => representation.id),
  });
  source.outcomes[0].kind = "plot";

  assert.equal(firstPlot.version, 1);
  assert.equal(secondPlot.version, 2);
  assert.equal(secondPlot.slotId, firstPlot.slotId);
  assert.equal(secondPlot.supersedesId, firstPlot.id);

  const input = projectRendererStorylineInput(source, {
    curationMode: "full",
    curationState: "ready",
    deliveryRevision: 18,
  });
  const plots = Object.values(input.representationIndex).filter((item) => item.kind === "plot");
  assert.equal(plots.length, 2);
  assert.equal(Math.max(...plots.map((plot) => plot.version)), 2);
  const plotOutcome = input.outcomes.find((outcome) => outcome.kind === "plot");
  assert.ok(plotOutcome);
  assert.equal(plotOutcome.revisions.length, 2);
  assert.ok(input.rationales[0].outcomeIds.includes(plotOutcome.id));
});
