#!/usr/bin/env node
/**
 * Open a finished run on the board. One command, no ports to pick.
 *
 * The workbench does this already, but only on the way to launching Codex, so
 * looking at a recording meant starting the SSE bridge and the preview broker
 * by hand on ports chosen by hand and then assembling the viewer URL by hand —
 * three things to get right, and a second look at the same run failed on
 * EADDRINUSE because the first one was still holding the port.
 *
 * Here both brokers take port 0 unless told otherwise, so running this twice is
 * fine; an already-serving renderer is reused, and one is started if there
 * isn't one. It prints the URL and stays up until Ctrl-C.
 *
 *   node scripts/view-storyline-run.mjs --run-dir <run-directory>
 *   npm run parse:view -- --run-dir <run-directory> --open
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import {
  findAvailableAppPort,
  makeViewerUrl,
  npmExecutable,
  probeStorylineFrontend,
} from "./run-storyline-workbench.mjs";
import {
  startStorylinePreviewBroker,
  startStorylineStreamBridge,
} from "./serve-storyline-stream.mjs";

const LOOPBACK_HOST = "127.0.0.1";
const DEFAULT_APP_PORT = 3_000;
const FRONTEND_READY_TIMEOUT_MS = 60_000;
const FRONTEND_POLL_MS = 250;
const VIEWS = new Set(["parse", "baseline"]);

function usage() {
  return `Open a recorded run in the PARSE interface.

Usage:
  node scripts/view-storyline-run.mjs --run-dir <directory> [options]

Options:
  --run-dir <directory>  run directory to open (required)
  --view <name>          parse | baseline (default: parse)
  --app-port <port>      renderer port to use or start (default: ${DEFAULT_APP_PORT})
  --bridge-port <port>   SSE port; 0 chooses a free one (default: 0)
  --preview-port <port>  preview port; 0 chooses a free one (default: 0)
  --open                 open the URL in the default browser
  --help                 show this help
`;
}

function parseArgs(argv) {
  const options = { view: "parse", bridgePort: 0, previewPort: 0, appPort: DEFAULT_APP_PORT };
  const numeric = { "--bridge-port": "bridgePort", "--preview-port": "previewPort", "--app-port": "appPort" };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (argument === "--open") { options.open = true; continue; }
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${argument} needs a value.`);
    index += 1;
    if (argument === "--run-dir") { options.runDir = value; continue; }
    if (argument === "--view") {
      if (!VIEWS.has(value)) throw new Error(`--view must be one of ${[...VIEWS].join(", ")}.`);
      options.view = value;
      continue;
    }
    const key = numeric[argument];
    if (!key) throw new Error(`Unknown argument ${argument}.`);
    const port = Number.parseInt(value, 10);
    if (!Number.isInteger(port) || port < 0 || port > 65_535) {
      throw new Error(`${argument} must be a port number.`);
    }
    options[key] = port;
    if (argument === "--app-port") options.appPortExplicit = true;
  }
  return options;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Reuse a renderer that is already serving this app, start one if the port is
 * free, and step aside to a free port when something unrelated holds it. The
 * common case — a `vinext dev` the user already has running — costs nothing.
 */
async function ensureRenderer(options) {
  let port = options.appPort;
  let probe = await probeStorylineFrontend({ port });
  if (probe.state === "compatible") return { port, child: undefined, reused: true };

  if (probe.state !== "vacant") {
    if (options.appPortExplicit) {
      throw new Error(
        `Port ${port} is busy with something that is not this renderer (${probe.reason ?? probe.state}).`,
      );
    }
    port = await findAvailableAppPort();
    probe = await probeStorylineFrontend({ port });
    if (probe.state === "compatible") return { port, child: undefined, reused: true };
  }

  process.stdout.write(`Starting the renderer on ${LOOPBACK_HOST}:${port} ...\n`);
  const child = spawn(npmExecutable(), [
    "run", "dev", "--", "--hostname", LOOPBACK_HOST, "--port", String(port),
  ], { cwd: path.resolve(import.meta.dirname, ".."), env: process.env, stdio: "ignore" });

  const deadline = Date.now() + FRONTEND_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("The renderer exited before it was ready.");
    await sleep(FRONTEND_POLL_MS);
    const ready = await probeStorylineFrontend({ port });
    if (ready.state === "compatible") return { port, child, reused: false };
  }
  child.kill("SIGTERM");
  throw new Error(`The renderer did not become ready on port ${port} within ${FRONTEND_READY_TIMEOUT_MS}ms.`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.runDir) {
    process.stdout.write(usage());
    process.exit(options.help ? 0 : 2);
  }
  const runDir = path.resolve(options.runDir);
  const snapshot = path.join(runDir, "run", "storyline-latest.json");
  if (!existsSync(snapshot)) {
    throw new Error(`${runDir} does not look like a run directory: no run/storyline-latest.json.`);
  }
  // The run id belongs to the recording, not to the folder holding it. The
  // renderer rejects an event whose runId disagrees with the one in the URL, so
  // reading the directory name breaks the moment a run is copied or renamed —
  // which is exactly what happens to a run prepared for a figure.
  const runId = JSON.parse(await readFile(snapshot, "utf8")).run?.id;
  if (!runId) throw new Error(`${snapshot} has no run.id.`);

  const bridge = await startStorylineStreamBridge({ runDir, runId, port: options.bridgePort });
  const previews = await startStorylinePreviewBroker({ runDir, port: options.previewPort });
  const renderer = await ensureRenderer(options);

  const url = makeViewerUrl({
    appPort: renderer.port,
    eventsUrl: bridge.eventsUrl,
    previewsUrl: previews.previewsUrl,
    runId,
    progressMode: options.view === "baseline" ? "baseline" : "storyline",
  });
  // The PARSE board is the renderer's default view; only the activity-summary
  // view needs a parameter, and makeViewerUrl has already set it.
  const viewerUrl = new URL(url);

  const directory = path.basename(runDir);
  process.stdout.write(
    `\n  ${viewerUrl.toString()}\n\n`
    + `  run       ${runId}${directory === runId ? "" : `  (in ${directory})`}\n`
    + `  events    ${bridge.eventsUrl}\n`
    + `  previews  ${previews.previewsUrl}\n`
    + `  renderer  ${LOOPBACK_HOST}:${renderer.port}${renderer.reused ? " (reused)" : ""}\n\n`
    + `Ctrl-C to stop.\n`,
  );

  if (options.open) {
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
    spawn(opener, [viewerUrl.toString()], { stdio: "ignore", detached: true }).unref();
  }

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    process.stdout.write("\nStopping.\n");
    await Promise.allSettled([bridge.close?.(), previews.close?.()]);
    if (renderer.child && !renderer.reused) renderer.child.kill("SIGTERM");
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise(() => {});
}

await main();
