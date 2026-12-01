import type {
  CuratorRunState,
  JsonValue,
  ObservationEnvelope,
  SemanticRevisionRef,
  SkeletonOp,
  SkeletonRevision,
  SkeletonSlot,
  SkeletonSlotStub,
  StorylineSnapshot,
  WorkingAnswer,
} from "./types";

export const MIN_LIVE_SLOTS = 3;
export const MAX_LIVE_SLOTS = 5;
export const MAX_STRUCTURAL_CHANGES = 12;
export const MAX_STRUCTURAL_CHANGES_PER_FIVE_MINUTES = 3;

const SLOT_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const STRUCTURAL_OPS = new Set<SkeletonOp["op"]>([
  "declare_slot",
  "split_slot",
  "merge_slots",
  "retire_slot",
]);

export interface SkeletonApplyResult {
  accepted: boolean;
  error?: string;
  revision?: SkeletonRevision;
}

/**
 * Deterministic Skeleton seam. Validation, rate limits, structural history,
 * evidence-state derivation, and Working Answer assembly stay behind these
 * functions so adapters and renderers never reimplement Skeleton semantics.
 */
export function applySkeletonObservation(
  state: CuratorRunState,
  observation: ObservationEnvelope,
): SkeletonApplyResult {
  if (
    observation.source !== "emitter"
    || observation.channel !== "skeleton"
    || observation.kind !== "skeleton_op"
  ) {
    return { accepted: false, error: "Skeleton operations require testimony from the emitter." };
  }
  const op = skeletonOpFromPayload(observation.payload);
  if (!op) return { accepted: false, error: "Emitter payload does not contain a Skeleton operation." };
  const error = validateSkeletonOp(state, op, observation.receivedAt);
  if (error) return { accepted: false, error };

  const current = structuredClone(state.skeletonRevisions.at(-1)?.slots ?? []);
  const slots = applySkeletonOp(current, op, observation.cursor);
  const reason = operationReason(op);
  const revision: SkeletonRevision = {
    revision: state.skeletonRevisions.length + 1,
    discoveredAtCursor: observation.cursor,
    reason,
    operation: structuredClone(op),
    slots,
  };
  state.skeletonRevisions.push(revision);
  refreshDeterministicReconciliation(state, observation.cursor);
  return { accepted: true, revision };
}

export function validateSkeletonOp(
  state: Pick<CuratorRunState, "skeletonRevisions" | "observations">,
  op: SkeletonOp,
  receivedAt: string,
): string | undefined {
  const current = state.skeletonRevisions.at(-1)?.slots ?? [];
  const byId = new Map(current.map((slot) => [slot.slotId, slot]));
  const stubError = (stub: SkeletonSlotStub): string | undefined => {
    if (!SLOT_ID.test(stub.slotId)) return `slotId must be lowercase kebab-case: ${stub.slotId}`;
    const label = oneLine(stub.label);
    const purpose = oneLine(stub.purpose);
    if (!label) return `Slot ${stub.slotId} label must not be empty.`;
    if (englishWords(label) > 8) return `Slot ${stub.slotId} label must contain at most 8 words.`;
    if (label.length > 80) return `Slot ${stub.slotId} label must be at most 80 characters.`;
    if (!purpose || purpose.length > 140) {
      return `Slot ${stub.slotId} purpose must contain 1-140 single-line characters.`;
    }
    return undefined;
  };
  const requireReason = (reason: string): string | undefined => {
    const normalized = oneLine(reason);
    if (!normalized || normalized.length > 140) {
      return "Structural change reason must contain 1-140 single-line characters.";
    }
    return undefined;
  };

  if (op.op === "initialize_skeleton") {
    if (state.skeletonRevisions.length > 0) return "Skeleton has already been initialized.";
    if (op.slots.length < MIN_LIVE_SLOTS || op.slots.length > MAX_LIVE_SLOTS) {
      return `Skeleton initialization requires ${MIN_LIVE_SLOTS}-${MAX_LIVE_SLOTS} slots.`;
    }
    const duplicate = duplicateSlotId(op.slots);
    if (duplicate) return `Skeleton initialization repeats slotId ${duplicate}.`;
    for (const slot of op.slots) {
      const error = stubError(slot);
      if (error) return error;
    }
    return requireReason(op.reason);
  }
  if (state.skeletonRevisions.length === 0) {
    return "Initialize the Skeleton atomically before applying another operation.";
  }
  if (op.op === "declare_slot") {
    const error = stubError(op) ?? requireReason(op.reason);
    if (error) return error;
    if (byId.has(op.slotId)) return `Slot ${op.slotId} already exists.`;
    if (op.after && !byId.has(op.after)) return `after slot ${op.after} does not exist.`;
  } else if (op.op === "rename_slot") {
    if (!byId.has(op.slotId)) return `Slot ${op.slotId} does not exist.`;
    if (op.label === undefined && op.purpose === undefined) {
      return "rename_slot must change label or purpose.";
    }
    const error = stubError({
      slotId: op.slotId,
      label: op.label ?? byId.get(op.slotId)!.label,
      purpose: op.purpose ?? byId.get(op.slotId)!.purpose,
    }) ?? requireReason(op.reason);
    if (error) return error;
  } else if (op.op === "split_slot") {
    if (!byId.has(op.slotId)) return `Slot ${op.slotId} does not exist.`;
    if (op.into.length < 2) return "split_slot requires at least two target slots.";
    const duplicate = duplicateSlotId(op.into);
    if (duplicate) return `split_slot repeats slotId ${duplicate}.`;
    for (const slot of op.into) {
      const error = stubError(slot);
      if (error) return error;
      if (byId.has(slot.slotId) && slot.slotId !== op.slotId) {
        return `Split target ${slot.slotId} already exists.`;
      }
    }
    const error = requireReason(op.reason);
    if (error) return error;
  } else if (op.op === "merge_slots") {
    if (op.slotIds.length < 2 || new Set(op.slotIds).size !== op.slotIds.length) {
      return "merge_slots requires at least two distinct source slots.";
    }
    for (const id of op.slotIds) if (!byId.has(id)) return `Slot ${id} does not exist.`;
    const error = stubError(op.into) ?? requireReason(op.reason);
    if (error) return error;
    if (byId.has(op.into.slotId) && !op.slotIds.includes(op.into.slotId)) {
      return `Merge target ${op.into.slotId} already exists.`;
    }
  } else if (op.op === "reorder_slots") {
    if (
      op.order.length !== current.length
      || new Set(op.order).size !== current.length
      || op.order.some((id) => !byId.has(id))
    ) return "reorder_slots order must contain every live slot exactly once.";
    const error = requireReason(op.reason);
    if (error) return error;
  } else if (op.op === "retire_slot") {
    if (!byId.has(op.slotId)) return `Slot ${op.slotId} does not exist.`;
    const error = requireReason(op.reason);
    if (error) return error;
  } else if (op.op === "mark_slot") {
    if (!byId.has(op.slotId)) return `Slot ${op.slotId} does not exist.`;
    if (op.note !== undefined) {
      const note = oneLine(op.note);
      if (!note || note.length > 200) return "mark_slot note must contain 1-200 single-line characters.";
    }
  }

  const projected = applySkeletonOp(structuredClone(current), op, 0);
  if (projected.length < MIN_LIVE_SLOTS || projected.length > MAX_LIVE_SLOTS) {
    return `Skeleton must retain ${MIN_LIVE_SLOTS}-${MAX_LIVE_SLOTS} live slots.`;
  }
  if (STRUCTURAL_OPS.has(op.op)) {
    const structural = state.skeletonRevisions.filter((revision) =>
      STRUCTURAL_OPS.has(revision.operation.op)
    );
    if (structural.length >= MAX_STRUCTURAL_CHANGES) {
      return `Skeleton permits at most ${MAX_STRUCTURAL_CHANGES} structural changes per run.`;
    }
    const now = Date.parse(receivedAt);
    const recentCursors = new Set(state.observations.filter((observation) => {
      const at = Date.parse(observation.receivedAt);
      return observation.kind === "skeleton_op"
        && Number.isFinite(now)
        && Number.isFinite(at)
        && now - at <= 5 * 60_000;
    }).map((observation) => observation.cursor));
    const recent = structural.filter((revision) => recentCursors.has(revision.discoveredAtCursor));
    if (recent.length >= MAX_STRUCTURAL_CHANGES_PER_FIVE_MINUTES) {
      return `Skeleton permits at most ${MAX_STRUCTURAL_CHANGES_PER_FIVE_MINUTES} structural changes per 5 minutes.`;
    }
  }
  return undefined;
}

export function projectWorkingAnswer(
  state: Pick<
    StorylineSnapshot | CuratorRunState,
    "intents" | "evidenceAtoms" | "skeletonRevisions" | "skeletonAttachments" | "slotAccountRevisions" | "slotEntityEvents" | "slotIntentMap" | "reconciliations"
  >,
): WorkingAnswer {
  const latest = state.skeletonRevisions.at(-1);
  const atoms = new Map(state.evidenceAtoms.map((atom) => [atom.id, atom]));
  const open = state.reconciliations.filter((item) => item.status === "open");
  const slots = (latest?.slots ?? []).map((slot) => {
    const attachments = state.skeletonAttachments.filter((item) => item.slotId === slot.slotId);
    const artifactBacked = attachments.some((attachment) =>
      attachment.evidenceAtomIds.some((id) => atoms.get(id)?.channel === "trace")
    );
    const contested = open.some((item) =>
      item.class === "contradict" && item.slotId === slot.slotId
    );
    const evidenceState = contested
      ? "contested" as const
      : slot.status === "claimed_done" && !artifactBacked
        ? "claimed_unevidenced" as const
        : artifactBacked
          ? "evidenced" as const
          : "empty" as const;
    const refs = (role: "rationale" | "outcome"): SemanticRevisionRef[] =>
      attachments.filter((attachment) => attachment.role === role).map((attachment) => ({
        entityKind: role,
        entityId: attachment.entityId,
        revisionId: attachment.revisionId,
      }));
    return {
      slotId: slot.slotId,
      label: slot.label,
      purpose: slot.purpose,
      agentStatus: slot.status,
      evidenceState,
      intentIds: [...(state.slotIntentMap[slot.slotId] ?? [])],
      outcomes: refs("outcome"),
      rationales: refs("rationale"),
      accountRevisions: (state.slotAccountRevisions ?? [])
        .filter((revision) => revision.slotId === slot.slotId)
        .map((revision) => structuredClone(revision)),
      entityEvents: (state.slotEntityEvents ?? [])
        .filter((event) => event.slotId === slot.slotId)
        .map((event) => structuredClone(event)),
    };
  });
  const unattributedIds = new Set(open.flatMap((item) =>
    item.class === "unattributed" ? item.evidenceAtomIds : []
  ));
  return {
    skeletonRevision: latest?.revision ?? 0,
    slots,
    unattributed: [...unattributedIds].flatMap((id) => {
      const atom = atoms.get(id);
      return atom ? [{ evidenceAtomId: id, summary: atom.summary }] : [];
    }),
    coverage: state.intents.map((intent) => ({
      intentId: intent.id,
      covered: slots.some((slot) => slot.intentIds.includes(intent.id)),
    })),
  };
}

export function refreshDeterministicReconciliation(
  state: CuratorRunState,
  cursor: number,
): void {
  const latest = state.skeletonRevisions.at(-1);
  const atomById = new Map(state.evidenceAtoms.map((atom) => [atom.id, atom]));
  const liveIds = new Set(latest?.slots.map((slot) => slot.slotId) ?? []);
  for (const item of state.reconciliations) {
    if (item.class !== "unsupported" || item.status !== "open") continue;
    const slot = latest?.slots.find((candidate) => candidate.slotId === item.slotId);
    const backed = state.skeletonAttachments.some((attachment) =>
      attachment.slotId === item.slotId
      && attachment.evidenceAtomIds.some((id) => atomById.get(id)?.channel === "trace")
    );
    if (!slot || slot.status !== "claimed_done" || backed) {
      item.status = "resolved";
      item.resolvedAtCursor = cursor;
    }
  }
  for (const slot of latest?.slots ?? []) {
    if (slot.status !== "claimed_done") continue;
    const backed = state.skeletonAttachments.some((attachment) =>
      attachment.slotId === slot.slotId
      && attachment.evidenceAtomIds.some((id) => atomById.get(id)?.channel === "trace")
    );
    const alreadyOpen = state.reconciliations.some((item) =>
      item.class === "unsupported" && item.slotId === slot.slotId && item.status === "open"
    );
    if (!backed && !alreadyOpen && liveIds.has(slot.slotId)) {
      state.counters.reconciliation += 1;
      state.reconciliations.push({
        id: `reconciliation-${String(state.counters.reconciliation).padStart(4, "0")}`,
        class: "unsupported",
        slotId: slot.slotId,
        evidenceAtomIds: [],
        note: "The Agent marked this slot done without an artifact-backed semantic attachment.",
        discoveredAtCursor: cursor,
        status: "open",
      });
    }
  }
}

/** Shared deterministic projection used by canonical Storyline and the baseline Todo view. */
export function applySkeletonOp(
  slots: SkeletonSlot[],
  op: SkeletonOp,
  cursor: number,
): SkeletonSlot[] {
  const create = (stub: SkeletonSlotStub): SkeletonSlot => ({
    slotId: stub.slotId,
    label: oneLine(stub.label),
    purpose: oneLine(stub.purpose),
    status: "planned",
    declaredAtCursor: cursor,
    updatedAtCursor: cursor,
  });
  if (op.op === "initialize_skeleton") return op.slots.map(create);
  if (op.op === "declare_slot") {
    const slot = create(op);
    if (!op.after) return [...slots, slot];
    const index = slots.findIndex((candidate) => candidate.slotId === op.after);
    return [...slots.slice(0, index + 1), slot, ...slots.slice(index + 1)];
  }
  if (op.op === "rename_slot") return slots.map((slot) =>
    slot.slotId === op.slotId
      ? {
          ...slot,
          ...(op.label !== undefined ? { label: oneLine(op.label) } : {}),
          ...(op.purpose !== undefined ? { purpose: oneLine(op.purpose) } : {}),
          updatedAtCursor: cursor,
        }
      : slot
  );
  if (op.op === "split_slot") {
    const index = slots.findIndex((slot) => slot.slotId === op.slotId);
    return [...slots.slice(0, index), ...op.into.map(create), ...slots.slice(index + 1)];
  }
  if (op.op === "merge_slots") {
    const indices = op.slotIds.map((id) => slots.findIndex((slot) => slot.slotId === id));
    const insertion = Math.min(...indices);
    const retained = slots.filter((slot) => !op.slotIds.includes(slot.slotId));
    retained.splice(insertion, 0, create(op.into));
    return retained;
  }
  if (op.op === "reorder_slots") {
    const byId = new Map(slots.map((slot) => [slot.slotId, slot]));
    return op.order.map((id) => byId.get(id)!);
  }
  if (op.op === "retire_slot") return slots.filter((slot) => slot.slotId !== op.slotId);
  return slots.map((slot) => slot.slotId === op.slotId
    ? {
        ...slot,
        status: op.status,
        ...(op.note ? { note: oneLine(op.note) } : { note: undefined }),
        updatedAtCursor: cursor,
      }
    : slot
  );
}

/** Parse one already-captured emitter operation without assigning semantic meaning to it. */
export function skeletonOpFromPayload(payload: JsonValue | undefined): SkeletonOp | undefined {
  const value = record(payload);
  const event = record(value?.event) ?? value;
  const candidate = record(event?.operation) ?? event;
  if (!candidate || typeof candidate.op !== "string") return undefined;
  const slotStub = (input: JsonValue | undefined): SkeletonSlotStub | undefined => {
    const item = record(input);
    const slotId = text(item?.slotId) ?? text(item?.slot_id);
    const label = text(item?.label);
    const purpose = text(item?.purpose);
    return slotId && label && purpose ? { slotId, label, purpose } : undefined;
  };
  const slotId = text(candidate.slotId) ?? text(candidate.slot_id);
  const reason = text(candidate.reason);
  switch (candidate.op) {
    case "initialize_skeleton": {
      const slots = Array.isArray(candidate.slots)
        ? candidate.slots.flatMap((item) => slotStub(item) ?? [])
        : [];
      return reason ? { op: "initialize_skeleton", slots, reason } : undefined;
    }
    case "declare_slot": {
      const stub = slotStub(candidate);
      const after = text(candidate.after);
      return stub && reason
        ? { op: "declare_slot", ...stub, ...(after ? { after } : {}), reason }
        : undefined;
    }
    case "rename_slot": {
      const label = text(candidate.label);
      const purpose = text(candidate.purpose);
      return slotId && reason
        ? { op: "rename_slot", slotId, ...(label ? { label } : {}), ...(purpose ? { purpose } : {}), reason }
        : undefined;
    }
    case "split_slot": {
      const into = Array.isArray(candidate.into)
        ? candidate.into.flatMap((item) => slotStub(item) ?? [])
        : [];
      return slotId && reason ? { op: "split_slot", slotId, into, reason } : undefined;
    }
    case "merge_slots": {
      const slotIdsValue = candidate.slotIds ?? candidate.slot_ids;
      const slotIds = Array.isArray(slotIdsValue)
        ? slotIdsValue.flatMap((item) => text(item) ?? [])
        : [];
      const into = slotStub(candidate.into);
      return into && reason ? { op: "merge_slots", slotIds, into, reason } : undefined;
    }
    case "reorder_slots": {
      const order = Array.isArray(candidate.order)
        ? candidate.order.flatMap((item) => text(item) ?? [])
        : [];
      return reason ? { op: "reorder_slots", order, reason } : undefined;
    }
    case "retire_slot":
      return slotId && reason ? { op: "retire_slot", slotId, reason } : undefined;
    case "mark_slot": {
      const status = text(candidate.status) as SkeletonSlot["status"] | undefined;
      const note = text(candidate.note);
      return slotId && status
        ? { op: "mark_slot", slotId, status, ...(note ? { note } : {}) }
        : undefined;
    }
    default:
      return undefined;
  }
}

function operationReason(op: SkeletonOp): string {
  if (op.op === "mark_slot") return op.note?.trim() || `Marked ${op.slotId} ${op.status}.`;
  return op.reason.trim();
}

function record(value: JsonValue | undefined): Record<string, JsonValue> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, JsonValue>
    : undefined;
}

function text(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function duplicateSlotId(slots: readonly SkeletonSlotStub[]): string | undefined {
  const seen = new Set<string>();
  for (const slot of slots) {
    if (seen.has(slot.slotId)) return slot.slotId;
    seen.add(slot.slotId);
  }
  return undefined;
}

function englishWords(value: string): number {
  return value.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/gu)?.length ?? 0;
}

function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}
