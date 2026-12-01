import type { RendererCausalRelation } from "../storyline-curator/renderer-input";
import type {
  SlotTimeline,
  SlotTimelineChange,
  SlotTimelineEvent,
} from "./slot-timeline";

export interface StorylineHistoryRevision {
  entityKind: "rationale" | "outcome";
  entityId: string;
  revisionId: string;
  revision: number;
  cursor: number;
  code: string;
  title: string;
}

export interface StorylineHistorySlotInput {
  id: string;
  label: string;
  timeline: SlotTimeline;
}

export interface StorylineHistoryNode {
  id: string;
  slotId: string;
  eventId: string;
  entityKind: "rationale" | "outcome";
  entityId: string;
  entityKey: string;
  revisionId: string;
  revision: number;
  cursor: number;
  change: SlotTimelineChange;
  reason?: string;
  terminal: boolean;
  current: boolean;
  /** Longest-path depth of this exact revision over this slot's own dependencies. */
  rank: number;
  /** Delivery-level depth across the whole run. Orders rows; never moves columns. */
  globalRank: number;
  column: number;
  row: number;
}

export type StorylineHistoryEdgeKind = "lineage" | "causal";

export interface StorylineHistoryEdge {
  id: string;
  kind: StorylineHistoryEdgeKind;
  fromNodeId: string;
  toNodeId: string;
  relationId?: string;
  role?: RendererCausalRelation["role"];
  summary?: string;
}

export interface StorylineHistoryPortal {
  id: string;
  edgeKind: StorylineHistoryEdgeKind;
  direction: "upstream" | "downstream";
  nodeId: string;
  relationId?: string;
  role?: RendererCausalRelation["role"];
  summary?: string;
  targetSlotId?: string;
  targetSlotLabel: string;
  targetEntityId: string;
  targetRevisionId: string;
  targetCode: string;
  targetRevision: number;
  targetTitle: string;
  /** How many distinct relations this chip stands for after merging by target delivery. */
  count: number;
}

export interface StorylineSlotHistoryGraph {
  slotId: string;
  nodes: StorylineHistoryNode[];
  edges: StorylineHistoryEdge[];
  portals: StorylineHistoryPortal[];
  /** Delivery-level causal depth, version-agnostic. Orders the folded (history-off) view. */
  entityDepth: Record<string, number>;
  columnCount: number;
  rowCount: number;
  versionCount: number;
  relationCount: number;
}

export interface StorylineHistoryRevisionLocation {
  slotId: string;
  slotLabel: string;
  nodeId: string;
  entityId: string;
  revisionId: string;
}

export interface StorylineHistoryGraph {
  slots: Record<string, StorylineSlotHistoryGraph>;
  revisionLocations: Record<string, StorylineHistoryRevisionLocation>;
  diagnostics: string[];
}

interface DependencyEdge {
  id: string;
  kind: StorylineHistoryEdgeKind;
  fromRevisionId: string;
  toRevisionId: string;
  relation?: RendererCausalRelation;
}

interface RawHistoryNode {
  slotId: string;
  event: SlotTimelineEvent;
  terminal: boolean;
  current: boolean;
}

/**
 * Deep presentation module for semantic History. It turns slot event streams
 * and exact-revision causal relations into deterministic, layered graphs.
 *
 * Rows identify deliveries: one delivery owns exactly one row for its whole
 * slot history. Columns are the longest-path depth of an *exact revision* over
 * this slot's own dependencies — the previous version of the same delivery, and
 * the revisions inside this slot it causally depends on. So a version does take
 * a column, because causal relations bind to exact revisions: an outcome may
 * depend on another outcome's v1 while a later delta of that outcome is
 * unrelated, and only a revision-level column can put the edge on v1.
 *
 * Cross-slot causality never moves a column. It would push a card right for a
 * reason the reader cannot see, since boundary-crossing relations render as
 * portals rather than lines. It survives as `globalRank`, which orders rows.
 */
export function compileStorylineHistoryGraph(input: {
  slots: readonly StorylineHistorySlotInput[];
  revisions: readonly StorylineHistoryRevision[];
  relations: readonly RendererCausalRelation[];
  previous?: StorylineHistoryGraph;
}): StorylineHistoryGraph {
  const diagnostics: string[] = [];
  const revisionById = new Map(input.revisions.map((revision) => [revision.revisionId, revision]));
  const slotById = new Map(input.slots.map((slot) => [slot.id, slot]));
  const rawNodes = input.slots.flatMap((slot) => rawNodesForSlot(slot));
  const locationNodeByRevision = preferredRevisionNodes(rawNodes);
  const lineage = lineageDependencies(input.revisions);
  const acceptedCausal = cycleSafeCausalDependencies(
    input.relations,
    revisionById,
    lineage,
    diagnostics,
  );
  const dependencies = [...lineage, ...acceptedCausal];
  const rankByEntity = deliveryDependencyRanks(input.revisions, acceptedCausal);
  const revisionLocations: Record<string, StorylineHistoryRevisionLocation> = {};
  for (const [revisionId, raw] of locationNodeByRevision) {
    const slot = slotById.get(raw.slotId);
    if (!slot) continue;
    revisionLocations[revisionId] = {
      slotId: slot.id,
      slotLabel: slot.label,
      nodeId: raw.event.id,
      entityId: raw.event.entityId,
      revisionId,
    };
  }

  const slots: Record<string, StorylineSlotHistoryGraph> = {};
  for (const slot of input.slots) {
    const slotRawNodes = rawNodes.filter((node) => node.slotId === slot.id);
    const nodes = slotRawNodes.map((raw): StorylineHistoryNode => {
      const revision = revisionById.get(raw.event.revisionId);
      return {
        id: raw.event.id,
        slotId: slot.id,
        eventId: raw.event.id,
        entityKind: raw.event.entityKind,
        entityId: raw.event.entityId,
        entityKey: raw.event.entityKey,
        revisionId: raw.event.revisionId,
        revision: revision?.revision ?? raw.event.ordinal,
        cursor: raw.event.cursor,
        change: raw.event.change,
        ...(credibleReason(raw.event.reason) ? { reason: raw.event.reason.trim() } : {}),
        terminal: raw.terminal,
        current: raw.current,
        rank: 0,
        globalRank: rankByEntity.get(raw.event.entityKey) ?? 0,
        column: 1,
        row: 1,
      };
    });
    const edges: StorylineHistoryEdge[] = [];
    const portals: StorylineHistoryPortal[] = [];

    for (const dependency of dependencies) {
      const from = locationNodeByRevision.get(dependency.fromRevisionId);
      const to = locationNodeByRevision.get(dependency.toRevisionId);
      if (from?.slotId === slot.id && to?.slotId === slot.id) {
        if (from.event.id !== to.event.id) {
          edges.push(edgeForDependency(dependency, from.event.id, to.event.id));
        }
        continue;
      }
      if (from?.slotId === slot.id) {
        portals.push(portalForDependency(
          dependency,
          "downstream",
          from.event.id,
          dependency.toRevisionId,
          revisionById,
          to,
          slotById,
        ));
      }
      if (to?.slotId === slot.id) {
        portals.push(portalForDependency(
          dependency,
          "upstream",
          to.event.id,
          dependency.fromRevisionId,
          revisionById,
          from,
          slotById,
        ));
      }
    }

    for (const terminal of nodes.filter((node) => node.terminal)) {
      const previous = nodes
        .filter((candidate) =>
          !candidate.terminal
          && candidate.entityKey === terminal.entityKey
          && candidate.cursor <= terminal.cursor
        )
        .sort((left, right) => right.cursor - left.cursor || right.revision - left.revision)[0];
      if (previous && previous.id !== terminal.id) {
        edges.push({
          id: `history-lifecycle:${previous.id}:${terminal.id}`,
          kind: "lineage",
          fromNodeId: previous.id,
          toNodeId: terminal.id,
        });
      }
    }

    const nodeIds = new Set(nodes.map((node) => node.id));
    const slotEdges = uniqueEdges(edges).filter((edge) =>
      nodeIds.has(edge.fromNodeId) && nodeIds.has(edge.toNodeId)
    );
    const positioned = positionSlotNodes(
      nodes,
      revisionDependencyRanks(nodes, slotEdges),
      input.previous?.slots[slot.id],
    );
    const positionedById = new Map(positioned.map((node) => [node.id, node]));
    const positionedEdges = slotEdges;
    const positionedPortals = mergePortals(portals).filter((portal) =>
      positionedById.has(portal.nodeId)
    );
    slots[slot.id] = {
      slotId: slot.id,
      nodes: positioned,
      edges: positionedEdges,
      portals: positionedPortals,
      entityDepth: Object.fromEntries(
        [...new Set(positioned.map((node) => node.entityKey))]
          .map((entityKey) => [entityKey, rankByEntity.get(entityKey) ?? 0]),
      ),
      columnCount: Math.max(1, ...positioned.map((node) => node.column)),
      rowCount: Math.max(1, ...positioned.map((node) => node.row)),
      versionCount: positioned.filter((node) => !node.terminal).length,
      relationCount: new Set([
        ...positionedEdges.flatMap((edge) => edge.relationId ? [edge.relationId] : []),
        ...positionedPortals.flatMap((portal) => portal.relationId ? [portal.relationId] : []),
      ]).size,
    };
  }

  return { slots, revisionLocations, diagnostics };
}

function rawNodesForSlot(slot: StorylineHistorySlotInput): RawHistoryNode[] {
  const current = new Set(slot.timeline.current.map((item) => item.revisionId));
  const lastEventByEntity = new Map<string, string>();
  for (const column of slot.timeline.columns) {
    for (const event of column.events) lastEventByEntity.set(event.entityKey, event.id);
  }
  return slot.timeline.columns.flatMap((column) => column.events.map((event) => ({
    slotId: slot.id,
    event,
    terminal: event.change === "removed" || event.change === "moved_out",
    current: current.has(event.revisionId) && lastEventByEntity.get(event.entityKey) === event.id,
  })));
}

function preferredRevisionNodes(nodes: readonly RawHistoryNode[]): Map<string, RawHistoryNode> {
  const result = new Map<string, RawHistoryNode>();
  for (const node of [...nodes].sort(rawNodeOrder)) {
    if (node.terminal || result.has(node.event.revisionId)) continue;
    result.set(node.event.revisionId, node);
  }
  return result;
}

function rawNodeOrder(left: RawHistoryNode, right: RawHistoryNode): number {
  return left.event.cursor - right.event.cursor
    || left.event.ordinal - right.event.ordinal
    || left.slotId.localeCompare(right.slotId)
    || left.event.id.localeCompare(right.event.id);
}

function lineageDependencies(
  revisions: readonly StorylineHistoryRevision[],
): DependencyEdge[] {
  const byEntity = new Map<string, StorylineHistoryRevision[]>();
  for (const revision of revisions) {
    const key = `${revision.entityKind}:${revision.entityId}`;
    const group = byEntity.get(key) ?? [];
    group.push(revision);
    byEntity.set(key, group);
  }
  return [...byEntity.entries()].flatMap(([entityKey, group]) => {
    group.sort((left, right) =>
      left.revision - right.revision
      || left.cursor - right.cursor
      || left.revisionId.localeCompare(right.revisionId)
    );
    return group.slice(1).map((revision, index) => ({
      id: `history-lineage:${entityKey}:${group[index].revisionId}:${revision.revisionId}`,
      kind: "lineage" as const,
      fromRevisionId: group[index].revisionId,
      toRevisionId: revision.revisionId,
    }));
  });
}

function cycleSafeCausalDependencies(
  relations: readonly RendererCausalRelation[],
  revisions: ReadonlyMap<string, StorylineHistoryRevision>,
  lineage: readonly DependencyEdge[],
  diagnostics: string[],
): DependencyEdge[] {
  const adjacency = adjacencyFor(lineage);
  const accepted: DependencyEdge[] = [];
  for (const relation of [...relations].sort((left, right) => left.id.localeCompare(right.id))) {
    const from = relation.from.revisionId;
    const to = relation.to.revisionId;
    if (!revisions.has(from) || !revisions.has(to)) {
      diagnostics.push(`History relation ${relation.id} has a missing revision endpoint.`);
      continue;
    }
    if (from === to || hasPath(adjacency, to, from)) {
      diagnostics.push(`History relation ${relation.id} was excluded because it creates a cycle.`);
      continue;
    }
    const edge: DependencyEdge = {
      id: `history-causal:${relation.id}`,
      kind: "causal",
      fromRevisionId: from,
      toRevisionId: to,
      relation,
    };
    accepted.push(edge);
    const targets = adjacency.get(from) ?? new Set<string>();
    targets.add(to);
    adjacency.set(from, targets);
  }
  return accepted;
}

function deliveryDependencyRanks(
  revisions: readonly StorylineHistoryRevision[],
  edges: readonly DependencyEdge[],
): Map<string, number> {
  const entityByRevision = new Map(revisions.map((revision) => [
    revision.revisionId,
    `${revision.entityKind}:${revision.entityId}`,
  ]));
  const ids = [...new Set(entityByRevision.values())];
  const rank = new Map(ids.map((id) => [id, 0]));
  const indegree = new Map(ids.map((id) => [id, 0]));
  const outgoing = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const edge of edges) {
    const from = entityByRevision.get(edge.fromRevisionId);
    const to = entityByRevision.get(edge.toRevisionId);
    if (!from || !to || from === to || seen.has(`${from}:${to}`)) continue;
    seen.add(`${from}:${to}`);
    indegree.set(to, (indegree.get(to) ?? 0) + 1);
    const group = outgoing.get(from) ?? [];
    group.push(to);
    outgoing.set(from, group);
  }
  const queue = ids.filter((id) => indegree.get(id) === 0).sort();
  while (queue.length) {
    const id = queue.shift()!;
    for (const target of outgoing.get(id) ?? []) {
      rank.set(target, Math.max(
        rank.get(target) ?? 0,
        (rank.get(id) ?? 0) + 1,
      ));
      indegree.set(target, (indegree.get(target) ?? 1) - 1);
      if (indegree.get(target) === 0) {
        queue.push(target);
        queue.sort();
      }
    }
  }
  return rank;
}

/**
 * Longest-path depth per exact revision over this slot's own dependencies.
 * Cross-slot relations are absent from `edges` by construction, so they cannot
 * push a revision right for a reason the canvas never draws.
 */
function revisionDependencyRanks(
  nodes: readonly StorylineHistoryNode[],
  edges: readonly StorylineHistoryEdge[],
): Map<string, number> {
  const ids = nodes.map((node) => node.id);
  const rank = new Map(ids.map((id) => [id, 0]));
  const indegree = new Map(ids.map((id) => [id, 0]));
  const outgoing = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const edge of edges) {
    const key = `${edge.fromNodeId}:${edge.toNodeId}`;
    if (edge.fromNodeId === edge.toNodeId || seen.has(key)) continue;
    if (!rank.has(edge.fromNodeId) || !rank.has(edge.toNodeId)) continue;
    seen.add(key);
    indegree.set(edge.toNodeId, (indegree.get(edge.toNodeId) ?? 0) + 1);
    const group = outgoing.get(edge.fromNodeId) ?? [];
    group.push(edge.toNodeId);
    outgoing.set(edge.fromNodeId, group);
  }
  const queue = ids.filter((id) => indegree.get(id) === 0).sort();
  while (queue.length) {
    const id = queue.shift()!;
    for (const target of outgoing.get(id) ?? []) {
      rank.set(target, Math.max(rank.get(target) ?? 0, (rank.get(id) ?? 0) + 1));
      indegree.set(target, (indegree.get(target) ?? 1) - 1);
      if (indegree.get(target) === 0) {
        queue.push(target);
        queue.sort();
      }
    }
  }
  return rank;
}

function positionSlotNodes(
  nodes: readonly StorylineHistoryNode[],
  rankByNode: ReadonlyMap<string, number>,
  previous?: StorylineSlotHistoryGraph,
): StorylineHistoryNode[] {
  const rankFor = (node: StorylineHistoryNode) => rankByNode.get(node.id) ?? 0;
  const ranks = [...new Set(nodes.map(rankFor))].sort((left, right) => left - right);
  const columnByRank = new Map(ranks.map((rank, index) => [rank, index + 1]));
  const ranked = nodes.map((node) => ({
    ...node,
    rank: rankFor(node),
    column: columnByRank.get(rankFor(node)) ?? 1,
  }));
  const previousRowByEntity = new Map<string, number>();
  for (const node of previous?.nodes ?? []) {
    if (!previousRowByEntity.has(node.entityKey)) previousRowByEntity.set(node.entityKey, node.row);
  }
  const firstNodeByEntity = new Map<string, StorylineHistoryNode>();
  for (const node of ranked) {
    const first = firstNodeByEntity.get(node.entityKey);
    if (!first || node.column < first.column || (
      node.column === first.column && (node.cursor < first.cursor || (
        node.cursor === first.cursor && node.id.localeCompare(first.id) < 0
      ))
    )) firstNodeByEntity.set(node.entityKey, node);
  }
  const entityOrder = [...firstNodeByEntity.entries()].sort(([leftKey, left], [rightKey, right]) =>
    (previousRowByEntity.get(leftKey) ?? Number.MAX_SAFE_INTEGER)
      - (previousRowByEntity.get(rightKey) ?? Number.MAX_SAFE_INTEGER)
    || left.globalRank - right.globalRank
    || left.column - right.column
    || left.cursor - right.cursor
    || leftKey.localeCompare(rightKey)
  );
  const rowByEntity = new Map(entityOrder.map(([entityKey], index) => [entityKey, index + 1]));
  return ranked.map((node) => ({
    ...node,
    row: rowByEntity.get(node.entityKey) ?? 1,
  })).sort((left, right) => left.column - right.column || left.row - right.row || left.id.localeCompare(right.id));
}

function edgeForDependency(
  dependency: DependencyEdge,
  fromNodeId: string,
  toNodeId: string,
): StorylineHistoryEdge {
  return {
    id: dependency.id,
    kind: dependency.kind,
    fromNodeId,
    toNodeId,
    ...(dependency.relation ? {
      relationId: dependency.relation.id,
      role: dependency.relation.role,
      summary: dependency.relation.summary,
    } : {}),
  };
}

function portalForDependency(
  dependency: DependencyEdge,
  direction: "upstream" | "downstream",
  nodeId: string,
  targetRevisionId: string,
  revisions: ReadonlyMap<string, StorylineHistoryRevision>,
  target: RawHistoryNode | undefined,
  slots: ReadonlyMap<string, StorylineHistorySlotInput>,
): StorylineHistoryPortal {
  const revision = revisions.get(targetRevisionId);
  const targetSlot = target ? slots.get(target.slotId) : undefined;
  const targetEntityId = revision?.entityId ?? target?.event.entityId ?? "unknown";
  return {
    // Keyed by target delivery, not by relation, so mergePortals folds duplicates.
    id: `history-portal:${direction}:${nodeId}:${targetEntityId}`,
    edgeKind: dependency.kind,
    direction,
    nodeId,
    count: 1,
    ...(dependency.relation ? {
      relationId: dependency.relation.id,
      role: dependency.relation.role,
      summary: dependency.relation.summary,
    } : {}),
    ...(targetSlot ? { targetSlotId: targetSlot.id } : {}),
    targetSlotLabel: targetSlot?.label ?? "Unassigned results",
    targetEntityId,
    targetRevisionId,
    targetCode: revision?.code ?? "?",
    targetRevision: revision?.revision ?? target?.event.ordinal ?? 1,
    targetTitle: revision?.title ?? "Related delivery",
  };
}

function adjacencyFor(edges: readonly DependencyEdge[]): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const edge of edges) {
    const targets = result.get(edge.fromRevisionId) ?? new Set<string>();
    targets.add(edge.toRevisionId);
    result.set(edge.fromRevisionId, targets);
  }
  return result;
}

function hasPath(adjacency: ReadonlyMap<string, ReadonlySet<string>>, from: string, to: string): boolean {
  const pending = [from];
  const visited = new Set<string>();
  while (pending.length) {
    const current = pending.pop()!;
    if (current === to) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    pending.push(...(adjacency.get(current) ?? []));
  }
  return false;
}

function credibleReason(reason: string | undefined): boolean {
  if (!reason?.trim()) return false;
  return !/^(?:account|slot-account|.+:derived:|.+:events:)[-:\w]*$/iu.test(reason.trim());
}

function uniqueEdges(edges: readonly StorylineHistoryEdge[]): StorylineHistoryEdge[] {
  return [...new Map(edges.map((edge) => [edge.id, edge])).values()];
}

/**
 * One chip per (node, direction, target delivery). Two relations from the same
 * revision to the same delivery are one reference to the reader, not two boxes.
 */
function mergePortals(portals: readonly StorylineHistoryPortal[]): StorylineHistoryPortal[] {
  const byKey = new Map<string, StorylineHistoryPortal>();
  const sorted = [...portals].sort((left, right) =>
    (left.relationId ?? "").localeCompare(right.relationId ?? "")
    || left.id.localeCompare(right.id)
  );
  for (const portal of sorted) {
    const existing = byKey.get(portal.id);
    if (existing) {
      existing.count += 1;
      continue;
    }
    byKey.set(portal.id, { ...portal });
  }
  return [...byKey.values()];
}

export interface StorylineHistoryConnectorPoint {
  nodeId: string;
  inX: number;
  outX: number;
  y: number;
}

export interface StorylineHistoryConnector extends StorylineHistoryEdge {
  path: string;
  labelX: number;
  labelY: number;
}

export interface StorylinePortalConnectorProjection {
  width: number;
  height: number;
  paths: string[];
}

/**
 * Project one side's cross-slot chips onto real pixel geometry.
 *
 * The rail is vertically centred on the card, so the card port sits at the
 * rail's own mid-height and every curve is drawn in the same pixel space it is
 * painted in. The previous projection normalised into a 100-unit box stretched
 * with `preserveAspectRatio="none"`, which made one relation draw a different
 * curve on every card depending on that card's height.
 */
export function projectStorylinePortalConnectors(input: {
  direction: "upstream" | "downstream";
  count: number;
  chipWidth: number;
  chipHeight: number;
  chipGap: number;
  leadWidth: number;
}): StorylinePortalConnectorProjection {
  const width = input.chipWidth + input.leadWidth;
  const height = input.count > 0
    ? input.count * input.chipHeight + (input.count - 1) * input.chipGap
    : 0;
  const portY = round(height / 2);
  const chipY = (index: number) =>
    round(index * (input.chipHeight + input.chipGap) + input.chipHeight / 2);
  const bend = round(input.leadWidth * 0.55);
  return {
    width,
    height,
    paths: Array.from({ length: input.count }, (_, index) => {
      const y = chipY(index);
      if (input.direction === "upstream") {
        // chip right edge -> card left port
        return `M ${round(input.chipWidth)} ${y} C ${round(input.chipWidth + bend)} ${y}, ${round(width - bend)} ${portY}, ${round(width)} ${portY}`;
      }
      // card right port -> chip left edge
      return `M 0 ${portY} C ${round(bend)} ${portY}, ${round(input.leadWidth - bend)} ${y}, ${round(input.leadWidth)} ${y}`;
    }),
  };
}

/** Project semantic graph edges onto measured card ports. */
export function projectStorylineHistoryConnectors(
  edges: readonly StorylineHistoryEdge[],
  points: readonly StorylineHistoryConnectorPoint[],
): StorylineHistoryConnector[] {
  const pointByNode = new Map(points.map((point) => [point.nodeId, point]));
  return edges.flatMap((edge) => {
    const from = pointByNode.get(edge.fromNodeId);
    const to = pointByNode.get(edge.toNodeId);
    if (!from || !to) return [];
    const distance = Math.max(34, (to.inX - from.outX) * 0.36);
    const path = Math.abs(from.y - to.y) < 1
      ? `M ${round(from.outX)} ${round(from.y)} L ${round(to.inX)} ${round(to.y)}`
      : `M ${round(from.outX)} ${round(from.y)} C ${round(from.outX + distance)} ${round(from.y)}, ${round(to.inX - distance)} ${round(to.y)}, ${round(to.inX)} ${round(to.y)}`;
    return [{
      ...edge,
      path,
      labelX: round((from.outX + to.inX) / 2),
      labelY: round((from.y + to.y) / 2),
    }];
  });
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
