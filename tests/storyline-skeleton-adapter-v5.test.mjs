import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let IncrementalObservationAdapter;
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
  ({ IncrementalObservationAdapter } = await vite.ssrLoadModule(
    "/src/storyline-live/incremental-observation-adapter.ts",
  ));
});

after(async () => vite?.close());

function emitter(id, operation, timestamp = `2026-08-01T00:00:0${id}.000Z`) {
  return {
    schema_version: 4,
    event_id: `emit-${String(id).padStart(4, "0")}`,
    timestamp,
    kind: "skeleton_op",
    agent_id: "main",
    operation,
  };
}

test("incremental adapter keeps one cursor order while separating testimony and artifacts", () => {
  const adapter = new IncrementalObservationAdapter({ runId: "skeleton-channels" });
  const [skeleton] = adapter.acceptEmitter({
    event: emitter(1, {
      op: "initialize_skeleton",
      reason: "Declare expected results before evidence arrives.",
      slots: [
        { slot_id: "inspect", label: "Inspect evidence", purpose: "Understand the available evidence." },
        { slot_id: "evaluate", label: "Evaluate result", purpose: "Test the central result." },
        { slot_id: "deliver", label: "Deliver review", purpose: "Provide a reviewable delivery." },
      ],
    }),
  }).observations;
  const [build] = adapter.acceptCodex({
    receivedAt: "2026-08-01T00:00:02.000Z",
    event: {
      type: "item.completed",
      item: { id: "build-1", type: "command_execution", command: "npm run build", status: "completed", exit_code: 0 },
    },
  }).observations;

  assert.equal(skeleton.cursor, 1);
  assert.equal(skeleton.kind, "skeleton_op");
  assert.equal(skeleton.channel, "skeleton");
  assert.equal(skeleton.authority, "agent_expression");
  assert.equal(build.cursor, 2);
  assert.equal(build.channel, "trace");
  assert.equal(build.kind, "build_result");
});

test("invalid or duplicate Skeleton records are visible but cannot mutate semantics", () => {
  const adapter = new IncrementalObservationAdapter({ runId: "skeleton-validation" });
  const valid = emitter(1, { op: "mark_slot", slot_id: "inspect", status: "in_progress" });
  assert.equal(adapter.acceptEmitter({ event: valid }).observations[0].kind, "skeleton_op");
  const duplicate = adapter.acceptEmitter({ event: valid });
  assert.equal(duplicate.observations.length, 0);
  assert.equal(duplicate.diagnostics[0].code, "duplicate_emit");

  const invalid = adapter.acceptEmitter({
    event: emitter(2, {
      op: "mark_slot",
      slot_id: "inspect",
      status: "claimed_done",
      body: "Trust me; this is complete.",
    }),
  });
  assert.equal(invalid.observations[0].kind, "other");
  assert.equal(invalid.observations[0].routine, true);
  assert.equal(invalid.diagnostics[0].code, "invalid_emit");
});
