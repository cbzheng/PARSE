import type { RendererOutcomeRepresentation } from "../storyline-curator/renderer-input";

export type OutcomeContentPurpose = "preview" | "diff";

export interface OutcomeContentRequest {
  runId: string;
  resourceId: string;
  purpose: OutcomeContentPurpose;
  label: string;
  mediaType?: string;
  representation?: RendererOutcomeRepresentation;
}

export type OutcomeContent =
  | { kind: "image"; src: string; alt: string }
  | { kind: "embed"; src: string; title: string; mediaType: "application/pdf" | "text/html" }
  | { kind: "diff"; label: string; text: string; truncated: boolean }
  | {
      kind: "table";
      label: string;
      columns: string[];
      rows: string[][];
      truncated: boolean;
    };

export type OutcomeContentResult =
  | { status: "ready"; content: OutcomeContent }
  | {
      status: "unavailable";
      reason: "missing" | "stale" | "redacted" | "too_large" | "unsupported" | "failed";
    };

/** Real seam: live loopback and in-memory fixture adapters both satisfy it. */
export interface OutcomeContentSource {
  load(
    request: OutcomeContentRequest,
    signal: AbortSignal,
  ): Promise<OutcomeContentResult>;
}

type FetchLike = typeof fetch;

export class LoopbackOutcomeContentSource implements OutcomeContentSource {
  readonly #baseUrl: string;
  readonly #fetch: FetchLike;

  constructor(eventsUrl: string, fetcher: FetchLike = fetch) {
    const url = new URL(eventsUrl);
    if (
      url.protocol !== "http:"
      || (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
      || url.pathname !== "/events"
      || url.username
      || url.password
    ) throw new Error("Outcome content requires a loopback Storyline events URL.");
    url.pathname = "/resources/";
    url.search = "";
    url.hash = "";
    this.#baseUrl = url.href;
    this.#fetch = fetcher;
  }

  async load(
    request: OutcomeContentRequest,
    signal: AbortSignal,
  ): Promise<OutcomeContentResult> {
    const inline = inlineContent(request);
    if (inline) return { status: "ready", content: inline };
    if (!/^resource-[a-f0-9]{24,64}$/.test(request.resourceId)) {
      return { status: "unavailable", reason: "missing" };
    }
    const resourceUrl = new URL(encodeURIComponent(request.resourceId), this.#baseUrl).href;
    if (request.purpose === "preview") {
      if (request.mediaType === "application/pdf" || request.mediaType === "text/html") {
        return {
          status: "ready",
          content: {
            kind: "embed",
            src: resourceUrl,
            title: request.label,
            mediaType: request.mediaType,
          },
        };
      }
      return {
        status: "ready",
        content: { kind: "image", src: resourceUrl, alt: request.label },
      };
    }
    try {
      const response = await this.#fetch(resourceUrl, { signal });
      if (!response.ok) return unavailableForStatus(response.status);
      return {
        status: "ready",
        content: {
          kind: "diff",
          label: request.label,
          text: await response.text(),
          truncated: response.headers.get("x-storyline-truncated") === "true",
        },
      };
    } catch (error) {
      if (signal.aborted) throw error;
      return { status: "unavailable", reason: "failed" };
    }
  }
}

function inlineContent(request: OutcomeContentRequest): OutcomeContent | undefined {
  const representation = request.representation;
  if (representation?.kind === "table") {
    return {
      kind: "table",
      label: request.label,
      columns: representation.columns,
      rows: representation.rows,
      truncated: representation.truncated,
    };
  }
  return undefined;
}

export class FixtureOutcomeContentSource implements OutcomeContentSource {
  readonly #content: ReadonlyMap<string, OutcomeContent>;

  constructor(content: ReadonlyMap<string, OutcomeContent> = new Map()) {
    this.#content = content;
  }

  async load(
    request: OutcomeContentRequest,
    signal: AbortSignal,
  ): Promise<OutcomeContentResult> {
    if (signal.aborted) throw signal.reason;
    const content = this.#content.get(request.resourceId);
    return content
      ? { status: "ready", content }
      : { status: "unavailable", reason: "missing" };
  }
}

function unavailableForStatus(status: number): OutcomeContentResult {
  if (status === 404) return { status: "unavailable", reason: "missing" };
  if (status === 409) return { status: "unavailable", reason: "stale" };
  if (status === 413) return { status: "unavailable", reason: "too_large" };
  if (status === 415) return { status: "unavailable", reason: "unsupported" };
  return { status: "unavailable", reason: "failed" };
}
