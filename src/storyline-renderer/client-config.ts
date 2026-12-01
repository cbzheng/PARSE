export type StorylineSourceMode = "fixture" | "live" | "replay";

export interface StorylineClientConfigDefaults {
  defaultMode?: StorylineSourceMode;
  liveUrl?: string;
  expectedRunId?: string;
  previewUrl?: string;
}

/**
 * Resolved client-only source configuration. An explicit live request remains
 * live when invalid so the UI can report the configuration error instead of
 * silently presenting fixture data.
 */
export interface StorylineClientSourceConfig {
  mode: StorylineSourceMode;
  explicit: boolean;
  liveUrl?: string;
  expectedRunId?: string;
  previewUrl?: string;
  error?: string;
}

const RUN_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,127})$/;

/**
 * Resolve the browser query seam used by local acceptance runs.
 *
 * Canonical query:
 * `?source=live&events=http://127.0.0.1:4318/events&runId=my-run`
 *
 * Only an HTTP loopback `/events` endpoint is accepted, and an explicit live
 * request must attest its expected run ID in the same query. This prevents a
 * renderer link from becoming a generic cross-origin client or silently
 * accepting another run on a reused local stream.
 */
export function resolveStorylineClientSourceConfig(
  search: string,
  defaults: StorylineClientConfigDefaults = {},
): StorylineClientSourceConfig {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const sourceValues = params.getAll("source");
  const explicit = sourceValues.length > 0;
  const requestedSource = sourceValues.at(-1);
  const mode: StorylineSourceMode = requestedSource === "live"
    || requestedSource === "replay"
    ? requestedSource
    : requestedSource === "fixture"
      ? "fixture"
      : defaults.defaultMode ?? "fixture";

  if (sourceValues.length > 1) {
    return configurationError(mode, explicit, "source must be provided at most once.");
  }
  if (
    requestedSource !== undefined
    && requestedSource !== "live"
    && requestedSource !== "replay"
    && requestedSource !== "fixture"
  ) {
    return configurationError(
      "fixture",
      true,
      `Unsupported storyline source ${JSON.stringify(requestedSource)}.`,
    );
  }

  const eventValues = params.getAll("events");
  const previewValues = params.getAll("previews");
  const runIdValues = params.getAll("runId");
  if (eventValues.length > 1) {
    return configurationError(mode, explicit, "events must be provided at most once.");
  }
  if (previewValues.length > 1) {
    return configurationError(mode, explicit, "previews must be provided at most once.");
  }
  if (runIdValues.length > 1) {
    return configurationError(mode, explicit, "runId must be provided at most once.");
  }

  const suppliedEvents = eventValues[0];
  const suppliedRunId = runIdValues[0];
  if (
    (requestedSource === "live" || requestedSource === "replay")
    && suppliedRunId === undefined
  ) {
    return configurationError(
      requestedSource,
      true,
      `Explicit ${requestedSource} storyline source requires a valid runId.`,
    );
  }
  const candidateLiveUrl = suppliedEvents ?? defaults.liveUrl;
  let liveUrl: string | undefined;
  if (candidateLiveUrl !== undefined) {
    try {
      liveUrl = normalizeLoopbackEventsUrl(candidateLiveUrl);
    } catch (error) {
      if (mode === "live" || mode === "replay" || suppliedEvents !== undefined) {
        return configurationError(mode, explicit, errorMessage(error));
      }
    }
  }

  const candidateRunId = suppliedRunId ?? defaults.expectedRunId;
  let expectedRunId: string | undefined;
  if (candidateRunId !== undefined) {
    const trimmed = candidateRunId.trim();
    if (!RUN_ID.test(trimmed)) {
      if (mode === "live" || mode === "replay" || suppliedRunId !== undefined) {
        return configurationError(
          mode,
          explicit,
          "runId must be 1-128 characters using letters, numbers, dot, underscore, colon, or dash.",
        );
      }
    } else {
      expectedRunId = trimmed;
    }
  }

  if ((mode === "live" || mode === "replay") && !liveUrl) {
    return configurationError(
      mode,
      explicit,
      `${mode === "live" ? "Live" : "Replay"} storyline source requires a safe loopback events URL.`,
      expectedRunId,
    );
  }

  const candidatePreviewUrl = previewValues[0] ?? defaults.previewUrl;
  let previewUrl: string | undefined;
  if (candidatePreviewUrl !== undefined) {
    try {
      previewUrl = normalizeLoopbackPreviewUrl(candidatePreviewUrl);
    } catch (error) {
      if (mode === "live" || mode === "replay" || previewValues[0] !== undefined) {
        return configurationError(mode, explicit, errorMessage(error), expectedRunId);
      }
    }
  }

  return {
    mode,
    explicit,
    liveUrl,
    expectedRunId,
    ...(previewUrl ? { previewUrl } : {}),
  };
}

export function normalizeLoopbackPreviewUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Storyline preview URL is invalid.");
  }
  const loopback = url.hostname === "localhost"
    || url.hostname === "127.0.0.1"
    || url.hostname === "[::1]";
  if (url.protocol !== "http:" || !loopback || url.pathname !== "/previews/") {
    throw new Error("Storyline preview URL must use HTTP loopback and the exact /previews/ path.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Storyline preview URL cannot contain credentials, query, or fragment data.");
  }
  return url.href;
}

export function normalizeLoopbackEventsUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Live storyline events URL is invalid.");
  }
  const loopback = url.hostname === "localhost"
    || url.hostname === "127.0.0.1"
    || url.hostname === "[::1]";
  if (url.protocol !== "http:" || !loopback) {
    throw new Error("Live storyline events URL must use HTTP on a loopback host.");
  }
  if (url.pathname !== "/events") {
    throw new Error("Live storyline events URL must use the exact /events path.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Live storyline events URL cannot contain credentials, query, or fragment data.");
  }
  return url.href;
}

function configurationError(
  mode: StorylineSourceMode,
  explicit: boolean,
  error: string,
  expectedRunId?: string,
): StorylineClientSourceConfig {
  return { mode, explicit, expectedRunId, error };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
