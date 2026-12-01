import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let evaluateSemanticAcceptance;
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
  ({ evaluateSemanticAcceptance } = await vite.ssrLoadModule(
    "/src/storyline-curator/evaluator.ts",
  ));
});

after(async () => vite?.close());

function snapshot() {
  return {
    schemaVersion: 4,
    runId: "run-evaluator",
    userPrompt: "Build a source-backed explorer.",
    status: "completed",
    version: 1,
    throughCursor: 3,
    startedAt: "2026-07-20T00:00:00.000Z",
    updatedAt: "2026-07-20T00:00:03.000Z",
    intents: [],
    rationales: [],
    rationaleRelations: [],
    identityCorrections: [],
    supportingWork: [],
    unresolvedEvidence: [],
    focuses: [],
    activeFocuses: [],
    pendingObservationCount: 0,
    diagnostics: [],
    judgeCalls: [],
  };
}

function verdict(overrides = {}) {
  return {
    schemaVersion: 1,
    hardFailures: [],
    dimensions: {
      rationale_granularity: true,
      identity_consistency: true,
      intent_alignment: true,
      evidence_coverage: true,
      supporting_work_separation: true,
    },
    summary: "Evidence boundaries are sound.",
    ...overrides,
  };
}

test("semantic acceptance makes three immutable independent calls", async () => {
  const ordinals = [];
  const evaluator = {
    async evaluate(request) {
      ordinals.push(request.callOrdinal);
      assert.ok(Object.isFrozen(request));
      assert.ok(Object.isFrozen(request.snapshot));
      return verdict();
    },
  };

  const result = await evaluateSemanticAcceptance(evaluator, snapshot(), []);

  assert.equal(result.accepted, true);
  assert.deepEqual(ordinals, [1, 2, 3]);
  assert.equal(result.evaluations.length, 3);
});

test("one unsupported claim is a hard rejection", async () => {
  const evaluator = {
    async evaluate(request) {
      return request.callOrdinal === 2
        ? verdict({
            hardFailures: [
              {
                kind: "unsupported_claim",
                summary: "The report inspection is only agent-reported.",
                rationaleIds: ["analysis-001"],
              },
            ],
          })
        : verdict();
    },
  };

  const result = await evaluateSemanticAcceptance(evaluator, snapshot(), []);

  assert.equal(result.accepted, false);
  assert.equal(result.hardFailures.length, 1);
});

test("soft semantic dimensions use a two-of-three majority", async () => {
  const evaluator = {
    async evaluate(request) {
      return verdict({
        dimensions: {
          ...verdict().dimensions,
          rationale_granularity: request.callOrdinal === 1,
          identity_consistency: request.callOrdinal !== 3,
        },
      });
    },
  };

  const result = await evaluateSemanticAcceptance(evaluator, snapshot(), []);

  assert.equal(result.dimensionVotes.rationale_granularity.accepted, false);
  assert.equal(result.dimensionVotes.identity_consistency.accepted, true);
  assert.equal(result.accepted, false);
});
