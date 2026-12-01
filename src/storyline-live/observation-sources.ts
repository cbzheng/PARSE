import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { ObservationEnvelope } from "../storyline-curator/types";
import type { ObservationSource, ObservationSourceContext } from "./types";

/** Push adapter used by process observers; producers never wait for consumers. */
export class PushObservationSource implements ObservationSource {
  readonly #queue: ObservationEnvelope[] = [];
  #closed = false;
  #error: unknown;
  #waiter: (() => void) | undefined;
  #streamClaimed = false;

  push(observation: ObservationEnvelope): void {
    if (this.#closed) throw new Error("Observation source is closed.");
    this.#queue.push(structuredClone(observation));
    this.#notify();
  }

  close(): void {
    this.#closed = true;
    this.#notify();
  }

  fail(error: unknown): void {
    this.#error = error;
    this.#closed = true;
    this.#notify();
  }

  async *stream(context: ObservationSourceContext): AsyncIterable<ObservationEnvelope> {
    if (this.#streamClaimed) throw new Error("PushObservationSource supports one consumer.");
    this.#streamClaimed = true;
    while (true) {
      if (context.signal.aborted) throw abortError();
      const next = this.#queue.shift();
      if (next) {
        if (next.runId === context.runId && next.cursor > context.afterCursor) yield next;
        continue;
      }
      if (this.#closed) {
        if (this.#error) throw this.#error;
        return;
      }
      await this.#waitForInput(context.signal);
    }
  }

  async #waitForInput(signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolvePromise) => {
      const wake = (): void => {
        signal.removeEventListener("abort", wake);
        if (this.#waiter === wake) this.#waiter = undefined;
        resolvePromise();
      };
      this.#waiter = wake;
      signal.addEventListener("abort", wake, { once: true });
      if (signal.aborted || this.#closed || this.#queue.length > 0) wake();
    });
  }

  #notify(): void {
    const waiter = this.#waiter;
    this.#waiter = undefined;
    waiter?.();
  }
}

export class InMemoryObservationSource implements ObservationSource {
  readonly #observations: readonly ObservationEnvelope[];

  constructor(observations: readonly ObservationEnvelope[]) {
    this.#observations = structuredClone(observations);
  }

  async *stream(context: ObservationSourceContext): AsyncIterable<ObservationEnvelope> {
    for (const observation of this.#observations) {
      if (context.signal.aborted) throw abortError();
      if (observation.runId === context.runId && observation.cursor > context.afterCursor) {
        yield structuredClone(observation);
      }
    }
  }
}

/** Replay adapter for the canonical normalized observation journal. */
export class CanonicalJournalObservationSource implements ObservationSource {
  readonly #path: string;

  constructor(path: string) {
    this.#path = resolve(path);
  }

  async *stream(context: ObservationSourceContext): AsyncIterable<ObservationEnvelope> {
    const text = await readFile(this.#path, "utf8");
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    else if (lines.length > 0) lines.pop();
    for (const [index, line] of lines.entries()) {
      if (context.signal.aborted) throw abortError();
      if (!line) throw new Error(`Blank observation journal line ${index + 1}.`);
      let observation: ObservationEnvelope;
      try {
        observation = JSON.parse(line) as ObservationEnvelope;
      } catch (error) {
        throw new Error(`Invalid observation journal JSON at line ${index + 1}: ${errorMessage(error)}`);
      }
      if (observation.runId === context.runId && observation.cursor > context.afterCursor) {
        yield observation;
      }
    }
  }
}

function abortError(): Error {
  const error = new Error("Observation source aborted.");
  error.name = "AbortError";
  return error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
