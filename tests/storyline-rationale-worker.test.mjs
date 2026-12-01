import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let createRationaleSignals;
let RATIONALE_DELTA_PROTOCOL;
let RATIONALE_WORKER_PROTOCOL;
let RationaleWorkerError;
let StatelessRationaleWorker;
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
  ({ createRationaleSignals } = await vite.ssrLoadModule(
    "/src/storyline-curator/rationale-signals.ts",
  ));
  ({
    RATIONALE_DELTA_PROTOCOL,
    RATIONALE_WORKER_PROTOCOL,
    RationaleWorkerError,
    StatelessRationaleWorker,
  } = await vite.ssrLoadModule("/src/storyline-curator/rationale-worker.ts"));
});

after(async () => vite?.close());

function structuredSignals() {
  return createRationaleSignals([{
    sourceId: "resource:district-results",
    observationId: "obs-results",
    cursor: 24,
    authority: "execution_result",
    evidenceIds: ["atom-results"],
    facets: [
      {
        key: "association",
        claimKey: "weak-association",
        role: "claim",
        summary: "Vulnerability and service supply have a weak observed association.",
      },
      {
        key: "coverage",
        claimKey: "coverage-gap",
        role: "claim",
        summary: "Several high-vulnerability districts have no nearby service coverage.",
      },
      {
        key: "exceptions",
        claimKey: "priority-exceptions",
        role: "claim",
        summary: "Five priority districts are missed by the simple vulnerability threshold.",
      },
      {
        key: "timing",
        claimKey: "outreach-timing",
        role: "claim",
        summary: "Forecast thresholds move the recommended outreach window earlier.",
      },
      {
        key: "limitation",
        claimKey: "proxy-limitation",
        role: "claim",
        summary: "District averages cannot establish household-level unmet need.",
      },
    ],
  }]);
}

function request(signals = structuredSignals()) {
  return {
    protocol: RATIONALE_WORKER_PROTOCOL,
    run: {
      id: "run-rationale",
      trigger: "semantic_quiet_window",
      attempt: 1,
      throughCursor: 24,
    },
    intents: [{ id: "intent-1", summary: "Target heat outreach" }],
    skeleton: {
      revision: 2,
      slots: [{
        id: "findings",
        label: "Operational targeting findings",
        purpose: "Explain who and when to prioritize.",
        status: "in_progress",
      }],
    },
    signals,
    identityCandidates: [],
    semanticContext: [],
    priorValidationErrors: [],
  };
}

function rationaleFrom(signal, overrides = {}) {
  const localId = overrides.localId ?? signal.claimKey;
  const statement = overrides.statement
    ?? `${overrides.summary ?? signal.summary} ${overrides.taskEffect ?? "This changes what the task must account for."}`;
  const {
    category: _category,
    summary: _summary,
    taskEffect: _taskEffect,
    ...safeOverrides
  } = overrides;
  return {
    localId,
    identityRef: "",
    title: signal.claimKey.split("-").map(capitalize).join(" "),
    statement,
    changeReason: "New evidence establishes or materially changes this rationale.",
    primarySignalId: safeOverrides.primarySignalId ?? signal.id,
    signalIds: [signal.id],
    intentIds: ["intent-1"],
    slots: [{
      slotId: "findings",
      slotContribution: "The targeting rationale now accounts for this independently reviewable finding.",
    }],
    ...safeOverrides,
  };
}

function outputFor(rationales, signals, dispositionOverrides = {}) {
  const rationaleBySignal = new Map(
    rationales.flatMap((rationale) => rationale.signalIds.map((id) => [id, rationale])),
  );
  return {
    protocol: RATIONALE_DELTA_PROTOCOL,
    summary: "Separated the observable reasons that shaped the task.",
    rationales,
    identityDecisions: rationales
      .filter((rationale) => rationale.identityRef)
      .map((rationale) => ({
        identityRef: rationale.identityRef,
        action: "revise",
        reason: rationale.changeReason,
        signalIds: rationale.signalIds,
      })),
    dispositions: signals.map((signal) => {
      const rationale = rationaleBySignal.get(signal.id);
      return {
        signalId: signal.id,
        disposition: rationale ? "rationale" : "context",
        rationaleRef: rationale ? rationale.identityRef || rationale.localId : "",
        note: rationale
          ? "This signal establishes the independently auditable Rationale."
          : "This signal is relevant context but does not establish a Rationale.",
        ...(dispositionOverrides[signal.id] ?? {}),
      };
    }),
    relations: [],
  };
}

test("one structured source becomes stable independently dispositionable signals", () => {
  const first = structuredSignals();
  const changedWording = createRationaleSignals([{
    sourceId: "resource:district-results",
    observationId: "obs-results-revised",
    cursor: 40,
    authority: "execution_result",
    evidenceIds: ["atom-results-revised"],
    facets: [
      { key: "association", claimKey: "weak-association", role: "claim", summary: "The association remains weak after review." },
      { key: "coverage", claimKey: "coverage-gap", role: "claim", summary: "The checked coverage gap remains." },
      { key: "exceptions", claimKey: "priority-exceptions", role: "claim", summary: "Priority exceptions remain visible." },
      { key: "timing", claimKey: "outreach-timing", role: "claim", summary: "The earlier timing recommendation remains." },
      { key: "limitation", claimKey: "proxy-limitation", role: "claim", summary: "The proxy limitation remains material." },
    ],
  }]);

  assert.equal(first.length, 5);
  assert.equal(new Set(first.map((signal) => signal.id)).size, 5);
  assert.deepEqual(first.map((signal) => signal.id), changedWording.map((signal) => signal.id));
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first[0]), true);
});

test("the tool-free seam derives attribution and evidence from corroborating signals", async () => {
  const signals = createRationaleSignals([
    {
      sourceId: "trace:agent-evaluation-choice",
      observationId: "obs-agent-choice",
      cursor: 10,
      authority: "agent_expression",
      evidenceIds: [],
      facets: [{
        key: "chronological-split",
        claimKey: "evaluation-split",
        role: "claim",
        summary: "The Agent chose chronological holdouts to avoid future leakage.",
      }],
    },
    {
      sourceId: "validation:evaluation-split",
      observationId: "obs-validation",
      cursor: 18,
      authority: "execution_result",
      evidenceIds: ["atom-validation"],
      facets: [{
        key: "chronological-split",
        claimKey: "evaluation-split",
        role: "support",
        summary: "The validation result demonstrates leakage under random splitting.",
      }],
    },
  ]);
  let frozenChildRequest;
  const proposed = {
    localId: "leakage-safe-evaluation",
    identityRef: "",
    title: "Use chronological evaluation",
    statement: "Random splitting leaks future demand conditions, so model selection now uses only chronological pre-holdout observations.",
    changeReason: "Validation evidence changes the evaluation method.",
    primarySignalId: signals[0].id,
    signalIds: signals.map((signal) => signal.id),
    intentIds: ["intent-1"],
    slots: [{
      slotId: "findings",
      slotContribution: "Evaluation choices now reflect the observed leakage risk.",
    }],
  };
  const worker = new StatelessRationaleWorker({
    runChild: async (childRequest) => {
      frozenChildRequest = childRequest;
      return {
        output: outputFor([proposed], signals),
        trace: [{ type: "agent_message", text: "Returned a bounded Rationale delta." }],
        metadata: { forkTurns: "none", childId: "rationale-child-1", model: "gpt-5.6-terra" },
      };
    },
  });

  const delta = await worker.propose(request(signals));
  assert.equal(frozenChildRequest.forkTurns, "none");
  assert.equal(Object.isFrozen(frozenChildRequest), true);
  assert.equal(Object.isFrozen(frozenChildRequest.request), true);
  assert.match(frozenChildRequest.instructions, /consequential reason, assumption, decision, constraint, or uncertainty/i);
  assert.match(frozenChildRequest.instructions, /private chain-of-thought/i);
  assert.match(frozenChildRequest.instructions, /strengthens, qualifies, corrects, or reverses/i);
  assert.match(frozenChildRequest.instructions, /sequencing narration with no judgment in it is routine/i);
  assert.match(frozenChildRequest.instructions, /changed what the Agent did next or what a result means for the user/i);
  assert.match(frozenChildRequest.instructions, /rationaleRef must be the empty string/i);
  assert.match(frozenChildRequest.instructions, /general-public reader with no technical background/i);
  assert.match(frozenChildRequest.instructions, /plain, concrete, self-contained language/i);
  assert.equal(frozenChildRequest.responseSchema.properties.protocol.const, RATIONALE_DELTA_PROTOCOL);
  assert.doesNotMatch(JSON.stringify(frozenChildRequest.responseSchema), /evidenceIds|attribution/);
  assert.equal(delta.rationales[0].attribution, "corroborated");
  assert.deepEqual(delta.rationales[0].traceObservationIds, ["obs-agent-choice", "obs-validation"]);
  assert.deepEqual(delta.rationales[0].evidenceIds, ["atom-validation"]);
  assert.equal(delta.rationales[0].slots[0].slotContribution, proposed.slots[0].slotContribution);
  assert.equal(Object.isFrozen(delta), true);
});

test("an Agent expression records declared metacognition without factual corroboration", async () => {
  const signals = createRationaleSignals([{
    sourceId: "trace:agent-prioritization",
    observationId: "obs-agent-prioritization",
    cursor: 15,
    authority: "agent_expression",
    evidenceIds: [],
    facets: [{
      key: "prioritize-coverage",
      claimKey: "prioritize-coverage",
      role: "claim",
      summary: "The Agent chose to prioritize coverage gaps over a citywide average.",
    }],
  }]);
  const rationale = rationaleFrom(signals[0], {
    localId: "prioritize-coverage",
    category: "decision",
    title: "Prioritize coverage gaps",
    summary: "The Agent chose district coverage gaps as the actionable comparison.",
    taskEffect: "Subsequent work compares district-level access rather than only citywide averages.",
  });
  const worker = new StatelessRationaleWorker({
    runChild: async () => ({
      output: outputFor([rationale], signals),
      trace: [{ type: "agent_message", text: "Returned an Agent-declared Rationale." }],
      metadata: { forkTurns: "none" },
    }),
  });

  const delta = await worker.propose(request(signals));
  assert.equal(delta.rationales[0].attribution, "agent_declared");
  assert.deepEqual(delta.rationales[0].evidenceIds, []);
  assert.deepEqual(delta.rationales[0].traceObservationIds, ["obs-agent-prioritization"]);
});

test("off-plan metacognition remains a Rationale without a forced Skeleton slot", async () => {
  const [signal] = createRationaleSignals([{
    sourceId: "trace:off-plan-constraint",
    observationId: "obs-off-plan-constraint",
    cursor: 16,
    authority: "agent_expression",
    evidenceIds: [],
    facets: [{
      key: "unexpected-access-limit",
      claimKey: "unexpected-access-limit",
      role: "claim",
      summary: "The Agent found an access constraint outside its declared delivery structure.",
    }],
  }]);
  const proposed = rationaleFrom(signal, {
    localId: "off-plan-access-limit",
    category: "constraint",
    title: "Unexpected access limit",
    slots: [],
  });
  const worker = new StatelessRationaleWorker({
    runChild: async () => ({
      output: outputFor([proposed], [signal]),
      trace: [{ type: "agent_message", text: "Returned off-plan metacognition." }],
      metadata: { forkTurns: "none", childId: "rationale-off-plan", model: "gpt-5.6-terra" },
    }),
  });

  const delta = await worker.propose(request([signal]));
  assert.deepEqual(delta.rationales[0].slots, []);
  assert.equal(delta.rationales[0].attribution, "agent_declared");
});

test("one Rationale has at most one current delivery Slot", async () => {
  const [signal] = structuredSignals();
  const proposed = rationaleFrom(signal);
  proposed.slots.push({
    slotId: "another-slot",
    slotContribution: "The same judgment must not be duplicated across Slots.",
  });
  const worker = new StatelessRationaleWorker({
    runChild: async () => ({
      output: outputFor([proposed], [signal]),
      trace: [{ type: "agent_message", text: "Returned a duplicate Slot attachment." }],
      metadata: { forkTurns: "none" },
    }),
  });
  await assert.rejects(
    worker.propose(request([signal])),
    (error) => error instanceof RationaleWorkerError
      && error.code === "invalid_delta"
      && /at most one Slot/.test(error.message),
  );
});

test("multi-facet evidence produces separate independently auditable Rationales", async () => {
  const signals = structuredSignals();
  const rationales = signals.map((signal) => rationaleFrom(signal));
  const worker = new StatelessRationaleWorker({
    runChild: async () => ({
      output: outputFor(rationales, signals),
      trace: [{ type: "agent_message", text: "Returned five Rationales." }],
      metadata: { forkTurns: "none" },
    }),
  });

  const delta = await worker.propose(request(signals));
  assert.equal(delta.rationales.length, 5);
  assert.equal(delta.dispositions.length, 5);
  assert.deepEqual(
    delta.rationales.map((rationale) => rationale.signalIds.length),
    [1, 1, 1, 1, 1],
  );
});

test("one Rationale cannot swallow facets with independent claim identities", async () => {
  const signals = structuredSignals().slice(0, 2);
  const combined = rationaleFrom(signals[0], {
    localId: "combined-district-finding",
    signalIds: signals.map((signal) => signal.id),
  });
  const worker = new StatelessRationaleWorker({
    runChild: async () => ({
      output: outputFor([combined], signals),
      trace: [{ type: "agent_message", text: "Returned one coarse Rationale." }],
      metadata: { forkTurns: "none" },
    }),
  });

  await assert.rejects(
    worker.propose(request(signals)),
    (error) => error instanceof RationaleWorkerError
      && error.code === "invalid_delta"
      && /independently reviewable claim-role signals/i.test(error.message),
  );
});

test("one primary claim may use independently keyed support evidence", async () => {
  const signals = createRationaleSignals([
    {
      sourceId: "trace:method-choice",
      observationId: "obs-method-choice",
      cursor: 20,
      authority: "agent_expression",
      evidenceIds: [],
      facets: [{
        key: "choose-corridors",
        claimKey: "corridor-method",
        role: "claim",
        summary: "The Agent chose corridor-level prioritization because district averages obscure local exposure.",
      }],
    },
    {
      sourceId: "resource:corridor-checks",
      observationId: "obs-corridor-checks",
      cursor: 21,
      authority: "execution_result",
      evidenceIds: ["atom-corridor-table"],
      facets: [{
        key: "table-row",
        claimKey: "resource:corridor-checks:row-4",
        role: "support",
        summary: "The persisted comparison shows materially different exposure within one district.",
      }],
    },
  ]);
  const proposed = rationaleFrom(signals[0], {
    localId: "corridor-prioritization",
    signalIds: signals.map((signal) => signal.id),
  });
  const worker = new StatelessRationaleWorker({
    runChild: async () => ({
      output: outputFor([proposed], signals),
      trace: [{ type: "agent_message", text: "Used one claim and one support signal." }],
      metadata: { forkTurns: "none" },
    }),
  });

  const delta = await worker.propose(request(signals));
  assert.equal(delta.rationales.length, 1);
  assert.equal(delta.rationales[0].primarySignalId, signals[0].id);
  assert.deepEqual(delta.rationales[0].evidenceIds, ["atom-corridor-table"]);
});

test("repair accepts valid candidates while preserving an invalid candidate as unresolved", async () => {
  const signals = structuredSignals().slice(0, 2);
  const valid = rationaleFrom(signals[0]);
  const invalid = rationaleFrom(signals[1], {
    localId: "invalid-support-primary",
    primarySignalId: "not-a-supplied-signal",
  });
  const repairRequest = request(signals);
  repairRequest.run.attempt = 2;
  const worker = new StatelessRationaleWorker({
    runChild: async () => ({
      output: outputFor([valid, invalid], signals),
      trace: [{ type: "agent_message", text: "Returned one valid and one invalid candidate." }],
      metadata: { forkTurns: "none" },
    }),
  });

  const delta = await worker.propose(repairRequest);
  assert.deepEqual(delta.rationales.map((item) => item.localId), [valid.localId]);
  assert.equal(
    delta.dispositions.find((item) => item.signalId === signals[1].id).disposition,
    "unresolved",
  );
  assert.match(delta.summary, /preserved 1 rejected candidate/i);
});

test("Rationale output can preserve one-hop Outcome provenance", async () => {
  const [signal] = createRationaleSignals([{
    sourceId: "trace:interpret-evaluation",
    observationId: "obs-interpret-evaluation",
    cursor: 31,
    authority: "agent_expression",
    evidenceIds: ["atom-evaluation"],
    facets: [{
      key: "prefer-robust-model",
      claimKey: "prefer-robust-model",
      role: "claim",
      summary: "The Agent retained the simpler model because the persisted stress test exposed instability.",
    }],
  }]);
  const req = request([signal]);
  req.semanticContext = [{
    entityKind: "outcome",
    entityId: "outcome-evaluation",
    revisionId: "outcome-evaluation-revision-2",
    title: "Model stress test",
    summary: "The sensitivity run exposes unstable rankings.",
  }];
  const proposed = rationaleFrom(signal, { localId: "robust-model-choice" });
  const output = outputFor([proposed], [signal]);
  output.relations = [{
    kind: "outcome_informs_rationale",
    fromRef: "outcome-evaluation",
    toRef: proposed.localId,
    role: "informs",
    summary: "The persisted stress test changed the model choice.",
    signalIds: [signal.id],
  }];
  const worker = new StatelessRationaleWorker({
    runChild: async () => ({
      output,
      trace: [{ type: "agent_message", text: "Recorded local provenance." }],
      metadata: { forkTurns: "none" },
    }),
  });

  const delta = await worker.propose(req);
  assert.equal(delta.relations[0].kind, "outcome_informs_rationale");
  assert.equal(delta.relations[0].toRef, proposed.localId);
});

test("a malformed Rationale connection hint is dropped without rolling back valid entities", async () => {
  const signal = structuredSignals()[0];
  const req = request([signal]);
  const proposed = rationaleFrom(signal);
  const output = outputFor([proposed], [signal]);
  output.relations = [{
    kind: "outcome_informs_rationale",
    fromRef: "missing-outcome",
    toRef: proposed.localId,
    role: "informs",
    summary: "Invalid provisional hint.",
    signalIds: [signal.id],
  }];
  const worker = new StatelessRationaleWorker({
    runChild: async () => ({ output, trace: [], metadata: { forkTurns: "none" } }),
  });
  const delta = await worker.propose(req);
  assert.equal(delta.rationales.length, 1);
  assert.deepEqual(delta.relations, []);
  assert.ok(delta.relationDiagnostics.some((message) => /incompatible/.test(message)));
});

test("every signal requires exactly one explicit disposition", async () => {
  const signals = structuredSignals().slice(0, 2);
  const output = outputFor([rationaleFrom(signals[0])], signals);
  output.dispositions.pop();
  const worker = new StatelessRationaleWorker({
    runChild: async () => ({
      output,
      trace: [{ type: "agent_message", text: "Omitted one signal." }],
      metadata: { forkTurns: "none" },
    }),
  });

  await assert.rejects(
    worker.propose(request(signals)),
    (error) => error instanceof RationaleWorkerError
      && error.code === "invalid_delta"
      && /not dispositioned/i.test(error.message),
  );
});

test("an identity revision reuses the supplied identity while preserving local evidence", async () => {
  const signal = structuredSignals()[0];
  const input = request([signal]);
  input.identityCandidates = [{
    id: "rationale-0001",
    code: "R01",
    title: "Weak supply association",
    statement: "The weak association means targeting must use more than vulnerability alone.",
    currentSlotId: "findings",
  }];
  const revised = rationaleFrom(signal, {
    localId: "weak-association-revision",
    identityRef: "rationale-0001",
    summary: "The sensitivity check confirms the association remains weak.",
  });
  const worker = new StatelessRationaleWorker({
    runChild: async () => ({
      output: outputFor([revised], [signal]),
      trace: [{ type: "agent_message", text: "Revised R01." }],
      metadata: { forkTurns: "none" },
    }),
  });

  const delta = await worker.propose(input);
  assert.equal(delta.rationales[0].identityRef, "rationale-0001");
  assert.equal(delta.dispositions[0].rationaleRef, "rationale-0001");
  assert.equal(delta.rationales[0].attribution, "curator_inferred");
});

test("the Rationale child is rejected if it uses a tool", async () => {
  const signals = structuredSignals().slice(0, 1);
  const worker = new StatelessRationaleWorker({
    runChild: async () => ({
      output: outputFor([rationaleFrom(signals[0])], signals),
      trace: [{ type: "item.completed", item: { type: "command_execution", command: "pwd" } }],
      metadata: { forkTurns: "none" },
    }),
  });

  await assert.rejects(
    worker.propose(request(signals)),
    (error) => error instanceof RationaleWorkerError && error.code === "tool_call_detected",
  );
});

function capitalize(value) {
  return `${value[0].toUpperCase()}${value.slice(1)}`;
}
