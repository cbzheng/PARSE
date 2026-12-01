import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let OUTCOME_EXTRACTION_PROMPT;
let OUTCOME_WORKER_SCHEMA;
let StatelessOutcomeWorker;
let OutcomeWorkerError;
let OutcomeWorkerProtocolError;
let validateOutcomeDelta;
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
  ({ OUTCOME_EXTRACTION_PROMPT } = await vite.ssrLoadModule("/src/prompts/outcome-extraction.ts"));
  ({
    OUTCOME_WORKER_SCHEMA,
    StatelessOutcomeWorker,
    OutcomeWorkerError,
    OutcomeWorkerProtocolError,
    validateOutcomeDelta,
  } = await vite.ssrLoadModule("/src/storyline-curator/outcome-worker.ts"));
});

after(async () => vite?.close());

function request() {
  const specs = [
    ["dataset", "material_product", "clean dataset", "data/clean.csv", "text/csv"],
    ["pipeline", "material_product", "reusable pipeline", "src/build.py", "text/x-python"],
    ["evaluation", "consequential_result", "persisted evaluation", "output/metrics.json", "application/json"],
    ["webpage", "material_product", "interactive report", "site/index.html", "text/html"],
  ];
  return {
    protocol: "storyline-outcome-worker/v2",
    run: { id: "run-outcomes", trigger: "quiet_window", attempt: 1, throughCursor: 40 },
    intents: [
      { id: "intent-1", summary: "Build evidence base" },
      { id: "intent-2", summary: "Deliver useful report" },
    ],
    skeleton: {
      revision: 2,
      slots: [
        { slotId: "method", label: "Method", purpose: "Build reliable evidence.", status: "in_progress" },
        { slotId: "report", label: "Report", purpose: "Present the result.", status: "planned" },
      ],
    },
    facets: specs.map(([key, facetClass, summary]) => ({
      id: `facet-${key}`,
      cursor: 40,
      summary,
      class: facetClass,
      productKey: key,
      evidenceIds: [`evidence-${key}`],
      logicalResourceIds: [`resource-thread-${key}`],
    })),
    resources: specs.map(([key, , , path, mediaType]) => ({
      logicalResourceId: `resource-thread-${key}`,
      path,
      sha256: key.padEnd(64, "0").slice(0, 64),
      mediaType,
      availability: "available",
    })),
    identityCandidates: [],
    semanticContext: [],
  };
}

function separateDelta() {
  const specs = [
    ["dataset", "Clean analytical dataset", "dataset", "structured_data", "primary", "method"],
    ["pipeline", "Reproducible data pipeline", "pipeline", "data_flow", "primary", "method"],
    ["evaluation", "Held-out model evaluation", "evaluation", "model_evaluation", "primary", "method"],
    ["webpage", "Interactive analytical report", "webpage", "interactive_surface", "primary", "report"],
  ];
  return {
    protocol: "storyline-outcome-delta/v2",
    summary: "Separated four independently inspectable work products.",
    outcomes: specs.map(([key, name, kind, template, role, slotId]) => ({
      localId: `new-${key}`,
      identityRef: "",
      name,
      result: `${name} now exists as an inspectable result.`,
      changeReason: "New evidence establishes this independently inspectable result.",
      kind,
      condition: "healthy",
      facetIds: [`facet-${key}`],
      evidenceIds: [`evidence-${key}`],
      intentIds: key === "webpage" ? ["intent-2"] : ["intent-1"],
      slotContributions: [{ slotId, text: `${name} was produced and captured.` }],
      presentation: {
        template,
        bindings: [{ role, logicalResourceId: `resource-thread-${key}` }],
      },
    })),
    identityDecisions: [],
    dispositions: specs.map(([key]) => ({
      facetId: `facet-${key}`,
      class: "outcome",
      outcomeRef: `new-${key}`,
      reason: "The facet describes an independently inspectable work product.",
    })),
    relations: [],
  };
}

function strictSchemaViolations(value, path = "schema") {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const violations = [];
  if (value.type === "object" && value.properties) {
    const required = new Set(value.required ?? []);
    const missing = Object.keys(value.properties).filter((key) => !required.has(key));
    if (missing.length > 0) violations.push(`${path}: missing required ${missing.join(", ")}`);
    if (value.additionalProperties !== false) {
      violations.push(`${path}: additionalProperties must be false`);
    }
  }
  if (("const" in value || "enum" in value) && !("type" in value)) {
    violations.push(`${path}: const/enum requires an explicit type`);
  }
  if ("oneOf" in value) {
    violations.push(`${path}: oneOf is outside the Structured Outputs subset; use anyOf`);
  }
  for (const [key, child] of Object.entries(value)) {
    if (Array.isArray(child)) {
      child.forEach((entry, index) => {
        violations.push(...strictSchemaViolations(entry, `${path}.${key}[${index}]`));
      });
    } else {
      violations.push(...strictSchemaViolations(child, `${path}.${key}`));
    }
  }
  return violations;
}

test("the Outcome response schema stays inside the strict Structured Outputs subset", () => {
  assert.deepEqual(strictSchemaViolations(OUTCOME_WORKER_SCHEMA), []);
});

test("the Outcome-only contract separates dataset, pipeline, evaluation, and webpage", () => {
  const delta = validateOutcomeDelta(separateDelta(), request());
  assert.equal(delta.outcomes.length, 4);
  assert.deepEqual(delta.outcomes.map((outcome) => outcome.kind), [
    "dataset", "pipeline", "evaluation", "webpage",
  ]);
  assert.equal(new Set(delta.outcomes.flatMap((outcome) => outcome.facetIds)).size, 4);
  // Membership is task semantics, not "is it a file": scaffolding is excluded
  // even when durable, the delivered answer is included even when it is not,
  // and the Rationale boundary still holds.
  assert.match(OUTCOME_EXTRACTION_PROMPT, /distinguishable part of what the user asked for/i);
  assert.match(OUTCOME_EXTRACTION_PROMPT, /they are not what Outcomes are/i);
  assert.match(OUTCOME_EXTRACTION_PROMPT, /no task meaning is not an Outcome even when it is a durable file/i);
  assert.match(OUTCOME_EXTRACTION_PROMPT, /Outcome can exist without a file/i);
  assert.match(OUTCOME_EXTRACTION_PROMPT, /never invent a file, path, or resource/i);
  assert.match(OUTCOME_EXTRACTION_PROMPT, /bare decision.*remains a Rationale/i);
  // Scaffolding is dropped through the one disposition the schema allows for
  // material work; "context" or "routine" there fails canonical validation.
  assert.match(OUTCOME_EXTRACTION_PROMPT, /unresolved disposition/i);
  assert.match(OUTCOME_EXTRACTION_PROMPT, /takes the outcome disposition/i);
  // Several files may be one Result; the guard against swallowing the board is
  // that adjacency is never the reason.
  assert.match(OUTCOME_EXTRACTION_PROMPT, /parts of one thing the user asked for/i);
  assert.match(OUTCOME_EXTRACTION_PROMPT, /never because they arrived together/i);
  assert.match(OUTCOME_EXTRACTION_PROMPT, /one product key belongs to one Outcome/i);
  assert.match(OUTCOME_EXTRACTION_PROMPT, /shares a productKey with an existing product.*not a new/i);
  assert.match(OUTCOME_EXTRACTION_PROMPT, /call no tools/i);
  assert.match(OUTCOME_EXTRACTION_PROMPT, /general-public reader with no technical background/i);
  assert.match(OUTCOME_EXTRACTION_PROMPT, /plain, concrete, self-contained language/i);
  // Presentation no longer classifies a template; bindings carry a generic role.
  const presentation = OUTCOME_WORKER_SCHEMA.properties.outcomes.items.properties.presentation;
  assert.equal(presentation.properties.template, undefined);
  assert.deepEqual(presentation.properties.bindings.items.properties.role.enum, ["primary", "supporting"]);
  // The extraction call binds files; it does not author representations.
  assert.equal(OUTCOME_WORKER_SCHEMA.properties.outcomes.items.properties.representations, undefined);
});

test("Outcome relations preserve a bounded local production chain", () => {
  const req = request();
  const delta = separateDelta();
  delta.relations = [{
    fromOutcomeRef: "new-pipeline",
    toOutcomeRef: "new-dataset",
    role: "produces",
    summary: "The reusable pipeline writes the cleaned analytical dataset.",
    evidenceIds: ["evidence-pipeline"],
  }, {
    fromOutcomeRef: "new-dataset",
    toOutcomeRef: "new-webpage",
    role: "composes",
    summary: "The cleaned dataset supplies the interactive analytical report.",
    evidenceIds: ["evidence-webpage"],
  }];

  const validated = validateOutcomeDelta(delta, req);
  assert.deepEqual(validated.relations.map((item) => item.role), ["produces", "composes"]);
});

test("a malformed Outcome connection hint is dropped without rolling back valid entities", () => {
  const delta = separateDelta();
  delta.relations = [{
    fromOutcomeRef: "missing-outcome",
    toOutcomeRef: "new-dataset",
    role: "produces",
    summary: "An invalid hint must not erase the entity delta.",
    evidenceIds: ["evidence-dataset"],
  }];
  const validated = validateOutcomeDelta(delta, request());
  assert.equal(validated.outcomes.length, delta.outcomes.length);
  assert.deepEqual(validated.relations, []);
  assert.ok(validated.relationDiagnostics.some((message) => /unknown/.test(message)));
});

test("one Outcome may span several products, because a Result can be several files", () => {
  const delta = separateDelta();
  delta.outcomes = [{
    ...delta.outcomes[0],
    facetIds: ["facet-dataset", "facet-pipeline", "facet-evaluation", "facet-webpage"],
    evidenceIds: ["evidence-dataset", "evidence-pipeline", "evidence-evaluation", "evidence-webpage"],
  }];
  delta.dispositions = delta.dispositions.map((disposition) => ({
    ...disposition,
    outcomeRef: "new-dataset",
  }));

  // Grouping is the model's call now: forty notes about one venue are one
  // thing the user asked for, and this used to be torn back into one card per
  // file whatever the model said.
  const validated = validateOutcomeDelta(delta, request());
  assert.deepEqual(validated.outcomes.map((outcome) => outcome.localId), ["new-dataset"]);
  assert.deepEqual(validated.outcomes[0].facetIds, [
    "facet-dataset", "facet-pipeline", "facet-evaluation", "facet-webpage",
  ]);
  assert.deepEqual(validated.outcomes[0].evidenceIds, [
    "evidence-dataset", "evidence-pipeline", "evidence-evaluation", "evidence-webpage",
  ]);
  assert.deepEqual(
    validated.dispositions.filter((item) => item.class === "unresolved").map((item) => item.facetId),
    [],
    "nothing is released for spanning products any more",
  );
  assert.deepEqual(validated.relationDiagnostics ?? [], []);
});

test("two proposals over one product identity become one Outcome", () => {
  const req = request();
  req.facets.push({
    id: "facet-dataset-schema",
    cursor: 40,
    summary: "dataset schema",
    class: "material_product",
    productKey: "dataset",
    evidenceIds: ["evidence-dataset-schema"],
    logicalResourceIds: ["resource-thread-dataset"],
  });
  const delta = separateDelta();
  delta.outcomes.push({
    ...delta.outcomes[0],
    localId: "new-dataset-schema",
    facetIds: ["facet-dataset-schema"],
    evidenceIds: ["evidence-dataset-schema"],
  });
  delta.dispositions.push({
    facetId: "facet-dataset-schema",
    class: "outcome",
    outcomeRef: "new-dataset-schema",
    reason: "The schema is material evidence for the same dataset product.",
  });
  const validated = validateOutcomeDelta(delta, req);
  assert.deepEqual(
    validated.outcomes.map((outcome) => outcome.localId),
    ["new-dataset", "new-pipeline", "new-evaluation", "new-webpage"],
    "the second proposal over one product folds into the first",
  );
  assert.deepEqual(validated.outcomes[0].facetIds, ["facet-dataset", "facet-dataset-schema"]);
  assert.deepEqual(
    validated.dispositions.find((item) => item.facetId === "facet-dataset-schema"),
    {
      facetId: "facet-dataset-schema",
      class: "outcome",
      outcomeRef: "new-dataset",
      reason: "The schema is material evidence for the same dataset product.",
    },
  );
  assert.ok(validated.relationDiagnostics.some((message) =>
    /Merged proposed Outcome new-dataset-schema into new-dataset/.test(message)
  ));
});

test("a relation whose two ends merged into one Outcome is dropped, not self-asserted", () => {
  const req = request();
  req.facets.push({
    id: "facet-dataset-schema",
    cursor: 40,
    summary: "dataset schema",
    class: "material_product",
    productKey: "dataset",
    evidenceIds: ["evidence-dataset-schema"],
    logicalResourceIds: ["resource-thread-dataset"],
  });
  const delta = separateDelta();
  delta.outcomes.push({
    ...delta.outcomes[0],
    localId: "new-dataset-schema",
    facetIds: ["facet-dataset-schema"],
    evidenceIds: ["evidence-dataset-schema"],
  });
  delta.dispositions.push({
    facetId: "facet-dataset-schema",
    class: "outcome",
    outcomeRef: "new-dataset-schema",
    reason: "The schema is material evidence for the same dataset product.",
  });
  delta.relations = [{
    fromOutcomeRef: "new-dataset-schema",
    toOutcomeRef: "new-dataset",
    role: "composes",
    summary: "The schema describes the dataset.",
    evidenceIds: ["evidence-dataset"],
  }, {
    fromOutcomeRef: "new-pipeline",
    toOutcomeRef: "new-dataset-schema",
    role: "produces",
    summary: "The pipeline writes the schema alongside the dataset.",
    evidenceIds: ["evidence-pipeline"],
  }];

  const validated = validateOutcomeDelta(delta, req);
  assert.deepEqual(
    validated.relations.map((item) => [item.fromOutcomeRef, item.toOutcomeRef]),
    [["new-pipeline", "new-dataset"]],
    "the surviving link follows the absorbing Outcome; the self-link is dropped",
  );
});

test("a facet no Outcome claims still needs its own stated disposition", () => {
  const req = request();
  req.facets.push({
    id: "facet-scratch",
    cursor: 40,
    summary: "temporary working file",
    class: "context",
    evidenceIds: ["evidence-scratch"],
    logicalResourceIds: [],
  });
  const delta = separateDelta();
  // Coverage of unclaimed work is the model's judgement and stays enforced;
  // only the bookkeeping for a facet an Outcome already claims is repaired.
  assert.throws(
    () => validateOutcomeDelta(delta, req),
    (error) => error instanceof OutcomeWorkerProtocolError
      && error.validationErrors.some((message) => /facet-scratch.*exactly one disposition/.test(message)),
  );
});

test("the disposition for a facet an Outcome claims is stated rather than failed", () => {
  const delta = separateDelta();
  delta.dispositions.pop();
  const validated = validateOutcomeDelta(delta, request());
  assert.deepEqual(
    validated.dispositions.find((item) => item.facetId === "facet-webpage"),
    {
      facetId: "facet-webpage",
      class: "outcome",
      outcomeRef: "new-webpage",
      reason: "Recorded as part of this result.",
    },
  );
});

test("a decision cannot cross the Outcome contract as a semantic kind", () => {
  const delta = separateDelta();
  delta.outcomes[0].kind = "decision";
  assert.throws(
    () => validateOutcomeDelta(delta, request()),
    (error) => error instanceof OutcomeWorkerProtocolError
      && error.validationErrors.some((message) => /decisions and findings are Rationales/.test(message)),
  );
});

test("one Outcome has at most one current delivery Slot", () => {
  const delta = separateDelta();
  delta.outcomes[0].slotContributions.push({
    slotId: "report",
    text: "The same product must not be duplicated into another Slot.",
  });
  assert.throws(
    () => validateOutcomeDelta(delta, request()),
    (error) => error instanceof OutcomeWorkerProtocolError
      && error.validationErrors.some((message) => /at most one Slot/.test(message)),
  );
});

test("existing Outcomes require an explicit unchanged decision when new evidence is unrelated", () => {
  const req = request();
  req.identityCandidates = [{
    id: "outcome-0001",
    name: "Prior model card",
    kind: "report",
    latestResult: "The prior report remains available.",
    currentSlotId: "report",
    productKeys: ["prior-report"],
  }];
  const delta = separateDelta();
  delta.identityDecisions = [{
    identityRef: "outcome-0001",
    action: "unchanged",
    reason: "This batch contains no evidence that revises or removes the prior report.",
    evidenceIds: [],
  }];
  assert.equal(validateOutcomeDelta(delta, req).identityDecisions[0].action, "unchanged");
  delta.identityDecisions = [];
  assert.throws(
    () => validateOutcomeDelta(delta, req),
    (error) => error instanceof OutcomeWorkerProtocolError
      && error.validationErrors.some((message) => /exactly one decision/.test(message)),
  );
});

test("the Worker freezes its request and returns only validated semantic bindings", async () => {
  let invocation;
  const worker = new StatelessOutcomeWorker(async (candidate) => {
      invocation = candidate;
      return {
        output: separateDelta(),
        trace: [{ type: "agent_message", text: "Outcome delta returned." }],
        metadata: { forkTurns: "none", childId: "outcome-child" },
      };
  });
  const delta = await worker.propose(request());
  assert.equal(delta.outcomes.length, 4);
  assert.equal(Object.isFrozen(invocation.request), true);
  assert.equal(Object.isFrozen(invocation.request.facets), true);
  assert.equal(Object.isFrozen(invocation.request.facets[0]), true);
  assert.equal("rows" in invocation.request.resources[0], false);
  assert.equal("content" in invocation.request.resources[0], false);
});

test("the stateless Outcome child cannot use tools", async () => {
  const worker = new StatelessOutcomeWorker(async () => ({
    output: separateDelta(),
    trace: [{ type: "tool_call", name: "read_file" }],
    metadata: { forkTurns: "none" },
  }));
  await assert.rejects(
    () => worker.propose(request()),
    (error) => error instanceof OutcomeWorkerError && error.code === "tool_call_detected",
  );
});

test("material facets may remain unresolved but cannot be dismissed as context", () => {
  const req = request();
  const delta = separateDelta();
  delta.outcomes = delta.outcomes.slice(1);
  delta.dispositions[0] = {
    facetId: "facet-dataset",
    class: "unresolved",
    reason: "The available evidence does not establish a stable dataset identity.",
  };
  assert.equal(validateOutcomeDelta(delta, req).dispositions[0].class, "unresolved");

  delta.dispositions[0] = {
    facetId: "facet-dataset",
    class: "context",
    reason: "Ignore it.",
  };
  assert.throws(
    () => validateOutcomeDelta(delta, req),
    (error) => error instanceof OutcomeWorkerProtocolError
      && error.validationErrors.some((message) => /must be an Outcome or unresolved/.test(message)),
  );
});

test("an Outcome named from the index is accepted and must be ruled on", () => {
  // With candidates alone the reachable set was the eight most recent Outcomes,
  // so in a long research run the fifth note about a venue could not name the
  // card holding the first four and had to start another one.
  const req = request();
  req.outcomeIndex = [{
    id: "outcome-0031",
    name: "Shedd Aquarium",
    kind: "dataset",
    paths: ["sources/shedd_accessibility.md", "sources/shedd_policies.md"],
  }];
  const namingIndex = () => {
    const delta = separateDelta();
    delta.outcomes = [{ ...delta.outcomes[0], identityRef: "outcome-0031" }];
    delta.dispositions = delta.dispositions.map((disposition, index) => index === 0
      ? disposition
      : { facetId: disposition.facetId, class: "unresolved", reason: "Left for a later cycle." });
    return delta;
  };

  const delta = namingIndex();
  delta.identityDecisions = [{
    identityRef: "outcome-0031",
    action: "revise",
    reason: "A fourth note joins what the run already recorded about this venue.",
    evidenceIds: ["evidence-dataset"],
  }];
  const validated = validateOutcomeDelta(delta, req);
  assert.equal(validated.outcomes[0].identityRef, "outcome-0031");

  // Reaching for an index entry puts it in play, so it is ruled on like any
  // candidate; the entries the response left alone are not.
  assert.throws(
    () => validateOutcomeDelta(namingIndex(), req),
    (error) => error.validationErrors.some((message) =>
      /outcome-0031 is revised but has no decision/.test(message)
    ),
  );

  // An id in neither list is still not addressable.
  const unknown = namingIndex();
  unknown.outcomes = [{ ...unknown.outcomes[0], identityRef: "outcome-9999" }];
  assert.throws(
    () => validateOutcomeDelta(unknown, req),
    (error) => error.validationErrors.some((message) =>
      /identityRef is not a known Outcome/.test(message)
    ),
  );
});
