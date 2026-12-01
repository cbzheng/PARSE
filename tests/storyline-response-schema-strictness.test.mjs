import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

// Every schema a semantic worker hands to `codex exec` becomes a
// structured-output response format. Strict mode rejects a schema whose object
// node omits any of its own properties from `required` (or omits
// `additionalProperties: false`), and the rejection arrives as a turn.failed
// with role_schema — the whole role goes dark for the entire run. A shipped v3
// story segment with an optional `entityId` cost a full live run this way, so
// the contract is asserted here rather than discovered in production.

let schemas;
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
  const [provenance, outcome, rationale, baseline] = await Promise.all([
    vite.ssrLoadModule("/src/storyline-curator/provenance-reconciler.ts"),
    vite.ssrLoadModule("/src/storyline-curator/outcome-worker.ts"),
    vite.ssrLoadModule("/src/storyline-curator/rationale-worker.ts"),
    vite.ssrLoadModule("/src/storyline-baseline/codex-exec-author.ts"),
  ]);
  schemas = {
    PROVENANCE_RECONCILER_SCHEMA: provenance.PROVENANCE_RECONCILER_SCHEMA,
    OUTCOME_WORKER_SCHEMA: outcome.OUTCOME_WORKER_SCHEMA,
    RATIONALE_DELTA_SCHEMA: rationale.RATIONALE_DELTA_SCHEMA,
    BASELINE_SUMMARY_SCHEMA: baseline.BASELINE_SUMMARY_SCHEMA,
  };
});

after(async () => vite?.close());

function collectViolations(node, path, violations) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((item, index) => collectViolations(item, `${path}[${index}]`, violations));
    return;
  }
  if (node.type === "object" && node.properties && typeof node.properties === "object") {
    const properties = Object.keys(node.properties);
    const required = Array.isArray(node.required) ? node.required : [];
    const missing = properties.filter((key) => !required.includes(key));
    if (missing.length > 0) {
      violations.push(`${path}: properties missing from required: ${missing.join(", ")}`);
    }
    if (node.additionalProperties !== false) {
      violations.push(`${path}: additionalProperties must be false`);
    }
  }
  for (const [key, value] of Object.entries(node)) {
    collectViolations(value, `${path}.${key}`, violations);
  }
}

test("every worker response schema satisfies structured-output strict mode", () => {
  const violations = [];
  for (const [name, schema] of Object.entries(schemas)) {
    assert.ok(schema, `${name} must be exported`);
    collectViolations(schema, name, violations);
  }
  assert.deepEqual(violations, [], `strict-mode violations:\n${violations.join("\n")}`);
});

test("optional provenance story links are spelled as a required empty string", () => {
  const segment = schemas.PROVENANCE_RECONCILER_SCHEMA.properties.story.items;
  assert.deepEqual(segment.required, ["text", "entityId"]);
  assert.equal(segment.properties.entityId.minLength, undefined);
});
