/**
 * Prompt of the activity-summary call (the baseline). It asks for a short
 * summary of what the agent did in one time window and nothing else: no work
 * objects, relationships, or versions.
 */
export const ACTIVITY_SUMMARY_PROMPT = [
  `# Task
Summarize only what the Agent did during this time window. Return one short paragraph as one to three ordered factual sentences; put each sentence in one items entry so that it can carry its own evidence. The entries are read together as continuous prose, not as bullets. Preserve the order in which the work happened.`,

  `# Content
Prefer what the Agent was trying, learning, producing, checking, or correcting over low-level implementation detail. Consolidate repetitive tool events. Mention failures, uncertainty, searches, analysis, file changes, or validation only when they are present in the request. Do not infer task completion, delivery status, causal relationships, or facts the window does not establish.`,

  `# Evidence
Every sentence must cite one or more exact IDs in its evidenceAtomIds field, but never expose those IDs in the title or the sentence text. Prefer trace evidence for Agent actions and file evidence when naming a created or changed file. No other identifier is a valid citation.`,

  `# Writing for the reader
Write the title and every sentence for a general-public reader with no assumed technical knowledge and no access to the trace. Use plain, concrete, self-contained language. Avoid identifiers, raw filenames, commands, field names, and unexplained abbreviations unless they are essential to understanding the work; briefly explain any necessary technical term.`,
].join("\n\n");
