import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";

export interface CodexExecProcessRequest {
  command: string;
  args: string[];
  cwd: string;
  stdin: string;
  stdoutPath?: string;
  stderrPath?: string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface CodexExecProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  outputLimitExceeded?: boolean;
  persistedOutput?: boolean;
}

export type RunCodexExecProcess = (
  request: CodexExecProcessRequest,
) => Promise<CodexExecProcessResult>;

/**
 * Runs one Codex exec child to completion: feeds the prompt on stdin, retains
 * (and optionally persists) bounded stdout/stderr, and terminates the child on
 * timeout, abort, or output overflow.
 */
export async function runCodexExecProcess(
  request: CodexExecProcessRequest,
): Promise<CodexExecProcessResult> {
  return new Promise((resolvePromise, reject) => {
    if (request.signal?.aborted) {
      reject(abortReason(request.signal));
      return;
    }
    const child = spawn(request.command, request.args, {
      cwd: request.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: request.env ?? process.env,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const stdoutStream = request.stdoutPath
      ? createWriteStream(request.stdoutPath, { flags: "a", mode: 0o600 })
      : undefined;
    const stderrStream = request.stderrPath
      ? createWriteStream(request.stderrPath, { flags: "a", mode: 0o600 })
      : undefined;
    const maxStdoutBytes = request.maxStdoutBytes ?? 8 * 1024 * 1024;
    const maxStderrBytes = request.maxStderrBytes ?? 1024 * 1024;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let outputLimitExceeded = false;
    let settled = false;
    let forceKillTimer: NodeJS.Timeout | undefined;
    const terminate = (): void => {
      if (child.exitCode !== null || child.killed) return;
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      forceKillTimer.unref();
    };
    const abort = (): void => terminate();
    request.signal?.addEventListener("abort", abort, { once: true });
    const retain = (
      chunk: Buffer,
      chunks: Buffer[],
      stream: ReturnType<typeof createWriteStream> | undefined,
      used: number,
      limit: number,
    ): number => {
      const available = Math.max(0, limit - used);
      if (available > 0) {
        const kept = chunk.subarray(0, available);
        chunks.push(kept);
        stream?.write(kept);
      }
      if (chunk.length > available) {
        outputLimitExceeded = true;
        terminate();
      }
      return used + Math.min(chunk.length, available);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes = retain(chunk, stdout, stdoutStream, stdoutBytes, maxStdoutBytes);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes = retain(chunk, stderr, stderrStream, stderrBytes, maxStderrBytes);
    });
    child.on("error", (error) => {
      request.signal?.removeEventListener("abort", abort);
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (timeout) clearTimeout(timeout);
      request.signal?.removeEventListener("abort", abort);
      let pendingStreams = Number(Boolean(stdoutStream)) + Number(Boolean(stderrStream));
      const finish = (): void => {
        pendingStreams -= 1;
        if (pendingStreams > 0) return;
        resolvePromise({
          exitCode: code ?? -1,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
          timedOut,
          outputLimitExceeded,
          persistedOutput: Boolean(stdoutStream || stderrStream),
        });
      };
      if (pendingStreams === 0) {
        pendingStreams = 1;
        finish();
        return;
      }
      stdoutStream?.end(finish);
      stderrStream?.end(finish);
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin.end(request.stdin);
    const timeout = request.timeoutMs && request.timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          terminate();
        }, request.timeoutMs)
      : undefined;
    timeout?.unref();
  });
}

function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error(signal.reason ? String(signal.reason) : "Codex exec process aborted.");
  error.name = "AbortError";
  return error;
}
