"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import {
  EventSourceStorylineSource,
  FixtureOutcomeContentSource,
  FixtureStorylineSource,
  LoopbackOutcomeContentSource,
  RecordedStorylineReplaySource,
  compileStorylineScene,
  createInitialRuntimeState,
  createInitialReplayState,
  deriveStorylineObservability,
  inspectionFilesAtCursor,
  reduceStorylineMessage,
  resolveStorylineClientSourceConfig,
  type OutcomeContentResult,
  type OutcomeContentSource,
  type RendererActivitySummary,
  type RendererTraceEntry,
  type RendererVisibleFile,
  type RendererOutcomeRepresentation,
  type RendererStorylineInput,
  type StorylineClientSourceConfig,
  type StorylineRuntimeState,
  type StorylineReplayState,
  type StorylineScene,
  type StorylineSceneResource,
  type StorylineRevisionCard,
  type StorylineRevisionSummary,
} from "@/src/storyline-renderer";

import styles from "./storyline.module.css";
import {
  attachBaselineTraceAtoms,
  deriveEvidenceSourceCounts,
  deriveEvidenceSourceCountsForAtoms,
  evidenceSourceLabel,
  type EvidenceSourceCounts,
} from "./evidence-sources";
import type { BaselineProgressSnapshot } from "../storyline-baseline/types";
import {
  compileWotPeriods,
  wotVersionPreviews,
  type WotPeriodCard,
  type WotVersionPreview,
} from "./wot-periods";

export interface StorylineExperienceProps {
  fixture: RendererStorylineInput;
  liveUrl?: string;
  expectedRunId?: string;
  defaultMode?: "live" | "replay" | "fixture";
  recordingUrl?: string;
  replayInitialPosition?: "start" | "end";
}

type SourceMode = "live" | "replay" | "fixture";
// "wot" is the PARSE board: chronological time windows carrying the Outcome
// and Rationale cards. "baseline" is the periodic activity summary view.
type ProgressView = "baseline" | "wot";

export interface EvidenceFocus {
  entityId: string;
  revisionId: string;
}

/**
 * The captured files, by path. A frozen recording has no content service
 * behind it, so a card whose result is a chart or a page can only be drawn
 * from the text the recording captured — the same source the file preview
 * already reads. Passing it down through every card, slot and version would
 * mean threading one prop through a dozen components that have no use for it.
 */
const CapturedFilesContext = createContext<ReadonlyMap<string, RendererVisibleFile>>(new Map());

const CONTEXT_WIDTH_KEY = "parse:context-width";
const FILES_WIDTH_KEY = "parse:files-width";
const DEFAULT_CONTEXT_WIDTH_RATIO = 1 / 4;
const DEFAULT_FILES_WIDTH_RATIO = 1 / 6;
const LEGACY_CONTEXT_WIDTH = 320;
const LEGACY_FILES_WIDTH = 300;

export function toggleRevisionSelection(
  currentEntityId: string | undefined,
  currentRevisionId: string | undefined,
  nextEntityId: string,
  nextRevisionId: string,
): { entityId: string | undefined; revisionId: string | undefined } {
  if (currentEntityId === nextEntityId && currentRevisionId === nextRevisionId) {
    return { entityId: undefined, revisionId: undefined };
  }
  return { entityId: nextEntityId, revisionId: nextRevisionId };
}

export function toggleEvidenceFocus(
  current: EvidenceFocus | undefined,
  nextEntityId: string,
  nextRevisionId: string,
): EvidenceFocus | undefined {
  if (current?.entityId === nextEntityId && current.revisionId === nextRevisionId) {
    return undefined;
  }
  return { entityId: nextEntityId, revisionId: nextRevisionId };
}

export function StorylineExperience({
  fixture,
  liveUrl,
  expectedRunId,
  defaultMode,
  recordingUrl,
  replayInitialPosition = "start",
}: StorylineExperienceProps) {
  const effectiveLiveUrl = recordingUrl && defaultMode === "replay"
    ? (liveUrl ?? "http://127.0.0.1:4318/events")
    : liveUrl;
  const defaults = useMemo(
    () => resolveStorylineClientSourceConfig("", {
      defaultMode,
      liveUrl: effectiveLiveUrl,
      expectedRunId,
    }),
    [defaultMode, effectiveLiveUrl, expectedRunId],
  );
  const [clientConfig, setClientConfig] = useState<StorylineClientSourceConfig>(defaults);
  const [sourceMode, setSourceMode] = useState<SourceMode>(defaults.mode);
  const [progressView, setProgressView] = useState<ProgressView>("wot");
  const [resolved, setResolved] = useState(false);
  const [runtime, setRuntime] = useState<StorylineRuntimeState>(() =>
    createInitialRuntimeState(
      defaults.mode === "fixture" ? fixture.run.id : defaults.expectedRunId,
    )
  );
  const [replayState, setReplayState] = useState<StorylineReplayState>(() =>
    createInitialReplayState()
  );
  const [scene, setScene] = useState<StorylineScene>();
  const [selectedEntityId, setSelectedEntityId] = useState<string>();
  const [selectedRevisionId, setSelectedRevisionId] = useState<string>();
  const [evidenceFocus, setEvidenceFocus] = useState<EvidenceFocus>();
  const [baselineEvidenceFocus, setBaselineEvidenceFocus] = useState<string[]>();
  const [contextWidth, setContextWidth] = useState(360);
  const [filesWidth, setFilesWidth] = useState(240);
  // The workspace is supporting material, not the delivery: it opens when a
  // reader wants it rather than taking a column of every screen.
  const [filesOpen, setFilesOpen] = useState(false);
  const [selectedFilePath, setSelectedFilePath] = useState<string>();
  const panelWidthsReadyRef = useRef(false);
  const [expandedTraceIds, setExpandedTraceIds] = useState<Set<string>>(() => new Set());
  const [relatedTracesOnly, setRelatedTracesOnly] = useState(true);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const [contentByResource, setContentByResource] = useState<
    Map<string, OutcomeContentResult>
  >(() => new Map());
  const [reducedMotion, setReducedMotion] = useState(false);
  const [devControlsOpen, setDevControlsOpen] = useState(true);
  const feedViewportRef = useRef<HTMLDivElement>(null);
  const previousCursorRef = useRef(0);
  const replaySourceRef = useRef<RecordedStorylineReplaySource | undefined>(undefined);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = resolveStorylineClientSourceConfig(window.location.search, {
        defaultMode,
        liveUrl: effectiveLiveUrl,
        expectedRunId,
      });
      setClientConfig(next);
      setSourceMode(next.mode);
      const viewParam = new URLSearchParams(window.location.search).get("view");
      setProgressView(
        viewParam === "baseline" || viewParam === "summary" ? "baseline" : "wot",
      );
      setResolved(true);
      try {
        // In a narrow window fixed side panes would leave the board too thin
        // to read, so the defaults scale with the available width. A width the
        // reader dragged to wins over both.
        const available = window.innerWidth;
        const storedContextWidth = Number(window.localStorage.getItem(CONTEXT_WIDTH_KEY));
        const storedFilesWidth = Number(window.localStorage.getItem(FILES_WIDTH_KEY));
        const preferredContextWidth = Number.isFinite(storedContextWidth)
            && storedContextWidth > 0
            && storedContextWidth !== LEGACY_CONTEXT_WIDTH
          ? storedContextWidth
          : Math.round(available * DEFAULT_CONTEXT_WIDTH_RATIO);
        const preferredFilesWidth = Number.isFinite(storedFilesWidth)
            && storedFilesWidth > 0
            && storedFilesWidth !== LEGACY_FILES_WIDTH
          ? storedFilesWidth
          : Math.round(available * DEFAULT_FILES_WIDTH_RATIO);
        setContextWidth(clamp(
          preferredContextWidth,
          260,
          Math.max(520, Math.round(available * 0.4)),
        ));
        setFilesWidth(clamp(preferredFilesWidth, 180, 420));
        panelWidthsReadyRef.current = true;
      } catch {
        // Display preferences are optional.
        panelWidthsReadyRef.current = true;
      }
    }, 0);
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const updateMotion = () => setReducedMotion(query.matches);
    updateMotion();
    query.addEventListener("change", updateMotion);
    return () => {
      window.clearTimeout(timer);
      query.removeEventListener("change", updateMotion);
    };
  }, [defaultMode, effectiveLiveUrl, expectedRunId]);

  useEffect(() => {
    if (!resolved) return;
    let unsubscribe: () => void = () => undefined;
    let unsubscribeReplayState: () => void = () => undefined;
    let replaySource: RecordedStorylineReplaySource | undefined;
    const timer = window.setTimeout(() => {
      const runId = sourceMode === "fixture"
        ? fixture.run.id
        : clientConfig.expectedRunId;
      const initial = createInitialRuntimeState(runId);
      if (sourceMode !== "fixture" && clientConfig.error) {
        initial.connection = { state: "error", message: clientConfig.error };
        initial.sourceError = clientConfig.error;
        setRuntime(initial);
        return;
      }
      setRuntime(initial);
      setScene(undefined);
      setSelectedEntityId(undefined);
      setSelectedRevisionId(undefined);
      setEvidenceFocus(undefined);
      setBaselineEvidenceFocus(undefined);
      setContentByResource(new Map());
      setReplayState(createInitialReplayState());
      previousCursorRef.current = 0;
      const source = sourceMode === "live" && clientConfig.liveUrl
        ? new EventSourceStorylineSource(clientConfig.liveUrl, {
          expectedRunId: clientConfig.expectedRunId,
        })
        : sourceMode === "replay" && clientConfig.liveUrl
          ? (replaySource = new RecordedStorylineReplaySource(clientConfig.liveUrl, {
            expectedRunId: clientConfig.expectedRunId,
            ...(recordingUrl ? { recordingUrl } : {}),
          }))
          : new FixtureStorylineSource(fixture, {
            userPrompt: "Review the completed fixture run.",
          });
      replaySourceRef.current = replaySource;
      if (replaySource) {
        unsubscribeReplayState = replaySource.subscribeState((next) => {
          setReplayState(next);
          if (
            replayInitialPosition === "end"
            && next.phase === "ready"
            && next.eventIndex < next.eventCount
          ) replaySource?.seek(next.durationMs);
        });
      }
      unsubscribe = source.subscribe((message) => {
        if (message.kind === "reset") {
          setScene(undefined);
          setSelectedEntityId(undefined);
          setSelectedRevisionId(undefined);
          setEvidenceFocus(undefined);
          setBaselineEvidenceFocus(undefined);
          setContentByResource(new Map());
          previousCursorRef.current = 0;
        }
        setRuntime((current) => reduceStorylineMessage(current, message));
      });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      unsubscribe();
      unsubscribeReplayState();
      replaySource?.dispose();
      if (replaySourceRef.current === replaySource) replaySourceRef.current = undefined;
    };
  }, [clientConfig, fixture, recordingUrl, replayInitialPosition, resolved, sourceMode]);

  useEffect(() => {
    if (!runtime.storyline) return;
    const timer = window.setTimeout(() => {
      setScene((current) => compileStorylineScene({
        storyline: runtime.storyline!,
        now: runtime.now,
        activity: runtime.recentActivity,
        observedAtByCursor: runtime.observedAtByCursor,
      }, {
        reducedMotion,
      }, current));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    reducedMotion,
    runtime.now,
    runtime.observedAtByCursor,
    runtime.recentActivity,
    runtime.storyline,
  ]);

  const contentSource = useMemo<OutcomeContentSource>(() => {
    if (sourceMode !== "fixture" && clientConfig.liveUrl) {
      try {
        return new LoopbackOutcomeContentSource(clientConfig.liveUrl);
      } catch {
        return new FixtureOutcomeContentSource();
      }
    }
    return new FixtureOutcomeContentSource();
  }, [clientConfig.liveUrl, sourceMode]);

  const loadResource = useCallback((resource: StorylineSceneResource) => {
    if (!scene) return;
    if (
      contentByResource.has(resource.id)
      || (resource.availability !== "fetchable"
        && resource.representation?.kind !== "table")
    ) return;
    const controller = new AbortController();
    void contentSource.load({
      runId: scene.runId,
      resourceId: resource.resourceId ?? resource.id,
      purpose: resource.kind === "image" || (
        resource.outcomePresentation?.previewMode === "direct"
        && (resource.outcomePresentation.contentHint === "pdf"
          || resource.outcomePresentation.contentHint === "web")
      ) ? "preview" : "diff",
      label: resource.label,
      mediaType: resource.mediaType,
      representation: resource.representation,
    }, controller.signal).then((result) => {
      setContentByResource((current) => new Map(current).set(resource.id, result));
    }).catch(() => undefined);
  }, [contentByResource, contentSource, scene]);

  useEffect(() => {
    if (!scene || !feedViewportRef.current) return;
    const advanced = scene.nowCursor > previousCursorRef.current;
    previousCursorRef.current = Math.max(previousCursorRef.current, scene.nowCursor);
    if (!advanced || !scene.transitions.length) return;
    const frame = window.requestAnimationFrame(() => {
      const feed = feedViewportRef.current;
      if (feed) {
        feed.scrollTo({
          top: feed.scrollHeight,
          behavior: reducedMotion ? "auto" : "smooth",
        });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [reducedMotion, scene]);

  const resizeContext = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = contextWidth;
    const onMove = (move: PointerEvent) => {
      setContextWidth(clamp(
        startWidth + move.clientX - startX,
        260,
        Math.max(520, Math.round(window.innerWidth * 0.4)),
      ));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  }, [contextWidth]);

  useEffect(() => {
    if (!panelWidthsReadyRef.current) return;
    try {
      window.localStorage.setItem(CONTEXT_WIDTH_KEY, String(contextWidth));
    } catch {
      // Display preferences are optional.
    }
  }, [contextWidth]);

  const resizeFiles = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = filesWidth;
    const onMove = (move: PointerEvent) => {
      setFilesWidth(clamp(startWidth + startX - move.clientX, 180, 420));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  }, [filesWidth]);

  useEffect(() => {
    if (!panelWidthsReadyRef.current) return;
    try {
      window.localStorage.setItem(FILES_WIDTH_KEY, String(filesWidth));
    } catch {
      // Display preferences are optional.
    }
  }, [filesWidth]);

  const observability = deriveStorylineObservability(runtime);
  const inspectionCursor = sourceMode === "replay"
    ? runtime.now?.cursor ?? 0
    : runtime.now?.cursor
      ?? runtime.storyline?.run.throughCursor
      ?? runtime.inspection?.throughCursor
      ?? 0;
  const traceEntries = useMemo(
    () => attachBaselineTraceAtoms(
      runtime.inspection
        ? runtime.inspection.traceEntries.filter((entry) => entry.cursor <= inspectionCursor)
        : legacyTraceEntries(runtime.recentActivity),
      runtime.baseline?.evidenceIndex,
    ),
    [inspectionCursor, runtime.baseline, runtime.inspection, runtime.recentActivity],
  );
  const visibleFiles = useMemo(
    () => inspectionFilesAtCursor(runtime.inspection, inspectionCursor),
    [inspectionCursor, runtime.inspection],
  );
  const evidenceSourcesByRevision = useMemo(() => new Map(
    Object.values(scene?.revisionCards ?? {}).map((card) => [
      card.revisionId,
      deriveEvidenceSourceCounts(card, traceEntries, visibleFiles),
    ]),
  ), [scene, traceEntries, visibleFiles]);
  const inspectionSelection = useMemo(
    () => progressView === "baseline" && baselineEvidenceFocus
      ? { direct: new Set(baselineEvidenceFocus), inherited: new Set<string>() }
      : deriveInspectionSelection(scene, evidenceFocus?.entityId, evidenceFocus?.revisionId),
    [baselineEvidenceFocus, evidenceFocus, progressView, scene],
  );
  const relatedTraceEntries = useMemo(
    () => filterInspectionTraceEntries(traceEntries, inspectionSelection),
    [inspectionSelection, traceEntries],
  );
  const displayedTraceEntries = inspectionSelection && relatedTracesOnly
    ? relatedTraceEntries
    : traceEntries;
  const runId = runtime.runId ?? fixture.run.id;
  // One open file for the whole view, so a result's chip and the workspace
  // tree lead to the same place rather than to two different previews.
  const previewFile = visibleFiles.find((file) => file.path === selectedFilePath);
  const focusEvidence = useCallback((entityId: string, revisionId: string) => {
    const next = toggleEvidenceFocus(evidenceFocus, entityId, revisionId);
    setEvidenceFocus(next);
    setRelatedTracesOnly(Boolean(next));
  }, [evidenceFocus]);
  const focusBaselineEvidence = useCallback((evidenceAtomIds: string[]) => {
    setBaselineEvidenceFocus((current) => (
      current && sameStringSet(current, evidenceAtomIds) ? undefined : [...evidenceAtomIds]
    ));
    setRelatedTracesOnly(true);
  }, []);

  const changeProgressView = useCallback((view: ProgressView) => {
    setProgressView(view);
    setEvidenceFocus(undefined);
    setBaselineEvidenceFocus(undefined);
    setRelatedTracesOnly(true);
    try {
      const url = new URL(window.location.href);
      if (view === "baseline") url.searchParams.set("view", view);
      else url.searchParams.delete("view");
      window.history.replaceState(null, "", url);
    } catch {
      // URL persistence is optional for embedded renderers.
    }
  }, []);

  useEffect(() => {
    if (!inspectionSelection) return;
    const matchingFile = visibleFiles.find((file) =>
      inspectionHighlight(file.historicalEvidenceAtomIds, inspectionSelection) === "direct"
    ) ?? visibleFiles.find((file) =>
      inspectionHighlight(file.historicalEvidenceAtomIds, inspectionSelection) === "inherited"
    );
    const matchingTrace = [...traceEntries].reverse().find((entry) =>
      inspectionHighlight(entry.evidenceAtomIds, inspectionSelection) === "direct"
    ) ?? [...traceEntries].reverse().find((entry) =>
      inspectionHighlight(entry.evidenceAtomIds, inspectionSelection) === "inherited"
    );
    const frame = window.requestAnimationFrame(() => {
      if (matchingFile) {
        setExpandedFolders((current) => new Set([
          ...current,
          ...ancestorDirectories(matchingFile.path),
        ]));
      }
      if (matchingTrace) {
        document.getElementById(`trace-${matchingTrace.id}`)?.scrollIntoView({
          behavior: reducedMotion ? "auto" : "smooth",
          block: "center",
        });
      }
      if (matchingFile) {
        document.querySelector<HTMLElement>(`[data-file-path="${CSS.escape(matchingFile.path)}"]`)
          ?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [inspectionSelection, reducedMotion, traceEntries, visibleFiles]);

  const capturedFiles = useMemo(
    () => new Map(visibleFiles.map((file) => [file.path, file])),
    [visibleFiles],
  );

  return (
    <CapturedFilesContext.Provider value={capturedFiles}>
    <main
      className={styles.experience}
      aria-label="PARSE workspace"
      data-storyline-renderer-version="11"
      data-storyline-mode={sourceMode}
      data-storyline-connection={runtime.connection.state}
      data-storyline-run-id={runId}
      data-storyline-stream-revision={runtime.lastTransportRevision}
      data-storyline-lifecycle={observability.lifecycle}
      data-storyline-run-status={observability.runStatus}
      data-storyline-curation-state={observability.curationState}
      data-storyline-cursor={runtime.now?.cursor ?? 0}
      data-storyline-rationale-count={runtime.storyline?.rationales.length ?? 0}
      data-storyline-outcome-count={runtime.storyline?.outcomes.length ?? 0}
      data-dev-controls={String(devControlsOpen)}
    >
      {/* Run id, source mode and connection state are operator controls, not
          part of reading the delivery. They stay out of the way until asked
          for, and the bar collapses so they cost no vertical space. */}
      <button
        type="button"
        className={styles.devToggle}
        aria-expanded={devControlsOpen}
        aria-label={devControlsOpen ? "Hide run controls" : "Show run controls"}
        title={devControlsOpen ? "Hide run controls" : "Show run controls"}
        onClick={() => setDevControlsOpen((open) => !open)}
      >
        ⚙
      </button>
      <Header
        runId={runId}
        progressView={progressView}
        onProgressView={changeProgressView}
        storylineAvailable={Boolean(runtime.storyline)}
        baselineAvailable={Boolean(runtime.baseline)}
        sourceMode={sourceMode}
        setSourceMode={setSourceMode}
        connection={runtime.connection.state}
        lifecycle={String(observability.lifecycle)}
        liveAvailable={Boolean(clientConfig.liveUrl)}
        replay={replayState}
        onReplayToggle={() => {
          if (replayState.playing) replaySourceRef.current?.pause();
          else replaySourceRef.current?.play();
        }}
        onReplaySeek={(positionMs) => replaySourceRef.current?.seek(positionMs)}
        onReplayRate={(rate) => replaySourceRef.current?.setRate(rate)}
      />

      <div
        className={styles.workspace}
        style={{
          "--context-width": `${contextWidth}px`,
          "--files-width": filesOpen ? `${filesWidth}px` : "30px",
        } as CSSProperties}
      >
        <aside className={styles.contextPane} aria-label="Run context">
          <section className={styles.promptPanel}>
            <p className={styles.paneTitle}>User prompt</p>
            <div className={styles.promptText}>
              {runtime.hostContext?.userPrompt ?? (
                sourceMode !== "fixture"
                  ? "Loading the exact run prompt…"
                  : "Fixture run"
              )}
            </div>
          </section>
          <TraceList
            entries={displayedTraceEntries}
            pending={runtime.queuedObservationCount}
            selection={inspectionSelection}
            relatedCount={relatedTraceEntries.length}
            relatedOnly={Boolean(inspectionSelection) && relatedTracesOnly}
            onToggleRelated={() => setRelatedTracesOnly((current) => !current)}
            expandedIds={expandedTraceIds}
            onToggle={(id) => setExpandedTraceIds((current) => toggleSet(current, id))}
          />
          <div
            className={styles.contextResizeHandle}
            role="separator"
            aria-label="Resize run context"
            aria-orientation="vertical"
            onPointerDown={resizeContext}
          />
        </aside>

        <section className={styles.storyPane} aria-label={progressView === "baseline"
          ? "Periodic activity summaries"
          : "PARSE agent work representation"}>
          {runtime.sourceError ? (
            <p className={styles.sourceNotice}>{runtime.sourceError}</p>
          ) : null}

          {progressView === "wot" && runtime.baseline && scene ? (
            <WotBoard
              baseline={runtime.baseline}
              scene={scene}
              viewportRef={feedViewportRef}
              selectedEntityId={selectedEntityId}
              selectedRevisionId={selectedRevisionId}
              evidenceFocus={evidenceFocus}
              contentByResource={contentByResource}
              evidenceSourcesByRevision={evidenceSourcesByRevision}
              previewBaseUrl={clientConfig.previewUrl}
              onOpenFile={setSelectedFilePath}
              onResource={loadResource}
              onEvidence={focusEvidence}
              onRevision={(entityId, revisionId) => {
                setSelectedEntityId(entityId);
                setSelectedRevisionId(revisionId);
                window.requestAnimationFrame(() => {
                  document.getElementById(`story-revision-${revisionId}`)?.scrollIntoView({
                    behavior: reducedMotion ? "auto" : "smooth",
                    block: "center",
                    inline: "nearest",
                  });
                });
              }}
            />
          ) : progressView === "baseline" && runtime.baseline ? (
            <BaselineBoard
              baseline={runtime.baseline}
              viewportRef={feedViewportRef}
              traceEntries={traceEntries}
              visibleFiles={visibleFiles}
              selectedEvidenceAtomIds={baselineEvidenceFocus}
              onEvidence={focusBaselineEvidence}
            />
          ) : (
            <div className={styles.emptyState}>
              <span />
              <h2>{progressView === "baseline"
                ? "Waiting for the first activity summary"
                : "Waiting for the first time window"}</h2>
              <p>{progressView === "baseline"
                ? "Periodic summaries will appear after captured trace activity."
                : "Outcomes and Rationales appear once the first time window closes."}</p>
            </div>
          )}
        </section>

        <FileSidebar
          files={visibleFiles}
          selection={inspectionSelection}
          expandedFolders={expandedFolders}
          open={filesOpen}
          onOpenToggle={() => setFilesOpen((current) => !current)}
          onToggleFolder={(path) => setExpandedFolders((current) => toggleSet(current, path))}
          onResize={resizeFiles}
          showInherited={progressView !== "baseline"}
          onSelectFile={setSelectedFilePath}
        />
      </div>
      {previewFile ? (
        <FilePreviewDialog file={previewFile} onClose={() => setSelectedFilePath(undefined)} />
      ) : null}
    </main>
    </CapturedFilesContext.Provider>
  );
}

function Header({
  runId,
  progressView,
  onProgressView,
  storylineAvailable,
  baselineAvailable,
  sourceMode,
  setSourceMode,
  connection,
  lifecycle,
  liveAvailable,
  replay,
  onReplayToggle,
  onReplaySeek,
  onReplayRate,
}: {
  runId: string;
  progressView: ProgressView;
  onProgressView: (view: ProgressView) => void;
  storylineAvailable: boolean;
  baselineAvailable: boolean;
  sourceMode: SourceMode;
  setSourceMode: (mode: SourceMode) => void;
  connection: string;
  lifecycle: string;
  liveAvailable: boolean;
  replay: StorylineReplayState;
  onReplayToggle: () => void;
  onReplaySeek: (positionMs: number) => void;
  onReplayRate: (rate: number) => void;
}) {
  return (
    <header className={styles.topbar}>
      <div className={styles.run}><small>Run</small><strong>{runId}</strong></div>
      <div className={styles.controls}>
        <span className={styles.connection} data-state={connection}>
          <i /> {sentenceCase(lifecycle)}
        </span>
        {sourceMode === "replay" ? (
          <div className={styles.replayControls} aria-label="Replay controls">
            <button
              type="button"
              className={styles.replayPlay}
              disabled={replay.phase !== "ready" || replay.eventCount === 0}
              onClick={onReplayToggle}
              aria-label={replay.playing ? "Pause replay" : "Play replay"}
            >
              {replay.playing ? "Pause" : "Play"}
            </button>
            <input
              type="range"
              min="0"
              max={Math.max(1, replay.durationMs)}
              step="1"
              value={Math.min(replay.positionMs, Math.max(1, replay.durationMs))}
              disabled={replay.phase !== "ready" || replay.eventCount === 0}
              onChange={(event) => onReplaySeek(Number(event.currentTarget.value))}
              aria-label="Replay position"
            />
            <span className={styles.replayPosition}>
              {replay.phase === "loading"
                ? "Loading"
                : `${replay.eventIndex}/${replay.eventCount}`}
            </span>
            <label className={styles.replayRate}>
              <span className={styles.visuallyHidden}>Replay speed</span>
              <select
                value={replay.rate}
                onChange={(event) => onReplayRate(Number(event.currentTarget.value))}
                aria-label="Replay speed"
              >
                {[0.5, 1, 2, 4, 8, 16].map((rate) => (
                  <option key={rate} value={rate}>{rate}×</option>
                ))}
              </select>
            </label>
          </div>
        ) : null}
        {(storylineAvailable || baselineAvailable) ? (
          <div className={styles.segmented} aria-label="Progress representation">
            <button
              type="button"
              disabled={!storylineAvailable || !baselineAvailable}
              className={progressView === "wot" ? styles.active : undefined}
              onClick={() => onProgressView("wot")}
            >PARSE</button>
            <button
              type="button"
              disabled={!baselineAvailable}
              className={progressView === "baseline" ? styles.active : undefined}
              onClick={() => onProgressView("baseline")}
            >Activity summary</button>
          </div>
        ) : null}
        <div className={styles.segmented}>
          <button
            type="button"
            disabled={!liveAvailable}
            className={sourceMode === "live" ? styles.active : undefined}
            onClick={() => setSourceMode("live")}
          >Live</button>
          <button
            type="button"
            disabled={!liveAvailable}
            className={sourceMode === "replay" ? styles.active : undefined}
            onClick={() => setSourceMode("replay")}
          >Replay</button>
        </div>
      </div>
    </header>
  );
}

export interface InspectionSelection {
  direct: Set<string>;
  inherited: Set<string>;
}

function TraceList({
  entries,
  pending,
  selection,
  relatedCount,
  relatedOnly,
  onToggleRelated,
  expandedIds,
  onToggle,
}: {
  entries: RendererTraceEntry[];
  pending: number;
  selection?: InspectionSelection;
  relatedCount: number;
  relatedOnly: boolean;
  onToggleRelated: () => void;
  expandedIds: Set<string>;
  onToggle: (id: string) => void;
}) {
  return (
    <section className={styles.activityPanel}>
      <header>
        <p className={styles.paneTitle}>Agent traces</p>
        <div className={styles.activityMeta}>
          {/* The running total is Curator bookkeeping: it neither locates a
              trace nor says anything about the delivery. */}
          {pending ? <span>{pending} queued</span> : null}
          {selection ? (
            <button type="button" className={styles.traceScopeButton} onClick={onToggleRelated}>
              {relatedOnly ? "Show all" : `${relatedCount} related`}
            </button>
          ) : null}
        </div>
      </header>
      <div className={styles.activityList}>
        {entries.length ? [...entries].reverse().map((item) => {
          const highlight = inspectionHighlight(item.evidenceAtomIds, selection);
          const expanded = item.isFinalAnswer || expandedIds.has(item.id);
          return (
          <article
            id={`trace-${item.id}`}
            key={item.id}
            data-status={item.status}
            data-kind={item.kind}
            data-highlight={highlight}
            data-routine={item.routine}
            data-final-answer={item.isFinalAnswer}
          >
            <i aria-hidden="true" data-glyph={traceGlyphKind(item)}>{traceGlyph(item)}</i>
            <div>
              {item.isFinalAnswer ? (
                <div className={styles.traceFinalAnswer}>
                  <strong>Final answer</strong>
                  <TraceMarkdown markdown={item.summary} />
                </div>
              ) : (
                <button
                  type="button"
                  className={styles.traceToggle}
                  onClick={() => onToggle(item.id)}
                  aria-expanded={expanded}
                >
                  <span>{item.summary}</span>
                  <b>{expanded ? "−" : "+"}</b>
                </button>
              )}
              {expanded && !item.isFinalAnswer ? (
                <div className={styles.traceDetails}>
                  <dl>
                    {item.details.map((detail, index) => (
                      <div key={`${detail.label}:${index}`}>
                        <dt>{detail.label}</dt><dd>{detail.value}</dd>
                      </div>
                    ))}
                    {item.fileChanges.map((change) => (
                      <div key={change.path}><dt>{sentenceCase(change.changeKind)}</dt><dd>{change.path}</dd></div>
                    ))}
                    <div className={styles.traceTechnical}>
                      <dt>Trace metadata</dt>
                      <dd>
                        {sentenceCase(item.authority)} · {sentenceCase(item.source)}
                        {item.status ? ` · ${sentenceCase(item.status)}` : ""}
                      </dd>
                    </div>
                  </dl>
                </div>
              ) : null}
            </div>
          </article>
        );
        }) : <p className={styles.muted}>
          {relatedOnly ? "No trace events are linked to this selection." : "No trace events received yet."}
        </p>}
      </div>
    </section>
  );
}

/**
 * The trace log reads as a terminal transcript, so each line carries a typed
 * glyph in its gutter rather than a coloured dot: `!` for something that went
 * wrong, `✓` for something that landed (a file written, a check that passed),
 * `›` for an ordinary action. The kind is returned separately so the stylesheet
 * can colour the glyph without re-deriving it from `data-kind`/`data-status`,
 * which do not line up one-to-one with the three glyphs.
 */
function traceGlyphKind(item: RendererTraceEntry): "problem" | "landed" | "action" {
  if (item.kind === "error"
    || item.status === "failed"
    || item.status === "blocked"
    || item.status === "abandoned") return "problem";
  if (item.kind === "file_change" || item.kind === "test_result" || item.fileChanges.length) {
    return "landed";
  }
  return "action";
}

function traceGlyph(item: RendererTraceEntry): string {
  const kind = traceGlyphKind(item);
  if (kind === "problem") return "!";
  if (kind === "landed") return "✓";
  return "›";
}

function TraceMarkdown({ markdown }: { markdown: string }) {
  const blocks = markdownBlocks(markdown);
  return (
    <div className={styles.traceMarkdown}>
      {blocks.map((block, index) => {
        const key = `${block.kind}:${index}`;
        if (block.kind === "code") return <pre key={key}><code>{block.text}</code></pre>;
        if (block.kind === "heading") {
          return <h4 key={key}>{inlineMarkdown(block.text, key)}</h4>;
        }
        if (block.kind === "unordered-list") {
          return <ul key={key}>{block.items.map((item, itemIndex) =>
            <li key={`${key}:${itemIndex}`}>{inlineMarkdown(item, `${key}:${itemIndex}`)}</li>
          )}</ul>;
        }
        if (block.kind === "ordered-list") {
          return <ol key={key}>{block.items.map((item, itemIndex) =>
            <li key={`${key}:${itemIndex}`}>{inlineMarkdown(item, `${key}:${itemIndex}`)}</li>
          )}</ol>;
        }
        if (block.kind === "table") {
          return (
            <div className={styles.markdownTable} key={key}>
              <table>
                <thead>
                  <tr>{block.columns.map((column, columnIndex) =>
                    <th key={`${key}:h:${columnIndex}`}>{inlineMarkdown(column, `${key}:h:${columnIndex}`)}</th>
                  )}</tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr key={`${key}:${rowIndex}`}>{row.map((cell, cellIndex) =>
                      <td key={`${key}:${rowIndex}:${cellIndex}`}>{inlineMarkdown(cell, `${key}:${rowIndex}:${cellIndex}`)}</td>
                    )}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return <p key={key}>{inlineMarkdown("text" in block ? block.text : "", key)}</p>;
      })}
    </div>
  );
}

type TraceMarkdownBlock =
  | { kind: "paragraph" | "heading" | "code"; text: string }
  | { kind: "unordered-list" | "ordered-list"; items: string[] }
  | { kind: "table"; columns: string[]; rows: string[][] };

function markdownBlocks(markdown: string): TraceMarkdownBlock[] {
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: TraceMarkdownBlock[] = [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }
    if (/^```/u.test(line.trim())) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^```/u.test(lines[index].trim())) {
        code.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    const heading = line.match(/^#{1,6}\s+(.+)$/u);
    if (heading) {
      blocks.push({ kind: "heading", text: heading[1] });
      index += 1;
      continue;
    }
    // A pipe table needs its own block: the reports these files hold put
    // their figures in tables, and rendering them as paragraphs runs the
    // numbers together into a line no reader can check a claim against.
    if (isTableRow(line) && index + 1 < lines.length && isTableDivider(lines[index + 1])) {
      const columns = tableCells(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && isTableRow(lines[index])) {
        rows.push(tableCells(lines[index]));
        index += 1;
      }
      blocks.push({ kind: "table", columns, rows });
      continue;
    }
    const unordered = line.match(/^\s*[-*+]\s+(.+)$/u);
    if (unordered) {
      const items: string[] = [];
      while (index < lines.length) {
        const item = lines[index].match(/^\s*[-*+]\s+(.+)$/u);
        if (!item) break;
        items.push(item[1]);
        index += 1;
      }
      blocks.push({ kind: "unordered-list", items });
      continue;
    }
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/u);
    if (ordered) {
      const items: string[] = [];
      while (index < lines.length) {
        const item = lines[index].match(/^\s*\d+[.)]\s+(.+)$/u);
        if (!item) break;
        items.push(item[1]);
        index += 1;
      }
      blocks.push({ kind: "ordered-list", items });
      continue;
    }
    const paragraph = [line.trim()];
    index += 1;
    while (index < lines.length && lines[index].trim() && !markdownBlockStart(lines[index])) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    blocks.push({ kind: "paragraph", text: paragraph.join(" ") });
  }
  return blocks;
}

function markdownBlockStart(line: string): boolean {
  return /^```|^#{1,6}\s+|^\s*[-*+]\s+|^\s*\d+[.)]\s+/u.test(line) || isTableRow(line);
}

function isTableRow(line: string): boolean {
  return /^\s*\|.*\|\s*$/u.test(line);
}

/** The `|---|:--:|` rule that turns the line above it into a header. */
function isTableDivider(line: string): boolean {
  return /^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/u.test(line);
}

function tableCells(line: string): string[] {
  return line.trim().replace(/^\||\|$/gu, "").split("|").map((cell) => cell.trim());
}

function inlineMarkdown(text: string, keyPrefix: string): ReactNode[] {
  const token = /(\[[^\]]+\]\((?:<[^>]+>|[^)]+)\)|`[^`]+`|\*\*[^*]+\*\*)/gu;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(token)) {
    const start = match.index ?? 0;
    if (start > cursor) nodes.push(text.slice(cursor, start));
    const value = match[0];
    const link = value.match(/^\[([^\]]+)\]\((?:<([^>]+)>|([^)]+))\)$/u);
    if (link) {
      const href = safeMarkdownHref(link[2] ?? link[3]);
      nodes.push(href ? (
        <a
          key={`${keyPrefix}:${start}`}
          href={href}
          {...(/^https?:\/\//u.test(href) ? { target: "_blank", rel: "noreferrer" } : {})}
        >{link[1]}</a>
      ) : link[1]);
    } else if (value.startsWith("`")) {
      nodes.push(<code key={`${keyPrefix}:${start}`}>{value.slice(1, -1)}</code>);
    } else {
      nodes.push(<strong key={`${keyPrefix}:${start}`}>{value.slice(2, -2)}</strong>);
    }
    cursor = start + value.length;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

function safeMarkdownHref(value: string): string | undefined {
  const href = value.trim();
  if (/^(?:https?:\/\/|mailto:|\/[^/]|\.\.\/|\.\/)/u.test(href)) return href;
  return undefined;
}

/**
 * What a captured file actually looks like, rather than what its bytes look
 * like. The recording already carries each file's full text; showing a report,
 * a chart and a spreadsheet as identical monospace blocks would make the
 * workspace unreadable and hide material a reader is entitled to inspect.
 *
 * Everything here renders from text already in the recording. Nothing is
 * fetched, and the HTML branch is sandboxed with no `allow-scripts`, so a
 * captured page cannot execute or call out.
 */
function FileContent({ file, raw }: { file: RendererVisibleFile; raw: boolean }) {
  const text = file.textExcerpt;
  if (text === undefined) return <p>No safe text preview was captured for this file.</p>;
  const mediaType = file.mediaType ?? "";
  if (raw) return <pre>{text}</pre>;
  if (mediaType === "text/markdown") return <TraceMarkdown markdown={text} />;
  if (mediaType === "text/csv") return <CsvPreview text={text} />;
  if (mediaType === "image/svg+xml" || mediaType.startsWith("image/")) {
    // An SVG inside <img> cannot run script or fetch, unlike an inline one.
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        className={styles.imagePreview}
        src={`data:${mediaType};charset=utf-8,${encodeURIComponent(text)}`}
        alt={`Chart from ${file.path}`}
      />
    );
  }
  if (mediaType === "text/html") {
    return (
      <iframe
        className={styles.filePagePreview}
        srcDoc={text}
        title={`Web page ${file.path}`}
        sandbox=""
        referrerPolicy="no-referrer"
      />
    );
  }
  return <pre>{text}</pre>;
}

/** A captured CSV as the table it is, with its own size stated. */
function CsvPreview({ text }: { text: string }) {
  const rows = parseDelimited(text);
  if (!rows.length) return <pre>{text}</pre>;
  const [columns, ...body] = rows;
  const shown = body.slice(0, 200);
  return (
    <div className={styles.markdownTable}>
      <table>
        <thead><tr>{columns.map((column, index) => <th key={index}>{column}</th>)}</tr></thead>
        <tbody>
          {shown.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {columns.map((_, cellIndex) => <td key={cellIndex}>{row[cellIndex] ?? ""}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {shown.length < body.length
        ? <p className={styles.previewTruncated}>Showing {shown.length} of {body.length} rows.</p>
        : null}
    </div>
  );
}

/** Comma-separated values with quoted fields, which these captures contain. */
function parseDelimited(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character !== '"') field += character;
      else if (text[index + 1] === '"') { field += '"'; index += 1; }
      else quoted = false;
      continue;
    }
    if (character === '"') quoted = true;
    else if (character === ",") { row.push(field); field = ""; }
    else if (character === "\n" || character === "\r") {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      field = "";
    } else field += character;
  }
  row.push(field);
  if (row.some((cell) => cell !== "")) rows.push(row);
  return rows;
}

interface FileTreeNode {
  name: string;
  path: string;
  directories: FileTreeNode[];
  files: RendererVisibleFile[];
}

function FileSidebar({
  files,
  selection,
  expandedFolders,
  open,
  onOpenToggle,
  onToggleFolder,
  onResize,
  showInherited,
  onSelectFile,
}: {
  files: RendererVisibleFile[];
  selection?: InspectionSelection;
  expandedFolders: Set<string>;
  open: boolean;
  onOpenToggle: () => void;
  onToggleFolder: (path: string) => void;
  onResize: (event: ReactPointerEvent<HTMLDivElement>) => void;
  showInherited: boolean;
  onSelectFile: (path?: string) => void;
}) {
  const displayFiles = files.filter((file) =>
    file.state === "present"
    || inspectionHighlight(file.historicalEvidenceAtomIds, selection) !== "none"
  );
  const root = buildFileTree(displayFiles);
  // Closed, the pane still has to say when the traces a reader just focused
  // reach a file, or following the evidence would dead-end at a shut door.
  const evidenceInFiles = Boolean(selection) && displayFiles.some((file) =>
    inspectionHighlight(file.historicalEvidenceAtomIds, selection) !== "none"
  );
  if (!open) {
    return (
      <aside
        className={styles.filesPane}
        aria-label="Project files"
        data-open="false"
      >
        <button
          type="button"
          className={styles.filesTab}
          aria-expanded={false}
          onClick={onOpenToggle}
        >
          <span>Project files</span>
          {evidenceInFiles ? <i className={styles.filesTabCue} aria-hidden="true" /> : null}
        </button>
      </aside>
    );
  }
  return (
    <aside
      className={styles.filesPane}
      aria-label="Project files"
      data-open="true"
    >
      <div
        className={styles.filesResizeHandle}
        role="separator"
        aria-label="Resize project files"
        aria-orientation="vertical"
        onPointerDown={onResize}
      />
      <header>
        <p className={styles.paneTitle}>Project files</p>
        <button
          type="button"
          className={styles.filesClose}
          aria-expanded
          aria-label="Hide project files"
          onClick={onOpenToggle}
        >&rsaquo;</button>
      </header>
      <div className={styles.fileTree}>
        {root.directories.map((directory) => (
          <FileDirectory
            key={directory.path}
            node={directory}
            depth={0}
            expandedFolders={expandedFolders}
            selection={selection}
            onToggle={onToggleFolder}
            onOpenFile={onSelectFile}
          />
        ))}
        {root.files.map((file) => (
          <FileRow
            key={file.path}
            file={file}
            depth={0}
            selection={selection}
            onOpen={() => onSelectFile(file.path)}
          />
        ))}
        {!displayFiles.length ? <p className={styles.muted}>No physical files captured yet.</p> : null}
      </div>
      {selection ? (
        <footer className={styles.fileLegend}>
          <span data-highlight="direct"><i /> Direct evidence</span>
          {showInherited ? <span data-highlight="inherited"><i /> Inherited provenance</span> : null}
        </footer>
      ) : null}
    </aside>
  );
}

/**
 * One captured file, opened from the workspace pane or from the chip on the
 * card that produced it. It lives above both so a result's own artifact is
 * reachable without hunting for it in the tree.
 */
function FilePreviewDialog({ file, onClose }: { file: RendererVisibleFile; onClose: () => void }) {
  const [raw, setRaw] = useState(false);
  const rendered = file.textExcerpt !== undefined && rendersAsMoreThanText(file.mediaType);
  return (
    <div className={styles.previewBackdrop} role="presentation" onClick={onClose}>
      <section
        className={`${styles.previewDialog} ${styles.filePreviewDialog}`}
        role="dialog"
        aria-modal="true"
        aria-label={`Preview ${file.path}`}
        onClick={(event) => event.stopPropagation()}
      >
        <header>
          <div>
            <span>{formatFileChange(file)}</span>
            <strong>{file.path}</strong>
            <small>{file.mediaType ?? file.kind} · {formatBytes(file.sizeBytes)}</small>
          </div>
          {rendered ? (
            <button
              type="button"
              className={styles.rawTextToggle}
              aria-pressed={raw}
              onClick={() => setRaw((current) => !current)}
            >{raw ? "Show formatted" : "Show raw text"}</button>
          ) : null}
          <button type="button" onClick={onClose} aria-label="Close preview">×</button>
        </header>
        <div className={styles.fileTextPreview} data-rendered={String(rendered && !raw)}>
          <FileContent file={file} raw={raw} />
        </div>
        {file.textTruncated ? <p className={styles.previewTruncated}>Preview truncated at the capture limit.</p> : null}
      </section>
    </div>
  );
}

/** Whether this file has a shape worth offering a raw-text escape from. */
function rendersAsMoreThanText(mediaType?: string): boolean {
  return mediaType === "text/markdown" || mediaType === "text/csv"
    || mediaType === "text/html" || Boolean(mediaType?.startsWith("image/"));
}

function FileDirectory({ node, depth, expandedFolders, selection, onToggle, onOpenFile }: {
  node: FileTreeNode;
  depth: number;
  expandedFolders: Set<string>;
  selection?: InspectionSelection;
  onToggle: (path: string) => void;
  onOpenFile: (path: string) => void;
}) {
  const open = expandedFolders.has(node.path);
  return (
    <div className={styles.fileDirectory}>
      <button
        type="button"
        style={{ paddingLeft: `${10 + depth * 14}px` }}
        onClick={() => onToggle(node.path)}
        aria-expanded={open}
      ><span>{open ? "▾" : "▸"}</span><b>{node.name}</b></button>
      {open ? (
        <div>
          {node.directories.map((directory) => (
            <FileDirectory
              key={directory.path}
              node={directory}
              depth={depth + 1}
              expandedFolders={expandedFolders}
              selection={selection}
              onToggle={onToggle}
              onOpenFile={onOpenFile}
            />
          ))}
          {node.files.map((file) => (
            <FileRow
              key={file.path}
              file={file}
              depth={depth + 1}
              selection={selection}
              onOpen={() => onOpenFile(file.path)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function FileRow({ file, depth, selection, onOpen }: {
  file: RendererVisibleFile;
  depth: number;
  selection?: InspectionSelection;
  onOpen: () => void;
}) {
  const highlight = inspectionHighlight(file.historicalEvidenceAtomIds, selection);
  return (
    <button
      type="button"
      className={styles.fileRow}
      style={{ paddingLeft: `${24 + depth * 14}px` }}
      data-file-path={file.path}
      data-highlight={highlight}
      data-state={file.state}
      title={file.path}
      onClick={onOpen}
      aria-label={`Open text preview for ${file.path}`}
    >
      <i className={styles.fileIcon} aria-hidden="true" />
      <span>{file.path.split("/").at(-1)}</span>
      <small>{formatFileChange(file)}</small>
    </button>
  );
}

function formatFileChange(file: Pick<RendererVisibleFile, "changeKind" | "state">): string {
  if (file.state === "deleted") return "Deleted";
  if (file.changeKind === "add" || file.changeKind === "created") return "Added";
  if (file.changeKind === "update" || file.changeKind === "modified") return "Updated";
  if (file.changeKind === "baseline") return "Existing";
  return sentenceCase(file.changeKind);
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

function BaselineBoard({
  baseline,
  viewportRef,
  traceEntries,
  visibleFiles,
  selectedEvidenceAtomIds,
  onEvidence,
}: {
  baseline: BaselineProgressSnapshot;
  viewportRef: RefObject<HTMLDivElement | null>;
  traceEntries: RendererTraceEntry[];
  visibleFiles: RendererVisibleFile[];
  selectedEvidenceAtomIds?: string[];
  onEvidence: (evidenceAtomIds: string[]) => void;
}) {
  const summaries = baseline.summaries.filter((card) => card.status === "ready");
  const unavailableSummaryCount = baseline.summaries.length - summaries.length;
  const summaryCount = summaries.length;
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" });
  }, [summaryCount, viewportRef]);

  return (
    <div className={styles.baselineBoard}>
      <section className={styles.baselineTodo} aria-label="Agent reported Todo">
        {/* No heading: the bar's job is the parts and their status marks, and
            a label would only name what the list already shows. The
            accessible name stays on the section. */}
        {baseline.todos.length ? (
          <ol>
            {baseline.todos.map((todo, index) => (
              <li key={todo.slotId} data-status={todo.status}>
                <span className={styles.baselineTodoOrdinal}>{index + 1}</span>
                <div>
                  <strong>{todo.label}</strong>
                  <p><i aria-hidden="true">{todoStatusSymbol(todo.status)}</i>{todo.purpose}</p>
                </div>
              </li>
            ))}
          </ol>
        ) : <p className={styles.muted}>Waiting for the Agent&apos;s initial Todo.</p>}
      </section>

      <section
        className={styles.baselineSummaries}
        aria-label="Periodic activity summaries"
        ref={viewportRef}
      >
        <div className={styles.baselineSummaryList}>
          {summaries.map((card) => (
              <article key={card.id}>
                <header className={styles.baselineSummaryHeader}>
                  <strong>Summary {String(card.ordinal).padStart(2, "0")}</strong>
                </header>
                <p className={styles.baselineSummaryProse}>
                  {card.items.map((item, index) => {
                    const counts = deriveEvidenceSourceCountsForAtoms(
                      item.evidenceAtomIds,
                      traceEntries,
                      visibleFiles,
                    );
                    const selected = Boolean(
                      selectedEvidenceAtomIds
                      && sameStringSet(selectedEvidenceAtomIds, item.evidenceAtomIds),
                    );
                    return (
                      <span key={`${card.id}:${index}`} className={styles.baselineSummarySentence}>
                        {item.text}{" "}
                        <button
                          type="button"
                          className={styles.baselineEvidenceButton}
                          // A guided tour must point at a control with
                          // something to show, not at an empty one.
                          aria-pressed={selected}
                          aria-label={`Show evidence for summary ${card.ordinal}, sentence ${index + 1}`}
                          onClick={() => onEvidence(item.evidenceAtomIds)}
                        >{evidenceSourceLabel(counts)}</button>{" "}
                      </span>
                    );
                  })}
                </p>
              </article>
          ))}
          {!summaryCount ? (
            <div className={styles.baselineEmpty}>
              <strong>{unavailableSummaryCount
                ? "No verified activity summary is available yet."
                : "Collecting activity…"}</strong>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}

function todoStatusSymbol(status: string): string {
  if (status === "claimed_done") return "✓";
  if (status === "in_progress") return "•";
  if (status === "blocked") return "!";
  if (status === "abandoned") return "×";
  return "";
}

/**
 * The board draws the todo marks as plain glyphs rather than filled tiles, and
 * gives a step nobody has started yet a mark of its own: the activity-summary
 * symbol returns "" there, which cannot tell "not started" from "the mark did
 * not render".
 */
function wotTodoStatusSymbol(status: string): string {
  if (status === "claimed_done") return "✓";
  if (status === "in_progress") return "◉";
  if (status === "blocked" || status === "abandoned") return "!";
  return "○";
}

/**
 * The working objects timeline (WOT): the baseline's chronology carrying the
 * storyline's cards. The pinned todo is the same agent-reported list the
 * baseline shows, but each row also filters the timeline to its own slot; the
 * scroll below is divided into the baseline's summary windows, and each window
 * holds the outcome and rationale revisions that arrived inside it, one row
 * per slot.
 */
function WotBoard({
  baseline,
  scene,
  viewportRef,
  selectedEntityId,
  selectedRevisionId,
  evidenceFocus,
  contentByResource,
  evidenceSourcesByRevision,
  previewBaseUrl,
  onOpenFile,
  onResource,
  onEvidence,
  onRevision,
}: {
  baseline: BaselineProgressSnapshot;
  scene: StorylineScene;
  viewportRef: RefObject<HTMLDivElement | null>;
  selectedEntityId?: string;
  selectedRevisionId?: string;
  evidenceFocus: EvidenceFocus | undefined;
  contentByResource: Map<string, OutcomeContentResult>;
  evidenceSourcesByRevision: Map<string, EvidenceSourceCounts>;
  previewBaseUrl?: string;
  onOpenFile: (path?: string) => void;
  onResource: (resource: StorylineSceneResource, activate?: boolean) => void;
  onEvidence: (entityId: string, revisionId: string) => void;
  onRevision: (entityId: string, revisionId: string) => void;
}) {
  const periods = useMemo(() => compileWotPeriods({
    summaries: baseline.summaries,
    slotOrder: baseline.todos.map((todo) => todo.slotId),
    scene,
  }), [baseline, scene]);
  // Every visit opens on the newest summary, the same way the baseline does:
  // the point of a check-in is what happened since the last one.
  const periodCount = periods.length;
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" });
  }, [periodCount, viewportRef]);
  const [filterSlotId, setFilterSlotId] = useState<string>();
  // Open state is keyed by revision, not entity: the same result appears once
  // per revision here, and only the clicked appearance should expand.
  const [chainRevisionId, setChainRevisionId] = useState<string>();
  const [linksRevisionId, setLinksRevisionId] = useState<string>();
  // The default view is one line per result; the full card exists only while
  // expanded, and expanding opens its versions and connections with it so
  // one click answers "what is this, how did it change, what is it wired to".
  const [expandedRevisionId, setExpandedRevisionId] = useState<string>();
  // Version tags for connection rows: a neighbour that has been rewritten is
  // named with the exact version a link points at, so two links to the same
  // title read as history rather than duplication. Single-version entities
  // carry no tag.
  const versionOrdinalOf = useMemo(() => {
    const ordinals = new Map<string, number>();
    for (const entry of scene.entries) {
      if (entry.revisions.length < 2) continue;
      for (const revision of entry.revisions) ordinals.set(revision.id, revision.ordinal);
    }
    return (revisionId: string) => ordinals.get(revisionId);
  }, [scene]);
  // First slot wins, mirroring the period compiler, so a navigation target's
  // row can be compared against an active todo filter.
  const slotByEntityId = useMemo(() => {
    const map = new Map<string, string>();
    for (const slot of scene.skeleton.slots) {
      for (const ref of [...slot.rationales, ...slot.outcomes]) {
        if (!map.has(ref.entityId)) map.set(ref.entityId, slot.id);
      }
    }
    return map;
  }, [scene]);
  const entryByEntityId = useMemo(
    () => new Map(scene.entries.map((entry) => [entry.entityId, entry])),
    [scene],
  );
  // The authored per-window account each window opens with.
  const summaryById = useMemo(
    () => new Map(baseline.summaries.map((summary) => [summary.id, summary])),
    [baseline],
  );
  // Every version's home: the appearance card of the window that wrote it.
  // Results open in place, so any cited revision resolves to the card
  // standing in its own window rather than the newest card elsewhere.
  const appearanceByRevisionId = useMemo(() => {
    const map = new Map<string, string>();
    for (const period of periods) {
      for (const row of period.rows) {
        for (const item of [...row.rationales, ...row.outcomes]) {
          const revisions = entryByEntityId.get(item.card.entityId)?.revisions ?? [];
          for (const ordinal of item.revisionOrdinalsHere) {
            const id = revisions[ordinal - 1]?.id;
            if (id) map.set(id, item.card.revisionId);
          }
        }
      }
    }
    return map;
  }, [periods, entryByEntityId]);
  // A link can point somewhere the board is not currently showing — a part
  // the todo filter hides — so the filter lifts before the target opens.
  const selectRevision = (entityId: string, revisionId: string) => {
    setFilterSlotId((current) =>
      current !== undefined && slotByEntityId.get(entityId) !== current ? undefined : current);
    const entry = entryByEntityId.get(entityId);
    if (entry?.latestRevisionId !== undefined) {
      // Any route to a result — story mention, bullet, superseded entry,
      // connection link — opens it in place: the card standing in the window
      // that wrote the requested version, connections already written out.
      // Outcome cards open their version list too; a rationale keeps its
      // version toggle folded so the judgement reads as one line.
      const appearanceId = appearanceByRevisionId.get(revisionId) ?? revisionId;
      const rationale = scene.revisionCards[appearanceId]?.entityKind === "rationale";
      setExpandedRevisionId(appearanceId);
      setChainRevisionId(
        !rationale && entry.revisions.length > 1 ? appearanceId : undefined,
      );
      setLinksRevisionId(appearanceId);
      // A connection or story link can land in another window; nearest keeps
      // in-place opens still while bringing far cards into view.
      window.setTimeout(() => {
        document.getElementById(`story-revision-${appearanceId}`)
          ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }, 150);
    } else {
      // The target is not on the board: fold disclosures that belong to
      // another card rather than leave them open under a stale selection.
      setChainRevisionId((current) => (current === revisionId ? current : undefined));
      setLinksRevisionId((current) => (current === revisionId ? current : undefined));
    }
    onRevision(entityId, revisionId);
  };
  const collapseCard = () => {
    setExpandedRevisionId(undefined);
    setChainRevisionId(undefined);
    setLinksRevisionId(undefined);
  };
  const chainFor = (entityId: string): RevisionChain | undefined => {
    const revisions = entryByEntityId.get(entityId)?.revisions ?? [];
    if (revisions.length < 2) return undefined;
    return {
      revisions,
      cardByRevisionId: (revisionId) => scene.revisionCards[revisionId],
      contentByResource,
      previewBaseUrl,
      onResource,
    };
  };
  // The board tells the run as a continuous story, so a window whose narrative
  // exists still shows even when no card landed inside it — otherwise the
  // numbering opens at "Window 03" and the account has silent gaps. A filtered
  // view drops empty windows.
  const narratedPeriods = useMemo(() => {
    const present = new Set(periods.map((period) => period.key));
    const missing = baseline.summaries.filter((summary) =>
      (summary.wotStory?.length ?? 0) > 0 && !present.has(summary.id));
    if (!missing.length) return periods;
    return [
      ...periods,
      ...missing.map((summary) => ({
        key: summary.id,
        ordinal: summary.ordinal,
        fromCursor: summary.fromCursor,
        toCursor: summary.toCursor,
        rows: [],
        ...(summary.status !== "ready" ? { summaryUnavailable: true as const } : {}),
      })),
    ].sort((left, right) => (left.ordinal ?? Infinity) - (right.ordinal ?? Infinity));
  }, [baseline, periods]);
  // Filtering answers "what is this part's current state", so alongside the
  // slot cut it also drops superseded versions: only the latest remain.
  const visiblePeriods = useMemo(() => {
    if (!filterSlotId) return narratedPeriods;
    return periods
      .map((period) => ({
        ...period,
        rows: period.rows
          .filter((row) => row.slotId === filterSlotId)
          .map((row) => ({
            ...row,
            rationales: row.rationales.filter((item) => item.isLatest),
            outcomes: row.outcomes.filter((item) => item.isLatest),
          }))
          .filter((row) => row.rationales.length || row.outcomes.length),
      }))
      .filter((period) => period.rows.length);
  }, [filterSlotId, narratedPeriods, periods]);
  const toggleFilter = (slotId: string) => {
    setFilterSlotId(filterSlotId === slotId ? undefined : slotId);
  };
  const toggleChain = (card: StorylineRevisionCard) => {
    setChainRevisionId(chainRevisionId !== card.revisionId ? card.revisionId : undefined);
  };
  const toggleLinks = (card: StorylineRevisionCard) => {
    setLinksRevisionId(linksRevisionId !== card.revisionId ? card.revisionId : undefined);
  };
  // The latest appearance shows the union of connections across all versions,
  // exactly as the collapsed storyline card does; earlier appearances keep the
  // links their own version had.
  const cardWithProvenance = (item: WotPeriodCard): StorylineRevisionCard =>
    item.isLatest
      ? {
        ...item.card,
        provenance: entryByEntityId.get(item.card.entityId)?.provenance
          ?? item.card.provenance,
      }
      : item.card;
  const isSelected = (card: StorylineRevisionCard) =>
    card.entityId === selectedEntityId
    && (!selectedRevisionId || selectedRevisionId === card.revisionId);
  const filteredList = Boolean(filterSlotId);
  return (
    <div className={styles.wotBoard}>
      <section
        className={styles.baselineTodo}
        data-wot="true"
        aria-label="Agent reported Todo"
      >
        {/* No heading and no ordinals: the bar's job is the status marks and
            the filter. The accessible name stays on the section. */}
        {baseline.todos.length ? (
          <ol>
            {baseline.todos.map((todo) => (
              <li key={todo.slotId} data-status={todo.status}>
                <button
                  type="button"
                  className={styles.wotTodoButton}
                  data-filtered={String(filterSlotId === todo.slotId)}
                  aria-pressed={filterSlotId === todo.slotId}
                  title={filterSlotId === todo.slotId
                    ? "Show every part again"
                    : `Show only what changed ${todo.label}`}
                  onClick={() => toggleFilter(todo.slotId)}
                >
                  <span className={styles.wotTodoBody}>
                    <strong><i aria-hidden="true">{wotTodoStatusSymbol(todo.status)}</i>{todo.label}</strong>
                    <span>{todo.purpose}</span>
                  </span>
                </button>
              </li>
            ))}
          </ol>
        ) : <p className={styles.muted}>Waiting for the Agent&apos;s initial Todo.</p>}
      </section>

      <section
        className={styles.wotPeriods}
        aria-label="Working objects timeline"
        ref={viewportRef}
      >
        {/* Filtered, the board stops being a chronology of windows and becomes
            one plain list of this part's working objects, in the order they
            were made. The window names and the spine answer "when, relative to
            the account" — a question the filter has already replaced with
            "what is the state of this one part". */}
        <div className={styles.wotPeriodList} data-filtered={String(filteredList)}>
          {visiblePeriods.map((period) => (
            <section key={period.key} className={styles.wotPeriod} id={`story-period-${period.key}`}>
              {/* One box per summary, its own name inside it, hanging off a
                  continuous spine so the sequence still reads at the margin. */}
              <div className={styles.wotPeriodBody}>
              {filteredList ? null : (
              <header className={styles.wotPeriodHeading}>
                {(() => {
                  // A stretch is a "Window": what it names is the span of work,
                  // and "Summary" already names the activity-summary view. The
                  // open tail is numbered as the next window: it is the same
                  // clock, its window just has not closed yet.
                  const ordinal = period.ordinal || baseline.summaries.length + 1;
                  const name = `Window ${String(ordinal).padStart(2, "0")}`;
                  // The name rides sticky beside a window that can be taller
                  // than the screen, so deep inside one it is also the way
                  // back to the account that opens it.
                  return (
                    <button
                      type="button"
                      className={styles.wotPeriodJump}
                      title={`Go back to the start of ${name}`}
                      onClick={() => document.getElementById(`story-period-${period.key}`)
                        ?.scrollIntoView({ behavior: "smooth", block: "start" })}
                    >{name}</button>
                  );
                })()}
                {period.summaryUnavailable ? <em>summary unavailable</em> : null}
              </header>
              )}
              {/* The story of the window: what the assistant did, naming the
                  results it produced. Selecting a name opens that card. A
                  filtered board answers "what happened to this one part", and
                  the prose is about the whole window, so the filter drops it
                  and leaves only the matching results. */}
              {!filterSlotId ? (() => {
                const story = summaryById.get(period.key)?.wotStory;
                if (!story?.length) return null;
                // A story names what happened in its own window, so its links
                // open the version written here — not the newest one, which
                // may stand several summaries away.
                const inWindow = new Map<string, string>();
                for (const row of period.rows) {
                  for (const item of [...row.rationales, ...row.outcomes]) {
                    inWindow.set(item.card.entityId, item.card.revisionId);
                  }
                }
                return (
                  <p className={styles.wotStory}>
                    {story.map((segment, index) => segment.entityId ? (
                      <button
                        key={index}
                        type="button"
                        className={styles.wotStoryLink}
                        // Colour carries two things at once: which kind of
                        // entity the name is, and whether this window is where
                        // it happened. A name the reader will find in the cards
                        // below keeps its kind's colour; one carried over from
                        // an earlier window greys out but keeps the kind on its
                        // underline, so a reader scanning for "what is new here"
                        // does not have to click to find out.
                        data-kind={segment.entityId.startsWith("rationale") ? "rationale" : "outcome"}
                        data-window={inWindow.has(segment.entityId) ? "current" : "earlier"}
                        onClick={() => {
                          const entityId = segment.entityId!;
                          const revisionId = inWindow.get(entityId)
                            ?? segment.revisionId
                            ?? entryByEntityId.get(entityId)?.latestRevisionId;
                          if (revisionId) selectRevision(entityId, revisionId);
                        }}
                      >{segment.text}</button>
                    ) : (
                      <span key={index}>{segment.text}</span>
                    ))}
                  </p>
                );
              })() : null}
              {/* The window is one list with no per-part labels: rationales
                  first, then outcomes, each ordered by where the story first
                  names it so the list reads as the narrative's own footnotes. */}
              {(() => {
                const story = summaryById.get(period.key)?.wotStory;
                const storyRank = new Map<string, number>();
                story?.forEach((segment, index) => {
                  if (segment.entityId && !storyRank.has(segment.entityId)) {
                    storyRank.set(segment.entityId, index);
                  }
                });
                const byStory = (left: WotPeriodCard, right: WotPeriodCard) =>
                  (storyRank.get(left.card.entityId) ?? Infinity)
                    - (storyRank.get(right.card.entityId) ?? Infinity)
                  || left.card.cursor - right.card.cursor;
                const latestRationales = period.rows
                  .flatMap((row) => row.rationales.filter((item) => item.isLatest))
                  .sort(byStory);
                const latestOutcomes = period.rows
                  .flatMap((row) => row.outcomes.filter((item) => item.isLatest))
                  .sort(byStory);
                if (!latestRationales.length && !latestOutcomes.length) return null;
                return (
                    <div className={styles.wotSlotRow}>
                      {latestRationales.map((item) => {
                        const card = cardWithProvenance(item);
                        if (card.revisionId !== expandedRevisionId) {
                          return (
                            <WotBullet
                              key={card.revisionId}
                              card={card}
                              selected={isSelected(card)}
                              contentByResource={contentByResource}
                              previewBaseUrl={previewBaseUrl}
                              onExpand={() => selectRevision(card.entityId, card.revisionId)}
                            />
                          );
                        }
                        return (
                          <div
                            key={card.revisionId}
                            className={styles.wotRationaleBox}
                          >
                            {/* No banner: the opened rationale reads like
                                the opened result card — its own title, then
                                the judgement. */}
                            <WotRationaleNote
                              card={card}
                              selected={isSelected(card)}
                              evidenceFocused={card.entityId === evidenceFocus?.entityId
                                && card.revisionId === evidenceFocus.revisionId}
                              evidenceSources={evidenceSourcesByRevision.get(card.revisionId)}
                              chain={chainFor(card.entityId)}
                              chainOpen={card.revisionId === chainRevisionId}
                              onChainToggle={() => toggleChain(card)}
                              linksOpen={card.revisionId === linksRevisionId}
                              onLinksToggle={() => toggleLinks(card)}
                              onEvidence={() => onEvidence(card.entityId, card.revisionId)}
                              onProvenance={selectRevision}
                              ordinalOf={versionOrdinalOf}
                              onCollapse={collapseCard}
                            />
                          </div>
                        );
                      })}
                      {latestOutcomes.map((item) => {
                        const card = cardWithProvenance(item);
                        if (card.revisionId !== expandedRevisionId) {
                          return (
                            <WotBullet
                              key={card.revisionId}
                              card={card}
                              selected={isSelected(card)}
                              contentByResource={contentByResource}
                              previewBaseUrl={previewBaseUrl}
                              onExpand={() => selectRevision(card.entityId, card.revisionId)}
                            />
                          );
                        }
                        return (
                          <div key={card.revisionId} className={styles.wotCardRow}>
                            <WotCardView
                              card={card}
                              revisionOrdinalsHere={item.revisionOrdinalsHere}
                              chain={chainFor(card.entityId)}
                              chainOpen={card.revisionId === chainRevisionId}
                              onChainToggle={() => toggleChain(card)}
                              selected={isSelected(card)}
                              evidenceFocused={card.entityId === evidenceFocus?.entityId
                                && card.revisionId === evidenceFocus.revisionId}
                              evidenceSources={evidenceSourcesByRevision.get(card.revisionId)}
                              contentByResource={contentByResource}
                              previewBaseUrl={previewBaseUrl}
                              onOpenFile={onOpenFile}
                              onEvidence={() => onEvidence(card.entityId, card.revisionId)}
                              onProvenance={selectRevision}
                              onResource={onResource}
                              linksOpen={card.revisionId === linksRevisionId}
                              onLinksToggle={() => toggleLinks(card)}
                              ordinalOf={versionOrdinalOf}
                              onCollapse={collapseCard}
                            />
                          </div>
                        );
                      })}
                    </div>
                );
              })()}
              {(() => {
                // Nothing is hidden: results this window wrote that a later
                // window rewrote are named under the window's current results
                // — one running line, no statement, no version tag, no
                // ordinal. The name opens the result at the version written
                // here; the arrow goes straight to the one that replaced it.
                // One entry per result, however many of its versions landed
                // in this window.
                const archived = period.rows.flatMap((row) =>
                  [...row.rationales, ...row.outcomes].filter((item) => !item.isLatest));
                if (!archived.length) return null;
                const byEntity = new Map<string, WotPeriodCard>();
                for (const item of archived) byEntity.set(item.card.entityId, item);
                // Opening a folded result (from this strip, a story link, or
                // a connection) expands its card right here, under the strip
                // — not among the window's current result lines above.
                const opened = archived.find((item) => item.card.revisionId === expandedRevisionId);
                const openedCard = opened ? cardWithProvenance(opened) : undefined;
                return (
                  <>
                  <p className={styles.wotSupersededLine}>
                    <span className={styles.wotSupersededLabel}>
                      Outcomes with newer versions later:
                    </span>
                    {[...byEntity.values()].map((item) => (
                      <span key={item.card.entityId} className={styles.wotSupersededItem}>
                        <button
                          type="button"
                          className={styles.wotSupersededTitle}
                          title={`Open ${item.card.title} at the version written here`}
                          onClick={() => selectRevision(item.card.entityId, item.card.revisionId)}
                        >{item.card.title}</button>
                        <button
                          type="button"
                          className={styles.wotJumpLatest}
                          title={`Go to the newest version of ${item.card.title} (v${item.card.revisionCount})`}
                          onClick={() => selectRevision(item.card.entityId, item.latestRevisionId)}
                        >
                          → newest
                        </button>
                      </span>
                    ))}
                  </p>
                  {opened && openedCard ? (
                    openedCard.entityKind === "rationale" ? (
                      <div className={styles.wotRationaleBox}>
                        <WotRationaleNote
                          card={openedCard}
                          selected={isSelected(openedCard)}
                          evidenceFocused={openedCard.entityId === evidenceFocus?.entityId
                            && openedCard.revisionId === evidenceFocus.revisionId}
                          evidenceSources={evidenceSourcesByRevision.get(openedCard.revisionId)}
                          chain={chainFor(openedCard.entityId)}
                          chainOpen={openedCard.revisionId === chainRevisionId}
                          onChainToggle={() => toggleChain(openedCard)}
                          linksOpen={openedCard.revisionId === linksRevisionId}
                          onLinksToggle={() => toggleLinks(openedCard)}
                          onEvidence={() => onEvidence(openedCard.entityId, openedCard.revisionId)}
                          onProvenance={selectRevision}
                          ordinalOf={versionOrdinalOf}
                          onCollapse={collapseCard}
                        />
                      </div>
                    ) : (
                      <div className={styles.wotCardRow}>
                        <WotCardView
                          card={openedCard}
                          revisionOrdinalsHere={opened.revisionOrdinalsHere}
                          chain={chainFor(openedCard.entityId)}
                          chainOpen={openedCard.revisionId === chainRevisionId}
                          onChainToggle={() => toggleChain(openedCard)}
                          selected={isSelected(openedCard)}
                          evidenceFocused={openedCard.entityId === evidenceFocus?.entityId
                            && openedCard.revisionId === evidenceFocus.revisionId}
                          evidenceSources={evidenceSourcesByRevision.get(openedCard.revisionId)}
                          contentByResource={contentByResource}
                          previewBaseUrl={previewBaseUrl}
                          onOpenFile={onOpenFile}
                          onEvidence={() => onEvidence(openedCard.entityId, openedCard.revisionId)}
                          onProvenance={selectRevision}
                          onResource={onResource}
                          linksOpen={openedCard.revisionId === linksRevisionId}
                          onLinksToggle={() => toggleLinks(openedCard)}
                          ordinalOf={versionOrdinalOf}
                          onCollapse={collapseCard}
                        />
                      </div>
                    )
                  ) : null}
                  </>
                );
              })()}
              </div>
            </section>
          ))}
          {!visiblePeriods.length ? (
            <div className={styles.baselineEmpty}>
              <strong>{filterSlotId
                ? "Nothing recorded for this part yet."
                : "Collecting activity…"}</strong>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}

/**
 * The version-dot line: one dot per revision of the result, joined by a line
 * — "o—o—● Updated". The dots for revisions that arrived inside the window
 * being read are filled, so one glance says both how long the result's life is
 * and which part of it happened here. The version number itself sits on the
 * card title, so the track does not repeat it. The whole line is a button that
 * folds and reopens the version list under it.
 */
function WotVersionDots({
  count,
  ordinalsHere,
  chainId,
  open,
  onToggle,
  title,
}: {
  count: number;
  ordinalsHere: number[];
  chainId: string;
  open: boolean;
  onToggle: () => void;
  title: string;
}) {
  const here = new Set(ordinalsHere);
  return (
    <button
      type="button"
      className={styles.wotVersionDots}
      aria-expanded={open}
      aria-controls={chainId}
      title={title}
      onClick={onToggle}
    >
      {Array.from({ length: count }, (_, index) => index + 1).map((ordinal) => (
        <i
          key={ordinal}
          data-here={String(here.has(ordinal))}
          data-final={String(ordinal === count)}
        />
      ))}
      <span>Updated</span>
    </button>
  );
}

/**
 * The board's default face of a result: one line — code, title, and the
 * statement truncated to a single line — with a miniature of a visual
 * preview (chart, plot, table) on the left. Selecting it expands the full
 * card in place. Pipelines and file sets show no miniature; the reader gets
 * those from the expanded card.
 */
function WotBullet({
  card,
  selected,
  contentByResource,
  previewBaseUrl,
  onExpand,
}: {
  card: StorylineRevisionCard;
  selected: boolean;
  contentByResource: Map<string, OutcomeContentResult>;
  previewBaseUrl?: string;
  onExpand: () => void;
}) {
  const resource = card.primaryRepresentation;
  const kind = resource?.representation?.kind;
  const showMini = card.entityKind !== "rationale"
    && Boolean(resource)
    && !isLocatorOnlyResource(resource!)
    && (kind === "table" || kind === "image" || kind === "plot");
  return (
    <div
      className={styles.wotBullet}
      id={`story-revision-${card.revisionId}`}
      data-kind={card.entityKind}
      data-selected={String(selected)}
    >
      <div className={styles.wotBulletBody}>
        <button
          type="button"
          className={styles.wotBulletMain}
          aria-expanded={false}
          title={`Open ${card.title}`}
          onClick={onExpand}
        >
          <span className={styles.entityCode}>{wotCodeLabel(card.code)}</span>
          <span className={styles.wotBulletText}>
            <strong className={styles.wotBulletTitle}>{card.title}</strong>
            {/* A rewritten result says so while still folded: the reader
                should not have to open a card to learn it has a history. */}
            {card.revisionCount > 1 ? (
              <span className={styles.wotBulletVersion}>
                (updated, now v{card.revisionCount})
              </span>
            ) : null}
            {/* The line stays one line; the full statement is a hover away,
                and opening the card is the way to read it properly. */}
            <span className={styles.wotBulletStatement} title={card.statement}>
              {card.statement}
            </span>
          </span>
        </button>
        {/* The miniature sits under the line it belongs to rather than in
            front of it, so the titles start in one column and the statement
            can use the full width and wrap. */}
        {showMini && resource ? (
          <button
            type="button"
            className={styles.wotBulletPreview}
            title={`Open ${card.title}`}
            onClick={onExpand}
          >
            <Representation
              representation={resource.representation}
              outcomePresentation={resource.outcomePresentation}
              content={contentByResource.get(resource.id)}
              previewBaseUrl={previewBaseUrl}
              compact
            />
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * An opened rationale. It carries its own title, exactly as the opened result
 * card does, then the judgement as one running line with its evidence and
 * version controls in the text flow, and its connections written out below.
 * The title and the sentence both fold it back to its one-line bullet, so the
 * reader does not have to aim at one of them to close it.
 */
function WotRationaleNote({
  card,
  selected,
  evidenceFocused,
  evidenceSources,
  chain,
  chainOpen,
  onChainToggle,
  linksOpen,
  onLinksToggle,
  onEvidence,
  onProvenance,
  ordinalOf,
  onCollapse,
}: {
  card: StorylineRevisionCard;
  selected: boolean;
  evidenceFocused: boolean;
  evidenceSources?: EvidenceSourceCounts;
  chain?: RevisionChain;
  chainOpen: boolean;
  onChainToggle: () => void;
  linksOpen: boolean;
  onLinksToggle: () => void;
  onEvidence: () => void;
  onProvenance: (entityId: string, revisionId: string) => void;
  ordinalOf: (revisionId: string) => number | undefined;
  onCollapse: () => void;
}) {
  const chainId = `story-chain-${card.revisionId}`;
  const chainVisible = Boolean(chain) && chainOpen;
  return (
    <div
      className={styles.wotRationale}
      id={`story-revision-${card.revisionId}`}
      data-selected={String(selected)}
    >
      <div className={styles.wotRationaleHeader}>
        <button
          type="button"
          className={styles.cardTitle}
          aria-expanded
          title="Collapse to one line"
          onClick={onCollapse}
        >
          <span className={styles.entityCode}>{wotCodeLabel(card.code)}</span>
          <strong>{card.title}</strong>
          {card.revisionCount > 1 ? (
            <small className={styles.cardTitleVersion}>v{card.revisionCount}</small>
          ) : null}
        </button>
      </div>
      <p className={styles.wotRationaleLine}>
        <button
          type="button"
          className={styles.wotRationaleStatement}
          title="Collapse to one line"
          onClick={onCollapse}
        >
          {card.statement}
        </button>
        {card.evidence.length > 0 ? (
          <button
            type="button"
            className={styles.evidenceFocusButton}
            data-active={String(evidenceFocused)}
            aria-pressed={evidenceFocused}
            aria-label={`Show ${card.evidence.length} supporting evidence item${card.evidence.length === 1 ? "" : "s"} for ${card.title}`}
            title={`${evidenceFocused ? "Clear" : "Show"} supporting traces and workspace files`}
            onClick={onEvidence}
          >{evidenceSourceLabel(evidenceSources ?? {
            traces: 0,
            files: 0,
            evidence: card.evidence.length,
          })}</button>
        ) : null}
        {chain ? (
          <button
            type="button"
            className={styles.revisionToggle}
            data-open={String(chainVisible)}
            aria-expanded={chainVisible}
            aria-controls={chainId}
            title={`This reasoning was rewritten: show all ${card.revisionCount} versions`}
            onClick={onChainToggle}
          >
            {/* The version is said once, on the title above; this chip is
                only the way into the list. */}
            <small>Updated</small>
            <i aria-hidden="true">{chainVisible ? "▾" : "▸"}</i>
          </button>
        ) : null}
      </p>
      <InlineProvenance
        card={card}
        open={linksOpen}
        onToggle={onLinksToggle}
        onNavigate={onProvenance}
        ordinalOf={ordinalOf}
      />
      {chainVisible && chain ? (
        <WotVersionList
          id={chainId}
          chain={chain}
          onProvenance={onProvenance}
          ordinalOf={ordinalOf}
        />
      ) : null}
    </div>
  );
}

/**
 * An opened result's card on the working objects timeline: title, statement,
 * inline artifact preview, evidence, connections and versions. The chips flow
 * inline after the statement, because on a chronological board the text is the
 * row; a multi-version result carries the version-dot line at the head of its
 * version list.
 */
function WotCardView({
  card,
  revisionOrdinalsHere,
  chain,
  chainOpen,
  onChainToggle,
  selected,
  evidenceFocused,
  evidenceSources,
  contentByResource,
  previewBaseUrl,
  onOpenFile,
  onEvidence,
  onProvenance,
  onResource,
  linksOpen,
  onLinksToggle,
  ordinalOf,
  onCollapse,
}: {
  card: StorylineRevisionCard;
  revisionOrdinalsHere: number[];
  chain?: RevisionChain;
  chainOpen: boolean;
  onChainToggle: () => void;
  selected: boolean;
  evidenceFocused: boolean;
  evidenceSources?: EvidenceSourceCounts;
  contentByResource: Map<string, OutcomeContentResult>;
  previewBaseUrl?: string;
  onOpenFile: (path: string) => void;
  onEvidence: () => void;
  onProvenance: (entityId: string, revisionId: string) => void;
  onResource: (resource: StorylineSceneResource, activate?: boolean) => void;
  linksOpen: boolean;
  onLinksToggle: () => void;
  ordinalOf: (revisionId: string) => number | undefined;
  onCollapse: () => void;
}) {
  const [preview, setPreview] = useState<{
    resource?: StorylineSceneResource;
    versionLabel?: string;
  }>();
  const chainId = `story-chain-${card.revisionId}`;
  const resource = card.primaryRepresentation;
  const locatorOnly = Boolean(resource) && isLocatorOnlyResource(resource!);
  const placeholderResource = resource
    ? describePlaceholderResource(resource, evidenceSources?.files ?? 0)
    : undefined;
  // A plain file artifact is a name, not a picture: it reads as an inline chip
  // after the statement rather than a framed preview of a file list.
  const fileSet = !locatorOnly && resource?.representation?.kind === "file_set"
    ? resource.representation.files
    : undefined;
  const chainVisible = Boolean(chain) && chainOpen;
  const previewResource = preview?.resource ?? resource;
  // The open version list draws this result at every version, and its last
  // cell is the current one — the same picture the card's own preview shows.
  // While that strip is up the card's preview is a duplicate, so it steps
  // aside; it comes back the moment the versions fold away.
  const chainShowsVersionPreviews = Boolean(
    chainVisible && chain
    && wotVersionPreviews(chain.revisions, chain.cardByRevisionId).length,
  );
  // No pipeline previews: a numbered step list restates the statement at three
  // times the height and never carries an answer. And since the version list
  // opens together with the card, the preview must survive an open list — a
  // chart is often the point of the card.
  const showRepresentation = Boolean(
    resource && !locatorOnly && !fileSet && resource.representation
    && resource.representation.kind !== "pipeline" && !chainShowsVersionPreviews,
  );
  useEffect(() => {
    if (resource) onResource(resource, false);
  }, [onResource, resource]);
  return (
    // The stage is just the card: its connections are written out inside it.
    <div className={styles.wotStage}>
    <article
      id={`story-revision-${card.revisionId}`}
      className={styles.wotCard}
      data-kind={card.entityKind}
      data-status={card.status}
      data-selected={String(selected)}
      data-evidence-focused={String(evidenceFocused)}
      data-chain-open={String(chainVisible)}
    >
      <div className={styles.wotCardHeader}>
        {/* The title is the way back down — selecting it folds the card to
            its one-line bullet; the version list opens and closes from the
            dotted line alone. */}
        <button
          type="button"
          className={styles.cardTitle}
          aria-expanded
          title="Collapse to one line"
          onClick={onCollapse}
        >
          <span className={styles.entityCode}>{wotCodeLabel(card.code)}</span>
          <strong>{card.title}</strong>
          {/* One place says which version this is, and it is the title —
              the track below carries only that it was updated. */}
          {card.revisionCount > 1 ? (
            <small className={styles.cardTitleVersion}>v{card.revisionCount}</small>
          ) : null}
        </button>
      </div>
      <div className={styles.wotCardBody} data-side-preview={String(showRepresentation)}>
      <p className={styles.wotStatement}>
        {card.statement}
        {locatorOnly && resource ? (
          placeholderResource ? (
            <span
              className={styles.wotInlineFile}
              data-placeholder="true"
              title={placeholderResource.title}
            >
              {placeholderResource.label}
            </span>
          ) : (
            <button
              type="button"
              className={styles.wotInlineFile}
              data-openable="true"
              title={`Open ${resource.label}`}
              onClick={() => onOpenFile(resource.label)}
            >
              {shortPath(resource.label)}
            </button>
          )
        ) : null}
        {fileSet ? fileSet.slice(0, 4).map((file) => (
          <button
            key={file.path}
            type="button"
            className={styles.wotInlineFile}
            data-openable="true"
            title={`Open ${file.path}`}
            onClick={() => onOpenFile(file.path)}
          >{shortPath(file.path)}</button>
        )) : null}
        {card.evidence.length > 0 ? (
          <button
            type="button"
            className={styles.evidenceFocusButton}
            data-active={String(evidenceFocused)}
            aria-pressed={evidenceFocused}
            aria-label={`Show ${card.evidence.length} supporting evidence item${card.evidence.length === 1 ? "" : "s"} for ${card.title}`}
            title={`${evidenceFocused ? "Clear" : "Show"} supporting traces and workspace files`}
            onClick={onEvidence}
          >{evidenceSourceLabel(evidenceSources ?? {
            traces: 0,
            files: 0,
            evidence: card.evidence.length,
          })}</button>
        ) : null}
      </p>
      {/* A result the Agent stated rather than produced has nothing behind it
          to open. Saying so is the difference between the reader checking the
          work and taking its word without noticing which one they did. */}
      {card.claimed ? (
        <p className={styles.wotClaimedNote}>
          Stated by the assistant — no file or run to check this against.
        </p>
      ) : null}
      {showRepresentation && resource?.representation ? (
        representationDrawsOwnControls(resource.representation.kind) ? (
          <div
            className={styles.inlineRepresentation}
            data-kind={resource.representation.kind}
            data-passive="true"
          >
            <Representation
              representation={resource.representation}
              outcomePresentation={resource.outcomePresentation}
              content={contentByResource.get(resource.id)}
              previewBaseUrl={previewBaseUrl}
              onOpenFile={onOpenFile}
              compact
            />
          </div>
        ) : (
          <button
            type="button"
            className={styles.inlineRepresentation}
            data-kind={resource.representation.kind}
            title={`Open ${resource.label}`}
            onClick={() => {
              onResource(resource);
              setPreview({});
            }}
          >
            <Representation
              representation={resource.representation}
              outcomePresentation={resource.outcomePresentation}
              content={contentByResource.get(resource.id)}
              previewBaseUrl={previewBaseUrl}
              onOpenFile={onOpenFile}
              compact
            />
          </button>
        )
      ) : null}
      </div>
      <InlineProvenance
        card={card}
        open={linksOpen}
        onToggle={onLinksToggle}
        onNavigate={onProvenance}
        ordinalOf={ordinalOf}
      />
      {/* The dotted line is the version list's own title: it names how many
          versions there are and which of them landed in this window, and it
          folds and reopens the list under it. */}
      {card.revisionCount > 1 ? (
        <WotVersionDots
          count={card.revisionCount}
          ordinalsHere={revisionOrdinalsHere}
          chainId={chainId}
          open={chainVisible}
          onToggle={() => {
            if (chain) onChainToggle();
          }}
          title={chainVisible
            ? `Hide the ${card.revisionCount} versions of ${card.title}`
            : `Show all ${card.revisionCount} versions of ${card.title}`}
        />
      ) : null}
      {chainVisible && chain ? (
        <WotVersionList
          id={chainId}
          chain={chain}
          onProvenance={onProvenance}
          ordinalOf={ordinalOf}
          onPreview={(item, itemVersionLabel) => {
            onResource(item, false);
            setPreview({ resource: item, versionLabel: itemVersionLabel });
          }}
        />
      ) : null}
      {preview !== undefined ? createPortal(
        <div className={styles.previewBackdrop} role="presentation" onClick={() => setPreview(undefined)}>
          <section
            className={styles.previewDialog}
            role="dialog"
            aria-modal="true"
            aria-label={`Preview ${card.title}`}
            onClick={(event) => event.stopPropagation()}
          >
            <header>
              <div>
                <span>{wotCodeLabel(card.code)}</span>
                <strong>{card.title}</strong>
                {preview?.versionLabel
                  ? <small className={styles.previewVersionNote}>{preview.versionLabel}</small>
                  : null}
              </div>
              <button type="button" onClick={() => setPreview(undefined)} aria-label="Close preview">×</button>
            </header>
            {previewResource ? (
              <div className={styles.previewContent}>
                <Representation
                  representation={previewResource.representation}
                  outcomePresentation={previewResource.outcomePresentation}
                  content={contentByResource.get(previewResource.id)}
                  previewBaseUrl={previewBaseUrl}
                  onOpenFile={onOpenFile}
                />
              </div>
            ) : null}
          </section>
        </div>,
        document.body,
      ) : null}
    </article>
    </div>
  );
}

/**
 * A card's connections. Folded, a card carries one numeric line
 * — `← from 2 · leads to 1 →` — and opening it writes the names out as plain
 * underlined text, one direction per row. The story above the cards already
 * narrates these relations; this is the precise per-card look-up. Absent
 * `onToggle` (the version panel's connections view) the names render open with
 * no control.
 *
 * Each direction gets its own row: sharing one, a card with upstream and
 * downstream links read as a single run-on phrase. The arrows carry the
 * direction — into the card for what it was built from, out of it for what
 * came after — and are decorative beside the words "From" and "Leads to", so
 * they stay out of the accessible name.
 */
function InlineProvenance({
  card,
  open,
  onToggle,
  onNavigate,
  ordinalOf,
}: {
  card: StorylineRevisionCard;
  open: boolean;
  onToggle?: () => void;
  onNavigate: (entityId: string, revisionId: string) => void;
  /**
   * Resolves a linked revision to its version number, for neighbours that
   * have been rewritten. Two links to the same title then read as history
   * rather than duplication.
   */
  ordinalOf: (revisionId: string) => number | undefined;
}) {
  const upstream = card.provenance.upstream.length;
  const downstream = card.provenance.downstream.length;
  if (!upstream && !downstream) return null;
  if (!open && onToggle) {
    return (
      <button
        type="button"
        className={styles.inlineProvenanceCounts}
        aria-expanded={false}
        title="Show what this was built from and what was built from it"
        onClick={onToggle}
      >
        {upstream ? <span aria-hidden="true" className={styles.provenanceArrow}>←</span> : null}
        {upstream ? `from ${upstream}` : ""}
        {upstream && downstream ? " · " : ""}
        {downstream ? <span aria-hidden="true" className={styles.provenanceArrow}>→</span> : null}
        {downstream ? `leads to ${downstream}` : ""}
      </button>
    );
  }
  const sides = [
    { key: "upstream", label: "From", arrow: "←", neighbors: card.provenance.upstream },
    { key: "downstream", label: "Leads to", arrow: "→", neighbors: card.provenance.downstream },
  ].filter((side) => side.neighbors.length > 0);
  return (
    <div className={styles.inlineProvenance}>
      {sides.map((side) => (
        <p key={side.key} data-side={side.key}>
          {/* The words are the control: "Leads to" folds the list it heads,
              which is where a reader reaches for it; a separate Hide button
              underneath would sit past the names it closes, where it is easy
              to miss. Absent `onToggle` (inside the version list) the label is
              plain text, because there is nothing there to fold. */}
          {onToggle ? (
            <button
              type="button"
              className={styles.inlineProvenanceLabel}
              aria-expanded
              title={`Hide what this ${side.key === "upstream" ? "was built from" : "leads to"}`}
              onClick={onToggle}
            >
              <span aria-hidden="true" className={styles.provenanceArrow}>{side.arrow}</span>
              {side.label}
            </button>
          ) : (
            <small>
              <span aria-hidden="true" className={styles.provenanceArrow}>{side.arrow}</span>
              {side.label}
            </small>
          )}
          <span className={styles.inlineProvenanceNames}>
            {side.neighbors.map((neighbor) => {
              const ordinal = ordinalOf(neighbor.revisionId);
              return (
                <button
                  key={neighbor.relationId}
                  type="button"
                  className={styles.inlineProvenanceLink}
                  title={neighbor.summary}
                  onClick={() => onNavigate(neighbor.entityId, neighbor.revisionId)}
                >
                  {neighbor.title}
                  {ordinal !== undefined ? <i>v{ordinal}</i> : null}
                </button>
              );
            })}
          </span>
        </p>
      ))}
    </div>
  );
}

/**
 * The versions of one result, drawn side by side — the "graph" half of its
 * history. The list below says what changed at each version; when the result
 * is a table or a chart, this shows it changing, which is the part the words
 * can only assert. Oldest on the left, the current version marked, and
 * selecting one opens it full size in the card's own preview dialog.
 */
function WotVersionPreviewStrip({
  previews,
  latestRevisionId,
  contentByResource,
  previewBaseUrl,
  onResource,
  onPreview,
}: {
  previews: WotVersionPreview[];
  latestRevisionId?: string;
  contentByResource: Map<string, OutcomeContentResult>;
  previewBaseUrl?: string;
  onResource: (resource: StorylineSceneResource, activate?: boolean) => void;
  onPreview?: (resource: StorylineSceneResource, versionLabel: string) => void;
}) {
  // Each version's artifact is a different resource from the card's own, so
  // opening the list is what asks for their content.
  useEffect(() => {
    for (const preview of previews) onResource(preview.resource, false);
  }, [onResource, previews]);
  return (
    <div
      className={styles.wotVersionPreviews}
      role="group"
      aria-label="This result at each version"
    >
      {previews.map((preview) => {
        const label = `v${preview.ordinal}`;
        const cell = (
          <>
            <span
              className={styles.wotVersionPreviewCap}
              data-current={String(preview.revisionId === latestRevisionId)}
            >{label}</span>
            <Representation
              representation={preview.resource.representation}
              outcomePresentation={preview.resource.outcomePresentation}
              content={contentByResource.get(preview.resource.id)}
              previewBaseUrl={previewBaseUrl}
              compact
            />
          </>
        );
        return onPreview ? (
          <button
            key={preview.revisionId}
            type="button"
            className={styles.wotVersionPreview}
            data-current={String(preview.revisionId === latestRevisionId)}
            title={`Open ${preview.card.title} as it was at ${label}`}
            onClick={() => onPreview(preview.resource, label)}
          >{cell}</button>
        ) : (
          <div
            key={preview.revisionId}
            className={styles.wotVersionPreview}
            data-current={String(preview.revisionId === latestRevisionId)}
          >{cell}</div>
        );
      })}
    </div>
  );
}

/**
 * The version panel: one bullet per version, oldest first, each stating what
 * changed there — the delta, not a second copy of the card. Per-version
 * connections sit behind one toggle, off by default: version reading is about
 * what changed, and the connection lists tripled the panel for a look-up that
 * is rare.
 */
function WotVersionList({
  id,
  chain,
  onProvenance,
  ordinalOf,
  onPreview,
}: {
  id: string;
  chain: RevisionChain;
  onProvenance: (entityId: string, revisionId: string) => void;
  ordinalOf: (revisionId: string) => number | undefined;
  /**
   * Opens one version's artifact in the card's preview dialog. A rationale's
   * versions are statements with nothing to look inside, so it passes none.
   */
  onPreview?: (resource: StorylineSceneResource, versionLabel: string) => void;
}) {
  const [showConnections, setShowConnections] = useState(false);
  const latestRevisionId = chain.revisions[chain.revisions.length - 1]?.id;
  const previews = useMemo(
    () => wotVersionPreviews(chain.revisions, chain.cardByRevisionId),
    [chain],
  );
  const hasConnections = chain.revisions.some((revision) => {
    const version = chain.cardByRevisionId(revision.id);
    return Boolean(version
      && (version.provenance.upstream.length || version.provenance.downstream.length));
  });
  return (
    <div className={styles.wotVersionList} id={id}>
      {hasConnections ? (
        <button
          type="button"
          className={styles.wotVersionConnections}
          aria-expanded={showConnections}
          onClick={() => setShowConnections((open) => !open)}
        >
          {showConnections ? "Hide connections" : "Show connections"}
        </button>
      ) : null}
      <ol>
        {chain.revisions.map((revision) => {
          const version = chain.cardByRevisionId(revision.id);
          return (
            <li
              key={revision.id}
              id={`story-version-${revision.id}`}
              data-current={String(revision.id === latestRevisionId)}
            >
              <span className={styles.wotVersionBadge}>v{revision.ordinal}</span>
              {/* No add/revise tag: every history is one add then revisions,
                  so the kind said nothing the ordinal does not. */}
              <span className={styles.wotVersionDelta}>
                {version?.changeReason ?? revision.statement}
              </span>
              {showConnections && version ? (
                <InlineProvenance
                  card={version}
                  open
                  onNavigate={onProvenance}
                  ordinalOf={ordinalOf}
                />
              ) : null}
            </li>
          );
        })}
      </ol>
      {/* Under the list, not over it: the deltas say what changed, and the
          strip is the evidence you drop to once a delta makes you ask. */}
      {previews.length ? (
        <WotVersionPreviewStrip
          previews={previews}
          latestRevisionId={latestRevisionId}
          contentByResource={chain.contentByResource}
          previewBaseUrl={chain.previewBaseUrl}
          onResource={chain.onResource}
          onPreview={onPreview}
        />
      ) : null}
    </div>
  );
}

/** What an opened card's version list needs to draw one result's history. */
interface RevisionChain {
  revisions: StorylineRevisionSummary[];
  cardByRevisionId: (revisionId: string) => StorylineRevisionCard | undefined;
  contentByResource: Map<string, OutcomeContentResult>;
  previewBaseUrl?: string;
  onResource: (resource: StorylineSceneResource, activate?: boolean) => void;
}

/** The workspace path a drawable representation stands for, where it has one. */
function sourcePathOf(representation: RendererOutcomeRepresentation): string | undefined {
  if ("sourcePath" in representation && typeof representation.sourcePath === "string") {
    return representation.sourcePath;
  }
  return undefined;
}

/**
 * A resource shows only its filename when there is nothing to draw for it.
 *
 * The kind alone is not the test. A replayed recording has no content service
 * behind it, so a `diff` or `image` resource with no structural representation
 * renders as nothing at all: the card names an artifact in its statement and
 * then offers no way to reach it. Falling back to the chip is what makes the
 * file openable, and every captured file's text is in the recording already.
 */
function isLocatorOnlyResource(resource: StorylineSceneResource): boolean {
  return !resource.representation && !resource.outcomePresentation;
}

// A presentation that names no workspace resource still stands for something:
// the result exists but no file in the workspace is it. The curator's default
// presentation title says nothing about that, so the chip names the situation
// from what the revision's own evidence shows instead.
function describePlaceholderResource(
  resource: StorylineSceneResource,
  fileEvidenceCount: number,
): { label: string; title: string } | undefined {
  const presentation = resource.outcomePresentation;
  if (!presentation || presentation.logicalResourceId) return undefined;
  if (fileEvidenceCount > 0) {
    return {
      label: "No file produced",
      title:
        "The Agent changed files while working on this, but named no file as this result.",
    };
  }
  return {
    label: "External source",
    title:
      "This result is not a file the Agent produced; it points to a source outside the workspace.",
  };
}

/**
 * Whether `Representation` puts its own controls on screen for this kind.
 *
 * A file list gives every name a button, and a captured web page offers the
 * page itself, because a miniature of one is not a preview anybody can read.
 * Anything else is a picture of a result, so the caller is free to make the
 * whole frame the way into it. Keep this beside `Representation`: a kind that
 * gains a control there and is not listed here becomes a nested button.
 */
function representationDrawsOwnControls(kind: RendererOutcomeRepresentation["kind"]): boolean {
  return kind === "file_set" || kind === "web_preview";
}

function Representation({
  representation,
  outcomePresentation,
  content,
  previewBaseUrl,
  onOpenFile,
  compact = false,
}: {
  representation?: RendererOutcomeRepresentation;
  outcomePresentation?: StorylineSceneResource["outcomePresentation"];
  content?: OutcomeContentResult;
  previewBaseUrl?: string;
  onOpenFile?: (path: string) => void;
  compact?: boolean;
}) {
  const capturedFiles = useContext(CapturedFilesContext);
  if (!representation && !outcomePresentation && !content) return null;
  // A picture the recording captured. The content service that would serve it
  // by URL does not exist behind a frozen recording, so it is drawn from the
  // captured text — which is how the file preview has always drawn it.
  if (representation?.kind === "image" || representation?.kind === "plot") {
    const captured = capturedFiles.get(sourcePathOf(representation) ?? "");
    if (captured?.textExcerpt && (captured.mediaType ?? "").startsWith("image/")) {
      return (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          className={styles.imagePreview}
          src={`data:${captured.mediaType};charset=utf-8,${encodeURIComponent(captured.textExcerpt)}`}
          alt={`Chart from ${captured.path}`}
        />
      );
    }
  }
  if (representation?.kind === "table") {
    return (
      <CompactTable
        columns={representation.columns.slice(0, compact ? 4 : 8)}
        rows={representation.rows
          .slice(0, compact ? 3 : 10)
          .map((row) => row.slice(0, compact ? 4 : 8))}
      />
    );
  }
  if (representation?.kind === "plot") {
    return <CompactPlot representation={representation} compact={compact} />;
  }
  if (representation?.kind === "pipeline") {
    return (
      <div className={styles.pipeline} data-compact={String(compact)}>
        {representation.steps.map((step, index) => (
          <div key={`${representation.id}:${index}`}>
            <span>{index + 1}</span><p>{step.label}</p>
          </div>
        ))}
      </div>
    );
  }
  if (representation?.kind === "ui_surface") {
    return (
      <div className={styles.uiSurface} data-layout={representation.layout}>
        {representation.regions.map((region, index) => (
          <div key={`${representation.id}:${index}`}>
            <i /><span>{region.label}</span>
          </div>
        ))}
      </div>
    );
  }
  if (representation?.kind === "file_set") {
    const max = Math.max(1, ...representation.files.map((file) => file.changeWeight));
    return (
      <div className={styles.fileCloud}>
        {representation.files.slice(0, compact ? 6 : 18).map((file) => (
          // Naming a file the reader cannot open is the frustrating half of a
          // file list, so each name opens the captured contents.
          onOpenFile ? (
            <button
              key={file.path}
              type="button"
              data-openable="true"
              title={`Open ${file.path}`}
              style={{ fontSize: `${12 + 4 * file.changeWeight / max}px` }}
              onClick={() => onOpenFile(file.path)}
            >{shortPath(file.path)}</button>
          ) : (
            <span
              key={file.path}
              style={{ fontSize: `${12 + 4 * file.changeWeight / max}px` }}
            >{shortPath(file.path)}</span>
          )
        ))}
      </div>
    );
  }
  if (representation?.kind === "web_preview") {
    const src = previewUrl(previewBaseUrl, representation.previewId);
    // A frozen recording has no preview host behind it. The page itself was
    // captured into the workspace, so offer that rather than an apology.
    // Compact means a card-sized frame. A miniature of a web page is not a
    // preview anyone can read, so wherever the captured page itself is
    // reachable, offer that instead of a scaled-down picture of it.
    if ((!src || compact) && onOpenFile && representation.entryPath) {
      return (
        <button
          type="button"
          className={styles.previewButton}
          onClick={() => onOpenFile(representation.entryPath)}
        >Open the web page</button>
      );
    }
    return src ? (
      <iframe
        className={compact ? styles.previewCompact : styles.previewFull}
        src={src}
        title={`Preview: ${representation.title}`}
        sandbox="allow-scripts allow-same-origin"
        referrerPolicy="no-referrer"
        loading="lazy"
        tabIndex={compact ? -1 : 0}
      />
    ) : <p className={styles.muted}>Static preview is not connected.</p>;
  }
  if (outcomePresentation) {
    if (content?.status === "ready" && content.content.kind === "image") {
      // eslint-disable-next-line @next/next/no-img-element
      return <img className={styles.imagePreview} src={content.content.src} alt={content.content.alt} />;
    }
    if (content?.status === "ready" && content.content.kind === "diff") {
      return <pre className={styles.diffPreview}>{content.content.text}</pre>;
    }
    if (content?.status === "ready" && content.content.kind === "table") {
      return (
        <CompactTable
          columns={content.content.columns.slice(0, compact ? 4 : 8)}
          rows={content.content.rows
            .slice(0, compact ? 3 : 10)
            .map((row) => row.slice(0, compact ? 4 : 8))}
        />
      );
    }
    if (content?.status === "ready" && content.content.kind === "embed") {
      return (
        <iframe
          className={compact ? styles.previewCompact : styles.previewFull}
          src={content.content.src}
          title={content.content.title}
          sandbox={content.content.mediaType === "text/html" ? "allow-scripts" : undefined}
          referrerPolicy="no-referrer"
          loading="lazy"
          tabIndex={compact ? -1 : 0}
        />
      );
    }
    // No previewable body: do not render a template/role/path metadata card.
    // The card's `statement` already says what the artifact is; a filename chip
    // (see isLocatorOnlyResource) names the file for the user to open.
    return null;
  }
  if (content?.status === "ready" && content.content.kind === "image") {
    // eslint-disable-next-line @next/next/no-img-element
    return <img className={styles.imagePreview} src={content.content.src} alt={content.content.alt} />;
  }
  if (content?.status === "ready" && content.content.kind === "diff") {
    return <pre className={styles.diffPreview}>{content.content.text}</pre>;
  }
  if (content?.status === "ready" && content.content.kind === "table") {
    return (
      <CompactTable
        columns={content.content.columns.slice(0, compact ? 4 : 8)}
        rows={content.content.rows
          .slice(0, compact ? 3 : 10)
          .map((row) => row.slice(0, compact ? 4 : 8))}
      />
    );
  }
  if (content?.status === "unavailable") {
    return <p className={styles.muted}>Preview unavailable · {content.reason}</p>;
  }
  return null;
}

function CompactTable({
  columns,
  rows,
}: {
  columns: string[];
  rows: Array<Array<string | number | boolean | null>>;
}) {
  return (
    <div className={styles.tablePreview}>
      <table>
        <thead><tr>{columns.map((column) => <th key={column}>{column}</th>)}</tr></thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((value, columnIndex) => (
                <td key={columnIndex}>{String(value ?? "—")}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type PlotRepresentation = Extract<RendererOutcomeRepresentation, { kind: "plot" }>;

function CompactPlot({
  representation,
  compact,
}: {
  representation: PlotRepresentation;
  compact: boolean;
}) {
  const width = compact ? 320 : 520;
  const height = compact ? 116 : 220;
  const rows = representation.rows.flatMap((row, index) => {
    const value = Number(row[representation.y.field]);
    return Number.isFinite(value)
      ? [{ index, y: value }]
      : [];
  });
  if (!rows.length) return <p className={styles.muted}>Plot data unavailable.</p>;
  const maximum = Math.max(...rows.map((row) => row.y), 1);
  const step = (width - 30) / Math.max(1, rows.length);
  return (
    <svg className={styles.plotPreview} viewBox={`0 0 ${width} ${height}`} role="img">
      <line x1={20} x2={width - 5} y1={height - 18} y2={height - 18} />
      {representation.chartType === "bar"
        ? rows.map((row) => {
          const barHeight = row.y / maximum * (height - 34);
          return (
            <rect
              key={row.index}
              x={20 + row.index * step + 1}
              y={height - 18 - barHeight}
              width={Math.max(2, step - 3)}
              height={barHeight}
              rx={2}
            />
          );
        })
        : (
          <polyline
            points={rows.map((row) =>
              `${20 + row.index * step},${height - 18 - row.y / maximum * (height - 34)}`
            ).join(" ")}
          />
        )}
    </svg>
  );
}

function legacyTraceEntries(activity: readonly RendererActivitySummary[]): RendererTraceEntry[] {
  return activity.map((item) => ({
    id: item.id,
    cursor: item.cursor,
    observedAt: item.observedAt,
    kind: item.kind,
    ...(item.status ? { status: item.status } : {}),
    ...(item.agentId ? { agentId: item.agentId } : {}),
    source: "legacy",
    authority: "runtime diagnostic",
    routine: false,
    isFinalAnswer: false,
    summary: item.summary,
    evidenceAtomIds: [],
    details: [],
    fileChanges: [],
  }));
}

export function deriveInspectionSelection(
  scene: StorylineScene | undefined,
  entityId: string | undefined,
  revisionId: string | undefined,
): InspectionSelection | undefined {
  if (!scene || !entityId || !revisionId) return undefined;
  const card = scene.revisionCards[revisionId];
  if (!card || card.entityId !== entityId) return undefined;
  return {
    direct: new Set(card.evidence.map((evidence) => evidence.atomId)),
    inherited: new Set(),
  };
}

export function inspectionHighlight(
  evidenceAtomIds: readonly string[],
  selection?: InspectionSelection,
): "direct" | "inherited" | "none" {
  if (!selection) return "none";
  if (evidenceAtomIds.some((id) => selection.direct.has(id))) return "direct";
  if (evidenceAtomIds.some((id) => selection.inherited.has(id))) return "inherited";
  return "none";
}

export function filterInspectionTraceEntries<T extends Pick<RendererTraceEntry, "evidenceAtomIds">>(
  entries: readonly T[],
  selection?: InspectionSelection,
): T[] {
  if (!selection) return [...entries];
  return entries.filter((entry) => inspectionHighlight(entry.evidenceAtomIds, selection) !== "none");
}

function buildFileTree(files: readonly RendererVisibleFile[]): FileTreeNode {
  const root: FileTreeNode = { name: "", path: "", directories: [], files: [] };
  for (const file of files) {
    const parts = file.path.split("/");
    let parent = root;
    let path = "";
    for (const directory of parts.slice(0, -1)) {
      path = path ? `${path}/${directory}` : directory;
      let node = parent.directories.find((candidate) => candidate.name === directory);
      if (!node) {
        node = { name: directory, path, directories: [], files: [] };
        parent.directories.push(node);
      }
      parent = node;
    }
    parent.files.push(file);
  }
  const sort = (node: FileTreeNode) => {
    node.directories.sort((left, right) => left.name.localeCompare(right.name));
    node.files.sort((left, right) => left.path.localeCompare(right.path));
    node.directories.forEach(sort);
  };
  sort(root);
  return root;
}

function ancestorDirectories(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}

function toggleSet(current: Set<string>, value: string): Set<string> {
  const next = new Set(current);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const values = new Set(left);
  return right.every((value) => values.has(value));
}

function previewUrl(base: string | undefined, previewId: string): string | undefined {
  if (!base) return undefined;
  try {
    return new URL(`${previewId}/`, base).toString();
  } catch {
    return undefined;
  }
}

function shortPath(value: string): string {
  const parts = value.split("/");
  return parts.at(-1) ?? value;
}

/**
 * Spells the entity code's letter out. A bare "R" reads as "Results" as easily
 * as "Rationale", so the label says what the line is, in the model's own
 * vocabulary: Outcome and Rationale, the two entity kinds the curator produces.
 */
function wotCodeLabel(code: string): string {
  return code.startsWith("R")
    ? `Rationale ${code.slice(1)}`
    : `Outcome ${code.slice(1)}`;
}

function sentenceCase(value: string): string {
  return value ? value[0].toUpperCase() + value.slice(1).replaceAll("_", " ") : value;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
