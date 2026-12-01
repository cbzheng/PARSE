import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const RUN_ID = "replay-browser-receiver";
const START = "2026-07-29T01:00:00.000Z";
const FINISH = "2026-07-29T01:00:02.000Z";

let renderer;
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
  renderer = await vite.ssrLoadModule("/src/storyline-renderer/index.ts");
});

after(async () => vite?.close());

test("seeking a playing recording cancels a browser timer without Illegal invocation", async () => {
  const recording = {
    schemaVersion: 1,
    runId: RUN_ID,
    recordedAt: FINISH,
    completeThroughDeliveryRevision: 2,
    eventCount: 2,
    context: {
      schemaVersion: 1,
      runId: RUN_ID,
      userPrompt: "Replay the exact analytical run.",
    },
    events: [{
      schemaVersion: 1,
      type: "status",
      runId: RUN_ID,
      deliveryRevision: 1,
      deliveredAt: START,
      state: "running",
    }, {
      schemaVersion: 1,
      type: "status",
      runId: RUN_ID,
      deliveryRevision: 2,
      deliveredAt: FINISH,
      state: "completed",
    }],
  };
  const nativeClearTimeout = globalThis.clearTimeout;
  let source;
  try {
    globalThis.clearTimeout = function browserClearTimeout(timer) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      nativeClearTimeout(timer);
    };
    source = new renderer.RecordedStorylineReplaySource(
      "http://127.0.0.1:4318/events",
      {
        expectedRunId: RUN_ID,
        loadRecording: async () => recording,
      },
    );
    let replayState;
    const unsubscribeState = source.subscribeState((state) => {
      replayState = state;
    });
    const unsubscribe = source.subscribe(() => {});
    await waitFor(() => replayState?.phase === "ready", "recording to load");

    source.play();
    assert.doesNotThrow(() => source.seek(1_000));

    unsubscribe();
    unsubscribeState();
  } finally {
    try {
      source?.dispose();
    } finally {
      globalThis.clearTimeout = nativeClearTimeout;
    }
  }
});

async function waitFor(predicate, label) {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
