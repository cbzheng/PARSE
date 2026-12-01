import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let SemanticBatchPlanner;
let SemanticWorkerCoordinator;
let SemanticWorkerInvocationError;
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
  ({ SemanticBatchPlanner } = await vite.ssrLoadModule(
    "/src/storyline-curator/semantic-batch-planner.ts",
  ));
  ({ SemanticWorkerCoordinator, SemanticWorkerInvocationError } = await vite.ssrLoadModule(
    "/src/storyline-curator/semantic-worker-coordinator.ts",
  ));
});

after(async () => vite?.close());

function facet(id, roles = ["outcome", "rationale"]) {
  return {
    id,
    observationId: `obs-${id}`,
    cursor: 1,
    observedAt: "2026-08-05T00:00:00.000Z",
    kind: "structured_result",
    authority: "execution_result",
    summary: `Observed ${id}.`,
    roles,
    triggering: true,
  };
}

test("workers run in parallel and a schema failure is isolated to its current batch", async () => {
  const planner = new SemanticBatchPlanner({ quietPeriodMs: 0 });
  planner.ingest([facet("metrics")], 0);
  const plan = planner.plan(0);

  let releaseOutcome;
  let outcomeStarted = false;
  let rationaleStarted = false;
  let rationaleCalls = 0;
  const coordinator = new SemanticWorkerCoordinator({
    outcome: {
      async propose() {
        outcomeStarted = true;
        await new Promise((resolve) => { releaseOutcome = resolve; });
        return { protocol: "storyline-outcome-delta/v1", outcomes: ["O01"] };
      },
    },
    rationale: {
      async propose() {
        rationaleCalls += 1;
        rationaleStarted = true;
        if (rationaleCalls === 1) {
          assert.equal(outcomeStarted, true);
          releaseOutcome();
          throw new SemanticWorkerInvocationError(
            "role_schema",
            "invalid rationale schema",
          );
        }
        return { value: "later valid rationale" };
      },
    },
  });

  const cycle = await coordinator.run(plan);
  assert.equal(rationaleStarted, true);
  assert.deepEqual(cycle.accepted.map((item) => item.role), ["outcome"]);
  assert.deepEqual(cycle.failures.map((item) => [item.role, item.scope]), [
    ["rationale", "role_schema"],
  ]);
  assert.equal(cycle.health.roles.outcome.status, "healthy");
  assert.equal(cycle.health.roles.rationale.status, "schema_blocked");

  planner.settle(cycle.settlements.map((settlement) =>
    settlement.role === "rationale"
      ? { ...settlement, status: "exhausted" }
      : settlement
  ), 0);
  assert.equal(planner.snapshot().pending.outcome.length, 0);
  assert.equal(planner.snapshot().pending.rationale.length, 0);

  planner.ingest([facet("later-rationale", ["rationale"])], 10_000);
  const recovered = await coordinator.run(planner.plan(10_000));
  assert.deepEqual(recovered.skipped, []);
  assert.deepEqual(recovered.accepted.map((item) => item.role), ["rationale"]);
  assert.equal(recovered.health.roles.rationale.status, "healthy");
});

test("successful outputs are returned in Outcome then Rationale order", async () => {
  const planner = new SemanticBatchPlanner({ quietPeriodMs: 0 });
  planner.ingest([facet("comparison")], 0);
  const completed = [];
  const coordinator = new SemanticWorkerCoordinator({
    outcome: {
      async propose() {
        await new Promise((resolve) => setTimeout(resolve, 5));
        completed.push("outcome");
        return { value: "outcome" };
      },
    },
    rationale: {
      async propose() {
        completed.push("rationale");
        return { value: "rationale" };
      },
    },
  });

  const cycle = await coordinator.run(planner.plan(0));
  assert.deepEqual(completed, ["rationale", "outcome"]);
  assert.deepEqual(cycle.accepted.map((item) => item.role), ["outcome", "rationale"]);
});

test("an aborted cycle escapes without accepting or settling worker output", async () => {
  const planner = new SemanticBatchPlanner({ quietPeriodMs: 0 });
  planner.ingest([facet("abort", ["outcome"])], 0);
  const controller = new AbortController();
  let release;
  const coordinator = new SemanticWorkerCoordinator({
    outcome: {
      async propose() {
        await new Promise((resolve) => { release = resolve; });
        return { value: "too late" };
      },
    },
    rationale: { async propose() { return {}; } },
  });

  const running = coordinator.run(planner.plan(0), { signal: controller.signal });
  while (!release) await Promise.resolve();
  const deadline = new Error("semantic deadline expired");
  deadline.name = "AbortError";
  controller.abort(deadline);

  await assert.rejects(running, (error) => error === deadline);
  release();
  assert.equal(planner.snapshot().pending.outcome.length, 1);
  assert.equal(coordinator.snapshot().roles.outcome.status, "healthy");
});

test("typed transport failures preserve child invocation join metadata", async () => {
  const planner = new SemanticBatchPlanner({ quietPeriodMs: 0 });
  planner.ingest([facet("auth", ["outcome"])], 0);
  const invocation = {
    callId: "outcome-call-auth",
    requestHash: "a".repeat(64),
    model: "gpt-5.6-terra",
    reasoningEffort: "low",
    requestBytes: 10,
    promptBytes: 20,
    durationMs: 30,
  };
  const coordinator = new SemanticWorkerCoordinator({
    outcome: {
      async propose() {
        throw new SemanticWorkerInvocationError(
          "shared_fatal",
          "401 authentication failed",
          { invocation },
        );
      },
    },
    rationale: { async propose() { return {}; } },
  });

  const cycle = await coordinator.run(planner.plan(0));
  assert.equal(cycle.failures[0].scope, "shared_fatal");
  assert.deepEqual(cycle.failures[0].invocation, invocation);
});

test("shared fatal transport health blocks both roles without consuming pending work", async () => {
  const planner = new SemanticBatchPlanner({ quietPeriodMs: 0 });
  planner.ingest([facet("first")], 0);
  let outcomeCalls = 0;
  let rationaleCalls = 0;
  const coordinator = new SemanticWorkerCoordinator({
    outcome: {
      async propose() {
        outcomeCalls += 1;
        throw new SemanticWorkerInvocationError(
          "shared_fatal",
          "401 authentication failed",
        );
      },
    },
    rationale: {
      async propose() {
        rationaleCalls += 1;
        throw new Error("request timed out");
      },
    },
  });

  const failed = await coordinator.run(planner.plan(0));
  planner.settle(failed.settlements, 0);
  assert.equal(failed.health.sharedFatal.role, "outcome");
  assert.equal(planner.snapshot().pending.outcome.length, 1);
  assert.equal(planner.snapshot().pending.rationale.length, 1);

  const blocked = await coordinator.run(planner.plan(20_000));
  assert.deepEqual(blocked.skipped.map((item) => item.role), ["outcome", "rationale"]);
  assert.equal(outcomeCalls, 1);
  assert.equal(rationaleCalls, 1);
});

test("finish with context-only evidence makes zero worker calls and settles deterministically", async () => {
  const planner = new SemanticBatchPlanner();
  planner.ingest([{
    ...facet("source", ["rationale"]),
    kind: "source_context",
    triggering: false,
  }], 0);
  let calls = 0;
  const worker = {
    async propose() {
      calls += 1;
      return {};
    },
  };
  const coordinator = new SemanticWorkerCoordinator({
    outcome: worker,
    rationale: worker,
  });

  const cycle = await coordinator.run(planner.plan(1_000, { finish: true }));
  planner.settle(cycle.settlements);
  assert.equal(calls, 0);
  assert.deepEqual(cycle.accepted, []);
  assert.equal(cycle.settlements[0].status, "deterministic");
  assert.equal(planner.snapshot().pending.rationale.length, 0);
});

test("transient failure preserves work and remains retryable", async () => {
  const planner = new SemanticBatchPlanner({ quietPeriodMs: 0 });
  planner.ingest([facet("retry", ["outcome"])], 0);
  let calls = 0;
  const coordinator = new SemanticWorkerCoordinator({
    outcome: {
      async propose() {
        calls += 1;
        if (calls === 1) throw new Error("network request timed out");
        return { value: "recovered" };
      },
    },
    rationale: { async propose() { return {}; } },
  });

  const first = await coordinator.run(planner.plan(0));
  planner.settle(first.settlements, 0);
  assert.equal(first.health.roles.outcome.status, "transient_failure");
  assert.equal(planner.snapshot().pending.outcome.length, 1);

  const second = await coordinator.run(planner.plan(10_000));
  planner.settle(second.settlements, 10_000);
  assert.equal(second.accepted[0].role, "outcome");
  assert.equal(second.health.roles.outcome.status, "healthy");
  assert.equal(planner.snapshot().pending.outcome.length, 0);
});
