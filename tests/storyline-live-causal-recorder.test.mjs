import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let CausalWorkspaceRecorder;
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
  ({ CausalWorkspaceRecorder } = await vite.ssrLoadModule(
    "/src/storyline-live/causal-workspace-recorder.ts",
  ));
});

after(async () => vite?.close());

const completedChange = (changes) => ({
  type: "item.completed",
  item: { id: "change-1", type: "file_change", changes, status: "completed" },
});

const context = (cursor = 4) => ({
  observationId: `obs-${cursor}`,
  cursor,
  receivedAt: `2026-07-20T00:00:0${cursor}.000Z`,
  sourceEventSequence: cursor + 10,
  elapsedMs: cursor * 100,
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "storyline-recorder-"));
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "src", "app.ts"), "export const value = 1;\npassword=old-secret\n");
  for (const excluded of ["run", ".agents", ".codex", "node_modules", "private-cache"]) {
    await mkdir(path.join(root, excluded), { recursive: true });
    await writeFile(path.join(root, excluded, "ignored.txt"), "do not capture\n");
  }
  return root;
}

test("baseline plus completed file change yields bounded, redacted evidence and audit", async () => {
  const root = await fixture();
  const recorder = new CausalWorkspaceRecorder({
    root,
    auditPath: path.join(root, "run", "workspace-evidence.jsonl"),
    baselinePath: path.join(root, "run", "workspace-baseline.json"),
    excludePrefixes: ["private-cache"],
    limits: { maxSnapshotBytes: 80, maxDiffBytesPerEvent: 120, maxAtomContentBytes: 96 },
  });

  const baseline = await recorder.initializeBaseline("2026-07-20T00:00:00.000Z");
  assert.deepEqual(baseline.files.map((file) => file.path), ["src/app.ts"]);
  assert.equal("text" in baseline.files[0], false);
  assert.doesNotMatch(JSON.stringify(baseline), /old-secret/);

  await writeFile(
    path.join(root, "src", "app.ts"),
    "export const value = 2;\npassword=new-secret\nexport const more = 'abcdefghijklmnopqrstuvwxyz';\n",
  );
  const result = await recorder.recordCodexEvent(
    completedChange([{ path: "src/app.ts", kind: "update" }]),
    context(),
  );

  assert.equal(result.records.length, 1);
  assert.equal(result.evidenceAtoms.length, 1);
  assert.equal(result.records[0].causalBeforeAvailable, true);
  assert.equal(result.records[0].captureStatus, "captured");
  assert.equal(result.records[0].captureBoundary, "observer_receipt");
  assert.equal(result.records[0].exactEventVersion, false);
  assert.equal(Buffer.byteLength(result.records[0].diff.text, "utf8") <= 96, true);
  assert.match(result.records[0].diff.text, /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(result), /(?:old|new)-secret/);
  assert.equal(result.evidenceAtoms[0].kind, "file_diff");
  assert.equal(result.evidenceAtoms[0].observationId, "obs-4");
  assert.equal(result.evidenceAtoms[0].cursor, 4);
  assert.equal(result.evidenceAtoms[0].redacted, true);
  assert.equal(result.evidenceAtoms[0].metadata.causalBeforeAvailable, true);
  assert.equal(result.evidenceAtoms[0].metadata.captureBoundary, "observer_receipt");
  assert.equal(result.evidenceAtoms[0].metadata.exactEventVersion, false);
  assert.equal(result.evidenceAtoms[0].metadata.contentDisposition, "bounded_observer_receipt_diff");
  assert.match(result.evidenceAtoms[0].summary, /exact event version unavailable/);

  await writeFile(path.join(root, "src", "report.md"), "# Result\n\nDemand increased.\n");
  const added = await recorder.recordCodexEvent(
    completedChange([{ path: "src/report.md", kind: "add" }]),
    context(5),
  );
  assert.equal(added.records[0].before.kind, "missing");
  assert.equal(added.records[0].causalBeforeAvailable, true);
  assert.match(added.evidenceAtoms[0].content, /\+# Result/);

  const audit = (await readFile(path.join(root, "run", "workspace-evidence.jsonl"), "utf8"))
    .trim().split("\n").map(JSON.parse);
  assert.deepEqual(audit, [...result.records, ...added.records]);
  assert.doesNotMatch(JSON.stringify(audit), /(?:old|new)-secret/);
});

test("renderer resources preserve exact images and bounded redacted diffs", async () => {
  const root = await fixture();
  const resources = path.join(root, "run", "renderer-resources");
  const recorder = new CausalWorkspaceRecorder({ root, resourceDirectory: resources });
  await recorder.initializeBaseline("2026-07-20T00:00:00.000Z");

  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  await writeFile(path.join(root, "src", "plot.png"), png);
  const image = await recorder.recordPostToolUse(context(3), { toolName: "shell" });
  const imageAtom = image.evidenceAtoms.find((atom) => atom.locator?.path === "src/plot.png");
  assert.equal(imageAtom.locator.mediaType, "image/png");
  assert.match(imageAtom.metadata.rendererResourceId, /^resource-[a-f0-9]{32}$/);
  assert.equal(imageAtom.metadata.rendererResourceStored, true);
  assert.deepEqual(
    await readFile(path.join(resources, imageAtom.metadata.rendererResourceId)),
    png,
  );
  assert.equal(imageAtom.metadata.rendererSnapshotResourceId, imageAtom.metadata.rendererResourceId);

  const page = "<!doctype html><title>Bike demand</title><main>Ready</main>\n";
  await writeFile(path.join(root, "src", "report.html"), page);
  const pageChange = await recorder.recordPostToolUse(context(4), { toolName: "apply_patch" });
  const pageAtom = pageChange.evidenceAtoms.find((atom) => atom.locator?.path === "src/report.html");
  assert.match(pageAtom.metadata.rendererSnapshotResourceId, /^resource-[a-f0-9]{32}$/);
  assert.equal(pageAtom.metadata.rendererSnapshotResourceStored, true);
  assert.equal(pageAtom.metadata.rendererSnapshotResourceSizeBytes, Buffer.byteLength(page));
  assert.equal(
    await readFile(path.join(resources, pageAtom.metadata.rendererSnapshotResourceId), "utf8"),
    page,
  );

  await writeFile(path.join(root, "src", "app.ts"), "export const value = 2;\npassword=new-secret\n");
  const changed = await recorder.recordPostToolUse(context(5), { toolName: "apply_patch" });
  const diffAtom = changed.evidenceAtoms.find((atom) => atom.locator?.path === "src/app.ts");
  assert.match(diffAtom.metadata.rendererResourceId, /^resource-[a-f0-9]{32}$/);
  assert.equal(diffAtom.redacted, true);
  assert.equal(diffAtom.metadata.rendererSnapshotResourceId, undefined);
  assert.doesNotMatch(diffAtom.content, /(?:old|new)-secret/);
  assert.equal(
    await readFile(path.join(resources, diffAtom.metadata.rendererResourceId), "utf8"),
    diffAtom.content,
  );
});

test("exact snapshots expose bounded wide tables, structured plots, and only safe SVG", async () => {
  const root = await fixture();
  const resources = path.join(root, "run", "renderer-resources");
  const recorder = new CausalWorkspaceRecorder({ root, resourceDirectory: resources });
  await recorder.initializeBaseline("2026-07-20T00:00:00.000Z");

  const headers = Array.from({ length: 14 }, (_, index) => `field_${index + 1}`);
  const row = Array.from({ length: 14 }, (_, index) => String(index + 1));
  await writeFile(
    path.join(root, "src", "wide.csv"),
    `${headers.join(",")}\n${row.join(",")}\n`,
  );
  await writeFile(path.join(root, "src", "analysis.json"), JSON.stringify({
    manifest: {
      charts: [{
        id: "demand-by-weather",
        title: "Demand by weather",
        type: "bar",
        dataset: "weather",
        encodings: {
          x: { field: "weather", type: "nominal", label: "Weather" },
          y: { field: "demand", type: "quantitative", label: "Demand" },
        },
      }],
    },
    snapshot: {
      datasets: {
        weather: [
          { weather: "clear", demand: 120 },
          { weather: "rain", demand: 64 },
        ],
      },
    },
  }));
  await writeFile(
    path.join(root, "src", "safe.svg"),
    [
      '<?xml version="1.0" encoding="utf-8" standalone="no"?>',
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN"',
      '  "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">',
      '  <defs><path id="mark" d="M0 0h10v10z"/></defs>',
      '  <use xlink:href="#mark"/>',
      '</svg>',
    ].join("\n"),
  );
  await writeFile(
    path.join(root, "src", "unsafe.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  );

  const captured = await recorder.recordPostToolUse(context(6), { toolName: "apply_patch" });
  const tableAtom = captured.evidenceAtoms.find((atom) => atom.locator?.path === "src/wide.csv");
  const plotAtom = captured.evidenceAtoms.find((atom) => atom.locator?.path === "src/analysis.json");
  const safeSvg = captured.evidenceAtoms.find((atom) => atom.locator?.path === "src/safe.svg");
  const unsafeSvg = captured.evidenceAtoms.find((atom) => atom.locator?.path === "src/unsafe.svg");
  const table = tableAtom.metadata.rendererRepresentationCandidates[0];
  const plot = plotAtom.metadata.rendererRepresentationCandidates[0];

  assert.equal(table.kind, "table");
  assert.equal(table.columns.length, 8);
  assert.equal(table.totalColumns, 14);
  assert.equal(table.omittedColumns, 6);
  assert.equal(plot.kind, "plot");
  assert.equal(plot.chartType, "bar");
  assert.deepEqual(plot.rows, [
    { weather: "clear", demand: 120 },
    { weather: "rain", demand: 64 },
  ]);
  assert.equal(tableAtom.metadata.rendererSnapshotFidelity, "exact");
  assert.equal(plotAtom.metadata.rendererSnapshotFidelity, "exact");
  assert.equal(safeSvg.locator.mediaType, "image/svg+xml");
  assert.match(safeSvg.metadata.rendererSnapshotResourceId, /^resource-[a-f0-9]{32}$/);
  const safeSvgBody = await readFile(
    path.join(resources, safeSvg.metadata.rendererSnapshotResourceId),
    "utf8",
  );
  assert.match(safeSvgBody, /^<svg\b/);
  assert.doesNotMatch(safeSvgBody, /<!DOCTYPE|^@@|^\+/m);
  assert.equal(unsafeSvg.metadata.rendererSnapshotResourceId, undefined);
});

test("without a baseline the first event is conservative and the next has causal before-state", async () => {
  const root = await fixture();
  const recorder = new CausalWorkspaceRecorder({ root });

  await writeFile(path.join(root, "src", "app.ts"), "export const value = 10;\n");
  const first = await recorder.recordCodexEvent(
    completedChange([{ path: "src/app.ts", kind: "update" }]),
    context(1),
  );
  assert.equal(first.records[0].causalBeforeAvailable, false);
  assert.equal(first.records[0].diff, undefined);
  assert.equal(first.evidenceAtoms[0].kind, "file_change");
  assert.equal(first.evidenceAtoms[0].metadata.contentDisposition, "causal_before_unavailable");

  await writeFile(path.join(root, "src", "app.ts"), "export const value = 11;\n");
  const second = await recorder.recordCodexEvent(
    completedChange([{ path: "src/app.ts", kind: "update" }]),
    context(2),
  );
  assert.equal(second.records[0].causalBeforeAvailable, true);
  assert.match(second.records[0].diff.text, /-export const value = 10/);
  assert.match(second.records[0].diff.text, /\+export const value = 11/);
});

test("excluded and escaping paths are audited but never become evidence", async () => {
  const root = await fixture();
  const recorder = new CausalWorkspaceRecorder({
    root,
    auditPath: path.join(root, "run", "workspace-evidence.jsonl"),
    excludePrefixes: ["private-cache/"],
  });

  const ignored = await recorder.recordCodexEvent(
    completedChange([
      { path: "run/storyline-stream.jsonl", kind: "update" },
      { path: ".agents/skills/private.md", kind: "update" },
      { path: ".codex/hooks.json", kind: "update" },
      { path: "project/node_modules/pkg/index.js", kind: "add" },
      { path: "private-cache/ignored.txt", kind: "update" },
      { path: "../outside.txt", kind: "update" },
    ]),
    context(3),
  );

  assert.deepEqual(ignored.records.map((record) => record.captureStatus), [
    "excluded_path",
    "excluded_path",
    "excluded_path",
    "excluded_path",
    "excluded_path",
    "outside_workspace",
  ]);
  assert.equal(ignored.evidenceAtoms.length, 0);
  assert.equal(
    (await readFile(path.join(root, "run", "workspace-evidence.jsonl"), "utf8")).trim().split("\n").length,
    6,
  );

  const started = await recorder.recordCodexEvent(
    { type: "item.started", item: { type: "file_change", changes: [{ path: "src/app.ts" }] } },
    context(4),
  );
  assert.deepEqual(started, { records: [], evidenceAtoms: [] });
});

test("PostToolUse barriers scan the workspace and preserve immediate revisions distinctly", async () => {
  const root = await fixture();
  const recorder = new CausalWorkspaceRecorder({ root });
  await recorder.initializeBaseline("2026-07-20T00:00:00.000Z");

  await writeFile(path.join(root, "src", "app.ts"), "export const value = 2;\n");
  const first = await recorder.recordPostToolUse(context(6), {
    toolName: "apply_patch",
    toolUseId: "tool-1",
    turnId: "turn-1",
  });

  await writeFile(path.join(root, "src", "app.ts"), "export const value = 3;\n");
  const second = await recorder.recordPostToolUse(context(7), {
    toolName: "apply_patch",
    toolUseId: "tool-2",
    turnId: "turn-1",
  });

  assert.equal(first.records.length, 1);
  assert.equal(second.records.length, 1);
  assert.match(first.records[0].diff.text, /\+export const value = 2/);
  assert.match(second.records[0].diff.text, /-export const value = 2/);
  assert.match(second.records[0].diff.text, /\+export const value = 3/);
  assert.notEqual(first.records[0].after.sha256, second.records[0].after.sha256);
  for (const result of [first, second]) {
    assert.equal(result.records[0].captureBoundary, "post_tool_use");
    assert.equal(result.records[0].exactEventVersion, true);
    assert.equal(result.evidenceAtoms[0].metadata.captureBoundary, "post_tool_use");
    assert.equal(result.evidenceAtoms[0].metadata.exactEventVersion, true);
    assert.equal(result.evidenceAtoms[0].metadata.contentDisposition, "complete_diff");
    assert.equal(result.evidenceAtoms[0].metadata.tool.turnId, "turn-1");
  }
  assert.equal(first.evidenceAtoms[0].metadata.tool.toolUseId, "tool-1");
  assert.equal(second.evidenceAtoms[0].metadata.tool.toolUseId, "tool-2");

  const unchanged = await recorder.recordPostToolUse(context(8), {
    toolName: "apply_patch",
  });
  assert.deepEqual(unchanged, { records: [], evidenceAtoms: [] });
});

test("PostToolUse scanning discovers unreported additions and deletions", async () => {
  const root = await fixture();
  const recorder = new CausalWorkspaceRecorder({ root });
  await recorder.initializeBaseline("2026-07-20T00:00:00.000Z");

  await writeFile(path.join(root, "src", "generated.txt"), "first revision\n");
  await writeFile(path.join(root, ".codex", "hooks.json"), "{\"instrumentation\":true}\n");
  const added = await recorder.recordPostToolUse(context(5), { toolName: "shell" });
  assert.deepEqual(added.records.map((record) => [record.path, record.changeKind]), [
    ["src/generated.txt", "add"],
  ]);

  await unlink(path.join(root, "src", "generated.txt"));
  const deleted = await recorder.recordPostToolUse(context(6), { toolName: "shell" });
  assert.deepEqual(deleted.records.map((record) => [record.path, record.changeKind]), [
    ["src/generated.txt", "delete"],
  ]);
  assert.equal(deleted.records[0].after.kind, "missing");
  assert.match(deleted.evidenceAtoms[0].content, /-first revision/);
});

test("an expired PostToolUse barrier neither emits nor advances recorder state", async () => {
  const root = await fixture();
  const recorder = new CausalWorkspaceRecorder({ root });
  await recorder.initializeBaseline("2026-07-20T00:00:00.000Z");

  await writeFile(path.join(root, "src", "app.ts"), "export const value = 99;\n");
  const expired = await recorder.recordPostToolUse(
    context(7),
    { toolName: "apply_patch", toolUseId: "expired" },
    () => false,
  );
  assert.deepEqual(expired, { records: [], evidenceAtoms: [] });

  const recovered = await recorder.recordPostToolUse(
    context(8),
    { toolName: "apply_patch", toolUseId: "recovered" },
  );
  assert.equal(recovered.records.length, 1);
  assert.match(recovered.records[0].diff.text, /-export const value = 1/);
  assert.match(recovered.records[0].diff.text, /\+export const value = 99/);
});
