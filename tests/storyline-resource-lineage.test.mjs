import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let WorkspaceResourceCatalog;
let compileOutcomePresentation;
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
  ({ WorkspaceResourceCatalog } = await vite.ssrLoadModule(
    "/src/storyline-curator/resource-lineage.ts",
  ));
  ({ compileOutcomePresentation } = await vite.ssrLoadModule(
    "/src/storyline-curator/outcome-presentation.ts",
  ));
});

after(async () => vite?.close());

const sha = (digit) => digit.repeat(64);

function upsert(cursor, path, digit, mediaType = "application/json") {
  return {
    kind: "upsert",
    cursor,
    path,
    sha256: sha(digit),
    resourceId: `resource-${digit.repeat(24)}`,
    mediaType,
    sizeBytes: cursor * 10,
  };
}

test("resource lineage is prefix-safe and same-path hashes revise one thread", () => {
  const catalog = new WorkspaceResourceCatalog();
  const first = catalog.ingest(upsert(10, "output/results.json", "a"))[0].version;
  const second = catalog.ingest(upsert(20, "./output/results.json", "b"))[0].version;

  assert.equal(first.logicalResourceId, second.logicalResourceId);
  assert.equal(catalog.resolve(first.logicalResourceId, 9), undefined);
  assert.equal(catalog.resolve(first.logicalResourceId, 10).sha256, sha("a"));
  assert.equal(catalog.resolve(first.logicalResourceId, 19).sha256, sha("a"));
  assert.equal(catalog.resolve(first.logicalResourceId, 20).sha256, sha("b"));
  assert.equal(catalog.resolvePath("output/results.json", 12).id, first.id);
  assert.equal(catalog.resolvePath("output/results.json", 30).id, second.id);

  const unchanged = catalog.ingest(upsert(21, "output/results.json", "b"))[0];
  assert.equal(unchanged.kind, "unchanged");
  assert.equal(catalog.thread(first.logicalResourceId).versions.length, 2);
});

test("a path outside the workspace is not a resource and does not stop the lookup", () => {
  const catalog = new WorkspaceResourceCatalog();
  catalog.ingest(upsert(1, "report.md", "a"));
  // An agent can write a file outside its run directory by mistake.
  assert.equal(catalog.resolvePath("/tmp/elsewhere/notes.md", 2), undefined);
  assert.equal(catalog.resolvePath("../notes.md", 2), undefined);
  assert.equal(catalog.resolvePath("report.md", 2)?.sha256, sha("a"));
});

test("delete, path reuse, and snapshot restore preserve separate epochs", () => {
  const catalog = new WorkspaceResourceCatalog();
  const first = catalog.ingest(upsert(5, "data/cohort.csv", "1", "text/csv"))[0].version;
  const deleted = catalog.ingest({ kind: "delete", cursor: 8, path: "data/cohort.csv" })[0].version;
  const second = catalog.ingest(upsert(12, "data/cohort.csv", "2", "text/csv"))[0].version;

  assert.equal(deleted.logicalResourceId, first.logicalResourceId);
  assert.equal(deleted.availability, "unavailable");
  assert.notEqual(second.logicalResourceId, first.logicalResourceId);
  assert.equal(catalog.resolve(first.logicalResourceId, 20).availability, "unavailable");
  assert.equal(catalog.resolvePath("data/cohort.csv", 7).logicalResourceId, first.logicalResourceId);
  assert.equal(catalog.resolvePath("data/cohort.csv", 9).availability, "unavailable");
  assert.equal(catalog.resolvePath("data/cohort.csv", 20).logicalResourceId, second.logicalResourceId);

  const restored = new WorkspaceResourceCatalog(catalog.snapshot());
  assert.equal(restored.resolvePath("data/cohort.csv", 7).sha256, sha("1"));
  assert.equal(restored.resolvePath("data/cohort.csv", 9).availability, "unavailable");
  assert.equal(restored.resolvePath("data/cohort.csv", 20).sha256, sha("2"));
});

test("only an exact-hash rename migrates logical identity", () => {
  const catalog = new WorkspaceResourceCatalog();
  const first = catalog.ingest(upsert(2, "draft/report.html", "c", "text/html"))[0].version;
  const renamed = catalog.ingest({
    kind: "rename",
    cursor: 4,
    fromPath: "draft/report.html",
    path: "site/index.html",
    sha256: sha("c"),
    resourceId: `resource-${"c".repeat(24)}`,
    mediaType: "text/html",
    sizeBytes: 40,
  })[0];

  assert.equal(renamed.kind, "version_added");
  assert.equal(renamed.version.logicalResourceId, first.logicalResourceId);
  assert.equal(catalog.resolvePath("draft/report.html", 3).availability, "available");
  assert.equal(catalog.resolvePath("draft/report.html", 5).availability, "unavailable");
  assert.equal(catalog.resolvePath("site/index.html", 5).logicalResourceId, first.logicalResourceId);

  const mismatch = catalog.ingest({
    kind: "rename",
    cursor: 6,
    fromPath: "site/index.html",
    path: "site/final.html",
    sha256: sha("d"),
    resourceId: `resource-${"d".repeat(24)}`,
    mediaType: "text/html",
  })[0];
  assert.equal(mismatch.kind, "ignored");
  assert.equal(catalog.resolvePath("site/final.html", 10), undefined);
});

test("same-path new hashes create presentation-only revisions for one semantic Outcome", () => {
  const catalog = new WorkspaceResourceCatalog();
  const first = catalog.ingest(upsert(10, "charts/risk.svg", "a", "image/svg+xml"))[0].version;
  const plan = {
    title: "Risk chart",
    bindings: [{ role: "primary", logicalResourceId: first.logicalResourceId }],
  };
  const revision1 = compileOutcomePresentation({
    outcomeId: "outcome-1",
    targetRevisionId: "outcome-1-revision-1",
    cursor: 10,
    plan,
    catalog,
  });
  catalog.ingest(upsert(20, "charts/risk.svg", "b", "image/svg+xml"));
  const revision2 = compileOutcomePresentation({
    outcomeId: "outcome-1",
    targetRevisionId: "outcome-1-revision-1",
    cursor: 20,
    plan,
    catalog,
    previous: revision1.presentation,
  });
  const unchanged = compileOutcomePresentation({
    outcomeId: "outcome-1",
    targetRevisionId: "outcome-1-revision-1",
    cursor: 25,
    plan,
    catalog,
    previous: revision2.presentation,
  });

  assert.equal(revision1.presentation.targetRevisionId, revision2.presentation.targetRevisionId);
  assert.equal(revision2.changed, true);
  assert.equal(revision2.presentation.ordinal, 2);
  assert.equal(revision2.presentation.supersedesId, revision1.presentation.id);
  assert.equal(revision1.presentation.resources[0].sha256, sha("a"));
  assert.equal(revision2.presentation.resources[0].sha256, sha("b"));
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.presentation.id, revision2.presentation.id);
});

test("deleted resources become unavailable without silently retaining stale previews", () => {
  const catalog = new WorkspaceResourceCatalog();
  const version = catalog.ingest(upsert(1, "site/index.html", "e", "text/html"))[0].version;
  const plan = {
    bindings: [{ role: "primary", logicalResourceId: version.logicalResourceId }],
  };
  const live = compileOutcomePresentation({
    outcomeId: "outcome-web",
    targetRevisionId: "outcome-web-revision-1",
    cursor: 1,
    plan,
    catalog,
  });
  catalog.ingest({ kind: "delete", cursor: 2, path: "site/index.html" });
  const missing = compileOutcomePresentation({
    outcomeId: "outcome-web",
    targetRevisionId: "outcome-web-revision-1",
    cursor: 2,
    plan,
    catalog,
    previous: live.presentation,
  });
  assert.equal(live.presentation.resources[0].previewMode, "metadata_only");
  assert.equal(missing.presentation.state, "unavailable");
  assert.equal(missing.presentation.resources[0].previewMode, "unavailable");
  assert.equal(missing.presentation.resources[0].resourceId, undefined);
});

test("invalid bindings degrade to a resource bundle and raw PPTX stays metadata-only", () => {
  const catalog = new WorkspaceResourceCatalog();
  const deck = catalog.ingest(upsert(
    1,
    "briefing/deck.pptx",
    "f",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ))[0].version;
  const invalid = compileOutcomePresentation({
    outcomeId: "outcome-deck",
    targetRevisionId: "outcome-deck-revision-1",
    cursor: 1,
    plan: {
      // "model" is not a valid role (only primary/supporting), so the binding is dropped.
      bindings: [{ role: "model", logicalResourceId: deck.logicalResourceId }],
    },
    catalog,
  });
  assert.match(invalid.presentation.fallbackReason, /invalid/i);
  assert.equal(invalid.presentation.resources.length, 0);

  const page = catalog.ingest(upsert(2, "briefing/page-1.png", "0", "image/png"))[0].version;
  const previewable = compileOutcomePresentation({
    outcomeId: "outcome-deck",
    targetRevisionId: "outcome-deck-revision-1",
    cursor: 2,
    plan: {
      bindings: [
        { role: "primary", logicalResourceId: deck.logicalResourceId },
        { role: "supporting", logicalResourceId: page.logicalResourceId },
      ],
    },
    catalog,
  });
  assert.equal(previewable.presentation.resources[0].previewMode, "metadata_only");
  assert.equal(previewable.presentation.resources[1].previewMode, "direct");
});
