import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let isStorylineCurationDegraded;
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
  ({ isStorylineCurationDegraded } = await vite.ssrLoadModule(
    "/src/storyline-curator/curation-state.ts",
  ));
});

after(async () => vite?.close());

function terminalState(overrides = {}) {
  return {
    pendingObservationCount: 0,
    unresolvedEvidence: [],
    reconciliations: [],
    semanticWorkerCalls: [],
    ...overrides,
  };
}

test("a recovered worker failure is ready for both live and replay terminal projection", () => {
  const calls = [
    { role: "outcome", verdict: "error" },
    { role: "rationale", verdict: "accepted" },
    { role: "outcome", verdict: "accepted" },
  ];
  assert.equal(
    isStorylineCurationDegraded(terminalState({ semanticWorkerCalls: calls })),
    false,
  );
});

test("pending work, open evidence, or an unrecovered role error remains degraded", () => {
  assert.equal(
    isStorylineCurationDegraded(terminalState({ pendingObservationCount: 1 })),
    true,
  );
  assert.equal(
    isStorylineCurationDegraded(terminalState({
      unresolvedEvidence: [{ status: "open" }],
    })),
    true,
  );
  assert.equal(
    isStorylineCurationDegraded(terminalState({
      semanticWorkerCalls: [{ role: "outcome", verdict: "error" }],
    })),
    true,
  );
  assert.equal(
    isStorylineCurationDegraded(terminalState({
      reconciliations: [{ class: "unsupported", status: "open" }],
    })),
    true,
  );
});
