import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

let createCodexExecOutcomeRunChild;
let createCodexExecRationaleRunChild;
let runSemanticWorkerProcess;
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
  ({
    createCodexExecOutcomeRunChild,
    createCodexExecRationaleRunChild,
    runSemanticWorkerProcess,
  } = await vite.ssrLoadModule(
    "/src/storyline-curator/codex-exec-semantic-workers.ts",
  ));
  ({ SemanticWorkerInvocationError } = await vite.ssrLoadModule(
    "/src/storyline-curator/semantic-worker-coordinator.ts",
  ));
});

after(async () => vite?.close());

function frozen(role, attempt = 1) {
  return {
    protocol: `storyline-${role}-worker/v1`,
    forkTurns: "none",
    instructions: `${role} contract only`,
    responseSchema: {
      type: "object",
      additionalProperties: false,
      required: ["marker"],
      properties: { marker: { type: "string" } },
    },
    request: {
      protocol: `storyline-${role}-worker/v1`,
      run: {
        id: "dual-worker-run",
        trigger: "quiet_period",
        attempt,
        throughCursor: 14,
      },
      facets: [],
    },
  };
}

function success(role, childId) {
  const output = JSON.stringify({ marker: role });
  return {
    exitCode: 0,
    stdout: [
      JSON.stringify({ type: "thread.started", thread_id: childId }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: output },
      }),
      JSON.stringify({ type: "turn.completed", usage: {} }),
    ].join("\n") + "\n",
    stderr: "",
  };
}

test("Outcome and Rationale use isolated prompts, schemas, calls, and audit logs", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "storyline-dual-workers-"));
  const calls = [];
  const makeOptions = (role) => ({
    workingDirectory: path.join(root, `${role}-workspace`),
    callsDirectory: path.join(root, `${role}-calls`),
    auditPath: path.join(root, `${role}-audit.jsonl`),
    runProcess: async (request) => {
      calls.push({ role, request });
      return success(role, `${role}-child`);
    },
  });
  const outcome = createCodexExecOutcomeRunChild(makeOptions("outcome"));
  const rationale = createCodexExecRationaleRunChild(makeOptions("rationale"));
  const controller = new AbortController();

  const [outcomeResult, rationaleResult] = await Promise.all([
    outcome(frozen("outcome"), { signal: controller.signal }),
    rationale(frozen("rationale"), { signal: controller.signal }),
  ]);

  assert.equal(outcomeResult.metadata.childId, "outcome-child");
  assert.equal(rationaleResult.metadata.childId, "rationale-child");
  for (const result of [outcomeResult, rationaleResult]) {
    assert.match(result.metadata.invocation.callId, /attempt-1/);
    assert.match(result.metadata.invocation.requestHash, /^[a-f0-9]{64}$/);
    assert.equal(result.metadata.invocation.model, "gpt-5.6-luna");
    assert.equal(result.metadata.invocation.reasoningEffort, "low");
    assert.ok(result.metadata.invocation.requestBytes > 0);
    assert.ok(result.metadata.invocation.promptBytes > result.metadata.invocation.requestBytes);
    assert.ok(result.metadata.invocation.durationMs >= 0);
    assert.deepEqual(result.metadata.invocation.usage, {});
  }
  assert.equal(calls.length, 2);
  const outcomeCall = calls.find((call) => call.role === "outcome").request;
  const rationaleCall = calls.find((call) => call.role === "rationale").request;
  for (const call of [outcomeCall, rationaleCall]) {
    assert.equal(call.signal, controller.signal);
    assert.deepEqual(call.args.slice(0, 3), ["exec", "--json", "--ephemeral"]);
    assert.ok(call.args.includes("--strict-config"));
    assert.ok(call.args.includes("read-only"));
    assert.ok(call.args.includes('approval_policy="never"'));
    assert.ok(call.args.includes('model_reasoning_effort="low"'));
    assert.ok(call.args.includes("gpt-5.6-luna"));
    assert.ok(call.args.includes("shell_tool"));
    assert.ok(call.args.includes("multi_agent"));
    assert.ok(call.args.includes("apps"));
    assert.match(call.stdin, /Do not call any tool/);
    assert.doesNotMatch(call.stdin, /response-schema/);
  }
  assert.match(outcomeCall.stdin, /<outcome-request>/);
  assert.doesNotMatch(outcomeCall.stdin, /<rationale-request>/);
  assert.match(rationaleCall.stdin, /<rationale-request>/);
  assert.doesNotMatch(rationaleCall.stdin, /<outcome-request>/);

  for (const role of ["outcome", "rationale"]) {
    const [directory] = await fs.readdir(path.join(root, `${role}-calls`));
    const request = JSON.parse(await fs.readFile(
      path.join(root, `${role}-calls`, directory, "request.json"),
      "utf8",
    ));
    assert.equal(request.protocol, `storyline-${role}-worker/v1`);
    const [audit] = (await fs.readFile(path.join(root, `${role}-audit.jsonl`), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(audit.role, role);
    assert.equal(audit.model, "gpt-5.6-luna");
    assert.equal(typeof audit.callId, "string");
    assert.equal(typeof audit.requestHash, "string");
    assert.ok(audit.requestBytes > 0);
    assert.ok(audit.promptBytes > audit.requestBytes);
    assert.ok(audit.durationMs >= 0);
  }
});

test("each attempt starts a fresh Codex exec with role-specific call identity", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "storyline-outcome-attempts-"));
  let sequence = 0;
  const runChild = createCodexExecOutcomeRunChild({
    workingDirectory: path.join(root, "workspace"),
    callsDirectory: path.join(root, "calls"),
    auditPath: path.join(root, "audit.jsonl"),
    model: "custom-terra",
    reasoningEffort: "minimal",
    timeoutMs: 42_000,
    runProcess: async (request) => {
      sequence += 1;
      assert.equal(request.timeoutMs, 42_000);
      return success("outcome", `fresh-${sequence}`);
    },
  });

  const first = await runChild(frozen("outcome", 1));
  const second = await runChild(frozen("outcome", 2));
  assert.equal(first.metadata.childId, "fresh-1");
  assert.equal(second.metadata.childId, "fresh-2");
  assert.equal(sequence, 2);
  const callDirectories = await fs.readdir(path.join(root, "calls"));
  assert.equal(callDirectories.length, 2);
  assert.ok(callDirectories.every((name) => name.startsWith("outcome-")));
  const metadata = JSON.parse(await fs.readFile(
    path.join(root, "calls", callDirectories[0], "metadata.json"),
    "utf8",
  ));
  assert.equal(metadata.model, "custom-terra");
  assert.equal(metadata.reasoningEffort, "minimal");
});

test("a second replay adapter appends to an existing semantic call directory", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "storyline-worker-replay-"));
  const options = {
    workingDirectory: path.join(root, "workspace"),
    callsDirectory: path.join(root, "calls"),
    auditPath: path.join(root, "audit.jsonl"),
    runProcess: async () => success("outcome", "replay-child"),
  };

  const first = createCodexExecOutcomeRunChild(options);
  const second = createCodexExecOutcomeRunChild(options);
  const firstResult = await first(frozen("outcome"));
  const secondResult = await second(frozen("outcome"));

  assert.notEqual(firstResult.metadata.invocation.callId, secondResult.metadata.invocation.callId);
  assert.deepEqual(
    (await fs.readdir(path.join(root, "calls"))).sort(),
    [
      firstResult.metadata.invocation.callId,
      secondResult.metadata.invocation.callId,
    ].sort(),
  );
  const audit = (await fs.readFile(options.auditPath, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(audit.map((item) => item.callId), [
    firstResult.metadata.invocation.callId,
    secondResult.metadata.invocation.callId,
  ]);
});

test("a nonzero authentication exit stays a typed transport failure with audit joins", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "storyline-worker-auth-"));
  const auditPath = path.join(root, "audit.jsonl");
  const runChild = createCodexExecOutcomeRunChild({
    workingDirectory: path.join(root, "workspace"),
    callsDirectory: path.join(root, "calls"),
    auditPath,
    runProcess: async () => ({
      exitCode: 1,
      stdout: "transport did not produce JSON\n",
      stderr: "HTTP 401 authentication failed: refresh token revoked",
    }),
  });

  let failure;
  await assert.rejects(
    runChild(frozen("outcome")),
    (error) => {
      failure = error;
      return error instanceof SemanticWorkerInvocationError
        && error.scope === "shared_fatal"
        && error.invocation?.callId?.startsWith("outcome-")
        && /^[a-f0-9]{64}$/.test(error.invocation?.requestHash ?? "");
    },
  );
  const [audit] = (await fs.readFile(auditPath, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(audit.callId, failure.invocation.callId);
  assert.equal(audit.requestHash, failure.invocation.requestHash);
  assert.equal(audit.exitCode, 1);
  assert.equal(audit.failureScope, "shared_fatal");
  assert.equal(audit.outputBytes, 0);
});

test("a strict response-schema rejection blocks only that semantic role", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "storyline-worker-schema-"));
  const auditPath = path.join(root, "audit.jsonl");
  const runChild = createCodexExecOutcomeRunChild({
    workingDirectory: path.join(root, "workspace"),
    callsDirectory: path.join(root, "calls"),
    auditPath,
    runProcess: async () => ({
      exitCode: 1,
      stdout: JSON.stringify({
        type: "error",
        message: "Invalid schema for response_format 'codex_output_schema': invalid_json_schema",
      }) + "\n",
      stderr: "",
    }),
  });

  await assert.rejects(
    runChild(frozen("outcome")),
    (error) => error instanceof SemanticWorkerInvocationError
      && error.scope === "role_schema",
  );
  const [audit] = (await fs.readFile(auditPath, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(audit.failureScope, "role_schema");
});

test("an abort terminates the semantic child and force-kills a SIGTERM-resistant process", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "storyline-worker-abort-"));
  const readyPath = path.join(root, "ready");
  const controller = new AbortController();
  const running = runSemanticWorkerProcess({
    command: process.execPath,
    args: [
      "-e",
      [
        "const fs = require('node:fs');",
        "process.on('SIGTERM', () => fs.writeSync(1, 'sigterm-observed\\n'));",
        "fs.writeSync(1, 'ready\\n');",
        "fs.writeFileSync(process.argv[1], 'ready\\n');",
        "setInterval(() => undefined, 1000);",
      ].join(" "),
      readyPath,
    ],
    cwd: root,
    stdin: "",
    signal: controller.signal,
    terminationGraceMs: 100,
  });
  await waitForPath(readyPath);
  const abortedAt = Date.now();
  controller.abort(new Error("test abort"));

  const result = await running;
  assert.equal(result.aborted, true);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /ready/);
  assert.match(result.stdout, /sigterm-observed/);
  assert.ok(Date.now() - abortedAt < 2_000, "aborted child should not wait for worker timeout");
  assert.notEqual(result.exitCode, 0);
});

async function waitForPath(target, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.access(target);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`Timed out waiting for ${target}`);
}
