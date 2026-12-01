export type SlotTimelineEntityKind = "rationale" | "outcome";
export type SlotTimelineChange = "added" | "updated" | "moved_in" | "moved_out" | "removed";

export interface SlotTimelineRevisionRef {
  entityKind: SlotTimelineEntityKind;
  entityId: string;
  revisionId: string;
}

export interface SlotTimelineAvailableRevision extends SlotTimelineRevisionRef {
  ordinal: number;
  cursor: number;
}

export interface SlotTimelineAccountRevision {
  id: string;
  ordinal: number;
  cursor: number;
  items: Array<{
    itemId: string;
    text: string;
    revision: SlotTimelineRevisionRef;
  }>;
}

export interface SlotTimelineExplicitEvent {
  id: string;
  slotId: string;
  entityKind: SlotTimelineEntityKind;
  entityId: string;
  change: "added" | "revised" | "moved_in" | "moved_out" | "removed";
  cursor: number;
  reason: string;
  revisionId?: string;
  otherSlotId?: string;
}

export interface SlotTimelineEvent extends SlotTimelineRevisionRef {
  id: string;
  itemId: string;
  entityKey: string;
  change: SlotTimelineChange;
  accountText: string;
  reason: string;
  otherSlotId?: string;
  ordinal: number;
  cursor: number;
}

export interface SlotTimelineColumn {
  id: string;
  ordinal: number;
  cursor: number;
  events: SlotTimelineEvent[];
}

export interface SlotTimelineCurrentItem extends SlotTimelineRevisionRef {
  itemId: string;
  entityKey: string;
  accountText: string;
  ordinal: number;
  cursor: number;
}

export interface SlotTimeline {
  current: SlotTimelineCurrentItem[];
  columns: SlotTimelineColumn[];
  eventCount: number;
}

export interface SlotTimelineTrack {
  entityKey: string;
  current: boolean;
  eventIds: string[];
}

export interface SlotTimelineCell {
  event: SlotTimelineEvent;
  column: number;
  row: number;
  current: boolean;
}

export interface SlotTimelineSegment {
  id: string;
  entityKey: string;
  fromEventId: string;
  toEventId: string;
  fromColumn: number;
  toColumn: number;
  fromRow: number;
  toRow: number;
}

export interface ProgressiveSlotTimelineLayout {
  tracks: SlotTimelineTrack[];
  cells: SlotTimelineCell[];
  segments: SlotTimelineSegment[];
  rowCount: number;
  crossingCount: number;
  bendCount: number;
}

export interface SlotTimelineConnectorPoint {
  eventId: string;
  entityKey: string;
  inX: number;
  outX: number;
  y: number;
}

export interface SlotTimelineConnector {
  id: string;
  entityKey: string;
  fromEventId: string;
  toEventId: string;
  path: string;
}

/**
 * Deep presentation seam for one delivery slot. It turns cumulative account
 * snapshots into a compact change-only timeline. Canonical revision identity
 * remains stable while columns are free to pack cards vertically.
 */
export function compileSlotTimeline(input: {
  slotId: string;
  references: readonly SlotTimelineRevisionRef[];
  accountRevisions?: readonly SlotTimelineAccountRevision[];
  entityEvents?: readonly SlotTimelineExplicitEvent[];
  availableRevisions: readonly SlotTimelineAvailableRevision[];
}): SlotTimeline {
  const available = new Map(input.availableRevisions.map((revision) => [
    revision.revisionId,
    revision,
  ]));
  if (input.entityEvents?.length) {
    return compileExplicitTimeline(input, available);
  }
  const accounts = input.accountRevisions?.length
    ? [...input.accountRevisions]
      .sort(accountOrder)
      .map((account) => ({
        ...account,
        items: account.items.filter((item) => available.has(item.revision.revisionId)),
      }))
    : fallbackAccounts(input.slotId, input.references, available);

  let previous = new Map<string, SlotTimelineCurrentItem>();
  const columns: SlotTimelineColumn[] = [];
  for (const account of accounts) {
    const current = new Map<string, SlotTimelineCurrentItem>();
    for (const item of account.items) {
      const revision = available.get(item.revision.revisionId);
      if (!revision) continue;
      current.set(item.itemId, {
        itemId: item.itemId,
        entityKey: entityKey(item.revision),
        accountText: item.text,
        entityKind: item.revision.entityKind,
        entityId: item.revision.entityId,
        revisionId: item.revision.revisionId,
        ordinal: revision.ordinal,
        cursor: revision.cursor,
      });
    }

    const events: SlotTimelineEvent[] = [];
    for (const item of current.values()) {
      const prior = previous.get(item.itemId);
      if (!prior) {
        events.push(eventFromCurrent(account, item, "added"));
      } else if (
        prior.revisionId !== item.revisionId
        || prior.accountText !== item.accountText
      ) {
        events.push(eventFromCurrent(account, item, "updated"));
      }
    }
    for (const prior of previous.values()) {
      if (!current.has(prior.itemId)) {
        events.push(eventFromCurrent(account, prior, "removed"));
      }
    }
    events.sort(eventOrder);
    if (events.length) {
      columns.push({
        id: account.id,
        ordinal: account.ordinal,
        cursor: account.cursor,
        events,
      });
    }
    previous = current;
  }

  const current = [...previous.values()].sort((left, right) =>
    right.cursor - left.cursor
    || right.ordinal - left.ordinal
    || left.entityKey.localeCompare(right.entityKey)
  );
  return {
    current,
    columns,
    eventCount: columns.reduce((sum, column) => sum + column.events.length, 0),
  };
}

/** Compact a visible timeline prefix into a bounded layered storyline. */
export function solveProgressiveSlotLayout(input: {
  timeline: SlotTimeline;
  previousRows?: Readonly<Record<string, number>>;
}): ProgressiveSlotTimelineLayout {
  type LayerEvent = SlotTimelineEvent & { column: number };
  const currentKeys = new Set(input.timeline.current.map((item) => item.entityKey));
  const columns: LayerEvent[][] = input.timeline.columns.map((column, columnIndex) =>
    column.events.map((event) => ({ ...event, column: columnIndex + 1 }))
  );
  const eventsByEntity = groupLayerEvents(columns.flat());
  const orderedEntities = [...eventsByEntity.entries()].sort(([, left], [, right]) =>
    (left[0]?.cursor ?? 0) - (right[0]?.cursor ?? 0)
    || (left[0]?.ordinal ?? 0) - (right[0]?.ordinal ?? 0)
    || left[0].entityKey.localeCompare(right[0].entityKey)
  );
  const rowByEntity = new Map(orderedEntities.map(([key], index) => [key, index + 1]));
  const rowCount = orderedEntities.length;
  const semanticSegments = [...eventsByEntity.entries()].flatMap(([key, events]) =>
    events.slice(1).map((event, index) => ({
      id: `${key}:${events[index].id}:${event.id}`,
      entityKey: key,
      fromEventId: events[index].id,
      toEventId: event.id,
      fromColumn: events[index].column,
      toColumn: event.column,
    }))
  );
  const tracks = orderedEntities.map(([key, events]) => ({
    entityKey: key,
    current: currentKeys.has(key),
    eventIds: events.map((event) => event.id),
  }));
  const cells = [...eventsByEntity.entries()].flatMap(([key, events]) => {
    const lastEventId = events.at(-1)?.id;
    return events.map((event) => ({
      event,
      column: event.column,
      row: rowByEntity.get(key) ?? 1,
      current: currentKeys.has(key) && event.id === lastEventId,
    }));
  });
  const segments = semanticSegments.map((segment) => ({
    ...segment,
    fromRow: rowByEntity.get(segment.entityKey) ?? 1,
    toRow: rowByEntity.get(segment.entityKey) ?? 1,
  }));

  return {
    tracks,
    cells,
    segments,
    rowCount,
    crossingCount: 0,
    bendCount: 0,
  };
}

/** Project compact semantic segments onto measured ports, curving only when rows differ. */
export function projectSlotTimelineConnectors(
  segments: readonly SlotTimelineSegment[],
  points: readonly SlotTimelineConnectorPoint[],
): SlotTimelineConnector[] {
  const pointByEvent = new Map(points.map((point) => [point.eventId, point]));
  return segments.flatMap((segment) => {
    const from = pointByEvent.get(segment.fromEventId);
    const to = pointByEvent.get(segment.toEventId);
    if (!from || !to) return [];
    const straight = Math.abs(from.y - to.y) < 1;
    const distance = Math.max(32, (to.inX - from.outX) * 0.34);
    return [{
      id: segment.id,
      entityKey: segment.entityKey,
      fromEventId: segment.fromEventId,
      toEventId: segment.toEventId,
      path: straight
        ? `M ${round(from.outX)} ${round(from.y)} L ${round(to.inX)} ${round(to.y)}`
        : `M ${round(from.outX)} ${round(from.y)} C ${round(from.outX + distance)} ${round(from.y)}, ${round(to.inX - distance)} ${round(to.y)}, ${round(to.inX)} ${round(to.y)}`,
    }];
  });
}

function groupLayerEvents<T extends SlotTimelineEvent & { column: number }>(events: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const event of events) {
    const group = groups.get(event.entityKey) ?? [];
    group.push(event);
    groups.set(event.entityKey, group);
  }
  for (const group of groups.values()) {
    group.sort((left, right) => left.column - right.column || left.id.localeCompare(right.id));
  }
  return groups;
}

function fallbackAccounts(
  slotId: string,
  references: readonly SlotTimelineRevisionRef[],
  available: ReadonlyMap<string, SlotTimelineAvailableRevision>,
): SlotTimelineAccountRevision[] {
  const latest = new Map<string, SlotTimelineCurrentItem>();
  const groups = new Map<number, SlotTimelineRevisionRef[]>();
  for (const reference of references) {
    const cutoff = available.get(reference.revisionId);
    if (!cutoff) continue;
    for (const revision of available.values()) {
      if (
        revision.entityKind !== reference.entityKind
        || revision.entityId !== reference.entityId
        || revision.ordinal > cutoff.ordinal
        || revision.cursor > cutoff.cursor
      ) continue;
      const group = groups.get(revision.cursor) ?? [];
      if (!group.some((item) => item.revisionId === revision.revisionId)) {
        group.push({
          entityKind: revision.entityKind,
          entityId: revision.entityId,
          revisionId: revision.revisionId,
        });
      }
      groups.set(revision.cursor, group);
    }
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left - right)
    .map(([cursor, additions], index) => {
      for (const reference of additions) {
        const revision = available.get(reference.revisionId)!;
        latest.set(entityKey(reference), {
          itemId: entityKey(reference),
          entityKey: entityKey(reference),
          accountText: "",
          ...reference,
          ordinal: revision.ordinal,
          cursor: revision.cursor,
        });
      }
      return {
        id: `${slotId}:derived:${cursor}:${index + 1}`,
        ordinal: index + 1,
        cursor,
        items: [...latest.values()].map((item) => ({
          itemId: item.itemId,
          text: item.accountText,
          revision: {
            entityKind: item.entityKind,
            entityId: item.entityId,
            revisionId: item.revisionId,
          },
        })),
      };
    });
}

function eventFromCurrent(
  account: SlotTimelineAccountRevision,
  item: SlotTimelineCurrentItem,
  change: SlotTimelineChange,
): SlotTimelineEvent {
  return {
    id: `${account.id}:${change}:${item.itemId}:${item.revisionId}`,
    itemId: item.itemId,
    entityKey: item.entityKey,
    change,
    accountText: item.accountText,
    reason: account.id,
    entityKind: item.entityKind,
    entityId: item.entityId,
    revisionId: item.revisionId,
    ordinal: item.ordinal,
    cursor: item.cursor,
  };
}

function compileExplicitTimeline(
  input: {
    slotId: string;
    references: readonly SlotTimelineRevisionRef[];
    entityEvents?: readonly SlotTimelineExplicitEvent[];
  },
  available: ReadonlyMap<string, SlotTimelineAvailableRevision>,
): SlotTimeline {
  const events = [...(input.entityEvents ?? [])]
    .filter((event) => event.slotId === input.slotId && event.revisionId && available.has(event.revisionId))
    .sort((left, right) => left.cursor - right.cursor || left.id.localeCompare(right.id));
  const cursorOrdinals = new Map<number, number>();
  for (const cursor of [...new Set(events.map((event) => event.cursor))]) {
    cursorOrdinals.set(cursor, cursorOrdinals.size + 1);
  }
  const grouped = new Map<number, SlotTimelineEvent[]>();
  for (const event of events) {
    const revision = available.get(event.revisionId!);
    if (!revision) continue;
    const normalized: SlotTimelineEvent = {
      id: event.id,
      itemId: `${event.entityKind}:${event.entityId}`,
      entityKey: `${event.entityKind}:${event.entityId}`,
      change: event.change === "revised" ? "updated" : event.change,
      accountText: "",
      reason: event.reason,
      ...(event.otherSlotId ? { otherSlotId: event.otherSlotId } : {}),
      entityKind: event.entityKind,
      entityId: event.entityId,
      revisionId: event.revisionId!,
      ordinal: revision.ordinal,
      cursor: event.cursor,
    };
    const group = grouped.get(event.cursor) ?? [];
    group.push(normalized);
    grouped.set(event.cursor, group);
  }
  const columns = [...grouped.entries()].map(([cursor, columnEvents]) => ({
    id: `${input.slotId}:events:${cursor}`,
    ordinal: cursorOrdinals.get(cursor) ?? 1,
    cursor,
    events: columnEvents.sort(eventOrder),
  }));
  const current = input.references.flatMap((reference) => {
    const revision = available.get(reference.revisionId);
    if (!revision) return [];
    return [{
      itemId: `${reference.entityKind}:${reference.entityId}`,
      entityKey: `${reference.entityKind}:${reference.entityId}`,
      accountText: "",
      ...reference,
      ordinal: revision.ordinal,
      cursor: revision.cursor,
    }];
  });
  return {
    current,
    columns,
    eventCount: columns.reduce((sum, column) => sum + column.events.length, 0),
  };
}

function entityKey(reference: SlotTimelineRevisionRef): string {
  return `${reference.entityKind}:${reference.entityId}`;
}

function accountOrder(left: SlotTimelineAccountRevision, right: SlotTimelineAccountRevision): number {
  return left.ordinal - right.ordinal || left.cursor - right.cursor || left.id.localeCompare(right.id);
}

function eventOrder(left: SlotTimelineEvent, right: SlotTimelineEvent): number {
  const rank: Record<SlotTimelineChange, number> = {
    added: 0,
    moved_in: 1,
    updated: 2,
    moved_out: 3,
    removed: 4,
  };
  return rank[left.change] - rank[right.change]
    || right.cursor - left.cursor
    || right.ordinal - left.ordinal
    || left.entityKey.localeCompare(right.entityKey);
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
