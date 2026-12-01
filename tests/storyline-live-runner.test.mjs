import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../", import.meta.url));

test("the wrapper captures a worker and Curator concurrently into renderer-ready files", async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "storyline-live-runner-"));
  const runDir = path.join(fixture, "experiment");
  const fakeCodex = path.join(fixture, "fake-codex.mjs");
  const taskFile = path.join(fixture, "TASK.md");
  await mkdir(runDir, { recursive: true });
  await writeFile(taskFile, "Build and verify one durable text analysis.\n", "utf8");
  await writeFile(fakeCodex, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const emit = (...args) => {
  const result = spawnSync("python3", [path.join(process.cwd(), ".agents/skills/storyline-emitter/scripts/storyline_emit.py"), ...args], { env: process.env, stdio: "ignore" });
  if (result.status !== 0) process.exit(result.status ?? 2);
};
const event = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
event({ type: "thread.started", thread_id: "fake-live-thread" });
event({ type: "turn.started" });
emit("initialize", "--slots-json", JSON.stringify([
  { slot_id: "inspect", label: "Inspect input", purpose: "Understand the requested durable result." },
  { slot_id: "build", label: "Build result", purpose: "Create and revise the durable result." },
  { slot_id: "verify", label: "Verify delivery", purpose: "Check and hand off the durable result." }
]), "--reason", "Declared the expected delivery before work began.");
emit("mark-slot", "--slot-id", "build", "--status", "in_progress", "--note", "Creating the durable result.");
event({ type: "item.started", item: { id: "change-1", type: "file_change", changes: [{ path: "src/result.txt", kind: "add" }], status: "in_progress" } });
mkdirSync("src", { recursive: true });
writeFileSync("src/result.txt", "verified analysis\\n", "utf8");
event({ type: "item.completed", item: { id: "change-1", type: "file_change", changes: [{ path: "src/result.txt", kind: "add" }], status: "completed" } });
await new Promise((resolve) => setTimeout(resolve, 80));
event({ type: "item.started", item: { id: "change-2", type: "file_change", changes: [{ path: "src/result.txt", kind: "update" }], status: "in_progress" } });
writeFileSync("src/result.txt", "verified analysis revision two\\n", "utf8");
event({ type: "item.completed", item: { id: "change-2", type: "file_change", changes: [{ path: "src/result.txt", kind: "update" }], status: "completed" } });
for (const slot of ["inspect", "build", "verify"]) emit("mark-slot", "--slot-id", slot, "--status", "claimed_done");
event({ type: "item.completed", item: { id: "message-1", type: "agent_message", text: "Completed the verified text analysis." } });
event({ type: "turn.completed", usage: {} });
`, "utf8");
  await chmod(fakeCodex, 0o700);

  const { stdout } = await run(process.execPath, [
    path.join(repoRoot, "scripts/run-live-storyline.mjs"),
    "--run-dir", runDir,
    "--task-file", taskFile,
    "--codex-command", fakeCodex,
    "--codex-reasoning-effort", "max",
    "--semantic-mode", "degraded",
    "--emitter-poll-ms", "10",
    "--max-duration-ms", "10000",
  ], { cwd: repoRoot, maxBuffer: 4 * 1024 * 1024 });

  assert.match(stdout, /"type":"live_run_completed"/);
  const output = path.join(runDir, "run");
  const metadata = JSON.parse(await readFile(path.join(output, "live-run-metadata.json"), "utf8"));
  const latest = JSON.parse(await readFile(path.join(output, "storyline-latest.json"), "utf8"));
  const stream = (await readFile(path.join(output, "storyline-stream.jsonl"), "utf8"))
    .trim().split("\n").map(JSON.parse);
  const observations = (await readFile(path.join(output, "storyline-observations.jsonl"), "utf8"))
    .trim().split("\n").map(JSON.parse);

  assert.equal(metadata.result, "degraded");
  assert.equal(metadata.codex.exitCode, 0);
  assert.ok(metadata.codex.args.includes("--approve-for-me"));
  assert.ok(!metadata.codex.args.includes("--full-auto"));
  assert.deepEqual(
    metadata.codex.args.slice(metadata.codex.args.indexOf("--model"), metadata.codex.args.indexOf("--model") + 2),
    ["--model", "gpt-5.6-luna"],
  );
  assert.ok(metadata.codex.args.includes('model_reasoning_effort="max"'));
  assert.equal(metadata.semanticWorkers.outcome.model, "gpt-5.6-luna");
  assert.equal(metadata.semanticWorkers.outcome.reasoningEffort, "low");
  assert.equal(metadata.semanticWorkers.rationale.model, "gpt-5.6-luna");
  assert.equal(metadata.semanticWorkers.rationale.reasoningEffort, "low");
  assert.equal(metadata.semanticWorkers.relation.model, "gpt-5.6-luna");
  assert.equal(metadata.semanticWorkers.relation.reasoningEffort, "low");
  assert.equal(metadata.emitter.initialized, true);
  assert.equal(metadata.emitter.slot_count, 3);
  assert.equal(metadata.metrics.deliveryRevisionsStrictlyIncreasing, true);
  assert.equal(metadata.metrics.finalStreamRevision, stream.at(-1).deliveryRevision);
  assert.equal(
    metadata.metrics.finalTerminalStreamRevision,
    stream.at(-1).deliveryRevision,
  );
  const hookOverride = metadata.codex.args.find((argument) =>
    argument.startsWith("hooks.PostToolUse=")
  );
  assert.match(hookOverride ?? "", /matcher=.*Bash.*apply_patch/);
  assert.match(hookOverride ?? "", /storyline_capture_hook\.py/);
  assert.equal(metadata.captureHook.outcome, "session_override");
  assert.equal(
    await readFile(metadata.captureHook.definition, "utf8").then(Boolean),
    true,
  );
  await assert.rejects(
    readFile(path.join(runDir, ".codex", "hooks.json"), "utf8"),
    { code: "ENOENT" },
  );
  assert.equal(latest.run.status, "completed");
  assert.equal(latest.run.curation.state, "degraded");
  assert.ok(stream.some((entry) => entry.type === "activity"));
  assert.equal(stream.at(-1).type, "status");
  assert.equal(stream.at(-1).state, "degraded");
  assert.ok(observations.some((entry) => entry.kind === "skeleton_op"));
  assert.ok(observations.some((entry) => entry.evidenceAtoms?.some((atom) => atom.kind === "file_diff")));
  const fileAtoms = observations.flatMap((entry) => entry.evidenceAtoms ?? [])
    .filter((atom) => atom.locator?.path === "src/result.txt");
  assert.equal(fileAtoms.length, 2);
  assert.notEqual(fileAtoms[0].locator.sha256, fileAtoms[1].locator.sha256);
  assert.match(fileAtoms[0].content, /verified analysis/);
  assert.doesNotMatch(fileAtoms[0].content, /revision two/);
  assert.match(fileAtoms[1].content, /revision two/);
  assert.ok(fileAtoms.every((atom) => atom.metadata?.captureBoundary === "observer_receipt"));
  assert.ok(fileAtoms.every((atom) => atom.metadata?.exactEventVersion === false));
});

test("baseline mode produces cited summaries without constructing Storyline semantic workers", async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "storyline-baseline-runner-"));
  const runDir = path.join(fixture, "experiment");
  const fakeCodex = path.join(fixture, "fake-main-codex.mjs");
  const fakeBaseline = path.join(fixture, "fake-baseline-codex.mjs");
  await mkdir(runDir, { recursive: true });
  await writeFile(fakeCodex, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
const cli = path.join(process.cwd(), ".agents/skills/storyline-emitter/scripts/storyline_emit.py");
const emit = (...args) => spawnSync("python3", [cli, ...args], { env: process.env, stdio: "ignore" });
const event = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
event({ type: "thread.started", thread_id: "baseline-main" });
emit("initialize", "--slots-json", JSON.stringify([
  { slot_id: "inspect", label: "Inspect request", purpose: "Understand the requested result." },
  { slot_id: "build", label: "Build result", purpose: "Create the requested result." },
  { slot_id: "verify", label: "Verify result", purpose: "Check the requested result." }
]), "--reason", "Declared the expected work before it began.");
event({ type: "item.completed", item: { id: "message-1", type: "agent_message", text: "Inspected the request and selected an approach." } });
event({ type: "item.completed", item: { id: "message-2", type: "agent_message", text: "Checked the resulting work." } });
for (const slot of ["inspect", "build", "verify"]) emit("mark-slot", "--slot-id", slot, "--status", "claimed_done");
event({ type: "turn.completed", usage: {} });
`, "utf8");
  await writeFile(fakeBaseline, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const output = args[args.indexOf("--output-last-message") + 1];
const prompt = readFileSync(0, "utf8");
const match = prompt.match(/<activity-summary-request>(.*)<\\/activity-summary-request>/s);
const request = JSON.parse(match[1]);
const ids = request.evidence.map((item) => item.id);
writeFileSync(output, JSON.stringify({
  protocol: "storyline-baseline-summary-delta/v1",
  title: "Captured agent activity",
  items: [
    { text: "The Agent performed captured work in this window.", evidenceAtomIds: [ids[0]] },
    { text: "The Agent continued with another observable action.", evidenceAtomIds: [ids.at(-1)] }
  ]
}));
`, "utf8");
  await chmod(fakeCodex, 0o700);
  await chmod(fakeBaseline, 0o700);

  await run(process.execPath, [
    path.join(repoRoot, "scripts/run-live-storyline.mjs"),
    "--run-dir", runDir,
    "--task", "Build one result and verify it.",
    "--codex-command", fakeCodex,
    "--baseline-command", fakeBaseline,
    "--progress-mode", "baseline",
    "--baseline-window-events", "2",
    "--emitter-poll-ms", "10",
    "--max-duration-ms", "10000",
  ], { cwd: repoRoot, maxBuffer: 4 * 1024 * 1024 });

  const output = path.join(runDir, "run");
  const metadata = JSON.parse(await readFile(path.join(output, "live-run-metadata.json"), "utf8"));
  const latest = JSON.parse(await readFile(path.join(output, "baseline-latest.json"), "utf8"));
  const stream = (await readFile(path.join(output, "storyline-stream.jsonl"), "utf8"))
    .trim().split("\n").map(JSON.parse);
  assert.equal(metadata.result, "completed");
  assert.equal(metadata.semanticWorkers.progressMode, "baseline");
  assert.equal(metadata.semanticWorkers.mode, "disabled");
  assert.equal(metadata.semanticWorkers.outcome, undefined);
  assert.equal(metadata.semantic.state, "disabled");
  assert.ok(metadata.baseline.summaryCount >= 1);
  assert.equal(latest.status, "completed");
  assert.equal(latest.todos.length, 3);
  assert.ok(latest.summaries.every((summary) => summary.status === "ready"));
  assert.ok(stream.some((event) => event.type === "baseline_snapshot"));
  assert.equal(stream.some((event) => event.type === "snapshot"), false);
  await assert.rejects(readFile(path.join(output, "storyline-latest.json"), "utf8"), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(output, "outcome-worker-audit.jsonl"), "utf8"), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(output, "semantic-calls", "outcome"), "utf8"), { code: "ENOENT" });
});

test("a nonzero main worker is failed consistently in stream, latest, and metadata", async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "storyline-live-failed-runner-"));
  const runDir = path.join(fixture, "experiment");
  const fakeCodex = path.join(fixture, "fake-codex.mjs");
  await mkdir(runDir, { recursive: true });
  await writeFile(fakeCodex, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
const cli = path.join(process.cwd(), ".agents/skills/storyline-emitter/scripts/storyline_emit.py");
const emit = (...args) => spawnSync("python3", [cli, ...args], { env: process.env, stdio: "ignore" });
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "failed" }) + "\\n");
emit("initialize", "--slots-json", JSON.stringify([
  { slot_id: "inspect", label: "Inspect request", purpose: "Understand the requested result." },
  { slot_id: "attempt", label: "Attempt result", purpose: "Attempt the requested implementation." },
  { slot_id: "report", label: "Report failure", purpose: "Report the terminal result honestly." }
]), "--reason", "Declared the expected attempt before work began.");
for (const slot of ["inspect", "attempt", "report"]) emit("mark-slot", "--slot-id", slot, "--status", "blocked", "--note", "The worker encountered a terminal failure.");
process.exit(7);
`, "utf8");
  await chmod(fakeCodex, 0o700);

  await assert.rejects(run(process.execPath, [
    path.join(repoRoot, "scripts/run-live-storyline.mjs"),
    "--run-dir", runDir,
    "--task", "Attempt one result and report a terminal failure.",
    "--codex-command", fakeCodex,
    "--semantic-mode", "degraded",
    "--emitter-poll-ms", "10",
    "--max-duration-ms", "10000",
  ], { cwd: repoRoot, maxBuffer: 4 * 1024 * 1024 }), /Codex exited 7/);

  const output = path.join(runDir, "run");
  const metadata = JSON.parse(await readFile(path.join(output, "live-run-metadata.json"), "utf8"));
  const latest = JSON.parse(await readFile(path.join(output, "storyline-latest.json"), "utf8"));
  const stream = (await readFile(path.join(output, "storyline-stream.jsonl"), "utf8"))
    .trim().split("\n").map(JSON.parse);
  assert.equal(metadata.result, "failed");
  assert.equal(metadata.codex.exitCode, 7);
  assert.equal(metadata.semantic.state, "failed");
  assert.equal(
    metadata.metrics.finalTerminalStreamRevision,
    stream.at(-1).deliveryRevision,
  );
  assert.equal(latest.run.curation.state, "failed");
  assert.equal(stream.at(-1).type, "status");
  assert.equal(stream.at(-1).state, "failed");
});

test("the runner refuses unrelated project-local hooks before bypassing hook trust", async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "storyline-live-hook-trust-"));
  const runDir = path.join(fixture, "experiment");
  await mkdir(path.join(runDir, ".codex"), { recursive: true });
  await writeFile(
    path.join(runDir, ".codex", "hooks.json"),
    JSON.stringify({ hooks: { PostToolUse: [] } }),
    "utf8",
  );

  await assert.rejects(run(process.execPath, [
    path.join(repoRoot, "scripts/run-live-storyline.mjs"),
    "--run-dir", runDir,
    "--task", "Build one result.",
    "--codex-command", process.execPath,
    "--semantic-mode", "degraded",
  ], { cwd: repoRoot, maxBuffer: 4 * 1024 * 1024 }), /project-local Codex configuration exists/);
});

test("the synchronous PostToolUse mailbox preserves two immediate workspace revisions", async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "storyline-live-ambiguous-runner-"));
  const runDir = path.join(fixture, "experiment");
  const fakeCodex = path.join(fixture, "fake-codex.mjs");
  await mkdir(runDir, { recursive: true });
  await writeFile(fakeCodex, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const cli = path.join(process.cwd(), ".agents/skills/storyline-emitter/scripts/storyline_emit.py");
const captureHook = path.join(process.cwd(), ".agents/skills/storyline-emitter/scripts/storyline_capture_hook.py");
const emit = (...args) => spawnSync("python3", [cli, ...args], { env: process.env, stdio: "ignore" });
const checkpoint = (toolUseId) => {
  const payload = JSON.stringify({
    hook_event_name: "PostToolUse",
    session_id: "fake-session",
    turn_id: "fake-turn",
    cwd: process.cwd(),
    tool_name: "apply_patch",
    tool_use_id: toolUseId,
    tool_input: { secret: "must not leave the hook process" },
    tool_response: { source: "must not leave the hook process" },
  });
  const result = spawnSync("python3", [captureHook], { env: process.env, input: payload, encoding: "utf8" });
  if (result.status !== 0 || result.stderr) process.exit(20);
};
const event = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
event({ type: "thread.started", thread_id: "ambiguous" });
emit("initialize", "--slots-json", JSON.stringify([
  { slot_id: "inspect", label: "Inspect request", purpose: "Understand the requested revisions." },
  { slot_id: "revise", label: "Create revisions", purpose: "Create two immediate workspace revisions." },
  { slot_id: "verify", label: "Verify revisions", purpose: "Retain both revisions for inspection." }
]), "--reason", "Declared the revision workflow before work began.");
emit("mark-slot", "--slot-id", "revise", "--status", "in_progress");
mkdirSync("src", { recursive: true });
writeFileSync("src/value.txt", "one\\n");
checkpoint("tool-1");
event({ type: "item.completed", item: { id: "c1", type: "file_change", changes: [{ path: "src/value.txt", kind: "add" }], status: "completed" } });
writeFileSync("src/value.txt", "two\\n");
checkpoint("tool-2");
event({ type: "item.completed", item: { id: "c2", type: "file_change", changes: [{ path: "src/value.txt", kind: "update" }], status: "completed" } });
for (const slot of ["inspect", "revise", "verify"]) emit("mark-slot", "--slot-id", slot, "--status", "claimed_done");
event({ type: "turn.completed", usage: {} });
`, "utf8");
  await chmod(fakeCodex, 0o700);
  await run(process.execPath, [
    path.join(repoRoot, "scripts/run-live-storyline.mjs"),
    "--run-dir", runDir,
    "--task", "Build two immediate revisions.",
    "--codex-command", fakeCodex,
    "--semantic-mode", "degraded",
    "--emitter-poll-ms", "10",
    "--max-duration-ms", "10000",
  ], { cwd: repoRoot, maxBuffer: 4 * 1024 * 1024 });

  const output = path.join(runDir, "run");
  const diagnostics = (await readFile(path.join(output, "adapter-diagnostics.jsonl"), "utf8"))
    .trim().split("\n").filter(Boolean).map(JSON.parse);
  const observations = (await readFile(path.join(output, "storyline-observations.jsonl"), "utf8"))
    .trim().split("\n").filter(Boolean).map(JSON.parse);
  const metadata = JSON.parse(await readFile(path.join(output, "live-run-metadata.json"), "utf8"));
  const barrierAtoms = observations.flatMap((entry) => entry.evidenceAtoms ?? [])
    .filter((atom) => atom.metadata?.captureBoundary === "post_tool_use");
  assert.doesNotMatch(JSON.stringify({ diagnostics, observations }), /must not leave/);
  assert.equal(barrierAtoms.length, 2);
  assert.ok(barrierAtoms.every((atom) => atom.metadata.exactEventVersion === true));
  assert.notEqual(barrierAtoms[0].locator.sha256, barrierAtoms[1].locator.sha256);
  assert.match(barrierAtoms[0].content, /\+one/);
  assert.doesNotMatch(barrierAtoms[0].content, /two/);
  assert.match(barrierAtoms[1].content, /-one/);
  assert.match(barrierAtoms[1].content, /\+two/);
  assert.equal(metadata.captureHook.successfulRequestCount, 2);
  assert.equal(metadata.metrics.postToolBarrierEvidenceAtomCount, 2);
});
