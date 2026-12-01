import type { RendererStorylineInput } from "@/src/storyline-curator/renderer-input";
import { StorylineExperience } from "./StorylineExperience";
import fixtureData from "./fixtures/collaboration-ready.json";

const fixture = fixtureData as RendererStorylineInput;

/** The bundled recording: a finished run that opens without Codex or a bridge. */
export const EXAMPLE_RUN_ID = "boston-rent-decision";
export const EXAMPLE_RECORDING_URL = "/examples/boston-rent-decision.json";

/** A run served by the local stream bridge (`npm run parse:run` / `parse:view`). */
export function LiveRunPage() {
  return (
    <StorylineExperience
      fixture={fixture}
      liveUrl="http://127.0.0.1:4318/events"
    />
  );
}

/** The bundled example, opened at the end of the run. */
export function ExampleRunPage() {
  return (
    <StorylineExperience
      fixture={fixture}
      defaultMode="replay"
      expectedRunId={EXAMPLE_RUN_ID}
      recordingUrl={EXAMPLE_RECORDING_URL}
      replayInitialPosition="end"
    />
  );
}
