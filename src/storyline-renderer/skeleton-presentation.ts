export type SkeletonAccountEntityKind = "rationale" | "outcome";

export interface SkeletonAccountReference {
  entityKind: SkeletonAccountEntityKind;
  entityId: string;
  revisionId: string;
}

export interface SkeletonAccountEntity {
  entityKind: SkeletonAccountEntityKind;
  entityId: string;
  code: string;
  revisions: Array<{
    id: string;
    ordinal: number;
    cursor: number;
    statement: string;
  }>;
}

export interface SkeletonAccountLine {
  id: string;
  itemId: string;
  entityKind: SkeletonAccountEntityKind;
  entityId: string;
  revisionId: string;
  code: string;
  revision: number;
  cursor: number;
  statement: string;
  change: "added" | "unchanged";
}

export interface SkeletonAccountVersion {
  id: string;
  ordinal: number;
  cursor: number;
  lines: SkeletonAccountLine[];
  removed: SkeletonAccountLine[];
}

/**
 * Deep presentation seam for one delivery slot. Canonical semantic revisions
 * become a cumulative, browsable account without asking an LLM to rewrite the
 * Agent's plan or invent connective prose.
 *
 * A referenced canonical revision authorizes that entity's history only
 * through its own ordinal and cursor, so replay prefixes cannot leak a future
 * revision. A version is formed for every authorized semantic-revision cursor.
 * A later revision of the same entity replaces its earlier statement; the old
 * statement is kept in `removed`, while the new statement is marked `added`.
 * Independent entities accumulate as separate readable lines.
 */
export function projectSkeletonAccountHistory(
  slotId: string,
  references: readonly SkeletonAccountReference[],
  entities: readonly SkeletonAccountEntity[],
): SkeletonAccountVersion[] {
  const entityByKey = new Map(entities.map((entity) => [
    `${entity.entityKind}:${entity.entityId}`,
    entity,
  ]));
  const cutoffs = new Map<string, { ordinal: number; cursor: number }>();
  for (const reference of references) {
    const entity = entityByKey.get(`${reference.entityKind}:${reference.entityId}`);
    const revision = entity?.revisions.find((item) => item.id === reference.revisionId);
    if (!revision) continue;
    const key = `${reference.entityKind}:${reference.entityId}`;
    const existing = cutoffs.get(key);
    if (!existing || revision.ordinal > existing.ordinal) {
      cutoffs.set(key, { ordinal: revision.ordinal, cursor: revision.cursor });
    }
  }
  const resolved = entities.flatMap((entity): SkeletonAccountLine[] => {
    const cutoff = cutoffs.get(`${entity.entityKind}:${entity.entityId}`);
    if (!cutoff) return [];
    return entity.revisions
      .filter((revision) =>
        revision.ordinal <= cutoff.ordinal && revision.cursor <= cutoff.cursor
      )
      .map((revision) => ({
        id: `${entity.entityKind}:${entity.entityId}:${revision.id}`,
        itemId: `${entity.entityKind}:${entity.entityId}`,
        entityKind: entity.entityKind,
        entityId: entity.entityId,
        revisionId: revision.id,
        code: entity.code,
        revision: revision.ordinal,
        cursor: revision.cursor,
        statement: revision.statement,
        change: "added" as const,
      }));
  }).sort((left, right) =>
    left.cursor - right.cursor
    || left.code.localeCompare(right.code)
    || left.revision - right.revision
    || left.revisionId.localeCompare(right.revisionId)
  );

  const groups = new Map<number, SkeletonAccountLine[]>();
  for (const line of resolved) {
    const group = groups.get(line.cursor) ?? [];
    group.push(line);
    groups.set(line.cursor, group);
  }

  const currentByEntity = new Map<string, SkeletonAccountLine>();
  const versions: SkeletonAccountVersion[] = [];
  for (const [cursor, additions] of groups) {
    const removed: SkeletonAccountLine[] = [];
    const addedIds = new Set(additions.map((line) => line.id));
    for (const line of additions) {
      const entityKey = `${line.entityKind}:${line.entityId}`;
      const previous = currentByEntity.get(entityKey);
      if (previous && previous.id !== line.id) {
        removed.push({ ...previous, change: "unchanged" });
      }
      currentByEntity.set(entityKey, line);
    }
    const lines = [...currentByEntity.values()]
      .sort((left, right) =>
        left.cursor - right.cursor
        || left.code.localeCompare(right.code)
        || left.revision - right.revision
      )
      .map((line): SkeletonAccountLine => ({
        ...line,
        change: addedIds.has(line.id) ? "added" : "unchanged",
      }));
    versions.push({
      id: `${slotId}:account:${cursor}:${versions.length + 1}`,
      ordinal: versions.length + 1,
      cursor,
      lines,
      removed,
    });
  }
  return versions;
}

export interface CuratedSkeletonAccountRevision {
  id: string;
  slotId: string;
  ordinal: number;
  discoveredAtCursor: number;
  items: Array<{
    itemId: string;
    text: string;
    revision: SkeletonAccountReference;
  }>;
}

/**
 * Project Judge-written, Curator-validated slot prose into the same renderer
 * history used by legacy deterministic accounts. Item identity makes a local
 * rewrite visible as one removal plus one addition instead of rewriting the
 * complete slot account.
 */
export function projectCuratedSkeletonAccountHistory(
  slotId: string,
  accountRevisions: readonly CuratedSkeletonAccountRevision[],
  entities: readonly SkeletonAccountEntity[],
): SkeletonAccountVersion[] {
  const entityByKey = new Map(entities.map((entity) => [
    `${entity.entityKind}:${entity.entityId}`,
    entity,
  ]));
  let previousByItem = new Map<string, SkeletonAccountLine>();
  return accountRevisions
    .filter((revision) => revision.slotId === slotId)
    .sort((left, right) =>
      left.ordinal - right.ordinal
      || left.discoveredAtCursor - right.discoveredAtCursor
      || left.id.localeCompare(right.id)
    )
    .flatMap((account): SkeletonAccountVersion[] => {
      const current = account.items.flatMap((item): SkeletonAccountLine[] => {
        const entity = entityByKey.get(
          `${item.revision.entityKind}:${item.revision.entityId}`,
        );
        const revision = entity?.revisions.find(
          (candidate) => candidate.id === item.revision.revisionId,
        );
        if (!entity || !revision) return [];
        const previous = previousByItem.get(item.itemId);
        const unchanged = previous
          && previous.statement === item.text
          && previous.revisionId === item.revision.revisionId;
        return [{
          id: `${account.id}:${item.itemId}:${item.revision.revisionId}`,
          itemId: item.itemId,
          entityKind: item.revision.entityKind,
          entityId: item.revision.entityId,
          revisionId: item.revision.revisionId,
          code: entity.code,
          revision: revision.ordinal,
          cursor: account.discoveredAtCursor,
          statement: item.text,
          change: unchanged ? "unchanged" : "added",
        }];
      });
      if (current.length === 0) return [];
      const currentByItem = new Map(current.map((line) => [line.itemId, line]));
      const removed = [...previousByItem.values()].filter((previous) => {
        const replacement = currentByItem.get(previous.itemId);
        return !replacement
          || replacement.statement !== previous.statement
          || replacement.revisionId !== previous.revisionId;
      }).map((line) => ({ ...line, change: "unchanged" as const }));
      previousByItem = currentByItem;
      return [{
        id: account.id,
        ordinal: account.ordinal,
        cursor: account.discoveredAtCursor,
        lines: current,
        removed,
      }];
    });
}
