import type { StorylineRevisionCard, StorylineScene } from "./presentation";

/**
 * The Working Objects Timeline (WOT) lays the storyline's cards out on the
 * baseline's clock: the periodic summary windows become period dividers, and
 * each period shows the outcome and rationale revisions that arrived inside
 * its cursor window, grouped into one row per skeleton slot.
 *
 * An entity appears at most once per period. When several of its revisions
 * arrived inside one window they merge into a single appearance whose card is
 * the newest of them; `revisionOrdinalsHere` still names every revision the
 * period saw, so the board can mark them on a version-dot line. A period that
 * holds only superseded revisions gets an archived stub, not a full card.
 *
 * This module is the pure half of that view. No React, so the placement rules
 * are unit-testable on their own.
 */

export interface WotPeriodCard {
  /** The revision card shown for this appearance — the newest one the period saw. */
  card: StorylineRevisionCard;
  /** True when this period contains the entity's latest revision. */
  isLatest: boolean;
  /**
   * Archived-version label for a stub appearance: "v1", or "v1–v2" when the
   * period saw several superseded revisions. Absent on the latest appearance.
   */
  versionLabel?: string;
  /** Ordinals of this entity's revisions that arrived inside this period. */
  revisionOrdinalsHere: number[];
  /** The entity's latest revision id, for jumping a stub to the current card. */
  latestRevisionId: string;
}

export interface WotPeriodRow {
  /** Undefined marks the trailing "Unassigned" row. */
  slotId?: string;
  rationales: WotPeriodCard[];
  outcomes: WotPeriodCard[];
}

export interface WotPeriod {
  /** The baseline summary card id, or "wot-trailing" for the open tail. */
  key: string;
  /** The baseline summary ordinal; undefined for the trailing period. */
  ordinal?: number;
  fromCursor: number;
  /** Undefined for the open trailing period. */
  toCursor?: number;
  /** True when the summary window exists but its prose never arrived. */
  summaryUnavailable?: boolean;
  /** Slot-ordered; empty rows are dropped, and empty periods are dropped. */
  rows: WotPeriodRow[];
}

export interface WotPeriodsInput {
  /** All baseline summary cards — the windows are the timeline's ruler. */
  summaries: ReadonlyArray<{
    id: string;
    ordinal: number;
    fromCursor: number;
    toCursor: number;
    status: string;
  }>;
  /** Slot ids in the order the pinned todo lists them. */
  slotOrder: ReadonlyArray<string>;
  scene: Pick<StorylineScene, "entries" | "revisionCards" | "skeleton">;
}

/** Sentinel row key for entities that belong to no skeleton slot. */
const UNASSIGNED = Symbol("unassigned");

export function compileWotPeriods(input: WotPeriodsInput): WotPeriod[] {
  const windows = [...input.summaries].sort((a, b) => a.ordinal - b.ordinal);

  // Entity → slot, first slot wins — the same rule `compileStorylineScene`
  // uses for `slotByEntityId`, so a card never lands in a different row here
  // than the storyline board would file it under.
  const slotByEntityId = new Map<string, string>();
  for (const slot of input.scene.skeleton.slots) {
    for (const ref of [...slot.outcomes, ...slot.rationales]) {
      if (!slotByEntityId.has(ref.entityId)) {
        slotByEntityId.set(ref.entityId, slot.id);
      }
    }
  }

  // Row ordering: the todo list first, then any scene-only slots in skeleton
  // order, with the unassigned row always last.
  const rowRank = new Map<string | typeof UNASSIGNED, number>();
  for (const slotId of input.slotOrder) {
    if (!rowRank.has(slotId)) rowRank.set(slotId, rowRank.size);
  }
  for (const slot of input.scene.skeleton.slots) {
    if (!rowRank.has(slot.id)) rowRank.set(slot.id, rowRank.size);
  }
  rowRank.set(UNASSIGNED, rowRank.size);

  const lastToCursor = windows.length ? windows[windows.length - 1].toCursor : -Infinity;
  const TRAILING = windows.length;

  const periodIndexFor = (cursor: number): number => {
    // Windows are inclusive [from, to]; a cursor before the first window is
    // clamped into the first period rather than invented as its own era.
    for (let i = 0; i < windows.length; i += 1) {
      if (cursor <= windows[i].toCursor) return i;
    }
    return TRAILING;
  };

  if (!windows.length && !input.scene.entries.length) return [];

  // One bucket per summary window plus a lazy tail; each bucket groups by
  // slot, and each appearance already merges the entity's revisions that
  // landed inside the window.
  type Bucket = Map<string | typeof UNASSIGNED, WotPeriodCard[]>;
  const buckets: Bucket[] = [...windows.map(() => new Map() as Bucket), new Map() as Bucket];

  for (const entry of input.scene.entries) {
    const byPeriod = new Map<number, typeof entry.revisions[number][]>();
    for (const revision of entry.revisions) {
      if (!input.scene.revisionCards[revision.id]) continue;
      const index = windows.length ? periodIndexFor(revision.cursor) : TRAILING;
      const group = byPeriod.get(index);
      if (group) group.push(revision);
      else byPeriod.set(index, [revision]);
    }
    for (const [index, group] of byPeriod) {
      const ordinals = group.map((revision) => revision.ordinal).sort((a, b) => a - b);
      const hasLatest = group.some((revision) => revision.id === entry.latestRevisionId);
      const shown = group.reduce((best, revision) =>
        revision.ordinal > best.ordinal ? revision : best,
      );
      const card = input.scene.revisionCards[shown.id];
      const item: WotPeriodCard = {
        card,
        isLatest: hasLatest,
        revisionOrdinalsHere: ordinals,
        latestRevisionId: entry.latestRevisionId,
        ...(!hasLatest
          ? {
            versionLabel: ordinals.length > 1
              ? `v${ordinals[0]}–v${ordinals[ordinals.length - 1]}`
              : `v${ordinals[0]}`,
          }
          : {}),
      };
      const slotKey = slotByEntityId.get(entry.entityId) ?? UNASSIGNED;
      const bucket = buckets[index];
      const row = bucket.get(slotKey);
      if (row) row.push(item);
      else bucket.set(slotKey, [item]);
    }
  }

  const compileRows = (bucket: Bucket): WotPeriodRow[] =>
    [...bucket.entries()]
      .sort((a, b) => (rowRank.get(a[0]) ?? Infinity) - (rowRank.get(b[0]) ?? Infinity))
      .map(([slotKey, items]) => {
        const ordered = [...items].sort(
          (a, b) => a.card.cursor - b.card.cursor || a.card.code.localeCompare(b.card.code),
        );
        return {
          ...(slotKey === UNASSIGNED ? {} : { slotId: slotKey as string }),
          rationales: ordered.filter((item) => item.card.entityKind === "rationale"),
          outcomes: ordered.filter((item) => item.card.entityKind !== "rationale"),
        };
      })
      .filter((row) => row.rationales.length || row.outcomes.length);

  const periods: WotPeriod[] = [];
  windows.forEach((summary, index) => {
    const rows = compileRows(buckets[index]);
    if (!rows.length) return;
    periods.push({
      key: summary.id,
      ordinal: summary.ordinal,
      fromCursor: summary.fromCursor,
      toCursor: summary.toCursor,
      ...(summary.status !== "ready" ? { summaryUnavailable: true } : {}),
      rows,
    });
  });
  const tailRows = compileRows(buckets[TRAILING]);
  if (tailRows.length) {
    periods.push({
      key: "wot-trailing",
      fromCursor: Number.isFinite(lastToCursor) ? lastToCursor + 1 : 0,
      rows: tailRows,
    });
  }
  return periods;
}

/** One version of a result and the artifact that version showed. */
export interface WotVersionPreview {
  revisionId: string;
  ordinal: number;
  card: StorylineRevisionCard;
  resource: NonNullable<StorylineRevisionCard["primaryRepresentation"]>;
}

/**
 * The versions of one result that have something to look at, in order.
 *
 * A result's version list says what changed at each version in words. When the
 * result is a table or a chart, the words are the weaker half of the answer:
 * "twelve flats no longer clear the ceiling" is a claim, and the two tables
 * side by side are the evidence. This picks the versions whose artifact can be
 * drawn — the same test the folded bullet uses for its miniature — so the card
 * can show them as a strip.
 *
 * Fewer than two previewable versions is not a comparison, so the caller gets
 * an empty list and shows nothing rather than a strip of one.
 */
export function wotVersionPreviews(
  revisions: readonly { id: string; ordinal: number }[],
  cardByRevisionId: (revisionId: string) => StorylineRevisionCard | undefined,
): WotVersionPreview[] {
  const previews: WotVersionPreview[] = [];
  for (const revision of revisions) {
    const card = cardByRevisionId(revision.id);
    const resource = card?.primaryRepresentation;
    if (!card || !resource) continue;
    if (card.entityKind === "rationale") continue;
    // A locator-only resource names a file without saying how to draw it.
    if (!resource.representation && !resource.outcomePresentation) continue;
    const kind = resource.representation?.kind;
    if (kind !== "table" && kind !== "image" && kind !== "plot") continue;
    previews.push({ revisionId: revision.id, ordinal: revision.ordinal, card, resource });
  }
  return previews.length > 1 ? previews : [];
}
