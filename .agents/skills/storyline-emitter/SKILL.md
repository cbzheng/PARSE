---
name: storyline-emitter
description: Maintain a small versioned delivery Skeleton (a sub-task outline) during a run captured by PARSE. Use when Codex is launched by the PARSE runner and must declare, revise, reorder, or mark 3–5 intended delivery slots without emitting semantic content, factual claims, commands, tests, file operations, or representations.
---

# Storyline Emitter

Maintain the Agent's forward-looking delivery structure. Use only the bundled CLI; never edit the append-only log by hand. The wrapper sets `STORYLINE_EMIT_LOG`, otherwise the CLI writes `run/storyline-emits.jsonl` below the current directory.

## Initialize before substantive work

Declare 3–5 concise slots atomically. Each label has at most eight words; each purpose is one line of at most 140 characters.

```bash
python3 .agents/skills/storyline-emitter/scripts/storyline_emit.py initialize \
  --slots-json '[{"slot_id":"source-review","label":"Source review","purpose":"Establish trustworthy inputs and known constraints."},{"slot_id":"decision-evidence","label":"Decision evidence","purpose":"Develop the evidence needed to answer the request."},{"slot_id":"delivery","label":"Reviewable delivery","purpose":"Package the result for inspection and reuse."}]' \
  --reason "Declared the initial delivery structure before evidence collection."
```

Slots describe intended deliveries, not results. PARSE derives Outcomes and Rationales separately from the recorded trace and workspace changes.

## Evolve structure only when framing changes

Use `declare-slot`, `rename-slot`, `split-slot`, `merge-slots`, `reorder-slots`, or `retire-slot`. Give every structural operation a short reason. Keep 3–5 live slots. The CLI enforces at most 12 structural changes per run and three per five minutes.

Rename and reorder preserve what is attached to a slot. Split, merge, and retire intentionally reframe identity; PARSE keeps the full Skeleton history and does not silently copy attachments.

## Mark progress without semantic claims

Use `mark-slot` at a real work boundary, not as a final bookkeeping pass. Keep one slot `in_progress` unless work is genuinely concurrent. Mark a slot terminal when the Agent believes its intended work is reviewable.

```bash
python3 .agents/skills/storyline-emitter/scripts/storyline_emit.py mark-slot \
  --slot-id decision-evidence \
  --status in_progress \
  --note "Testing whether temporal and weather effects remain stable."
```

Allowed statuses are `planned`, `in_progress`, `claimed_done`, `blocked`, and `abandoned`. `claimed_done` is Agent expression, not verification. Use it only after durable workspace evidence or a successful execution result has appeared since the slot entered `in_progress`.

If a required input cannot be acquired, mark the affected and dependent slots `blocked`. Do not silently substitute illustrative or synthetic evidence. Preserve ordinary task artifacts, but never create files merely to influence the captured record.

Do not emit factual conclusions, Outcome or Rationale prose, evidence, file paths, commands, edits, tests, resources, or presentation choices. PARSE records execution itself and interprets it with separate model calls.

## Validate before finishing

```bash
python3 .agents/skills/storyline-emitter/scripts/storyline_emit.py check --require-skeleton --require-terminal
```

The CLI validates schema, monotonic IDs and timestamps, structural limits, slot identity, and the absence of Agent-authored semantic body content.
