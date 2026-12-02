# PARSE

**Progressive Agent Work Representation for Sensemaking.** PARSE watches a
long-running AI agent and turns its execution traces and workspace changes into
a task-semantic account of the work: versioned **Outcomes** and **Rationales**,
the relationships between them, and links back to the evidence. A returning
user can see what has been produced, why it took its current form, and what
changed while they were away, without replaying the trace.

This repository is the implementation of the system described in:

> Chengbo Zheng, Yujie Zheng, and Shuai Ma. 2027. *From Traces to Work
> Representations: Supporting Sensemaking of Long-Horizon AI Agent Work.*
> In Proceedings of the International Conference on Intelligent User
> Interfaces (IUI '27).

![The PARSE interface](docs/parse-interface.png)

The interface has three panels. The left panel shows the user's request and the
agent trace. The right panel shows the agent's workspace files. The central
panel is the PARSE representation: a sub-task outline on top, then one section
per time window. Each window opens with a short narrative and lists the
Outcomes and Rationales created or revised in it. Opening a card shows its
*From* / *Leads to* connections, its version history, and its evidence.

## Quick start: open the example run

You need Node.js 22.18 or newer (with nvm, run `nvm use` in this folder).

```bash
npm install
npm run dev
```

Open <http://localhost:3000>. With no run attached, the page opens a bundled
recording (`public/examples/boston-rent-decision.json`) of an agent working on
a relocation question: can a newcomer afford to live near a new job in Boston?
It is the unedited result of running `tasks/boston-rent-decision.md` with the
default settings. Use the **PARSE** / **Activity summary** switch in the top bar to compare the
PARSE board with plain periodic summaries of the same run, the baseline
representation described in the paper.

## Run PARSE on your own task

PARSE attaches to the [OpenAI Codex CLI](https://openai.com/codex/). The agent
that does the work and the LLM calls that derive the representation both run
through `codex exec`, so you need:

- the `codex` command installed and signed in,
- Python 3 (the agent reports its sub-task outline through a small bundled CLI).

Start a run with one command:

```bash
npm run parse:run -- \
  --run-dir runs/amsterdam \
  --task-file tasks/move-london-amsterdam.md
```

This starts the interface, a local stream bridge, and the agent. It prints a
`storyline_viewer_url` record; open that link to follow the run live. The agent
starts once a browser is connected. A run uses model quota for the working
agent and, for every time window, for the derivation calls described below.

Useful options (all are listed by `npm run parse:live -- --help`):

| Option | Default | Meaning |
|---|---|---|
| `--interval-seconds <t>` | `300` | Length of a time window |
| `--progress-mode <mode>` | `both` | `both` derives the PARSE board and the activity summaries from the same windows; `baseline` derives the summaries only |
| `--codex-model <model>` | `gpt-5.6-luna` | Model of the working agent |
| `--outcome-model`, `--rationale-model`, `--relation-model`, `--baseline-model` | `gpt-5.6-luna` | Models of the derivation calls (reasoning effort `low`) |
| `--max-duration-ms <ms>` | `3600000` | Stop the agent after this long |

To look at a finished run again, or to save it as a single file like the
bundled example:

```bash
npm run parse:view -- --run-dir runs/amsterdam --open
npm run parse:export -- --run-dir runs/amsterdam --output amsterdam.json
```

Three example tasks are in `tasks/`.

## How it works

While the agent works, PARSE records three streams: the **execution trace**
(actions and their results), **workspace states** (which files changed and
how), and **agent semantic signals** (the sub-task outline the agent declares
through the bundled `storyline-emitter` skill). It groups them into consecutive
**time windows**. When a window closes:

1. Two parallel LLM calls propose **Outcomes** (inspectable results the agent
   created or changed) and **Rationales** (consequential judgments that shaped
   the work), each as a new object or as a revision of an existing one. A busy
   window is split into several requests of bounded size.
2. A third call writes the window's **narrative** and then proposes
   **relationships** among the objects named in it.
3. The **Agent Work Manager** validates every proposal, matches it to an
   existing object or creates a new one, records the version and its evidence,
   and commits it to the **Agent Work History** that the interface renders.

The representation is derived from the recorded evidence by separate LLM calls
and is not written by the working agent. It can still omit, merge, or
misattribute work, so every object keeps links to the trace events and files it
was derived from.

All prompts are in `src/prompts/`, one file per call, and `docs/prompts.md`
describes them. `docs/architecture.md` describes the pipeline, the files a run
produces, and how the interface reads them.

## Vocabulary: paper and code

The code predates the paper's terminology. The table maps one to the other.

| In the paper | In the code |
|---|---|
| PARSE board | `WotBoard`, `wot-periods.ts` ("working objects timeline") |
| Outcome, Rationale (work objects) | `outcome`, `rationale` entities; a version is a `revision` |
| Sub-task outline, sub-task | `skeleton`, `slot` |
| Agent semantic signals | `storyline-emitter` skill, `run/storyline-emits.jsonl` |
| Time window | interval window (`interval-window.ts`); a `period` on the board |
| Window narrative | `wotStory` |
| Relationships (*From* / *Leads to*) | provenance / causal relations (`provenance-reconciler.ts`) |
| Outcome and Rationale extraction calls | "semantic workers" (`outcome-worker.ts`, `rationale-worker.ts`) |
| Narrative and relationship call | "relation worker" (`provenance-reconciler.ts`) |
| Agent Work Manager | the Curator (`src/storyline-curator/`) |
| Agent Work History | curator state and snapshots (`run/storyline-latest.json`) |
| Activity Summary baseline | `src/storyline-baseline/` |

## Repository layout

```text
app/                       pages (the interface is one page)
src/prompts/               every LLM prompt, one file per call
src/storyline-live/        capture: trace adapter, workspace recorder, live session
src/storyline-curator/     the Agent Work Manager and the LLM extraction calls
src/storyline-baseline/    periodic activity summaries (the baseline)
src/storyline-renderer/    the interface
scripts/                   command-line entry points behind the npm scripts
.agents/skills/            the skill the working agent uses to declare sub-tasks
tasks/                     example tasks
public/examples/           the bundled example recording
tests/                     unit and integration tests
```

## Development

```bash
npm test          # node --test, no model calls
npm run typecheck
npm run lint
```

## Status

PARSE is a research prototype. It supports the Codex CLI only, and the quality
of the representation depends on the model used for the derivation calls. A
response that fails validation is requested once more; if the second response
also fails, the evidence of that request is held back and the run records a
diagnostic.

## License

Apache License 2.0. See `LICENSE`.

## Citation

```bibtex
@inproceedings{zheng2027parse,
  title     = {From Traces to Work Representations: Supporting Sensemaking of Long-Horizon AI Agent Work},
  author    = {Zheng, Chengbo and Zheng, Yujie and Ma, Shuai},
  booktitle = {Proceedings of the International Conference on Intelligent User Interfaces (IUI '27)},
  year      = {2027},
  publisher = {ACM}
}
```
