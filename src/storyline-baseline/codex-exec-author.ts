import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  runCodexExecProcess,
  type RunCodexExecProcess,
} from "../storyline-curator/codex-exec-process";
import type {
  BaselineSummaryAuthor,
  BaselineSummaryDelta,
  BaselineSummaryRequest,
} from "./types";
import { ACTIVITY_SUMMARY_PROMPT } from "../prompts/activity-summary";

export interface CodexExecBaselineAuthorOptions {
  workingDirectory: string;
  callsDirectory: string;
  command?: string;
  model?: string;
  reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh";
  httpOnly?: boolean;
  timeoutMs?: number;
  environment?: NodeJS.ProcessEnv;
  runProcess?: RunCodexExecProcess;
}

export const BASELINE_SUMMARY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["protocol", "title", "items"],
  properties: {
    protocol: { type: "string", enum: ["storyline-baseline-summary-delta/v1"] },
    title: { type: "string", minLength: 1, maxLength: 100 },
    items: {
      type: "array",
      minItems: 1,
      maxItems: 3,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "evidenceAtomIds"],
        properties: {
          text: { type: "string", minLength: 1, maxLength: 280 },
          evidenceAtomIds: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: { type: "string", minLength: 1, maxLength: 240 },
          },
        },
      },
    },
  },
} as const;

export function createCodexExecBaselineAuthor(
  options: CodexExecBaselineAuthorOptions,
): BaselineSummaryAuthor {
  const workingDirectory = resolve(options.workingDirectory);
  const callsDirectory = resolve(options.callsDirectory);
  const runProcess = options.runProcess ?? runCodexExecProcess;
  let sequence = 0;
  return {
    name: "codex-exec-baseline-summary-author",
    version: "1",
    async summarize(request, context = {}): Promise<BaselineSummaryDelta> {
      sequence += 1;
      const requestHash = sha256(JSON.stringify(request));
      const callId = `baseline-${String(sequence).padStart(4, "0")}-attempt-${request.run.attempt}-${requestHash.slice(0, 12)}`;
      const callDirectory = resolve(callsDirectory, callId);
      await mkdir(callsDirectory, { recursive: true });
      await mkdir(callDirectory, { recursive: false });
      await mkdir(workingDirectory, { recursive: true });
      await writeFile(resolve(workingDirectory, ".storyline-baseline-worker-root"), "baseline\n", "utf8");

      const schemaPath = resolve(callDirectory, "response-schema.json");
      const outputPath = resolve(callDirectory, "output.json");
      const requestPath = resolve(callDirectory, "request.json");
      const tracePath = resolve(callDirectory, "trace.jsonl");
      const stderrPath = resolve(callDirectory, "stderr.log");
      const metadataPath = resolve(callDirectory, "metadata.json");
      await writeFile(schemaPath, `${JSON.stringify(BASELINE_SUMMARY_SCHEMA, null, 2)}\n`, "utf8");
      await writeFile(requestPath, `${JSON.stringify(request, null, 2)}\n`, "utf8");
      await writeFile(tracePath, "", "utf8");
      await writeFile(stderrPath, "", "utf8");
      const model = options.model ?? "gpt-5.6-luna";
      const reasoningEffort = options.reasoningEffort ?? "low";
      const args = [
        "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules",
        "--strict-config", "--sandbox", "read-only", "--skip-git-repo-check",
        "--color", "never", "--output-schema", schemaPath, "--output-last-message", outputPath,
        "-c", 'project_root_markers=[".storyline-baseline-worker-root"]',
        "-c", "project_doc_max_bytes=0", "-c", 'approval_policy="never"',
        "-c", `model_reasoning_effort="${reasoningEffort}"`,
        ...(options.httpOnly === false ? [] : [
          "-c", 'model_provider="storyline-baseline-http"',
          "-c", 'model_providers.storyline-baseline-http={name="OpenAI HTTP", requires_openai_auth=true, supports_websockets=false, wire_api="responses", request_max_retries=1, stream_max_retries=1}',
          "--disable", "remote_models",
        ]),
        "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "multi_agent",
        "--disable", "apps", "--disable", "browser_use", "--disable", "computer_use",
        "--disable", "plugins", "--disable", "image_generation", "--disable", "hooks",
        "--disable", "goals", "-c", 'web_search="disabled"', "--model", model,
        "-C", workingDirectory, "-",
      ];
      const startedAt = new Date().toISOString();
      const result = await runProcess({
        command: options.command ?? "codex",
        args,
        cwd: workingDirectory,
        stdin: childPrompt(request),
        stdoutPath: tracePath,
        stderrPath,
        timeoutMs: options.timeoutMs ?? 120_000,
        maxStdoutBytes: 4 * 1024 * 1024,
        maxStderrBytes: 1024 * 1024,
        signal: context.signal,
        env: options.environment,
      });
      if (!result.persistedOutput) {
        await writeFile(tracePath, result.stdout, "utf8");
        await writeFile(stderrPath, result.stderr, "utf8");
      }
      await writeFile(metadataPath, `${JSON.stringify({
        callId,
        requestHash,
        model,
        reasoningEffort,
        startedAt,
        completedAt: new Date().toISOString(),
        exitCode: result.exitCode,
        timedOut: Boolean(result.timedOut),
        files: { requestPath, schemaPath, tracePath, stderrPath, outputPath },
      }, null, 2)}\n`, "utf8");
      if (result.exitCode !== 0) throw new Error(`Baseline summary child ${callId} exited ${result.exitCode}.`);
      const trace = result.stdout || await readFile(tracePath, "utf8");
      if (trace.split(/\r?\n/).some((line) => traceLineUsesTool(line))) {
        throw new Error(`Baseline summary child ${callId} attempted to use a tool.`);
      }
      const output = await readFile(outputPath, "utf8");
      return parseDelta(output);
    },
  };
}

function childPrompt(request: BaselineSummaryRequest): string {
  return [
    "You are the PARSE activity summarizer for exactly one request.",
    "Do not inspect files, call tools, or use prior conversation. Return one JSON object only.",
    "",
    "<activity-summary-instructions>",
    ACTIVITY_SUMMARY_PROMPT,
    "</activity-summary-instructions>",
    "",
    "<activity-summary-request>",
    JSON.stringify(request),
    "</activity-summary-request>",
  ].join("\n");
}

function traceLineUsesTool(line: string): boolean {
  if (!line.trim()) return false;
  try {
    const parsed = JSON.parse(line) as unknown;
    return containsToolUse(parsed);
  } catch {
    return false;
  }
}

function containsToolUse(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsToolUse);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => (
    ((key === "type" || key === "kind") && typeof item === "string" && /(tool|command|function_call|browser|computer)/iu.test(item))
    || containsToolUse(item)
  ));
}

function parseDelta(text: string): BaselineSummaryDelta {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Baseline summary child returned invalid JSON: ${String(error)}`);
  }
  if (!parsed || typeof parsed !== "object") throw new Error("Baseline summary child returned an invalid shape.");
  return parsed as BaselineSummaryDelta;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
