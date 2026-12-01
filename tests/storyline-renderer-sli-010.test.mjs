import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const FIXTURE_URL = new URL(
  "../src/storyline-renderer/fixtures/collaboration-ready.json",
  import.meta.url,
);
const EXPERIENCE_URL = new URL("../src/storyline-renderer/StorylineExperience.tsx", import.meta.url);
const STYLES_URL = new URL("../src/storyline-renderer/storyline.module.css", import.meta.url);

let fixture;
let renderer;
let experience;
let vite;

before(async () => {
  fixture = JSON.parse(await readFile(FIXTURE_URL, "utf8"));
  vite = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    cacheDir: "node_modules/.vite-scripts",
    appType: "custom",
    logLevel: "silent",
    resolve: {
      alias: { "@": fileURLToPath(new URL("../", import.meta.url)) },
    },
    server: { middlewareMode: true, hmr: false },
  });
  renderer = await vite.ssrLoadModule("/src/storyline-renderer/index.ts");
  experience = await vite.ssrLoadModule(
    "/src/storyline-renderer/StorylineExperience.tsx",
  );
});

after(async () => vite?.close());

test("Rationales render one auditable statement without category or task-effect tags", () => {
  const scene = renderer.compileStorylineScene({ storyline: fixture });
  const rationales = scene.entries.filter((entry) => entry.entityKind === "rationale");

  assert.deepEqual(rationales.map((entry) => entry.code), ["R01", "R02"]);
  assert.equal(
    rationales[0].statement,
    "Commute peaks persist after coverage checks, so time-by-workday features should anchor the model.",
  );
  assert.equal("rationale" in rationales[0], false);
  assert.equal(rationales[0].primaryRepresentation, undefined);
});

test("selected cards receive a bounded one-hop provenance neighborhood", () => {
  const storyline = structuredClone(fixture);
  const relation = storyline.causalRelations[0];
  storyline.provenanceIndex = {
    [relation.from.revisionId]: {
      evidenceGroups: [{ kind: "workspace", count: 1, evidenceAtomIds: ["evidence-45"] }],
      upstream: [],
      downstream: [{
        relationId: relation.id,
        entityKind: relation.to.entityKind,
        entityId: relation.to.entityId,
        revisionId: relation.to.revisionId,
        title: "Driver analysis",
        relationKind: relation.kind,
        role: relation.role,
        summary: relation.summary,
      }],
    },
  };
  const scene = renderer.compileStorylineScene({ storyline });
  const card = scene.revisionCards[relation.from.revisionId];

  assert.equal(card.provenance.evidenceGroups[0].kind, "workspace");
  assert.equal(card.provenance.downstream[0].revisionId, relation.to.revisionId);
  assert.equal(card.provenance.upstream.length, 0);
});

test("collapsed entry unions per-version connections while revision cards stay per-version", () => {
  const storyline = structuredClone(fixture);
  // outcome-1 has two revisions; give each version a distinct upstream neighbor.
  const neighbor = (id, entityId, revisionId, title) => ({
    relationId: id,
    entityKind: "rationale",
    entityId,
    revisionId,
    title,
    relationKind: "rationale_shapes_outcome",
    role: "insight",
    summary: `${title} grounds this version.`,
  });
  storyline.provenanceIndex = {
    "outcome-1-revision-1": {
      evidenceGroups: [],
      sources: [],
      upstream: [neighbor("rel-a", "rationale-1", "rationale-1-revision-1", "Rationale A")],
      downstream: [],
    },
    "outcome-1-revision-2": {
      evidenceGroups: [],
      sources: [],
      upstream: [neighbor("rel-b", "rationale-2", "rationale-2-revision-1", "Rationale B")],
      downstream: [],
    },
  };
  const scene = renderer.compileStorylineScene({ storyline });

  // Collapsed/entity view = union across both versions.
  const entry = scene.entries.find((item) => item.entityId === "outcome-1");
  assert.equal(entry.provenance.upstream.length, 2);
  assert.deepEqual(
    entry.provenance.upstream.map((item) => item.entityId).sort(),
    ["rationale-1", "rationale-2"],
  );

  // Expanded history = strictly per-version, unchanged.
  assert.deepEqual(
    scene.revisionCards["outcome-1-revision-1"].provenance.upstream.map((item) => item.entityId),
    ["rationale-1"],
  );
  assert.deepEqual(
    scene.revisionCards["outcome-1-revision-2"].provenance.upstream.map((item) => item.entityId),
    ["rationale-2"],
  );
});

test("provenance is written out inside the card, one direction per row", async () => {
  const [source, styles] = await Promise.all([
    readFile(EXPERIENCE_URL, "utf8"),
    readFile(STYLES_URL, "utf8"),
  ]);

  // Counted on one folded line, then listed under the card's own statement:
  // one labelled row per direction, each neighbour a plain link.
  assert.match(source, /className=\{styles\.inlineProvenanceCounts\}/u);
  assert.match(source, /className=\{styles\.inlineProvenanceLink\}/u);
  assert.match(source, /label: "From"/u);
  assert.match(source, /label: "Leads to"/u);
  assert.match(styles, /\.inlineProvenance\s*\{[^}]*flex-direction:\s*column/u);
  assert.match(styles, /\.inlineProvenance p\s*\{[^}]*grid-template-columns/u);
  assert.doesNotMatch(source, /className=\{styles\.cardLinks\}/u);
  assert.doesNotMatch(source, /className=\{styles\.provenanceConnectors\}/u);
  assert.doesNotMatch(source, /provenanceInspector|provenanceCounts/u);
  // The side-wing treatment is retired with the board look that used it.
  assert.doesNotMatch(source, /ProvenanceWing|styles\.linkToggle|styles\.provenanceWing/u);
});

test("semantic provenance excludes raw evidence and cards expose one evidence focus control", async () => {
  const source = await readFile(EXPERIENCE_URL, "utf8");

  assert.doesNotMatch(source, /evidenceGroups=\{card\.provenance\.evidenceGroups\}/u);
  assert.doesNotMatch(source, /sources=\{card\.provenance\.sources/u);
  assert.doesNotMatch(source, /<summary>Evidence \{card\.evidence\.length\}/u);
  assert.match(source, /aria-label=\{`Show \$\{card\.evidence\.length\} supporting evidence/u);
});

test("baseline summaries render as ordered cited prose instead of bullet cards", async () => {
  const [source, styles] = await Promise.all([
    readFile(EXPERIENCE_URL, "utf8"),
    readFile(STYLES_URL, "utf8"),
  ]);

  assert.match(source, /Summary \{String\(card\.ordinal\)\.padStart\(2, "0"\)\}/u);
  assert.match(source, /className=\{styles\.baselineSummaryProse\}/u);
  assert.doesNotMatch(source, /<ul>\s*\{card\.items\.map/u);
  assert.match(styles, /\.baselineSummaryProse/u);
  assert.doesNotMatch(styles, /\.baselineSummaryList li::before/u);
});

test("clicking the selected revision again collapses local provenance", () => {
  assert.equal(typeof experience.toggleRevisionSelection, "function");
  assert.deepEqual(
    experience.toggleRevisionSelection("outcome-1", "outcome-1-r2", "outcome-1", "outcome-1-r2"),
    { entityId: undefined, revisionId: undefined },
  );
  assert.deepEqual(
    experience.toggleRevisionSelection(undefined, undefined, "outcome-1", "outcome-1-r2"),
    { entityId: "outcome-1", revisionId: "outcome-1-r2" },
  );
});

test("evidence focus toggles independently at exact revision granularity", () => {
  assert.equal(typeof experience.toggleEvidenceFocus, "function");
  assert.deepEqual(
    experience.toggleEvidenceFocus(undefined, "outcome-1", "outcome-1-r2"),
    { entityId: "outcome-1", revisionId: "outcome-1-r2" },
  );
  assert.equal(
    experience.toggleEvidenceFocus(
      { entityId: "outcome-1", revisionId: "outcome-1-r2" },
      "outcome-1",
      "outcome-1-r2",
    ),
    undefined,
  );
});

test("Outcome inspection selection keeps exact revision evidence and excludes upstream atoms", () => {
  const storyline = structuredClone(fixture);
  storyline.provenanceIndex = {
    ...(storyline.provenanceIndex ?? {}),
    "outcome-1-revision-1": {
      evidenceGroups: [],
      upstream: [],
      downstream: [],
      sources: [{
        evidenceAtomId: "evidence-upstream",
        kind: "workspace",
        label: "upstream.csv",
        direct: false,
        viaRevisionIds: ["rationale-1-revision-2"],
      }],
    },
  };
  const scene = renderer.compileStorylineScene({ storyline });
  const revision = experience.deriveInspectionSelection(
    scene,
    "outcome-1",
    "outcome-1-revision-1",
  );
  assert.deepEqual([...revision.direct], ["evidence-45"]);
  assert.equal(revision.direct.has("evidence-58"), false);
  assert.equal(revision.inherited.has("evidence-upstream"), false);
  assert.equal(experience.inspectionHighlight(["evidence-upstream"], revision), "none");
});

test("evidence focus reduces the trace pane to directly related evidence", () => {
  const selection = {
    direct: new Set(["evidence-direct"]),
    inherited: new Set(),
  };
  const entries = [
    { id: "unrelated", evidenceAtomIds: ["evidence-other"] },
    { id: "direct", evidenceAtomIds: ["evidence-direct"] },
    { id: "inherited", evidenceAtomIds: ["evidence-inherited"] },
  ];

  assert.deepEqual(
    experience.filterInspectionTraceEntries(entries, selection).map((entry) => entry.id),
    ["direct"],
  );
});

test("Outcome cards select only the latest presentation visible at the snapshot cursor", () => {
  const storyline = withPresentations(fixture);
  const scene = renderer.compileStorylineScene({ storyline });
  const outcome = scene.entries.find((entry) => entry.entityId === "outcome-1");

  assert.equal(
    outcome.primaryRepresentation.outcomePresentation.presentationId,
    "presentation-v2",
  );
  assert.equal(outcome.primaryRepresentation.label, "output/hourly-v2.png");
  assert.ok(outcome.resources.some((resource) => resource.outcomePresentation));
  assert.ok(outcome.resources.some((resource) => resource.representation));

  const prefix = structuredClone(storyline);
  prefix.run.throughCursor = 70;
  const prefixScene = renderer.compileStorylineScene({ storyline: prefix });
  assert.equal(
    prefixScene.entries.find((entry) => entry.entityId === "outcome-1")
      .primaryRepresentation.outcomePresentation.presentationId,
    "presentation-v1",
  );
});

test("Outcome presentations no longer compile an abstract staged composite", () => {
  // Physical-first: the abstract per-template "mental model" (Input/Process/…)
  // is removed. A template'd presentation now renders through its resource
  // representation / the card statement, never an abstract staged composite.
  const scene = renderer.compileStorylineScene({ storyline: withPresentations(fixture) });
  const entry = scene.entries.find((entry) => entry.entityId === "outcome-1");
  assert.equal(entry.outcomeComposite, undefined);
});

test("legacy Outcome representations remain the fallback when no presentation revision exists", () => {
  const scene = renderer.compileStorylineScene({ storyline: fixture });
  const outcome = scene.entries.find((entry) => entry.entityId === "outcome-1");

  assert.equal(outcome.primaryRepresentation.representation.id, "representation-plot-1");
  assert.equal(outcome.primaryRepresentation.outcomePresentation, undefined);
});

test("metadata-only presentation lineage does not hide a rich legacy preview", () => {
  const storyline = structuredClone(fixture);
  storyline.outcomePresentations = {
    "outcome-1": [{
      id: "presentation-metadata",
      outcomeId: "outcome-1",
      targetRevisionId: "outcome-1-revision-2",
      ordinal: 1,
      cursor: 70,
      template: "interactive_surface",
      title: "Website lineage",
      state: "available",
      evidenceIds: ["evidence-58"],
      resources: [{
        role: "primary",
        label: "site/index.html",
        logicalResourceId: "logical-site",
        resourceVersionId: "resource-version-site",
        resourceId: `resource-${"d".repeat(24)}`,
        path: "site/index.html",
        sha256: "d".repeat(64),
        mediaType: "text/html",
        availability: "available",
        previewMode: "metadata_only",
        contentHint: "web",
      }],
    }],
  };

  const outcome = renderer.compileStorylineScene({ storyline }).entries
    .find((entry) => entry.entityId === "outcome-1");
  assert.equal(outcome.primaryRepresentation.representation.id, "representation-plot-1");
  assert.ok(outcome.resources.some((resource) =>
    resource.outcomePresentation?.presentationId === "presentation-metadata"
  ));
});

test("a file named by several sources is offered once", () => {
  // One page reaches a card three ways — as its presentation, as a
  // representation of it, and again in the revision's own resource list, there
  // twice as both a diff and a file. Each carries a different synthetic id, so
  // the card was offering the reader four chips for one file.
  const storyline = structuredClone(fixture);
  storyline.representationIndex = {
    ...storyline.representationIndex,
    "representation-report": {
      id: "representation-report",
      outcomeId: "outcome-1",
      slotId: storyline.representationIndex["representation-plot-1"].slotId,
      kind: "web_preview",
      role: "primary",
      version: 2,
      discoveredAtCursor: 90,
      title: "out/report.html",
      entryPath: "out/report.html",
      previewId: "preview-report",
    },
  };
  storyline.resourceIndex = {
    ...storyline.resourceIndex,
    "resource-report-path": {
      kind: "file", label: "out/report.html", availability: "fetchable", mediaType: "text/html",
    },
    "resource-report-bare": {
      kind: "file", label: "report.html", availability: "fetchable", mediaType: "text/html",
    },
    "resource-report-diff": {
      kind: "diff", label: "out/report.html", availability: "fetchable", mediaType: "text/html",
    },
  };
  const outcome = storyline.outcomes.find((item) => item.id === "outcome-1");
  const revision = outcome.revisions.at(-1);
  revision.representationIds = [...(revision.representationIds ?? []), "representation-report"];
  revision.resourceIds = ["resource-report-path", "resource-report-bare", "resource-report-diff"];

  const entry = renderer.compileStorylineScene({ storyline }).entries
    .find((item) => item.entityId === "outcome-1");
  const report = entry.resources.filter((resource) => (resource.label ?? "").endsWith("report.html"));
  assert.equal(report.length, 1);
  // The record that survives has to be the one that can actually be shown.
  assert.equal(report[0].representation?.kind, "web_preview");
});

test("two files that only share a basename keep their own entries", () => {
  const storyline = structuredClone(fixture);
  storyline.resourceIndex = {
    ...storyline.resourceIndex,
    "resource-notes-alpha": { kind: "file", label: "alpha/notes.md", availability: "fetchable" },
    "resource-notes-beta": { kind: "file", label: "beta/notes.md", availability: "fetchable" },
  };
  const outcome = storyline.outcomes.find((item) => item.id === "outcome-1");
  outcome.revisions.at(-1).resourceIds = ["resource-notes-alpha", "resource-notes-beta"];

  const entry = renderer.compileStorylineScene({ storyline }).entries
    .find((item) => item.entityId === "outcome-1");
  assert.deepEqual(
    entry.resources
      .filter((resource) => (resource.label ?? "").endsWith("notes.md"))
      .map((resource) => resource.label)
      .sort(),
    ["alpha/notes.md", "beta/notes.md"],
  );
});

test("the live source validates schema-v6 presentation revisions and key ownership", () => {
  const storyline = withPresentations(fixture);
  storyline.outcomePresentations["outcome-1"] = storyline.outcomePresentations["outcome-1"]
    .filter((revision) => revision.cursor <= storyline.run.throughCursor);
  const event = snapshotEvent(storyline);
  assert.doesNotThrow(() => renderer.parseStorylineStreamEvent(event));

  const mismatched = structuredClone(event);
  mismatched.storyline.outcomePresentations["outcome-1"][0].outcomeId = "outcome-2";
  assert.throws(
    () => renderer.parseStorylineStreamEvent(mismatched),
    /must match its outcomePresentations key/,
  );

  const future = structuredClone(event);
  future.storyline.outcomePresentations["outcome-1"][1].cursor =
    future.storyline.run.throughCursor + 1;
  assert.throws(
    () => renderer.parseStorylineStreamEvent(future),
    /cannot exceed the snapshot cursor/,
  );

  const foreignRevision = structuredClone(event);
  foreignRevision.storyline.outcomePresentations["outcome-1"][1].targetRevisionId =
    "outcome-2-revision-1";
  assert.throws(
    () => renderer.parseStorylineStreamEvent(foreignRevision),
    /must belong to its owning Outcome/,
  );

  for (const [contentHint, mediaType] of [
    ["web", "text/html"],
    ["pdf", "application/pdf"],
  ]) {
    const unsupportedDirect = structuredClone(event);
    const resource = unsupportedDirect.storyline
      .outcomePresentations["outcome-1"][0].resources[0];
    resource.previewMode = "direct";
    resource.contentHint = contentHint;
    resource.mediaType = mediaType;
    assert.throws(
      () => renderer.parseStorylineStreamEvent(unsupportedDirect),
      /direct is supported only for loopback image resources/,
    );
  }
});

test("the live source accepts every schema-v6 Outcome kind used by dual workers", () => {
  for (const kind of [
    "dataset", "evaluation", "validation", "software", "deck",
    "research_synthesis", "media", "other",
  ]) {
    const storyline = structuredClone(fixture);
    storyline.outcomes[0].kind = kind;
    assert.doesNotThrow(
      () => renderer.parseStorylineStreamEvent(snapshotEvent(storyline)),
      `expected ${kind} to cross the live renderer boundary`,
    );
  }
});

test("direct web and PDF presentation resources produce embeddable loopback content", async () => {
  const content = new renderer.LoopbackOutcomeContentSource(
    "http://127.0.0.1:4318/events",
    async () => {
      throw new Error("direct embeds must not prefetch resource bodies");
    },
  );
  for (const mediaType of ["text/html", "application/pdf"]) {
    const result = await content.load({
      runId: fixture.run.id,
      resourceId: `resource-${(mediaType === "text/html" ? "a" : "b").repeat(24)}`,
      purpose: "preview",
      label: "Presentation preview",
      mediaType,
    }, new AbortController().signal);
    assert.equal(result.status, "ready");
    assert.equal(result.content.kind, "embed");
    assert.equal(result.content.mediaType, mediaType);
  }
});

function withPresentations(source) {
  const storyline = structuredClone(source);
  const first = presentation(
    "presentation-v1",
    1,
    60,
    "resource-version-v1",
    "output/hourly-v1.png",
  );
  const latest = presentation(
    "presentation-v2",
    2,
    80,
    "resource-version-v2-input",
    "input/hourly-v2.csv",
  );
  latest.template = "data_flow";
  latest.resources[0].role = "primary";
  latest.resources[0].mediaType = "text/csv";
  latest.resources[0].previewMode = "metadata_only";
  latest.resources[0].contentHint = "table";
  latest.resources[0].logicalResourceId = "logical-hourly-input";
  latest.supersedesId = first.id;
  latest.resources.push({
    ...latest.resources[0],
    role: "supporting",
    label: "Hourly demand plot",
    logicalResourceId: "logical-hourly-output",
    resourceVersionId: "resource-version-v2-output",
    resourceId: `resource-${"c".repeat(24)}`,
    path: "output/hourly-v2.png",
    sha256: "c".repeat(64),
    mediaType: "image/png",
    previewMode: "direct",
    contentHint: "image",
  });
  latest.bindings = [
    {
      role: "primary",
      logicalResourceId: "logical-hourly-input",
      label: "Hourly demand data",
    },
    {
      role: "supporting",
      evidenceId: "evidence-transform",
      label: "Validated transformation",
    },
    {
      role: "supporting",
      logicalResourceId: "logical-hourly-output",
      label: "Hourly demand plot",
    },
  ];
  const future = presentation(
    "presentation-future",
    3,
    100,
    "resource-version-v3",
    "output/hourly-future.png",
  );
  future.supersedesId = latest.id;
  storyline.outcomePresentations = { "outcome-1": [first, latest, future] };
  return storyline;
}

function presentation(id, ordinal, cursor, resourceVersionId, path) {
  return {
    id,
    outcomeId: "outcome-1",
    targetRevisionId: "outcome-1-revision-2",
    ordinal,
    cursor,
    template: "direct_media",
    title: "Current hourly demand plot",
    state: "available",
    evidenceIds: ["evidence-58"],
    resources: [{
      role: "primary",
      label: "Hourly demand plot",
      logicalResourceId: "logical-hourly-plot",
      resourceVersionId,
      resourceId: `resource-${String(ordinal).repeat(24)}`,
      path,
      sha256: String(ordinal).repeat(64),
      mediaType: "image/png",
      availability: "available",
      previewMode: "direct",
      contentHint: "image",
    }],
  };
}

function snapshotEvent(storyline) {
  return {
    schemaVersion: 1,
    type: "snapshot",
    runId: storyline.run.id,
    deliveryRevision: storyline.run.deliveryRevision,
    deliveredAt: storyline.run.updatedAt,
    cause: "renderer-test",
    storyline,
  };
}
