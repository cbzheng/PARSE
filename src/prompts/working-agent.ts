/**
 * Instructions given to the working agent in front of the user's task.
 *
 * PARSE does not ask the agent to describe its Outcomes or Rationales. The
 * agent only declares and maintains its sub-task outline through the bundled
 * `storyline-emitter` skill, which calls a sub-task a *slot* and the outline a
 * *Skeleton*.
 */

/** How the agent reports its sub-task outline. */
export const OUTLINE_INSTRUCTIONS = [
  "Explicitly invoke and follow $storyline-emitter for this entire run.",
  "Before substantial work, initialize a delivery Skeleton of 3–5 slots and keep it current with structural or status operations.",
  "The Skeleton is a forward-looking commitment: declare what you intend to deliver before the corresponding evidence exists.",
  "Keep one slot in_progress at a time unless work is genuinely concurrent; as soon as a slot has reviewable evidence, mark it terminal before moving to the next coherent unit instead of batching status changes at the end.",
  "Use claimed_done only when durable workspace evidence or a successful command, test, build, or tool result has appeared since that slot entered in_progress.",
  "If required data or another dependency cannot be acquired, mark affected slots blocked rather than substituting illustrative, demo, or synthetic evidence for the requested real analysis.",
  "Do not write slot body content, factual verification, intent IDs, routine commands, file operations, installs, or tests; the live runner records workspace evidence separately.",
  "Before your final response, mark every live slot claimed_done, blocked, or abandoned and run the skill's check --require-skeleton --require-terminal command.",
] as const;

/** What the capture needs from the agent's workspace. */
export const WORKSPACE_INSTRUCTIONS = [
  "Work only inside the current isolated directory.",
  "Do not inspect or modify run/ or .agents/ except by invoking the bundled storyline-emitter CLI.",
  "Create the ordinary reproducible artifacts the user task naturally requires, but never create files merely to influence the captured record.",
  "If the task produces a browser-facing result, leave a static self-contained HTML page or a completed static build in the workspace; the PARSE interface, not the agent, provides preview hosting.",
] as const;

/**
 * General working guidance for long runs. It is not needed by the capture and
 * can be removed or replaced without affecting the pipeline.
 */
export const WORKING_STYLE_INSTRUCTIONS = [
  "For data analysis, use ordinary reproducible scripts and commands rather than relying on a live Jupyter kernel.",
  "Create a reviewable first version before exhaustive collection, then use broader evidence and checks to revise it.",
  "Time-box source acquisition so the requested analysis, visuals, and final deliverable exist before the run limit instead of being postponed until every possible input is collected.",
] as const;

export function buildWorkingAgentPrompt(task: string): string {
  return [
    ...OUTLINE_INSTRUCTIONS,
    ...WORKSPACE_INSTRUCTIONS,
    ...WORKING_STYLE_INSTRUCTIONS,
    "",
    "User task:",
    task.trim(),
  ].join("\n");
}
