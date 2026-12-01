import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let SemanticBatchPlanner;
let facetsFromObservation;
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
  ({ SemanticBatchPlanner, facetsFromObservation } = await vite.ssrLoadModule(
    "/src/storyline-curator/semantic-batch-planner.ts",
  ));
});

after(async () => vite?.close());

function observation(overrides = {}) {
  return {
    id: overrides.id ?? "obs-1",
    cursor: overrides.cursor ?? 1,
    receivedAt: overrides.receivedAt ?? "2026-08-05T00:00:00.000Z",
    kind: overrides.kind ?? "other",
    source: overrides.source ?? "native",
    channel: overrides.channel ?? "trace",
    status: overrides.status ?? "completed",
    summary: overrides.summary,
    routine: overrides.routine,
    payload: overrides.payload,
    evidenceAtoms: overrides.evidenceAtoms,
  };
}

function facet(id, overrides = {}) {
  return {
    id,
    observationId: overrides.observationId ?? `obs-${id}`,
    cursor: overrides.cursor ?? 1,
    observedAt: overrides.observedAt ?? "2026-08-05T00:00:00.000Z",
    kind: overrides.kind ?? "resource_change",
    authority: overrides.authority ?? "workspace_observation",
    summary: overrides.summary ?? `Observed ${id}.`,
    roles: overrides.roles ?? ["outcome"],
    sha256: overrides.sha256,
    payload: overrides.payload,
    triggering: overrides.triggering ?? true,
    immediateReason: overrides.immediateReason,
  };
}

test("routine and no-result operations never schedule semantic workers", () => {
  const planner = new SemanticBatchPlanner();
  const result = planner.ingest([
    observation({ id: "routine", kind: "command", routine: true }),
    observation({ id: "empty-command", cursor: 2, kind: "command", summary: "Workspace command completed." }),
    observation({ id: "empty-tool", cursor: 3, kind: "tool_call", summary: "Used an external tool." }),
    observation({ id: "run-state", cursor: 4, kind: "run_state", summary: "Agent run state changed." }),
    observation({ id: "progress-message", cursor: 5, kind: "agent_message", summary: "The report is now assembled." }),
    observation({ id: "empty-file-change", cursor: 6, kind: "file_change", summary: "Updated 2 workspace files." }),
    observation({
      id: "workflow-only-source-sequence",
      cursor: 7,
      kind: "agent_message",
      summary: "The source review is in progress. I’m collecting river, warning, weather, closure, and local reports first so the page can separate facts from risk.",
    }),
  ], 0);

  assert.deepEqual(result.acceptedFacetIds, []);
  assert.equal(planner.plan(60_000).batches.length, 0);
  assert.equal(planner.plan(60_000, { finish: true }).batches.length, 0);
  assert.deepEqual(planner.snapshot().pending, { outcome: [], rationale: [] });
});

test("future Boston evidence-collection narration is not a Rationale", () => {
  const facets = facetsFromObservation(observation({
    id: "boston-evidence-plan",
    kind: "agent_message",
    summary: "The Skeleton is initialized with five delivery slots, and the evidence-collection slot is active. I’m now assembling a first comparison from trustworthy sources, with rent, transit, and hazard data kept separate so the final recommendation can be revised when evidence conflicts.",
  }));

  assert.deepEqual(facets, []);
});

test("no-output file commands rely on file observations instead of becoming Outcomes", () => {
  const copied = facetsFromObservation(observation({
    id: "copy-page",
    kind: "command",
    summary: "cp index.html versions/route-v1-revised.html",
    evidenceAtoms: [{
      id: "copy-page:command-result",
      kind: "command_result",
      summary: "cp index.html versions/route-v1-revised.html",
      locator: { command: "cp index.html versions/route-v1-revised.html" },
      metadata: { status: "completed", exitCode: 0 },
    }],
  }));
  assert.deepEqual(copied, []);

  const validation = facetsFromObservation(observation({
    id: "check-page",
    kind: "command",
    summary: "python3 -c validate page content",
    evidenceAtoms: [{
      id: "check-page:command-result",
      kind: "command_result",
      summary: "python3 -c validate page content",
      locator: { command: "python3 -c 'text = Path(\"index.html\").read_text(); assert \"Museum Gardens\" in text'" },
      metadata: { status: "completed", exitCode: 0 },
    }],
  }));
  assert.equal(validation.length, 1);
  assert.equal(validation[0].kind, "validation_result");
});

test("Chicago live-run method judgments reach Rationale while generic tool receipts do not", () => {
  const planner = new SemanticBatchPlanner();
  const result = planner.ingest([
    observation({
      id: "method-choice",
      kind: "agent_message",
      summary: "The workspace is empty aside from the task brief, so I’m assembling the analysis from primary public sources. I’m treating crash records as the outcome, and will explicitly separate counts from exposure-adjusted evidence and note where exposure data are unavailable or partial.",
    }),
    observation({
      id: "guardrail",
      cursor: 2,
      kind: "agent_message",
      summary: "The key guardrail is explicit: the named-region snapshot supports prioritization, while pedestrian hourly, weather, lighting, and exposure-adjusted patterns are unavailable or partial.",
    }),
    observation({
      id: "generic-tool-receipt",
      cursor: 3,
      kind: "tool_call",
      summary: "Used an external tool.",
      evidenceAtoms: [{
        id: "generic-tool-atom",
        kind: "runtime_observation",
        summary: "Observed tool call.",
      }],
    }),
    observation({
      id: "truncated-boundary",
      cursor: 4,
      kind: "agent_message",
      summary: "The briefing is now reviewable as a browser-facing artifact...",
      payload: {
        event: {
          item: {
            text: "The briefing is now reviewable as a browser-facing artifact. The isolated environment cannot resolve the City API host, so I will preserve that as an explicit limitation.",
          },
        },
      },
    }),
  ], 0);

  assert.deepEqual(result.acceptedFacetIds, [
    "method-choice:expression",
    "guardrail:expression",
    "truncated-boundary:expression",
  ]);
  const batch = planner.plan(60_000, { finish: true }).batches.find((item) =>
    item.role === "rationale"
  );
  assert.ok(batch);
  assert.deepEqual(batch.facets.map((item) => item.id), [
    "method-choice:expression",
    "guardrail:expression",
    "truncated-boundary:expression",
  ]);
});

test("persisted comparative data products reach both Outcome and Rationale", () => {
  const facets = facetsFromObservation(observation({
    id: "risk-snapshot",
    kind: "file_change",
    summary: "Updated snapshot_2024.json",
    evidenceAtoms: [{
      id: "risk-snapshot-atom",
      kind: "file_diff",
      summary: "Added a reusable regional risk snapshot.",
      content: JSON.stringify({
        citywide: { crashes: 110588, pedestrian_crashes: 3041 },
        regions: [{ region: "South Side", fatalities: 27 }],
        hotspots: [{ rank: 1, rate_per_million: 75.1 }],
        time_evidence: { pedestrian_hourly_counts: null },
      }),
      locator: { path: "snapshot_2024.json", mediaType: "application/json" },
    }],
  }));

  assert.equal(facets.length, 1);
  assert.deepEqual(facets[0].roles, ["outcome", "rationale"]);
  assert.equal(facets[0].kind, "structured_result");
});

test("unchanged resources are ignored while bounded runtime failures reach Rationale", () => {
  const unchanged = facetsFromObservation(observation({
    id: "unchanged-resource",
    kind: "file_change",
    summary: "Observed output/report.json without a semantic change.",
    evidenceAtoms: [{
      id: "unchanged-atom",
      kind: "file_snapshot",
      summary: "output/report.json is unchanged.",
      locator: { path: "output/report.json", sha256: "a".repeat(64) },
      metadata: { semanticEffect: "none", contentDisposition: "no_effect" },
    }],
  }));
  assert.deepEqual(unchanged, []);

  const failedCommand = facetsFromObservation(observation({
    id: "permission-failure",
    cursor: 2,
    kind: "command",
    status: "failed",
    summary: "Python could not write output/model.json: EACCES permission denied.",
  }));
  assert.equal(failedCommand.length, 1);
  assert.equal(failedCommand[0].authority, "runtime_diagnostic");
  assert.deepEqual(failedCommand[0].roles, ["rationale"]);
  assert.equal(failedCommand[0].kind, "execution_result");

  const runtimeError = facetsFromObservation(observation({
    id: "runtime-error",
    cursor: 3,
    kind: "error",
    status: "failed",
    summary: "The analysis process failed because required column temperature was absent.",
  }));
  assert.equal(runtimeError.length, 1);
  assert.equal(runtimeError[0].authority, "runtime_diagnostic");
  assert.deepEqual(runtimeError[0].roles, ["rationale"]);

  assert.deepEqual(facetsFromObservation(observation({
    id: "cache-noise",
    cursor: 4,
    kind: "error",
    status: "failed",
    summary: "ERROR failed to renew cache TTL: missing supports_reasoning_summaries.",
  })), []);
});

test("structured result files route one shared facet to both semantic workers", () => {
  const facets = facetsFromObservation(observation({
    id: "metrics-file",
    kind: "file_change",
    summary: "Updated persisted evaluation metrics.",
    evidenceAtoms: [{
      id: "metrics-atom",
      kind: "file_snapshot",
      summary: "Persisted holdout MAE, baseline comparison, and uncertainty metrics.",
      locator: {
        path: "output/evaluation.json",
        sha256: "b".repeat(64),
        mediaType: "application/json",
      },
    }],
  }));
  assert.equal(facets.length, 1);
  assert.equal(facets[0].kind, "structured_result");
  assert.deepEqual(facets[0].roles, ["outcome", "rationale"]);

  const code = facetsFromObservation(observation({
    id: "code-file",
    cursor: 2,
    kind: "file_change",
    summary: "Updated reusable analysis code.",
    evidenceAtoms: [{
      id: "code-atom",
      kind: "file_snapshot",
      summary: "Updated the reusable Python pipeline.",
      locator: {
        path: "analysis/pipeline.py",
        sha256: "c".repeat(64),
        mediaType: "text/x-python",
      },
    }],
  }));
  assert.deepEqual(code[0].roles, ["outcome"]);
});

test("Rationale planning preserves whole structured facets beyond the sixteen-signal envelope", () => {
  const planner = new SemanticBatchPlanner({ maxFacetsPerRole: 12 });
  const structured = (id, cursor) => facet(id, {
    cursor,
    kind: "structured_result",
    authority: "execution_result",
    roles: ["rationale"],
    summary: `Validated the independent metric family ${id}.`,
    payload: {
      content: JSON.stringify(Object.fromEntries(
        Array.from({ length: 7 }, (_, index) => [`metric_${index + 1}`, index + cursor]),
      )),
    },
  });
  planner.ingest([
    structured("structured-a", 1),
    structured("structured-b", 2),
    structured("structured-c", 3),
  ], 0);

  const first = planner.plan(0, { finish: true }).batches.find((batch) =>
    batch.role === "rationale"
  );
  assert.ok(first);
  assert.deepEqual(first.facets.map((item) => item.id), [
    "structured-a",
    "structured-b",
  ]);
  planner.settle([{
    role: "rationale",
    facetIds: first.facets.map((item) => item.id),
    status: "accepted",
  }], 0);

  const second = planner.plan(0, { finish: true }).batches.find((batch) =>
    batch.role === "rationale"
  );
  assert.ok(second);
  assert.deepEqual(second.facets.map((item) => item.id), ["structured-c"]);
});

test("Rationale planning keeps wide low-signal batches", () => {
  const planner = new SemanticBatchPlanner({ maxFacetsPerRole: 12 });
  planner.ingest(Array.from({ length: 12 }, (_, index) => facet(`brief-${index + 1}`, {
    cursor: index + 1,
    kind: "agent_expression",
    authority: "agent_expression",
    roles: ["rationale"],
    summary: `I chose bounded option ${index + 1} because it preserves reviewability.`,
  })), 0);

  const batch = planner.plan(0, { finish: true }).batches.find((item) =>
    item.role === "rationale"
  );
  assert.equal(batch.facets.length, 12);
});

test("Rationale planning counts every bounded prose statement before packing", () => {
  const planner = new SemanticBatchPlanner({ maxFacetsPerRole: 12 });
  const fourClaims = (id, cursor) => facet(id, {
    cursor,
    kind: "agent_expression",
    authority: "agent_expression",
    roles: ["rationale"],
    summary: [
      `Decision ${id} follows the observed constraint.`,
      `Finding ${id} changes the next implementation step.`,
      `Limitation ${id} bounds the supported conclusion.`,
      `Uncertainty ${id} requires a later verification pass.`,
    ].join(" "),
  });
  planner.ingest(Array.from({ length: 5 }, (_, index) =>
    fourClaims(`prose-${index + 1}`, index + 1)
  ), 0);

  const first = planner.plan(0, { finish: true }).batches.find((item) =>
    item.role === "rationale"
  );
  assert.deepEqual(first.facets.map((item) => item.id), [
    "prose-1", "prose-2", "prose-3", "prose-4",
  ]);
  planner.settle([{
    role: "rationale",
    facetIds: first.facets.map((item) => item.id),
    status: "accepted",
  }], 0);
  assert.deepEqual(
    planner.plan(0, { finish: true }).batches
      .find((item) => item.role === "rationale")
      .facets.map((item) => item.id),
    ["prose-5"],
  );
});

test("quiet and maximum waits coalesce work without an observation-count trigger", () => {
  const quiet = new SemanticBatchPlanner();
  quiet.ingest([facet("first", { roles: ["outcome", "rationale"] })], 0);
  assert.deepEqual(quiet.plan(1_999).batches, []);
  assert.equal(quiet.plan(1_999).nextWakeAt, "1970-01-01T00:00:02.000Z");
  assert.deepEqual(
    quiet.plan(2_000).batches.map((batch) => [batch.role, batch.reason]),
    [["outcome", "quiet_period"], ["rationale", "quiet_period"]],
  );

  const maxWait = new SemanticBatchPlanner();
  maxWait.ingest([facet("f-0")], 0);
  for (let index = 1; index <= 5; index += 1) {
    maxWait.ingest([facet(`f-${index}`, { cursor: index + 1 })], index * 1_900);
  }
  assert.equal(maxWait.plan(9_999).batches.length, 0);
  assert.equal(maxWait.plan(10_000).batches[0].reason, "max_wait");
});

test("meaningful validation and terminal Skeleton boundaries trigger immediately", () => {
  const validation = new SemanticBatchPlanner();
  validation.ingest([observation({
    id: "test-result",
    kind: "test_result",
    summary: "Chronological model validation completed.",
    evidenceAtoms: [{
      id: "test-atom",
      kind: "test_result",
      summary: "Chronological model validation completed with holdout metrics.",
    }],
  })], 1_000);
  assert.deepEqual(
    validation.plan(1_000).batches.map((batch) => [batch.role, batch.reason]),
    [["outcome", "meaningful_validation"], ["rationale", "meaningful_validation"]],
  );

  const boundary = new SemanticBatchPlanner();
  boundary.ingest([observation({
    id: "decision",
    kind: "agent_message",
    summary: "I chose chronological holdouts because random splits leak future conditions.",
  })], 0);
  assert.equal(boundary.plan(500).batches.length, 0);
  boundary.ingest([observation({
    id: "slot-done",
    cursor: 2,
    kind: "skeleton_op",
    source: "emitter",
    channel: "skeleton",
    payload: { event: { operation: { op: "mark_slot", slotId: "forecast", status: "claimed_done" } } },
  })], 500);
  assert.deepEqual(
    boundary.plan(500).batches.map((batch) => [batch.role, batch.reason]),
    [["rationale", "terminal_skeleton_boundary"]],
  );
});

test("finish drains eligible work but context-only evidence requires no model call", () => {
  const eligible = new SemanticBatchPlanner();
  eligible.ingest([facet("report")], 0);
  assert.equal(eligible.plan(1_000).batches.length, 0);
  assert.equal(eligible.plan(1_000, { finish: true }).batches[0].reason, "finish_drain");

  const context = new SemanticBatchPlanner();
  context.ingest([facet("source", {
    kind: "source_context",
    roles: ["rationale"],
    triggering: false,
  })], 0);
  const finish = context.plan(500, { finish: true });
  assert.equal(finish.batches.length, 0);
  assert.deepEqual(finish.deterministicDispositions, [{
    role: "rationale",
    facetIds: ["source"],
    reason: "context_without_semantic_claim",
  }]);
  context.settle([{
    role: "rationale",
    facetIds: ["source"],
    status: "deterministic",
  }]);
  assert.equal(context.snapshot().pending.rationale.length, 0);
});

test("role receipts keep new facets while suppressing repeated resource bodies", () => {
  const planner = new SemanticBatchPlanner({ quietPeriodMs: 0 });
  planner.ingest([facet("version-1", {
    roles: ["outcome", "rationale"],
    sha256: "ABC123",
    payload: { content: "same captured source body" },
  })], 0);
  const first = planner.plan(0);
  planner.settle(first.batches.map((batch) => ({
    role: batch.role,
    facetIds: batch.facets.map((item) => item.id),
    status: "accepted",
  })));

  const duplicate = planner.ingest([facet("version-2", {
    cursor: 2,
    roles: ["outcome", "rationale"],
    sha256: "abc123",
    payload: { content: "same captured source body" },
  })], 1_000);
  assert.deepEqual(duplicate.acceptedFacetIds, ["version-2"]);
  assert.deepEqual(duplicate.ignoredFacetIds, []);
  const repeated = planner.plan(20_000, { finish: true });
  assert.deepEqual(repeated.batches.map((batch) => batch.facets[0].includeBody), [false, false]);
  assert.deepEqual(planner.snapshot().receipts, {
    outcome: ["body:sha256:abc123", "facet:version-1"],
    rationale: ["body:sha256:abc123", "facet:version-1"],
  });
});

test("a failed semantic call retries the facet without resending its captured body", () => {
  const planner = new SemanticBatchPlanner({ quietPeriodMs: 0 });
  planner.ingest([facet("retry-body", {
    sha256: "b".repeat(64),
    payload: { content: "large source body" },
  })], 0);
  const first = planner.plan(0).batches[0];
  assert.equal(first.facets[0].includeBody, true);
  planner.settle([{
    role: "outcome",
    facetIds: ["retry-body"],
    status: "failed",
  }], 0);

  assert.equal(planner.plan(1_999).batches.length, 0);
  assert.equal(planner.plan(1_999).nextWakeAt, "1970-01-01T00:00:02.000Z");
  const retry = planner.plan(2_000).batches[0];
  assert.equal(retry.facets[0].id, "retry-body");
  assert.equal(retry.facets[0].includeBody, false);
  assert.deepEqual(planner.snapshot().receipts.outcome, [
    `body:sha256:${"b".repeat(64)}`,
  ]);
});

test("transient retries back off exponentially and exhaust after a bounded count", () => {
  const planner = new SemanticBatchPlanner({ quietPeriodMs: 0 });
  planner.ingest([facet("bounded-retry")], 0);
  let result = planner.settle([{
    role: "outcome",
    facetIds: ["bounded-retry"],
    status: "failed",
    error: "temporary outage",
  }], 0);
  assert.deepEqual(result.exhausted, []);
  assert.equal(planner.plan(1_999).batches.length, 0);
  assert.equal(planner.plan(2_000).batches.length, 1);

  result = planner.settle([{
    role: "outcome",
    facetIds: ["bounded-retry"],
    status: "failed",
    error: "temporary outage",
  }], 2_000);
  assert.deepEqual(result.exhausted, []);
  assert.equal(planner.plan(5_999).batches.length, 0);
  assert.equal(planner.plan(6_000).batches.length, 1);

  result = planner.settle([{
    role: "outcome",
    facetIds: ["bounded-retry"],
    status: "failed",
    error: "temporary outage",
  }], 6_000);
  assert.equal(result.exhausted.length, 1);
  assert.equal(result.exhausted[0].facet.id, "bounded-retry");
  assert.equal(planner.snapshot().pending.outcome.length, 0);
});

test("batches are bounded at twelve facets per role", () => {
  const planner = new SemanticBatchPlanner({ quietPeriodMs: 0 });
  planner.ingest(
    Array.from({ length: 15 }, (_, index) => facet(`facet-${index}`, { cursor: index + 1 })),
    0,
  );
  const first = planner.plan(0).batches[0];
  assert.equal(first.facets.length, 12);
  planner.settle([{
    role: "outcome",
    facetIds: first.facets.map((item) => item.id),
    status: "accepted",
  }]);
  assert.equal(planner.plan(10_000).batches[0].facets.length, 3);
});

test("source excerpts are context and do not trigger alone", () => {
  const facets = facetsFromObservation(observation({
    id: "source-excerpt",
    kind: "other",
    summary: "Captured a public documentation excerpt.",
    evidenceAtoms: [{
      id: "source-atom",
      kind: "runtime_observation",
      summary: "Public source documentation excerpt describing the dataset.",
    }],
  }));
  assert.equal(facets.length, 1);
  assert.equal(facets[0].kind, "source_context");
  assert.equal(facets[0].triggering, false);
});

test("the answer stated to the user is routed as a delivery, not as narration", () => {
  // Verbatim from work/codex-runs/chicago-car-free-both-20260819-135430: this
  // message is the deliverable and exists nowhere else, yet it carries none of
  // the judgment vocabulary the ordinary agent-prose gates require.
  const delivered = facetsFromObservation(observation({
    id: "final-answer",
    cursor: 226,
    kind: "agent_message",
    summary: "## Recommendation\n\nSell the Outback now, after:\n\n1. One real BNSF/Metra rehearsal to Naperville.\n2. Three actual sale offers.\n3. Confirming a 600-mile rental for each road trip.",
  }));
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].kind, "delivered_answer");
  assert.deepEqual(delivered[0].roles, ["outcome", "rationale"]);
  assert.equal(delivered[0].triggering, true);

  // Same run, the message immediately before it: progress narration stays out
  // of the Outcome lane.
  const narration = facetsFromObservation(observation({
    id: "slot-progress",
    cursor: 212,
    kind: "agent_message",
    summary: "The simulation slot is closed with a successful reconciliation. The recommendation slot is now the only live slot; I’m running a post-packaging check against the report links and rerunning the calculator once so the terminal evidence belongs to this final delivery slot.",
  }));
  assert.equal(narration.length, 1);
  assert.equal(narration[0].kind, "agent_expression");
  assert.deepEqual(narration[0].roles, ["rationale"]);

  // A verdict lead-in mid-message counts; a sentence merely containing the
  // word does not.
  assert.equal(
    facetsFromObservation(observation({
      id: "inline-verdict",
      kind: "agent_message",
      summary: "Completed and saved the full comparison.\n\nRecommendation: keep the current car for another year, and revisit once the battery warranty is confirmed.",
    }))[0].kind,
    "delivered_answer",
  );
  assert.deepEqual(
    facetsFromObservation(observation({
      id: "answer-mention",
      kind: "agent_message",
      summary: "I’m collecting the sources needed to answer the affordability question, because the first rent figures conflicted with the listings.",
    }))[0].roles,
    ["rationale"],
  );
});

test("a web search is never a Result, however much its queries sound like one", () => {
  // The real observation from photo-workshop-portland-v1: three TriMet queries,
  // no answers. `stops_near.html` matched the durable-result vocabulary, and the
  // search became a Result card with nothing behind it to open.
  const search = observation({
    id: "obs-codex-000033",
    cursor: 43,
    kind: "tool_call",
    summary: 'site:trimet.org/ride/stops_near.html "Montavilla Community Center" ...',
    evidenceAtoms: [{
      id: "obs-codex-000033:tool-result",
      kind: "runtime_observation",
      summary: 'site:trimet.org/ride/stops_near.html "Montavilla Community Center" ...',
    }],
    payload: {
      event: {
        item: {
          type: "web_search",
          query: 'site:trimet.org/ride/stops_near.html "Montavilla Community Center" ...',
        },
      },
    },
  });

  assert.deepEqual(facetsFromObservation(search), []);

  // A search whose queries name datasets and reports is the same case.
  assert.deepEqual(
    facetsFromObservation(observation({
      id: "obs-ons",
      cursor: 44,
      kind: "tool_call",
      summary: "site:api.ons.gov.uk dataset private rent affordability API ...",
      evidenceAtoms: [{
        id: "obs-ons:tool-result",
        kind: "runtime_observation",
        summary: "site:api.ons.gov.uk dataset private rent affordability API ...",
      }],
      payload: { event: { item: { type: "web_search" } } },
    })),
    [],
  );

  // An address in prose still must not make ordinary chatter a durable result.
  assert.deepEqual(
    facetsFromObservation(observation({
      id: "obs-curl",
      cursor: 45,
      kind: "command",
      summary: "curl https://example.org/data/report.html",
      evidenceAtoms: [{
        id: "obs-curl:command-result",
        kind: "command_result",
        summary: "curl https://example.org/data/report.html",
      }],
    })),
    [],
  );
});
