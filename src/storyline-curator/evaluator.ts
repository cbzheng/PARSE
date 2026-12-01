import type {
  EvidenceAtom,
  JsonValue,
  StorylineSnapshot,
} from "./types";

export type SemanticHardFailure =
  | "future_evidence"
  | "unsupported_claim"
  | "false_verification";

export type SemanticDimension =
  | "rationale_granularity"
  | "identity_consistency"
  | "intent_alignment"
  | "evidence_coverage"
  | "supporting_work_separation";

export interface SemanticEvaluationRequest {
  schemaVersion: 1;
  callOrdinal: 1 | 2 | 3;
  snapshot: StorylineSnapshot;
  evidenceAtoms: EvidenceAtom[];
}

export interface SemanticEvaluation {
  schemaVersion: 1;
  hardFailures: Array<{
    kind: SemanticHardFailure;
    summary: string;
    rationaleIds?: string[];
    evidenceAtomIds?: string[];
  }>;
  dimensions: Record<SemanticDimension, boolean>;
  summary: string;
  details?: JsonValue;
}

/** Model-independent audit seam. Evaluators inspect output but never mutate it. */
export interface SemanticEvaluator {
  readonly name?: string;
  readonly version?: string;
  evaluate(request: SemanticEvaluationRequest): Promise<SemanticEvaluation>;
}

export interface SemanticAcceptanceResult {
  accepted: boolean;
  hardFailures: SemanticEvaluation["hardFailures"];
  dimensionVotes: Record<
    SemanticDimension,
    { passed: number; failed: number; accepted: boolean }
  >;
  evaluations: SemanticEvaluation[];
}

const DIMENSIONS: SemanticDimension[] = [
  "rationale_granularity",
  "identity_consistency",
  "intent_alignment",
  "evidence_coverage",
  "supporting_work_separation",
];

function cloneFrozen<T>(value: T): T {
  const cloned = structuredClone(value);
  return deepFreeze(cloned);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

function validateEvaluation(value: SemanticEvaluation): void {
  if (value.schemaVersion !== 1 || !Array.isArray(value.hardFailures)) {
    throw new Error("semantic evaluator returned an invalid envelope");
  }
  for (const failure of value.hardFailures) {
    if (
      !["future_evidence", "unsupported_claim", "false_verification"].includes(
        failure.kind,
      ) ||
      typeof failure.summary !== "string" ||
      !failure.summary.trim()
    ) {
      throw new Error("semantic evaluator returned an invalid hard failure");
    }
  }
  for (const dimension of DIMENSIONS) {
    if (typeof value.dimensions?.[dimension] !== "boolean") {
      throw new Error(`semantic evaluator omitted ${dimension}`);
    }
  }
  if (typeof value.summary !== "string") {
    throw new Error("semantic evaluator omitted its summary");
  }
}

/**
 * Runs the immutable snapshot through exactly three independent evaluator
 * calls. Any causal/evidence hard failure rejects the snapshot; all softer
 * semantic dimensions require a two-of-three majority.
 */
export async function evaluateSemanticAcceptance(
  evaluator: SemanticEvaluator,
  snapshot: StorylineSnapshot,
  evidenceAtoms: EvidenceAtom[],
): Promise<SemanticAcceptanceResult> {
  const evaluations: SemanticEvaluation[] = [];

  // Deliberately sequential: adapters can map every call to a fresh model
  // context and the call ordinal remains deterministic in audit logs.
  for (const callOrdinal of [1, 2, 3] as const) {
    const evaluation = await evaluator.evaluate(
      cloneFrozen({
        schemaVersion: 1 as const,
        callOrdinal,
        snapshot,
        evidenceAtoms,
      }),
    );
    validateEvaluation(evaluation);
    evaluations.push(structuredClone(evaluation));
  }

  const hardFailures = evaluations.flatMap((value) => value.hardFailures);
  const dimensionVotes = Object.fromEntries(
    DIMENSIONS.map((dimension) => {
      const passed = evaluations.filter(
        (value) => value.dimensions[dimension],
      ).length;
      return [
        dimension,
        { passed, failed: evaluations.length - passed, accepted: passed >= 2 },
      ];
    }),
  ) as SemanticAcceptanceResult["dimensionVotes"];

  return {
    accepted:
      hardFailures.length === 0 &&
      Object.values(dimensionVotes).every((vote) => vote.accepted),
    hardFailures,
    dimensionVotes,
    evaluations,
  };
}
