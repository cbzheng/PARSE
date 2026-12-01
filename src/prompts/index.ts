/**
 * Every prompt PARSE sends to a model, one file per call. See `docs/prompts.md`.
 */
export { OUTCOME_EXTRACTION_PROMPT } from "./outcome-extraction";
export { RATIONALE_EXTRACTION_PROMPT } from "./rationale-extraction";
export { NARRATIVE_AND_RELATIONSHIPS_PROMPT } from "./narrative-and-relationships";
export { ACTIVITY_SUMMARY_PROMPT } from "./activity-summary";
export {
  OUTLINE_INSTRUCTIONS,
  WORKSPACE_INSTRUCTIONS,
  WORKING_STYLE_INSTRUCTIONS,
  buildWorkingAgentPrompt,
} from "./working-agent";
