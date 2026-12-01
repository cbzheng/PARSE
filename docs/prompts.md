# LLM prompts

Every prompt PARSE sends to a model is in `src/prompts/`, one file per call.
Each prompt is assembled from named sections, so the file reads in the same
order as the text the model receives. Every call is also made with a JSON
schema that the response must satisfy.

| Call | When | Prompt | Response schema |
|---|---|---|---|
| Outcome extraction | A time window closes | `src/prompts/outcome-extraction.ts` | `OUTCOME_WORKER_SCHEMA` in `src/storyline-curator/outcome-worker.ts` |
| Rationale extraction | A time window closes, in parallel with the Outcome call | `src/prompts/rationale-extraction.ts` | `RATIONALE_DELTA_SCHEMA` in `src/storyline-curator/rationale-worker.ts` |
| Narrative and relationships | After the window's Outcomes and Rationales are committed | `src/prompts/narrative-and-relationships.ts` | `PROVENANCE_RECONCILER_SCHEMA` in `src/storyline-curator/provenance-reconciler.ts` |
| Activity summary (baseline) | A time window closes | `src/prompts/activity-summary.ts` | `BASELINE_SUMMARY_SCHEMA` in `src/storyline-baseline/codex-exec-author.ts` |
| Working agent | Once, in front of the user's task | `src/prompts/working-agent.ts` and `.agents/skills/storyline-emitter/SKILL.md` | none |

## What each prompt covers

**Outcome extraction.** What an Outcome is and is not, how to group evidence
into Outcomes, how to decide between a new Outcome and a revision of an
existing one, which sub-task an Outcome belongs to, and how to name and
describe it for a general reader.

**Rationale extraction.** What a Rationale is and is not, how to keep separate
judgments separate, how to decide between a new Rationale and a revision, and
the same writing rules. It ends with a short checklist of the bookkeeping rules
a response must satisfy.

**Narrative and relationships.** How to write the narrative of a time window
with links to the work objects it mentions, and how to decide, for each
candidate pair of objects, whether one directly led to the other. A
relationship is kept only when both of its ends are linked in the narrative.

**Activity summary.** One to three factual sentences about what the agent did
in the window, each citing its evidence.

**Working agent.** Three groups of instructions, kept as separate constants:
how to declare and update the sub-task outline (`OUTLINE_INSTRUCTIONS`), what
the capture needs from the workspace (`WORKSPACE_INSTRUCTIONS`), and general
guidance for long runs (`WORKING_STYLE_INSTRUCTIONS`). The pipeline does not
depend on the last group; remove or replace it to suit your tasks.

## How a call is assembled

`childPrompt` in `src/storyline-curator/codex-exec-semantic-workers.ts` wraps
the prompt and the request for the three PARSE calls:

```text
You are the PARSE Outcome extractor for exactly one request.
The response schema is enforced separately by the host and is not repeated here.
You have no earlier conversation. Do not call any tool. Return exactly one JSON object and nothing else.

<outcome-instructions> the prompt from src/prompts/ </outcome-instructions>
<outcome-request> { JSON request } </outcome-request>
```

The request contains the window's evidence, the sub-task outline, and the
existing work objects the call may revise. The call has no tools and no earlier
conversation. A large window is split into several requests of bounded size, so
one window can produce more than one Outcome or Rationale call.

The two extraction calls may also attach hints about connections they noticed.
A hint only adds a candidate pair for the narrative and relationship call,
which decides.

When the Agent Work Manager rejects a response, it repeats the call once with
the validation errors added to the request (`priorValidationErrors`).

## Inspecting real calls

Every request and response of a run is saved under
`<run-dir>/run/semantic-calls/<role>/`, so the exact text sent to the model can
be read after the fact.
