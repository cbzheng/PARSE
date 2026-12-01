#!/usr/bin/env node

// Save a finished run as one JSON recording that the interface can open
// without Codex, a bridge, or the run directory. The bundled example in
// public/examples/ was produced with this script.

import { realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { startStorylineStreamBridge } from "./serve-storyline-stream.mjs";

function usage() {
  return `Save a finished run as a single recording file.

Usage:
  node scripts/export-storyline-recording.mjs --run-dir <directory> --output <file.json> [options]

Options:
  --run-dir <directory>  run directory to export (required)
  --output <file.json>   where to write the recording (required)
  --run-id <id>          run ID stored in the run (default: the directory name)
  --all-events           keep every snapshot of the run, not only the final state.
                         The file grows with the length of the run.
  --redact <text>        replace every occurrence of <text> with "[redacted]";
                         may be repeated
  --help                 show this help

The absolute path of the run directory is always shortened to ".", so a
recording does not carry the location of the run on your disk. Check the file
for other local details before you share it.
`;
}

function parseArgs(argv) {
  const options = { allEvents: false, redact: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (argument === "--all-events") {
      options.allEvents = true;
      continue;
    }
    const value = argv[index + 1];
    if (!argument.startsWith("--") || !value || value.startsWith("--")) {
      throw new Error(`${argument} requires a value`);
    }
    if (argument === "--run-dir") options.runDir = value;
    else if (argument === "--output") options.output = value;
    else if (argument === "--run-id") options.runId = value;
    else if (argument === "--redact") options.redact.push(value);
    else throw new Error(`unknown option: ${argument}`);
    index += 1;
  }
  return options;
}

/** The last event of each type is the final state of the run. */
export function finalEvents(events) {
  const last = new Map();
  for (const event of events) last.set(event.type, event);
  return [...last.values()].sort((left, right) => left.deliveryRevision - right.deliveryRevision);
}

/**
 * Shorten the run directory to "." and blank out the given strings. This works
 * on the serialized recording, so it reaches paths inside commands and trace
 * text as well as path fields.
 */
export function withoutLocalPaths(text, runDirectories, redact = []) {
  let result = text;
  for (const directory of [...new Set(runDirectories)].sort((left, right) => right.length - left.length)) {
    result = result.replaceAll(JSON.stringify(directory).slice(1, -1), ".");
  }
  for (const secret of redact) {
    if (secret) result = result.replaceAll(JSON.stringify(secret).slice(1, -1), "[redacted]");
  }
  return result;
}

export async function exportStorylineRecording({ runDir, output, runId, allEvents = false, redact = [] }) {
  const bridge = await startStorylineStreamBridge({
    runDir,
    port: 0,
    ...(runId ? { runId } : {}),
  });
  try {
    const response = await fetch(bridge.recordingUrl);
    if (!response.ok) {
      throw new Error(`The run could not be read (${response.status}): ${(await response.text()).trim()}`);
    }
    const recording = await response.json();
    if (recording.events.length === 0) {
      throw new Error(`No events for run ${recording.runId} in ${runDir}. Pass --run-id if the run ID differs from the directory name.`);
    }
    const events = allEvents ? recording.events : finalEvents(recording.events);
    const saved = {
      ...recording,
      completeThroughDeliveryRevision: events.at(-1).deliveryRevision,
      eventCount: events.length,
      events,
    };
    const directories = [runDir, await realpath(runDir).catch(() => runDir)];
    await writeFile(output, `${withoutLocalPaths(JSON.stringify(saved), directories, redact)}\n`, "utf8");
    return saved;
  } finally {
    await bridge.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(usage());
    } else {
      if (!options.runDir || !options.output) throw new Error("--run-dir and --output are required");
      const saved = await exportStorylineRecording({
        runDir: path.resolve(options.runDir),
        output: path.resolve(options.output),
        runId: options.runId,
        allEvents: options.allEvents,
        redact: options.redact,
      });
      process.stdout.write(
        `${JSON.stringify({ runId: saved.runId, events: saved.eventCount, output: path.resolve(options.output) })}\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`export-storyline-recording: ${error instanceof Error ? error.message : String(error)}\n\n${usage()}`);
    process.exitCode = 1;
  }
}
