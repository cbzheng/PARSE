# Architecture

PARSE has three parts: a **capture and derivation pipeline** that runs beside
the agent, a **stream bridge** that serves the result on the local machine, and
a **web interface**. This document follows one run through them. Terms in
*italics* are the paper's; the names in `code font` are what the code calls
them (see the vocabulary table in the README).

## 1. Capture

`scripts/run-live-storyline.mjs` starts the working agent with
`codex exec --json` in an isolated run directory and records three streams.

| Stream | Source | Code |
|---|---|---|
| *Execution traces* | The agent's JSON event stream: messages, commands, tool calls, and their results | `src/storyline-live/incremental-observation-adapter.ts` |
| *Workspace states* | A hook that checkpoints the workspace after each tool use and records which files changed and how | `src/storyline-live/causal-workspace-recorder.ts`, `.agents/skills/storyline-emitter/scripts/storyline_capture_hook.py` |
| *Agent semantic signals* | The sub-task outline the agent declares and updates through a small CLI | `.agents/skills/storyline-emitter/` |

The agent declares 3 to 5 sub-tasks, marks their status, and gives a short
reason when it changes the outline. It does not write Outcomes, Rationales,
narratives, or relationships. Those are derived from the recorded evidence.

All three streams are normalized into one ordered list of *observations*. Each
observation keeps its provenance, so anything derived later can point back to
the trace events and files that support it.

## 2. Time windows

`src/storyline-curator/interval-window.ts` cuts the observation stream into
consecutive *time windows*. A window is 300 seconds by default
(`--interval-seconds`), with a ceiling on the number of events. Window
membership depends only on the observation stream, so the PARSE derivation and
the activity-summary baseline always cut identical windows.

## 3. Derivation

When a window closes, the *Agent Work Manager* (`src/storyline-curator/`,
entry point `curator.ts`) runs one cycle.

1. **Extract Outcomes and Rationales.** Two parallel LLM calls receive the
   window's evidence, the current sub-task outline, and the existing work
   objects. The Outcome call (`outcome-worker.ts`) proposes inspectable results
   the agent created or changed. The Rationale call (`rationale-worker.ts`)
   proposes consequential judgments. Each proposal either names an existing
   object it revises or carries a new local identifier. Requests have a size
   limit, so the evidence of a busy window is split into several requests
   (`semantic-batch-planner.ts`) and the window then takes more than one call
   of each kind.
2. **Narrate, then connect.** A third call (`provenance-reconciler.ts`) writes
   the window's *narrative* and then decides the *relationships* among
   candidate pairs of objects. A relationship is kept only when both of its
   endpoints are named in the narrative.
3. **Validate and commit.** The manager checks each response against its
   schema, checks that cited evidence and identifiers exist, and matches each
   proposal to an existing object or creates a new one
   (`semantic-worker-integration.ts`, `rules.ts`). A rejected Outcome or
   Rationale response gets one repair attempt. Accepted objects are stored as
   new *versions* with their evidence, sub-task, and position in the run. For a
   revision, the change from the previous version is recorded.

The calls are stateless. Each receives a frozen request and returns one JSON
object. They are made by spawning `codex exec` with tools disabled
(`codex-exec-semantic-workers.ts`). The prompts are in `src/prompts/`;
`docs/prompts.md` describes them.

### Activity summaries (the baseline)

With `--progress-mode both` (the default) or `baseline`,
`src/storyline-baseline/` writes one short summary of the agent's activity per
window, with links to the trace events and files it describes. This is the
Activity Summary baseline described in the paper. The PARSE board uses the same
windows as its timeline.

## 4. Files of a run

Everything is written under `<run-dir>/run/`. The most useful files:

| File | Content |
|---|---|
| `task.md` | The task given to the agent |
| `codex-trace.jsonl` | The agent's raw event stream |
| `storyline-observations.jsonl` | The normalized observations |
| `workspace-evidence.jsonl` | Recorded workspace changes |
| `storyline-emits.jsonl` | The agent's sub-task outline operations |
| `storyline-latest.json` | The latest *Agent Work History* snapshot |
| `baseline-latest.json` | The latest activity summaries and window narratives |
| `storyline-stream.jsonl` | Every snapshot in delivery order (what the interface replays) |
| `semantic-calls/<role>/` | The exact request and response of every derivation call |
| `*-worker-audit.jsonl` | Per-call accept/reject records |
| `live-run-metadata.json` | Models, options, and timing of the run |

The agent's own files are in `<run-dir>/` next to `run/`.

Because every call is saved, a run can be replayed through the manager without
any model calls:

```bash
npm run parse:replay -- --run-dir runs/amsterdam/run \
  --prompt runs/amsterdam/run/task.md \
  --observations runs/amsterdam/run/storyline-observations.jsonl \
  --recorded-calls
```

## 5. Bridge and interface

`scripts/serve-storyline-stream.mjs` is a read-only server bound to the
loopback interface. It streams snapshots to the browser (`/events`), serves a
complete recording (`/recording`), the trace and file listing (`/inspection`),
and bounded previews of the agent's files. The browser never receives raw
evidence bodies beyond these bounded previews.

The interface (`src/storyline-renderer/`) compiles each snapshot into a scene
(`presentation.ts`), places Outcome and Rationale cards into time windows
(`wot-periods.ts`), and renders the three panels (`StorylineExperience.tsx`).
Selecting a card's evidence filters the trace panel and highlights the files
that support it.

`public/examples/boston-rent-decision.json` is one such recording saved to a
file with `npm run parse:export`. The home page opens it when no live run is
attached. It is the unedited result of one run of `tasks/boston-rent-decision.md`
with the default settings; only local file paths were shortened.

A run ends as `completed` or `degraded`. `degraded` means that some evidence
was left without a place in the representation, for example after a response
failed validation twice. The bundled example ended as `degraded` with one such
item.
