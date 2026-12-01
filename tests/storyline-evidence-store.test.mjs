import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let AppendOnlyFileCuratorStore;
let CausalEvidenceEnricher;
let CuratorStoreConflictError;
let InMemoryCuratorStore;
let InMemorySnapshotReader;
let createEmptyRunState;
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
  ({
    AppendOnlyFileCuratorStore,
    CuratorStoreConflictError,
    InMemoryCuratorStore,
  } = await vite.ssrLoadModule("/src/storyline-curator/stores.ts"));
  ({ CausalEvidenceEnricher, InMemorySnapshotReader } =
    await vite.ssrLoadModule("/src/storyline-curator/evidence-enricher.ts"));
  ({ createEmptyRunState } = await vite.ssrLoadModule(
    "/src/storyline-curator/rules.ts",
  ));
});

after(async () => vite?.close());

function fileObservation(cursor, status, paths) {
  return {
    id: `obs-${cursor}`,
    runId: "run-evidence",
    cursor,
    receivedAt: `2026-07-20T00:00:0${cursor}.000Z`,
    kind: "file_change",
    source: "native",
    native: true,
    status,
    payload: {
      itemId: "change-1",
      event: {
        type: status === "started" ? "item.started" : "item.completed",
        item: {
          id: "change-1",
          type: "file_change",
          status: status === "started" ? "in_progress" : "completed",
          changes: paths.map((path) => ({ path, kind: "update" })),
        },
      },
    },
  };
}

function completedChild(child) {
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  return new Promise((resolvePromise) => {
    child.on("close", (exitCode, signal) => {
      resolvePromise({ exitCode, signal, stdout, stderr });
    });
  });
}

async function waitForFiles(paths, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const visible = await Promise.all(
      paths.map((path) => access(path).then(() => true, () => false)),
    );
    if (visible.every(Boolean)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  throw new Error(`Timed out waiting for child barriers: ${paths.join(", ")}`);
}

test("causal file evidence is bounded, hashed, and secret-redacted", async () => {
  const reader = new InMemorySnapshotReader({
    "src/app.ts": "export function renderOld() { return 'old'; }\n",
  });
  const enricher = new CausalEvidenceEnricher({
    workspaceRoot: "/unused",
    reader,
    limits: {
      maxTextFileBytes: 1024,
      maxDiffBytesPerEvent: 1024,
      maxAtomContentBytes: 240,
    },
  });

  await enricher.enrich(fileObservation(1, "started", ["src/app.ts"]));
  reader.set(
    "src/app.ts",
    "export function renderExplorer() { return 'explorer'; }\nexport const api_key = 'super-secret-value';\n",
  );
  const completed = await enricher.enrich(
    fileObservation(2, "completed", ["src/app.ts"]),
  );

  assert.ok(completed.evidenceAtoms.length >= 2);
  const fileAtom = completed.evidenceAtoms[0];
  const symbolAtom = completed.evidenceAtoms.find(
    (candidate) => candidate.locator?.symbol === "function:renderExplorer",
  );
  assert.equal(fileAtom.kind, "file_diff");
  assert.equal(fileAtom.redacted, true);
  assert.match(fileAtom.content, /\[REDACTED\]/);
  assert.doesNotMatch(fileAtom.content, /super-secret-value/);
  assert.match(fileAtom.locator.sha256, /^[a-f0-9]{64}$/);
  assert.ok(Buffer.byteLength(fileAtom.content, "utf8") <= 240);
  assert.equal(symbolAtom.kind, "symbol");
  assert.equal(symbolAtom.metadata.direction, "introduced");
  assert.match(symbolAtom.content, /renderExplorer/);
});

test("binary, oversized, and raced snapshots retain metadata without content", async () => {
  const reader = new InMemorySnapshotReader({ "public/chart.png": new Uint8Array([0, 1, 2]) });
  const enricher = new CausalEvidenceEnricher({
    workspaceRoot: "/unused",
    reader,
    limits: {
      maxTextFileBytes: 8,
      maxDiffBytesPerEvent: 64,
      maxAtomContentBytes: 32,
    },
  });

  await enricher.enrich(fileObservation(1, "started", ["public/chart.png"]));
  reader.set("public/chart.png", new Uint8Array([0, 1, 2, 3]));
  reader.markRaced("public/chart.png");
  const completed = await enricher.enrich(
    fileObservation(2, "completed", ["public/chart.png"]),
  );
  const atom = completed.evidenceAtoms[0];

  assert.equal(atom.content, undefined);
  assert.equal(atom.kind, "file_change");
  assert.equal(atom.metadata.contentDisposition, "metadata_hash_only");
  assert.equal(atom.metadata.after.binary, true);
  assert.equal(atom.metadata.after.raced, true);
});

test("unchanged completed file events are retained as routine no-effect metadata", async () => {
  const reader = new InMemorySnapshotReader({
    "src/stable.ts": "export const stable = true;\n",
  });
  const enricher = new CausalEvidenceEnricher({
    workspaceRoot: "/unused",
    reader,
  });

  await enricher.enrich(fileObservation(1, "started", ["src/stable.ts"]));
  const completed = await enricher.enrich(
    fileObservation(2, "completed", ["src/stable.ts"]),
  );

  assert.equal(completed.routine, true);
  assert.equal(completed.payload.evidenceEnrichment.semanticEffect, "none");
  assert.deepEqual(completed.payload.evidenceEnrichment.noEffectPaths, [
    "src/stable.ts",
  ]);
  assert.equal(completed.evidenceAtoms.length, 1);
  assert.equal(completed.evidenceAtoms[0].kind, "file_change");
  assert.equal(completed.evidenceAtoms[0].content, undefined);
  assert.equal(completed.evidenceAtoms[0].metadata.semanticEffect, "none");
  assert.equal(completed.evidenceAtoms[0].metadata.contentDisposition, "no_effect");
});

test("memory and file stores enforce optimistic append-only versions", async () => {
  const initial = createEmptyRunState(
    "run-store",
    "Build the explorer.",
    "2026-07-20T00:00:00.000Z",
  );
  const memory = new InMemoryCuratorStore();
  await memory.save(initial, null);
  await assert.rejects(
    memory.save({ ...structuredClone(initial), version: 1 }, null),
    CuratorStoreConflictError,
  );

  const directory = await mkdtemp(join(tmpdir(), "storyline-store-"));
  const file = new AppendOnlyFileCuratorStore(directory);
  await file.save(initial, null);
  const second = structuredClone(initial);
  second.version = 1;
  second.updatedAt = "2026-07-20T00:00:01.000Z";
  await file.save(second, 0);

  assert.deepEqual(await file.load("run-store"), second);
  const journalNames = await import("node:fs/promises").then(({ readdir }) =>
    readdir(directory),
  );
  assert.equal(journalNames.length, 1);
  const journal = await readFile(join(directory, journalNames[0]), "utf8");
  assert.equal(journal.trim().split("\n").length, 2);
});

test("file store ignores a crash-torn tail and truncates it before the next append", async () => {
  const directory = await mkdtemp(join(tmpdir(), "storyline-torn-store-"));
  const store = new AppendOnlyFileCuratorStore(directory);
  const initial = createEmptyRunState(
    "run-torn-store",
    "Build the explorer.",
    "2026-07-20T00:00:00.000Z",
  );
  await store.save(initial, null);

  const journalNames = await import("node:fs/promises").then(({ readdir }) =>
    readdir(directory),
  );
  const journalPath = join(directory, journalNames[0]);
  await appendFile(journalPath, '{"schemaVersion":1,"operation":"save"', "utf8");
  assert.deepEqual(await store.load(initial.runId), initial);

  const repaired = structuredClone(initial);
  repaired.version = 1;
  repaired.updatedAt = "2026-07-20T00:00:01.000Z";
  await store.save(repaired, 0);
  assert.deepEqual(await store.load(initial.runId), repaired);

  const journal = await readFile(journalPath, "utf8");
  assert.equal(journal.trim().split("\n").length, 2);
  for (const line of journal.trim().split("\n")) assert.doesNotThrow(() => JSON.parse(line));
});

test("file-store compare-and-append is atomic across Node processes", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "storyline-cross-process-store-"));
  const store = new AppendOnlyFileCuratorStore(directory);
  const initial = createEmptyRunState(
    "run-cross-process",
    "Build the explorer.",
    "2026-07-20T00:00:00.000Z",
  );
  await store.save(initial, null);

  const next = structuredClone(initial);
  next.version = 1;
  next.updatedAt = "2026-07-20T00:00:01.000Z";
  const statePath = join(directory, "next-state.json");
  const goPath = join(directory, "go");
  const readyPaths = [join(directory, "ready-1"), join(directory, "ready-2")];
  await writeFile(statePath, JSON.stringify(next), "utf8");

  const childSource = `
    import { access, readFile, writeFile } from "node:fs/promises";
    import { createServer } from "vite";
    const vite = await createServer({
      root: process.env.STORYLINE_REPO_ROOT,
      configFile: false,
      cacheDir: "node_modules/.vite-scripts",
      appType: "custom",
      logLevel: "silent",
      server: { middlewareMode: true, hmr: false },
    });
    try {
      const { AppendOnlyFileCuratorStore } = await vite.ssrLoadModule(
        "/src/storyline-curator/stores.ts",
      );
      const state = JSON.parse(await readFile(process.env.STORYLINE_STATE, "utf8"));
      await writeFile(process.env.STORYLINE_READY, "ready", "utf8");
      while (true) {
        try { await access(process.env.STORYLINE_GO); break; }
        catch { await new Promise((resolvePromise) => setTimeout(resolvePromise, 5)); }
      }
      const store = new AppendOnlyFileCuratorStore(process.env.STORYLINE_DIRECTORY);
      try {
        await store.save(state, 0);
        process.stdout.write("saved");
      } catch (error) {
        if (error?.name !== "CuratorStoreConflictError") throw error;
        process.stdout.write("conflict");
      }
    } finally {
      await vite.close();
    }
  `;
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const children = readyPaths.map((readyPath) =>
    spawn(process.execPath, ["--input-type=module", "--eval", childSource], {
      cwd: repoRoot,
      env: {
        ...process.env,
        STORYLINE_REPO_ROOT: repoRoot,
        STORYLINE_DIRECTORY: directory,
        STORYLINE_STATE: statePath,
        STORYLINE_READY: readyPath,
        STORYLINE_GO: goPath,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  const completions = children.map(completedChild);
  try {
    await waitForFiles(readyPaths);
    await writeFile(goPath, "go", "utf8");
    const results = await Promise.all(completions);
    assert.deepEqual(results.map((result) => result.exitCode), [0, 0]);
    assert.deepEqual(
      results.map((result) => result.stdout).sort(),
      ["conflict", "saved"],
      results.map((result) => result.stderr).join("\n"),
    );
    assert.equal((await store.load(initial.runId)).version, 1);
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill("SIGTERM");
    }
  }
});
