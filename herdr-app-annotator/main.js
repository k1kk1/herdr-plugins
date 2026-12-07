/**
 * Unified Herdr App Mod: Code Diff & Rich Markdown Annotator
 *
 * Supports both Popup overlay (`mod.open`) and split Pane (`pane.split` right/down),
 * seamlessly switching between Code Diff (`Unified` / `左右比較`) and Rich Markdown
 * (`Rich` / `Doc` / `Source`) while preserving all annotations and delivering
 * confirmed reviews via `hc send --json --if`.
 */

import { View, div } from "gpui-kit";
import {
  EditorState,
  ScrollHandle,
  TextareaState,
  VirtualListScrollHandle,
  h_flex,
  v_flex,
} from "gpui-base";
import {
  agents,
  appHome,
  checking,
  closeOverlay,
  exec,
  focused,
  hc,
  nextCommand,
  notify,
  panes,
  pickFiles,
  props,
  readTextFile,
  run,
  setShared,
  settings,
  shared,
  spaces,
  theme,
  watchFolder,
  window,
  writeTextFile,
} from "herdr";
import {
  DIFF_SCOPES,
  buildDiffTarget,
  buildFileTarget,
  buildSplitDiffRows,
  collectAnnotatedRowIndices,
  displayColumns,
  findRowIndexForAnnotation,
  findSplitRowIndexForAnnotation,
  splitSelectionToUnifiedSpan,
} from "./diff.js";
import {
  discoverRepoMarkdownFiles,
  loadFileDiff,
  loadRepoSnapshot,
} from "./git.js";
import {
  findBlockAtLine,
  findBlockAtOffset,
  parseMarkdownDocument,
} from "./markdown-model.js";
import {
  SCHEMA_VERSION,
  canonicalizeTargetFile,
  countAnnotationsByFile,
  countAnnotationsBySurface,
  createAnnotation,
  createMarkdownAnnotation,
  reanchorMarkdownAnnotations,
  removeAnnotation,
  resolveSelectionAnchor,
  toggleAnnotationStatus,
  updateAnnotation,
} from "./annotations.js";
import {
  DEFAULT_PREFS,
  clampDocFontSize,
  createUnifiedAnnotationStore,
  reconcilePendingEdits,
  mergeStoreStates,
  resolveNativeLocalStorage,
} from "./store.js";
import { recoveryBackup, canRestoreAfterBackup, recoveryLoadIsCurrent } from "./recovery.js";
import { reviewEvidence } from "./review-evidence.js";
import {
  buildUnifiedHandoffPayload,
  formatUnifiedReviewPrompt,
  prepareExplicitHandoff,
} from "./formatter.js";
import {
  createDeliveryController,
  createHcTransport,
  listCandidateAgents,
  prepareDelivery,
} from "./dispatch.js";
import {
  SAMPLE_FILE_PATH,
  SAMPLE_MARKDOWN,
  createCheckSampleDiff,
  createSampleMarkdownAnnotations,
} from "./sample-doc.js";
import {
  computeLayoutMode,
  findOwnModPaneId,
  isMarkdownPath,
  joinRepoPath,
  relativeRepoPath,
  resolveContextLocation,
  resolveEscapeAction,
  resolveInitialSurface,
  resolvePresentationMode,
  resolveSurfaceSwitch,
  shouldAutoSwitchEmptyDiffToMarkdown,
  shouldDeferLocationChange,
} from "./workspace-state.js";
import { agentStatusColor, renderSegmentedGroup, shortPath, verticalDivider } from "./ui-theme.js";
import { renderDiffCenter, renderDiffFilesPanel } from "./ui-diff.js";
import {
  openAnnotatorTargetInVsCode,
  resolveAnnotatorOpenTarget,
  revealAnnotatorTargetInFinder,
} from "./open-external.js";
import { queuePath, parseQueue, queueContextIsCurrent, queueRemovalIntentMatches, queueDisplayItems, stageQueueIntent, queueIntentIsCurrent, currentQueueSnapshot, updateQueue, verifyReviewedPatch } from "./review-queue.js";
import { renderMarkdownCenter, renderMarkdownLeftPanel } from "./ui-markdown.js";
import { renderRightPanel, renderUnifiedComposer } from "./ui-sidebar.js";
import { canAutoPrepareSingleSend, formatCommentSend } from "./comment-send.js";

const MOD_NAME = "herdr-annotator";
const POLL_MS = 2000;
const REFRESH_DEBOUNCE_MS = 10000;

function defaultDocFontSize() {
  const base = clampDocFontSize(Number(settings()?.font_size));
  return base ?? 14;
}

function parentFolderOf(filePath) {
  if (!filePath) return null;
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return idx > 0 ? filePath.slice(0, idx) : null;
}

function validHandoffResultPath(value) {
  return typeof value === "string" && value.startsWith("/") && value.endsWith("/result.json")
    ? value
    : null;
}

export default class HerdrAnnotator extends View {
  init(initialProps, cx) {
    this.initialProps = { ...(props() ?? {}), ...(initialProps ?? {}) };

    this.handle = cx.focus_handle();
    this.diffScroll = VirtualListScrollHandle.new();
    this.fileScroll = ScrollHandle.new();
    this.docScroll = ScrollHandle.new();
    this.annListScroll = ScrollHandle.new();
    this.reviewScroll = ScrollHandle.new();

    this.commentInput = TextareaState.new({
      placeholder: "注釈・修正指示・質問を入力… (Cmd/Ctrl+Enter で保存)",
      rows: 3,
    });
    this.summaryInput = TextareaState.new({
      placeholder: "全体方針・補足コメント（任意）",
      value: String(this.initialProps.summaryNote ?? ""),
      rows: 2,
    });
    this.sourceEditor = null;

    this.deliveryController = createDeliveryController();

    this.surface = resolveInitialSurface(this.initialProps);
    this.userSelectedSurface = false;
    this.autoSwitchedLocKey = null;
    this.mdMenuOpen = false;
    this.composerAgentPickerOpen = false;
    this.presentation = resolvePresentationMode(this.initialProps, props());

    // Diff workspace state
    this.scope = "head";
    this.diffMode = "unified";
    this.displayedPatch = null;
    this.queueItems = [];
    this.queueIntent = null;
    this.queueRemoveIntent = null;
    this.queueGeneration = 0;
    this.queueBusy = false;
    this.queueDisplayContext = null;
    this.queueError = null;
    this.queueLoadSeq = 0;
    this.context = null;
    this.lastKnownLocation = null;
    this.repo = null;
    this.files = [];
    this.selectedFile =
      !isMarkdownPath(this.initialProps.file) && this.initialProps.file
        ? this.initialProps.file
        : null;
    this.rows = [];
    this.splitRows = [];
    this.longest = 0;
    this.splitLongest = 0;
    this.gutterChars = 4;
    this.diffSelection = null;
    this.splitSelection = null;
    this.rangeMode = false;
    this.shiftHeld = false;
    this.fileFilter = "all";
    this.jumpIndex = -1;
    this.loading = false;
    this.diffLoading = false;
    this.diffLoadedKey = null;
    this.error = null;
    this.diffError = null;
    this.watchHandle = null;

    // Markdown workspace state
    this.mdViewMode = ["rich", "document", "source"].includes(this.initialProps.viewMode)
      ? this.initialProps.viewMode
      : "rich";
    this.mdLeftTab = "outline";
    this.docFontSize = defaultDocFontSize();
    this.showInlineComments = this.initialProps.showInlineComments !== false;
    this.mdDocRevision = 0;
    this.mdLoadSeq = 0;
    this.mdDoc = null;
    this.mdFilePath = null;
    this.mdCanonicalFile = null;
    this.mdMachine = this.initialProps.on ?? null;
    this.mdIsSample = false;
    this.mdLoading = false;
    this.mdLoadError = null;
    this.mdStatusMessage = null;
    this.discoveredMarkdownFiles = [];
    this.pendingMdSelection = null;
    this.recentMdSelection = null;
    this.recentMdSelectionAt = 0;
    this.mdWatchHandle = null;
    this.mdWatchToken = null;

    // Shared unified annotations, composer, and delivery state
    this.store = null;
    this.storeRepoRoot = null;
    this.storeSource = "empty";
    this.storeReady = false;
    this.pendingStoreSave = false;
    this.storeSavesInFlight = 0;
    this.storeEditGeneration = 0;
    this.storeSaveFailed = false;
    this.storeRecoveryBackup = null;
    this.storeRecovering = false;
    this.pendingStoreOptions = { deletedIds: [], cleared: false };
    this.storeLoadBase = { annotations: [], summary: "" };
    this.storeWarning = null;
    this.annotations = [];
    this.summary = String(this.initialProps.summaryNote ?? "");

    this.composerOpen = false;
    this.composerTarget = null;
    this.composerError = null;
    this.editingId = null;
    this.activeAnnotationId = null;
    this.category = "comment";
    this.typingField = null;

    this.annSurfaceFilter = "all";
    this.annStatusFilter = "all";
    this.summaryOpen = false;
    this.rightTab =
      this.initialProps.rightTab === "review" ? "review" : "annotations";
    this.leftDrawerOpen = false;
    this.wideLeftOpen = true;
    this.narrowPanel = "main";
    this.width = 0;
    this.height = 0;

    this.reviewFormatMode = "markdown";
    this.reviewIncludeResolved = false;
    this.reviewIncludeRaw = true;
    this.onHandoff =
      typeof this.initialProps.onHandoff === "function" ? this.initialProps.onHandoff : null;
    this.handoffSharedKey =
      typeof this.initialProps.handoffSharedKey === "string" && this.initialProps.handoffSharedKey
        ? this.initialProps.handoffSharedKey
        : null;
    this.handoffResultPath = validHandoffResultPath(this.initialProps.handoffResultPath);
    this.handoffSpaceId = null;
    this.handoffWriting = false;
    this.handoffWrittenKey = null;
    this.lastAppliedPanelRequestId = null;

    // Explicit delivery gates (never silent auto-select)
    this.selectedAgentAddress = null;
    this.singleSendId = null;
    this.allowRepoMismatch = false;
    this.allowDuplicateResend = false;
    this.acknowledgeUncertain = false;
    this.pendingDelivery = null;
    this.deliveryStatus = null;
    this.delivering = false;
    this.confirmClearAll = false;

    this.commentInput.on("change", (_e, cx) => {
      if (this.composerError) this.composerError = null;
      cx.notify();
    });
    this.commentInput.on("submit", (e, cx) => {
      if (!e || e.secondary !== false) {
        this.saveComposer(cx);
      }
    });
    this.commentInput.on("focus", (_e, cx) => {
      this.typingField = "comment";
      cx.notify();
    });
    this.commentInput.on("blur", (_e, cx) => {
      if (this.typingField === "comment") this.typingField = null;
      cx.notify();
    });

    this.summaryInput.on("change", (_e, cx) => {
      const next = this.summaryInput.value();
      if (next === this.summary) return;
      this.summary = next;
      this.resetDeliveryConfirmFlags();
      this.persistStore(cx);
      cx.notify();
    });
    this.summaryInput.on("focus", (_e, cx) => {
      this.typingField = "summary";
      cx.notify();
    });
    this.summaryInput.on("blur", (_e, cx) => {
      if (this.typingField === "summary") this.typingField = null;
      cx.notify();
    });

    if (checking()) {
      this.initCheckPreviewState();
      return;
    }

    this.handle.focus();
    cx.timer.after(150, () => {
      if (!this.typingField) this.handle.focus();
    });

    const appliedPanelReq = this.applyPendingPanelRequest(cx, { fromInit: true });
    if (!appliedPanelReq && (this.handoffResultPath || this.initialProps.handoffRequest)) {
      this.handoffSpaceId =
        typeof this.initialProps.handoffSpaceId === "string" && this.initialProps.handoffSpaceId
          ? this.initialProps.handoffSpaceId
          : this.resolveLocalSpaceId();
    }

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          this.handle.focus();
        } else if (cmd === "diff" || cmd === "markdown") {
          this.switchSurface(cmd, cx);
        } else if (cmd === "toggle-surface") {
          this.switchSurface(this.surface === "diff" ? "markdown" : "diff", cx);
        } else if (cmd === "annotations") {
          this.rightTab = "annotations";
          this.narrowPanel = "annotations";
        } else if (cmd === "review") {
          this.openReviewTab(cx);
        } else if (cmd === "refresh") {
          this.refresh(cx, true);
        } else if (cmd === "unified" || cmd === "split") {
          this.switchSurface("diff", cx);
          this.switchDiffMode(cmd, cx);
        } else if (cmd === "rich" || cmd === "document" || cmd === "source") {
          this.switchSurface("markdown", cx);
          this.setMdViewMode(cmd, cx);
        } else if (cmd === "apply-request") {
          this.applyPendingPanelRequest(cx);
        }
        cx.notify();
      }
    });

    const initHandoffRequest = this.initialProps?.handoffRequest ?? null;
    if (
      initHandoffRequest &&
      typeof initHandoffRequest.id === "string" &&
      this.handoffResultPath &&
      this.handoffSpaceId === null
    ) {
      const targetPath = this.handoffResultPath;
      const requestId = initHandoffRequest.id;
      const rejectMessage = "ローカル Space を選択してください";
      this.deliveryStatus = {
        ok: false,
        uncertain: false,
        message: rejectMessage,
      };
      this.handoffWriting = true;
      cx.spawn(async (cx) => {
        try {
          await writeTextFile(
            targetPath,
            JSON.stringify({
              version: 1,
              requestId,
              outcome: "rejected",
              error: rejectMessage,
            }),
            null
          );
        } catch (error) {
          this.deliveryStatus = {
            ok: false,
            uncertain: false,
            message: `${rejectMessage} (結果保存失敗: ${String(error?.message ?? error)})`,
          };
        } finally {
          this.handoffWriting = false;
          cx.notify();
        }
      });
    }

    if (typeof this.initialProps.markdown === "string") {
      const targetPath = this.initialProps.file ?? this.initialProps.title ?? "(inline.md)";
      this.applyMarkdownDocument(this.initialProps.markdown, {
        filePath: targetPath,
        on: this.initialProps.on ?? null,
        isSample: false,
        extraAnnotations: Array.isArray(this.initialProps.annotations)
          ? this.initialProps.annotations
          : null,
      });
    } else if (this.initialProps.file && isMarkdownPath(this.initialProps.file)) {
      this.loadMarkdownFile(this.initialProps.file, this.initialProps.on ?? null, cx, {
        jumpLine: typeof this.initialProps.line === "number" ? this.initialProps.line : null,
      });
    } else {
      this.loadSampleMarkdown(cx, { silent: true });
    }

    this.refresh(cx, true);
    cx.timer.every(POLL_MS, (cx) => this.pollTick(cx));
  }

  initCheckPreviewState() {
    const checkDiff = createCheckSampleDiff();
    this.repo = {
      isGitRepo: true,
      root: "/check-preview/repo",
      repoName: "sample-repo",
      branch: "main",
      hasHead: true,
      scope: "head",
      files: checkDiff.files,
      totalAdd: 38,
      totalDel: 1,
      limited: false,
      error: null,
    };
    this.files = checkDiff.files;
    this.selectedFile = checkDiff.selectedFile;
    this.setDiffRows(checkDiff.rows);

    const sampleDoc = parseMarkdownDocument(SAMPLE_MARKDOWN, { filePath: SAMPLE_FILE_PATH });
    this.mdDocRevision = 1;
    this.mdDoc = sampleDoc;
    this.mdFilePath = SAMPLE_FILE_PATH;
    this.mdCanonicalFile = SAMPLE_FILE_PATH;
    this.mdIsSample = true;
    this.discoveredMarkdownFiles = [SAMPLE_FILE_PATH];

    const mdAnns = createSampleMarkdownAnnotations(sampleDoc, "/check-preview/repo");
    const diffTarget = buildDiffTarget({
      file: checkDiff.selectedFile,
      scope: "head",
      rows: checkDiff.rows,
      startIndex: 2,
      endIndex: 3,
    });
    const diffAnn = diffTarget
      ? createAnnotation({
          repoRoot: "/check-preview/repo",
          target: diffTarget,
          category: "suggestion",
          body: "sample diff annotation for herdr-app check",
          id: "check_diff_1",
          now: 1765000010000,
        })
      : null;
    this.annotations = [...(diffAnn ? [diffAnn] : []), ...mdAnns];
    this.activeAnnotationId = this.annotations[0]?.id ?? null;
  }

  update(nextProps) {
    if (!nextProps || typeof nextProps !== "object") return;
    this.initialProps = { ...this.initialProps, ...nextProps };
    this.presentation = resolvePresentationMode(this.initialProps, props());
    if (nextProps.surface === "diff" || nextProps.surface === "markdown") {
      this.surface = nextProps.surface;
      this.autoSwitchedLocKey = null;
    }
    if (typeof nextProps.onHandoff === "function") {
      this.onHandoff = nextProps.onHandoff;
    }
    if (typeof nextProps.handoffSharedKey === "string") {
      this.handoffSharedKey = nextProps.handoffSharedKey || null;
    }
    if ("handoffResultPath" in nextProps) {
      this.handoffResultPath = validHandoffResultPath(nextProps.handoffResultPath);
      this.handoffWrittenKey = null;
    }
    if ("handoffSpaceId" in nextProps) {
      this.handoffSpaceId =
        typeof nextProps.handoffSpaceId === "string" && nextProps.handoffSpaceId
          ? nextProps.handoffSpaceId
          : null;
    } else if (
      !checking() &&
      ("handoffResultPath" in nextProps || "handoffRequest" in nextProps) &&
      (this.handoffResultPath || this.initialProps.handoffRequest)
    ) {
      this.handoffSpaceId = this.resolveLocalSpaceId();
    }
    if (typeof nextProps.summaryNote === "string" && nextProps.summaryNote !== this.summary) {
      this.summary = nextProps.summaryNote;
      this.summaryInput.set_value(this.summary);
    }
    if (typeof nextProps.markdown === "string" && nextProps.markdown !== this.mdDoc?.source) {
      const nextFile = nextProps.file ?? this.mdFilePath ?? "(inline.md)";
      this.applyMarkdownDocument(nextProps.markdown, {
        filePath: nextFile,
        on: nextProps.on ?? this.mdMachine,
        isSample: false,
        extraAnnotations: Array.isArray(nextProps.annotations) ? nextProps.annotations : null,
      });
    }
  }

  async close() {
    this.watchHandle?.cancel();
    this.watchHandle = null;
    this.mdWatchHandle?.cancel();
    this.mdWatchHandle = null;
    try {
      await this.store?.flush?.();
    } catch {}
    try {
      this.commentInput?.release?.();
      this.summaryInput?.release?.();
      this.sourceEditor?.release?.();
      this.diffScroll?.release?.();
      this.fileScroll?.release?.();
      this.docScroll?.release?.();
      this.annListScroll?.release?.();
      this.reviewScroll?.release?.();
    } catch {}
  }

  currentPresentation() {
    this.presentation = resolvePresentationMode(this.initialProps, props());
    return this.presentation;
  }

  currentLocation() {
    const loc = resolveContextLocation({
      initialProps: this.initialProps,
      focusedState: checking() ? null : focused(),
      panesList: checking() ? [] : panes(),
      spacesList: checking() ? [] : spaces(),
      lastKnownLocation: this.lastKnownLocation,
    });
    if (loc.cwd && loc.sourceKind !== "none") {
      this.lastKnownLocation = loc;
    }
    return loc;
  }

  dismiss() {
    const { overlayId } = this.currentPresentation();
    if (overlayId) closeOverlay(overlayId);
  }

  openInSplitPane(direction = "right") {
    const targetFile =
      this.surface === "markdown"
        ? !this.mdIsSample
          ? this.mdFilePath
          : null
        : this.selectedFile;
    const cwd = this.repo?.root ?? this.lastKnownLocation?.cwd ?? null;
    run("pane.split", {
      direction,
      mod: MOD_NAME,
      props: {
        surface: this.surface,
        ...(targetFile ? { file: targetFile } : {}),
        ...(cwd ? { cwd } : {}),
        ...(this.context?.on ? { on: this.context.on } : {}),
      },
    });
    this.dismiss();
  }

  closeOwnPane() {
    const paneId = findOwnModPaneId({
      modName: MOD_NAME,
      panesList: panes(),
      focusedState: focused(),
    });
    if (paneId) {
      run("pane.close", { pane: paneId });
    }
  }

  resetDeliveryConfirmFlags() {
    this.pendingDelivery = null;
    this.allowDuplicateResend = false;
    this.acknowledgeUncertain = false;
  }

  currentPrefs() {
    return {
      docFontSize: clampDocFontSize(this.docFontSize),
      showInlineComments: Boolean(this.showInlineComments),
      diffMode: this.diffMode === "split" ? "split" : "unified",
      mdViewMode: ["rich", "document", "source"].includes(this.mdViewMode) ? this.mdViewMode : "rich",
    };
  }

  persistStore(cx, options = {}) {
    if (checking()) return;
    this.storeEditGeneration += 1;
    if (!this.storeReady || !this.store) {
      this.pendingStoreSave = true;
      this.pendingStoreOptions.deletedIds.push(...(options.deletedIds ?? []));
      this.pendingStoreOptions.cleared ||= Boolean(options.cleared);
      return;
    }
    const store = this.store;
    const snapshot = {
      summary: this.summary,
      annotations: this.annotations,
      deliveryLedger: this.deliveryController.getLedger(),
      prefs: this.currentPrefs(),
    };
    this.storeSavesInFlight += 1;
    cx.spawn(async (cx) => {
      let res;
      try { res = await store.save(snapshot, options); }
      catch (error) { res = { ok: false, error: String(error?.message ?? error) }; }
      this.storeSavesInFlight -= 1;
      if (this.store !== store) return;
      this.storeSaveFailed = !res.ok;
      if (res.mergedState) {
        const current = { annotations: this.annotations, summary: this.summary };
        const reconciled = reconcilePendingEdits(snapshot, current, res.mergedState);
        const changedWhileSaving = JSON.stringify(current) !== JSON.stringify({ annotations: snapshot.annotations, summary: snapshot.summary });
        this.annotations = reconciled.annotations;
        this.summary = reconciled.summary;
        this.deliveryController.loadLedger(res.mergedState.deliveryLedger);
        if (changedWhileSaving) this.persistStore(cx);
        if (this.summaryInput.value() !== this.summary) {
          this.summaryInput.set_value(this.summary);
        }
      }
      if (!res.ok) {
        this.storeWarning = `注釈の保存に失敗しました: ${res.error}`;
      } else {
        this.storeWarning = res.warning;
        if (res.persistedTo !== "none") {
          this.storeSource = res.persistedTo;
        }
      }
      cx.notify();
    });
  }

  recoveryState() {
    return { repoRoot: this.storeRepoRoot, annotations: this.annotations, summary: this.summary,
      deliveryLedger: this.deliveryController.getLedger(), prefs: this.currentPrefs() };
  }

  copyRecoveryBackup(cx) {
    const backup = recoveryBackup(this.recoveryState());
    cx.write_to_clipboard(backup);
    this.storeRecoveryBackup = backup;
    this.storeWarning = "編集内容をコピーしました。安全な場所に保存し、保存済みデータを確認してから『保存済みを再読込』を押してください";
    cx.notify();
  }

  reloadRecovery(cx) {
    if (this.storeRecovering || this.storeSavesInFlight || this.delivering || !this.store) return;
    const original = this.store;
    if (!canRestoreAfterBackup(this.recoveryState(), this.storeRecoveryBackup, cx.read_from_clipboard())) {
      this.storeWarning = "編集内容かクリップボードが変わりました。もう一度『編集内容をコピー』してください";
      cx.notify(); return;
    }
    const snapshot = this.storeRecoveryBackup;
    const generation = this.storeEditGeneration;
    const store = createUnifiedAnnotationStore({ appHomeDir: appHome(), repoRoot: this.storeRepoRoot,
      readTextFile, writeTextFile, fallbackStorage: resolveNativeLocalStorage() });
    this.storeRecovering = true;
    this.storeSavesInFlight += 1;
    cx.spawn(async (cx) => {
      let loaded;
      try { loaded = await store.load(); }
      catch (e) { loaded = { warning: String(e?.message ?? e) }; }
      this.storeSavesInFlight -= 1;
      this.storeRecovering = false;
      if (this.store !== original) return;
      if (loaded.warning || !recoveryLoadIsCurrent(generation, this.storeEditGeneration, this.storeSavesInFlight, this.delivering) || !canRestoreAfterBackup(this.recoveryState(), snapshot, cx.read_from_clipboard())) {
        this.storeWarning = loaded.warning
          ? `再読込を中止しました: ${loaded.warning}。元データを保護し、修復後に再試行してください`
          : "再読込中に編集内容かクリップボードが変わりました。もう一度コピーしてください";
        cx.notify(); return;
      }
      const ledger = mergeStoreStates(loaded, { deliveryLedger: this.deliveryController.getLedger() }).deliveryLedger;
      this.invalidateQueueRemoval();
      this.store = store;
      this.annotations = loaded.annotations;
      this.summary = loaded.summary;
      this.summaryInput.set_value(this.summary);
      this.deliveryController.loadLedger(ledger);
      const ledgerNeedsSave = JSON.stringify(ledger) !== JSON.stringify(loaded.deliveryLedger);
      this.storeSaveFailed = ledgerNeedsSave;
      this.storeReady = true;
      this.storeSource = loaded.source;
      this.storeRecoveryBackup = null;
      this.storeWarning = "保存済みデータを再読込しました。コピーした編集内容は安全な場所に保存してください";
      this.resetDeliveryConfirmFlags();
      if (ledgerNeedsSave) this.persistStore(cx);
      cx.notify();
    });
  }

  pollTick(cx) {
    if (checking() || window()?.visible === false) return;
    if (this.loading) return;
    const loc = this.currentLocation();
    const locKey = JSON.stringify([loc.cwd, loc.on]);
    if (locKey !== this.context?.locKey) {
      this.refresh(cx, true);
      return;
    }
    const now = Date.now();
    if (this.context?.dirtyAt && now >= this.context.dirtyAt) {
      this.refresh(cx, false);
    } else if (this.context && now - (this.context.loadedAt ?? 0) >= REFRESH_DEBOUNCE_MS) {
      this.refresh(cx, false);
    }
  }

  startWatch(root, context, cx) {
    if (checking() || context.on || !root) return;
    if (this.context?.watchRoot === root && this.watchHandle) return;
    this.watchHandle?.cancel();
    context.watchRoot = root;
    cx.spawn(async (cx) => {
      try {
        while (this.context === context && !checking()) {
          const handle = watchFolder(root);
          this.watchHandle = handle;
          const changed = await handle;
          if (this.watchHandle === handle) this.watchHandle = null;
          if (!changed.length || this.context !== context) break;
          context.dirtyAt = Date.now() + 250;
          if (window()?.visible !== false && !this.loading) {
            this.refresh(cx, false);
          }
        }
      } catch {
        this.watchHandle = null;
      }
    });
  }

  loadStoreForRepo(root, context, cx) {
    if (checking()) return;
    const targetRoot = root || "__no_repo__";
    if (this.store && this.storeRepoRoot === targetRoot) return;

    const store = createUnifiedAnnotationStore({
      appHomeDir: appHome(),
      repoRoot: targetRoot,
      readTextFile,
      writeTextFile,
      fallbackStorage: resolveNativeLocalStorage(),
    });
    this.invalidateQueueRemoval();
    this.store = store;
    this.storeRepoRoot = targetRoot;
    this.storeSource = "loading";
    this.storeWarning = null;

    cx.spawn(async (cx) => {
      const loaded = await store.load();
      if (this.store !== store) return;
      const current = { annotations: this.annotations, summary: this.summary };
      const reconciled = reconcilePendingEdits(this.storeLoadBase, current, loaded, this.pendingStoreOptions);
      let nextAnnotations = reconciled.annotations;
      if (this.mdDoc && this.mdCanonicalFile && !this.mdIsSample) {
        nextAnnotations = reanchorMarkdownAnnotations(
          nextAnnotations,
          this.mdDoc,
          this.mdCanonicalFile
        );
      }
      this.annotations = nextAnnotations;
      this.summary = reconciled.summary;
      this.storeReady = true;
      this.storeWarning = loaded.warning;
      this.storeSource = loaded.source;
      this.deliveryController.loadLedger(loaded.deliveryLedger);
      if (loaded.prefs) {
        if (typeof loaded.prefs.showInlineComments === "boolean") {
          this.showInlineComments = loaded.prefs.showInlineComments;
        }
        if (loaded.prefs.diffMode === "split" || loaded.prefs.diffMode === "unified") {
          this.diffMode = loaded.prefs.diffMode;
        }
        if (!this.initialProps.viewMode && loaded.prefs.mdViewMode) {
          this.mdViewMode = loaded.prefs.mdViewMode;
        }
      }
      if (this.summaryInput.value() !== this.summary) {
        this.summaryInput.set_value(this.summary);
      }
      this.resetDeliveryConfirmFlags();
      if (!(this.initialProps?.handoffRequest && this.handoffResultPath && this.handoffSpaceId === null)) {
        this.deliveryStatus = null;
      }
      if (this.pendingStoreSave) {
        const pending = this.pendingStoreOptions;
        this.pendingStoreSave = false;
        this.pendingStoreOptions = { deletedIds: [], cleared: false };
        this.persistStore(cx, pending);
      }
      cx.notify();
    });
  }

  refresh(cx, force = false) {
    if (checking()) return;
    const loc = this.currentLocation();
    const locKey = JSON.stringify([loc.cwd, loc.on]);
    const scopeKey = `${locKey}|${this.scope}`;
    const switching = scopeKey !== this.context?.scopeKey;

    if (switching) {
      const locationChanged = this.context && this.context.locKey !== locKey;
      // Do not abandon edits waiting for the original repository to finish loading.
      this.invalidateQueueRemoval();
      if (shouldDeferLocationChange(this.context?.locKey, locKey, this.pendingStoreSave, this.storeReady, this.storeSavesInFlight, this.storeSaveFailed, this.delivering)) return;
      if (locationChanged) {
        this.queueLoadSeq += 1;
        this.queueItems = [];
        this.queueIntent = null;
        this.queueDisplayContext = null;
        this.queueError = null;
        if (this.fileFilter === "queue") this.fileFilter = "all";
        this.store = null;
        this.storeRepoRoot = null;
        this.storeReady = false;
        this.storeLoadBase = { annotations: [], summary: "" };
        this.annotations = [];
        this.summary = "";
        this.summaryInput.set_value("");
        this.repo = null;
        this.activeAnnotationId = null;
        this.selectedAgentAddress = null;
        this.singleSendId = null;
        this.allowRepoMismatch = false;
        this.resetDeliveryConfirmFlags();
        this.deliveryStatus = null;
        this.deliveryController = createDeliveryController();
        this.mdWatchHandle?.cancel();
        this.mdWatchHandle = null;
        this.mdLoadSeq += 1;
        this.mdDoc = null;
        this.mdFilePath = null;
        this.mdCanonicalFile = null;
        this.mdMachine = null;
        this.mdIsSample = true;
        this.autoSwitchedLocKey = null;
        this.userSelectedSurface = false;
        this.mdMenuOpen = false;
        this.composerAgentPickerOpen = false;
      }
      this.watchHandle?.cancel();
      this.watchHandle = null;
      this.context = { locKey, scopeKey, on: loc.on, cwd: loc.cwd, dirtyAt: 0, loadedAt: 0 };
      this.loading = false;
      this.error = null;
      this.diffError = null;
      this.setDiffRows([]);
      this.diffSelection = null;
      this.splitSelection = null;
      this.closeComposer(false);
    }

    const context = this.context;
    if (!loc.cwd) {
      this.repo = null;
      this.files = [];
      this.setDiffRows([]);
      this.error = "作業フォルダが見つかりません";
      return;
    }
    if (this.loading && !force) return;

    this.loading = true;
    context.dirtyAt = 0;
    cx.spawn(async (cx) => {
      try {
        const snapshot = await loadRepoSnapshot({
          exec,
          cwd: loc.cwd,
          on: loc.on,
          scope: this.scope,
        });
        if (this.context !== context) return;

        if (this.repo?.root !== snapshot.root) this.invalidateQueueRemoval();
        this.repo = snapshot;
        this.error = snapshot.error;
        this.files = snapshot.files;
        context.loadedAt = Date.now();

        const storeRoot = snapshot.isGitRepo ? snapshot.root : loc.cwd;
        this.loadStoreForRepo(storeRoot, context, cx);

        const mdList = await discoverRepoMarkdownFiles({
          exec,
          cwd: snapshot.isGitRepo ? snapshot.root : loc.cwd,
          on: loc.on,
          statusFiles: snapshot.files,
        });
        if (this.context !== context) return;
        this.discoveredMarkdownFiles = mdList;

        if (
          shouldAutoSwitchEmptyDiffToMarkdown({
            initialProps: this.initialProps,
            hasHandoff: Boolean(this.handoffResultPath || this.handoffSharedKey || this.onHandoff),
            surface: this.surface,
            scope: this.scope,
            userSelectedSurface: this.userSelectedSurface,
            alreadyAutoSwitched: this.autoSwitchedLocKey === context.locKey,
            diffFilesCount: snapshot.files.length,
            diffError: snapshot.error || (!snapshot.isGitRepo ? "not_git" : null),
            discoveredMarkdownCount: mdList.length,
          })
        ) {
          this.autoSwitchedLocKey = context.locKey;
          this.surface = "markdown";
          this.narrowPanel = "main";
        }

        // If surface is already markdown and we were only showing sample, auto-load first real repo .md
        if (
          this.surface === "markdown" &&
          this.mdIsSample &&
          !this.initialProps.file &&
          mdList.length > 0
        ) {
          this.openMarkdownRepoFile(mdList[0], cx);
        }

        if (snapshot.isGitRepo) {
          this.startWatch(snapshot.root, context, cx);
          if (this.selectedFile && !snapshot.files.some((f) => f.path === this.selectedFile)) {
            this.selectedFile = null;
            this.setDiffRows([]);
          }
          if (!this.selectedFile && snapshot.files.length > 0) {
            this.selectedFile = snapshot.files[0].path;
          }
          if (this.selectedFile) {
            await this.fetchSelectedDiff(this.selectedFile, context);
          } else {
            this.setDiffRows([]);
          }
        } else {
          this.selectedFile = null;
          this.setDiffRows([]);
        }
      } catch (e) {
        if (this.context === context) {
          this.error = String(e?.message ?? e);
        }
      } finally {
        if (this.context === context) {
          this.loading = false;
        }
        cx.notify();
      }
    });
  }

  queueContext() {
    const loc = this.currentLocation();
    const space = spaces().find(item => item.id === loc.spaceId);
    return { root: this.repo?.isGitRepo ? this.repo.root : null,
      locKey: JSON.stringify([loc.cwd, loc.on]), spaceId: loc.spaceId,
      machine: loc.on, spaceMachine: space?.machine, active: space?.active };
  }

  stageQueueSelection(cx) {
    try {
      const context = this.queueContext();
      if (this.context?.locKey !== context.locKey || this.loading || this.diffLoading || this.diffError ||
          this.diffLoadedKey !== JSON.stringify([context.locKey, this.scope, this.selectedFile])) {
        throw Error('選択中の差分を確認できません');
      }
      this.queueIntent = stageQueueIntent(context, this.selectedFile, this.scope, this.files);
      this.queueError = null;
    } catch (error) {
      this.queueIntent = null;
      this.queueError = String(error?.message ?? error);
    }
    cx.notify();
  }

  hasCurrentQueueIntent() {
    return queueIntentIsCurrent(this.queueIntent, this.queueContext(), this.selectedFile, this.scope, this.files);
  }

  addStagedQueueSelection(cx) {
    if (this.queueBusy || !this.hasCurrentQueueIntent() || checking()) return;
    const intent = this.queueIntent;
    const isCurrent = () => this.queueIntent === intent && this.hasCurrentQueueIntent() &&
      this.context?.locKey === intent.context.locKey;
    this.queueBusy = true;
    this.queueError = null;
    cx.spawn(async cx => {
      try {
        const root = intent.context.root;
        const resolved = await exec('git', ['--no-optional-locks', 'rev-parse', '--show-toplevel'], { cwd: root, timeout: 15000 });
        if (resolved.code !== 0 || resolved.stdout.trim() !== root || !isCurrent()) throw Error('ローカルのリポジトリを確認できません');
        const snapshot = await currentQueueSnapshot({ exec, root, file: intent.file, machine: null, localSpace: true });
        if (!snapshot || !isCurrent()) throw Error('差分または作業場所が変更されました');
        await updateQueue({ read: readTextFile, write: async (...args) => {
          if (!isCurrent()) throw Error('作業場所が変更されました');
          return writeTextFile(...args);
        }, path: queuePath(appHome(), root), root, action: 'add', file: intent.file, snapshot });
        if (isCurrent()) { this.queueIntent = null; this.loadQueueList(cx); }
      } catch (error) { if (isCurrent()) this.queueError = String(error?.message ?? error); }
      finally { this.queueBusy = false; cx.notify(); }
    });
  }

  markQueueReviewed(cx) {
    if (checking() || this.queueBusy) return;
    const context = this.queueContext();
    const file = this.selectedFile;
    const displayed = this.displayedPatch;
    const mode = this.diffMode;
    const item = this.queueItems.find(entry => entry.path === file);
    const key = JSON.stringify([context.locKey, 'head', file]);
    const isCurrent = () => queueContextIsCurrent(context, this.queueContext()) &&
      this.context?.locKey === context.locKey && this.scope === 'head' && this.selectedFile === file &&
      !this.loading && !this.diffLoading && !this.diffError && this.diffLoadedKey === key && this.displayedPatch === displayed && this.diffMode === mode;
    if (!item || !isCurrent()) { this.queueError = '表示中のキュー差分を確認できません'; cx.notify(); return; }
    this.queueBusy = true; this.queueError = null;
    cx.spawn(async cx => {
      try {
        const root = context.root;
        const resolved = await exec('git', ['--no-optional-locks', 'rev-parse', '--show-toplevel'], { cwd: root, timeout: 15000 });
        if (resolved.code !== 0 || resolved.stdout.trim() !== root || !isCurrent()) throw Error('ローカルの対象を確認できません');
        const latest = await currentQueueSnapshot({ exec, root, file, machine: null, localSpace: true });
        if (!isCurrent()) throw Error('表示対象が変わりました');
        verifyReviewedPatch(displayed, item.snapshot, latest, mode);
        await updateQueue({ read: readTextFile, write: async (...args) => {
          if (!isCurrent()) throw Error('表示対象が変わりました');
          return writeTextFile(...args);
        }, path: queuePath(appHome(), root), root, action: 'done', file, snapshot: item.snapshot });
        if (isCurrent()) this.loadQueueList(cx);
      } catch (error) { if (isCurrent()) this.queueError = String(error?.message ?? error); }
      finally { this.queueBusy = false; cx.notify(); }
    });
  }

  invalidateQueueRemoval() {
    this.queueGeneration += 1;
    this.queueRemoveIntent = null;
  }

  removeQueueItem(file, cx) {
    if (checking() || this.queueBusy) return;
    const context = this.queueContext();
    const item = this.queueItems.find(entry => entry.path === file);
    if (!item || !queueContextIsCurrent(this.queueDisplayContext, context)) {
      this.queueError = '待ち一覧を再読み込みしてください'; cx.notify(); return;
    }
    const matches = () => queueRemovalIntentMatches(this.queueRemoveIntent, this.queueContext(), file, item.snapshot, this.queueGeneration) &&
      this.queueRemoveIntent.contextRef === this.context && this.queueRemoveIntent.storeRef === this.store;
    if (!matches()) {
      this.queueRemoveIntent = { file, snapshot: item.snapshot, context, generation: this.queueGeneration,
        contextRef: this.context, storeRef: this.store };
      this.queueError = '確認済みにはせず待ちから外します。もう一度「待ちから削除」を押してください'; cx.notify(); return;
    }
    const intent = this.queueRemoveIntent;
    const valid = () => this.queueRemoveIntent === intent && matches() &&
      queueContextIsCurrent(this.queueDisplayContext, this.queueContext());
    this.queueBusy = true;
    cx.spawn(async cx => {
      try {
        await updateQueue({ read: readTextFile, write: async (...args) => {
          if (!valid()) throw Error('作業場所が変更されました');
          return writeTextFile(...args);
        }, path: queuePath(appHome(), context.root), root: context.root, action: 'remove', file, snapshot: intent.snapshot });
        if (valid()) { this.queueRemoveIntent = null; this.queueError = null; this.loadQueueList(cx); }
      } catch (error) { if (valid()) this.queueError = String(error?.message ?? error); }
      finally { this.queueBusy = false; cx.notify(); }
    });
  }

  loadQueueList(cx) {
    if (checking()) return;
    this.invalidateQueueRemoval();
    const expected = this.queueContext();
    const seq = ++this.queueLoadSeq;
    this.queueItems = [];
    this.queueDisplayContext = null;
    if (!queueContextIsCurrent(expected, expected) || this.context?.locKey !== expected.locKey) {
      this.queueItems = []; this.queueError = "ローカルのリポジトリを確認できません"; cx.notify(); return;
    }
    this.queueError = null;
    cx.spawn(async cx => {
      try {
        const raw = await readTextFile(queuePath(appHome(), expected.root));
        const items = parseQueue(raw, expected.root).items;
        if (seq !== this.queueLoadSeq || !queueContextIsCurrent(expected, this.queueContext()) || this.context?.locKey !== expected.locKey) return;
        this.queueItems = items;
        this.queueDisplayContext = expected;
      } catch (error) {
        if (seq !== this.queueLoadSeq || !queueContextIsCurrent(expected, this.queueContext())) return;
        this.queueItems = []; this.queueError = String(error?.message ?? error);
      }
      cx.notify();
    });
  }

  async fetchSelectedDiff(path, context) {
    const file = this.files.find((f) => f.path === path);
    if (!file || !this.repo?.root) {
      this.setDiffRows([]);
      return;
    }
    this.diffLoading = true;
    this.diffLoadedKey = null;
    this.displayedPatch = null;
    this.diffError = null;
    const scope = this.scope;
    try {
      const result = await loadFileDiff({
        exec,
        readTextFile,
        root: this.repo.root,
        on: this.context?.on ?? null,
        hasHead: this.repo.hasHead,
        scope: this.scope,
        file,
      });
      if (this.context !== context || this.selectedFile !== path) return;
      this.setDiffRows(result.rows);
      this.displayedPatch = result.rawPatch ?? null;
      if (!result.readFailed && this.scope === scope) this.diffLoadedKey = JSON.stringify([context.locKey, scope, path]);
    } catch (e) {
      if (this.context === context && this.selectedFile === path) {
        this.diffError = `差分を取得できませんでした: ${String(e?.message ?? e)}`;
        this.setDiffRows([]);
      }
    } finally {
      if (this.context === context) {
        this.diffLoading = false;
      }
    }
  }

  setDiffRows(rows) {
    this.rows = rows ?? [];
    this.splitRows = buildSplitDiffRows(this.rows);
    this.longest = Math.max(0, ...this.rows.map((row) => displayColumns(row.displayText)));
    this.splitLongest = Math.max(
      0,
      ...this.splitRows.map((sr) =>
        Math.max(displayColumns(sr.left?.displayText), displayColumns(sr.right?.displayText))
      )
    );
    const maxLine = Math.max(
      0,
      ...this.rows.map((row) => Math.max(row.oldLine ?? 0, row.newLine ?? 0))
    );
    this.gutterChars = Math.max(3, String(maxLine).length);
  }

  selectDiffFile(path, cx, targetAnnotation = null) {
    if (!path) return;
    const sameFile = this.selectedFile === path;
    this.selectedFile = path;
    this.narrowPanel = "main";
    this.diffSelection = null;
    this.splitSelection = null;
    this.jumpIndex = -1;
    if (!sameFile) {
      this.setDiffRows([]);
      if (this.composerOpen && this.composerTarget?.kind !== "markdown-range") {
        this.closeComposer(false);
      }
    }

    const context = this.context;
    if (!sameFile || this.rows.length === 0) {
      cx.spawn(async (cx) => {
        await this.fetchSelectedDiff(path, context);
        if (targetAnnotation && this.context === context && this.selectedFile === path) {
          this.scrollToDiffAnnotation(targetAnnotation);
        }
        cx.notify();
      });
    } else if (targetAnnotation) {
      this.scrollToDiffAnnotation(targetAnnotation);
    }
    cx.notify();
  }

  scrollToDiffAnnotation(ann) {
    if (!ann) return;
    const idx =
      this.diffMode === "split"
        ? findSplitRowIndexForAnnotation(this.splitRows, ann)
        : findRowIndexForAnnotation(this.rows, ann);
    if (idx >= 0) {
      this.diffScroll.scroll_to_item(idx, "center");
    }
  }

  jumpDiffAnnotation(direction, cx) {
    const activeRows = this.diffMode === "split" ? this.splitRows : this.rows;
    const targets = collectAnnotatedRowIndices(
      activeRows,
      this.annotations,
      this.selectedFile,
      this.diffMode
    );
    if (!targets.length) return;
    if (this.jumpIndex < 0 || this.jumpIndex >= targets.length) {
      this.jumpIndex = direction > 0 ? 0 : targets.length - 1;
    } else {
      this.jumpIndex = (this.jumpIndex + direction + targets.length) % targets.length;
    }
    this.diffScroll.scroll_to_item(targets[this.jumpIndex], "center");
    cx.notify();
  }

  switchScope(nextScope, cx) {
    if (this.scope === nextScope) return;
    this.userSelectedSurface = true;
    this.scope = nextScope;
    this.diffSelection = null;
    this.splitSelection = null;
    this.closeComposer(false);
    this.refresh(cx, true);
    cx.notify();
  }

  switchDiffMode(nextMode, cx) {
    if (this.diffMode === nextMode) return;
    this.diffMode = nextMode;
    this.splitSelection = null;
    this.jumpIndex = -1;
    this.persistStore(cx);
    cx.notify();
  }

  currentSelectedDiffLine() {
    const selection = this.diffMode === "split" ? this.normalizedSplitSelection() : this.normalizedDiffSelection();
    if (!selection) return null;
    const row = this.diffMode === "split" ? this.splitRows[selection.lo] : this.rows[selection.lo];
    return row?.right?.newLine ?? row?.left?.oldLine ?? row?.newLine ?? row?.oldLine ?? null;
  }

  currentExternalOpenTarget() {
    return resolveAnnotatorOpenTarget({
      surface: this.surface,
      repoRoot: this.repo?.root,
      selectedFile: this.selectedFile,
      selectedLine: this.currentSelectedDiffLine(),
      mdFilePath: this.mdFilePath,
      mdCanonicalFile: this.mdCanonicalFile,
      mdIsSample: this.mdIsSample,
      isRemote: this.context?.on != null || (this.surface === "markdown" && this.mdMachine != null),
    });
  }

  openCurrentInVsCode(cx) {
    if (checking()) return;
    const target = this.currentExternalOpenTarget();
    const platform = window()?.platform ?? "macos";
    cx.spawn(async () => {
      try {
        if (!target.ok) throw new Error(target.error);
        await openAnnotatorTargetInVsCode(target, { exec, platform });
      } catch (error) {
        try {
          notify({
            title: "VS Code を開けません",
            body: String(error?.message ?? error),
            level: "error",
          });
        } catch {}
      }
    });
  }

  revealCurrentInFinder(cx) {
    if (checking()) return;
    const target = this.currentExternalOpenTarget();
    const platform = window()?.platform ?? "macos";
    cx.spawn(async () => {
      try {
        if (!target.ok) throw new Error(target.error);
        await revealAnnotatorTargetInFinder(target, { exec, platform });
      } catch (error) {
        try {
          notify({
            title: platform === "macos" ? "Finder を開けません" : "ファイルマネージャを開けません",
            body: String(error?.message ?? error),
            level: "error",
          });
        } catch {}
      }
    });
  }

  normalizedDiffSelection() {
    if (!this.diffSelection || !this.rows.length) return null;
    const lo = Math.max(0, Math.min(this.diffSelection.anchor, this.diffSelection.cursor));
    const hi = Math.min(this.rows.length - 1, Math.max(this.diffSelection.anchor, this.diffSelection.cursor));
    return { lo, hi };
  }

  normalizedSplitSelection() {
    if (!this.splitSelection || !this.splitRows.length) return null;
    const lo = Math.max(0, Math.min(this.splitSelection.anchor, this.splitSelection.cursor));
    const hi = Math.min(
      this.splitRows.length - 1,
      Math.max(this.splitSelection.anchor, this.splitSelection.cursor)
    );
    return { lo, hi };
  }

  handleUnifiedRowClick(rowKey, extendRange, cx) {
    const idx = this.rows.findIndex((row) => row.key === rowKey);
    if (idx < 0) return;
    const row = this.rows[idx];
    if (!row.annotatable) return;

    this.splitSelection = null;
    if (this.diffSelection && (extendRange || this.shiftHeld || this.rangeMode)) {
      this.diffSelection = { anchor: this.diffSelection.anchor, cursor: idx };
    } else {
      this.diffSelection = { anchor: idx, cursor: idx };
    }
    this.openComposerForDiffSelection(cx);
  }

  handleSplitRowClick(rowKey, extendRange, cx) {
    const idx = this.splitRows.findIndex((row) => row.key === rowKey);
    if (idx < 0) return;
    const row = this.splitRows[idx];
    if (row.kind !== "pair" || !row.annotatable) return;

    if (this.splitSelection && (extendRange || this.shiftHeld || this.rangeMode)) {
      this.splitSelection = { anchor: this.splitSelection.anchor, cursor: idx };
    } else {
      this.splitSelection = { anchor: idx, cursor: idx };
    }

    const splitSel = this.normalizedSplitSelection();
    const span = splitSel
      ? splitSelectionToUnifiedSpan(this.splitRows, splitSel.lo, splitSel.hi)
      : null;
    if (!span) return;
    this.diffSelection = { anchor: span.startIndex, cursor: span.endIndex };
    this.openComposerForDiffSelection(cx);
  }

  openComposerForDiffSelection(cx) {
    const sel = this.normalizedDiffSelection();
    if (!sel || !this.selectedFile) return;
    const target = buildDiffTarget({
      file: this.selectedFile,
      scope: this.scope,
      rows: this.rows,
      startIndex: sel.lo,
      endIndex: sel.hi,
    });
    if (!target) return;

    this.composerOpen = true;
    this.composerTarget = target;
    this.composerError = null;
    this.editingId = null;
    this.category = "comment";
    this.rightTab = "annotations";
    this.commentInput.set_value("");
    this.commentInput.focus();
    cx.notify();
  }

  openComposerForWholeFile(cx) {
    if (!this.selectedFile) return;
    const target = buildFileTarget({ file: this.selectedFile, scope: this.scope });
    if (!target) return;

    this.diffSelection = null;
    this.splitSelection = null;
    this.composerOpen = true;
    this.composerTarget = target;
    this.composerError = null;
    this.editingId = null;
    this.category = "comment";
    this.rightTab = "annotations";
    this.commentInput.set_value("");
    this.commentInput.focus();
    cx.notify();
  }

  // --- Markdown methods ---

  canonicalRootForMd() {
    return this.repo?.root || this.initialProps?.cwd || this.lastKnownLocation?.cwd || "";
  }

  applyMarkdownDocument(
    text,
    {
      filePath,
      on = null,
      isSample = false,
      jumpLine = null,
      extraAnnotations = null,
    } = {}
  ) {
    const canonicalFile = isSample
      ? SAMPLE_FILE_PATH
      : canonicalizeTargetFile(filePath, this.canonicalRootForMd());
    const nextDoc = parseMarkdownDocument(text, {
      filePath: canonicalFile || filePath,
      machine: on,
    });

    this.mdDocRevision += 1;
    this.mdDoc = nextDoc;
    this.mdFilePath = filePath;
    this.mdCanonicalFile = canonicalFile || filePath;
    this.mdMachine = on;
    this.mdIsSample = isSample;
    this.mdLoadError = null;
    this.pendingMdSelection = null;
    this.recentMdSelection = null;

    if (canonicalFile && !isSample) {
      this.annotations = reanchorMarkdownAnnotations(
        this.annotations,
        nextDoc,
        canonicalFile
      );
    }

    if (Array.isArray(extraAnnotations) && extraAnnotations.length > 0) {
      const existingIds = new Set(this.annotations.map((a) => a.id));
      const added = extraAnnotations.filter((a) => a && !existingIds.has(a.id));
      if (added.length > 0) {
        this.annotations = reanchorMarkdownAnnotations(
          [...this.annotations, ...added],
          nextDoc,
          canonicalFile
        );
      }
    }

    if (this.mdViewMode === "source") {
      this.syncSourceEditor();
    } else {
      this.sourceEditor?.release?.();
      this.sourceEditor = null;
    }

    if (typeof jumpLine === "number" && jumpLine >= 1) {
      const targetBlock = findBlockAtLine(nextDoc, jumpLine);
      if (targetBlock) {
        this.docScroll.scroll_to_item(targetBlock.index);
      }
    }
  }

  syncSourceEditor() {
    this.sourceEditor?.release?.();
    this.sourceEditor = null;
    if (!this.mdDoc) return;
    const t = theme();
    const fontFamily = settings()?.font_family ?? "JetBrains Mono";
    this.sourceEditor = EditorState.new({
      language: "markdown",
      readonly: true,
      soft_wrap: true,
      value: this.mdDoc.source,
      font_family: fontFamily,
      font_size: this.docFontSize,
      syntax: {
        heading: t.accent,
        strong: t.foreground,
        emphasis: t.ansi5,
        code: t.ansi2,
        quote: t.dim,
        list: t.ansi4,
        link: t.ansi6,
      },
    });
  }

  loadSampleMarkdown(cx, { silent = false } = {}) {
    this.mdWatchHandle?.cancel();
    this.mdWatchHandle = null;
    this.applyMarkdownDocument(SAMPLE_MARKDOWN, {
      filePath: SAMPLE_FILE_PATH,
      on: null,
      isSample: true,
    });
    if (!silent) {
      this.mdStatusMessage = "サンプルドキュメントを表示しました";
    }
    cx.notify();
  }

  openMarkdownRepoFile(relPath, cx, { jumpLine = null } = {}) {
    const root = this.canonicalRootForMd();
    const full = root ? joinRepoPath(root, relPath) : relPath;
    const on = this.context?.on ?? this.initialProps?.on ?? null;
    this.loadMarkdownFile(full, on, cx, { jumpLine });
  }

  loadMarkdownFile(filePath, on, cx, opts = {}) {
    if (!filePath || checking()) return;
    this.mdLoading = true;
    this.mdLoadError = null;
    this.mdStatusMessage = null;
    cx.notify();
    cx.spawn(async (cx) => {
      await this.loadMarkdownFileAsync(filePath, on, cx, opts);
    });
  }

  async loadMarkdownFileAsync(filePath, on, cx, { jumpLine = null, isReload = false } = {}) {
    const seq = ++this.mdLoadSeq;
    try {
      const text = await readTextFile(filePath, { on });
      if (seq !== this.mdLoadSeq) return;
      if (text === null) {
        this.mdLoadError = `ファイルが見つかりません: ${filePath}`;
      } else if (text.includes("\0")) {
        this.mdLoadError = "バイナリファイルは Markdown 表示できません";
      } else {
        this.applyMarkdownDocument(text, {
          filePath,
          on,
          isSample: false,
          jumpLine,
        });
        if (!isReload) {
          this.watchMarkdownFile(filePath, on, cx);
        } else {
          this.persistStore(cx);
        }
      }
    } catch (e) {
      if (seq === this.mdLoadSeq) {
        this.mdLoadError = `読み込み失敗: ${e?.message ?? e}`;
      }
    } finally {
      if (seq === this.mdLoadSeq) {
        this.mdLoading = false;
        cx.notify();
      }
    }
  }

  watchMarkdownFile(filePath, on, cx) {
    this.mdWatchHandle?.cancel();
    this.mdWatchHandle = null;
    if (checking() || on || !filePath) return;
    const folder = parentFolderOf(filePath);
    if (!folder) return;
    const token = `${this.mdDocRevision}:${filePath}`;
    this.mdWatchToken = token;
    cx.spawn(async (cx) => {
      try {
        while (this.mdWatchToken === token && this.mdFilePath === filePath && !checking()) {
          const watch = watchFolder(folder);
          this.mdWatchHandle = watch;
          const changed = await watch;
          if (this.mdWatchHandle === watch) this.mdWatchHandle = null;
          if (!changed.length || this.mdWatchToken !== token || this.mdFilePath !== filePath) break;
          if (changed.some((p) => p === filePath || p === folder)) {
            await this.loadMarkdownFileAsync(filePath, on, cx, { isReload: true });
          }
        }
      } catch {
        this.mdWatchHandle = null;
      }
    });
  }

  openMarkdownPicker(cx) {
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        const picked = await pickFiles({ prompt: "Markdown ファイルを開く", multiple: false });
        if (picked && picked[0]) {
          await this.loadMarkdownFileAsync(picked[0], null, cx);
        }
      } catch (e) {
        this.mdStatusMessage = `ファイル選択失敗: ${e?.message ?? e}`;
        cx.notify();
      }
    });
  }

  setMdViewMode(mode, cx) {
    if (!["rich", "document", "source"].includes(mode)) return;
    this.mdViewMode = mode;
    if (mode === "source" && !this.sourceEditor) {
      this.syncSourceEditor();
    }
    this.persistStore(cx);
    cx.notify();
  }

  adjustDocFontSize(delta, cx) {
    const next = clampDocFontSize(this.docFontSize + delta) ?? 14;
    if (next === this.docFontSize) return;
    this.docFontSize = next;
    if (this.mdViewMode === "source") {
      this.syncSourceEditor();
    }
    this.persistStore(cx);
    cx.notify();
  }

  resetDocFontSize(cx) {
    const next = defaultDocFontSize();
    if (next === this.docFontSize) return;
    this.docFontSize = next;
    if (this.mdViewMode === "source") {
      this.syncSourceEditor();
    }
    this.persistStore(cx);
    cx.notify();
  }

  toggleInlineComments(cx) {
    this.showInlineComments = !this.showInlineComments;
    this.persistStore(cx);
    cx.notify();
  }

  jumpToMarkdownBlock(blockIndex, cx) {
    if (this.mdViewMode !== "rich") {
      this.mdViewMode = "rich";
    }
    this.narrowPanel = "main";
    this.docScroll.scroll_to_item(blockIndex);
    cx.notify();
  }

  handleMdBlockSelection(block, selection, cx) {
    if (!selection || !selection.text?.trim()) {
      if (this.pendingMdSelection?.blockId === block.id) {
        this.recentMdSelection = this.pendingMdSelection;
        this.recentMdSelectionAt = Date.now();
        this.pendingMdSelection = null;
        cx.notify();
      }
      return;
    }
    const resolved = resolveSelectionAnchor(this.mdDoc, selection, { block });
    if (resolved?.anchor) {
      this.pendingMdSelection = {
        blockId: block.id,
        anchor: resolved.anchor,
        ambiguous: resolved.ambiguous,
        candidates: resolved.candidates,
        candidateIndex: resolved.candidateIndex,
      };
      this.recentMdSelection = this.pendingMdSelection;
      this.recentMdSelectionAt = Date.now();
      cx.notify();
    }
  }

  handleMdDocumentSelection(selection, cx) {
    if (!selection || !selection.text?.trim()) {
      if (this.pendingMdSelection?.blockId === "__doc__") {
        this.recentMdSelection = this.pendingMdSelection;
        this.recentMdSelectionAt = Date.now();
        this.pendingMdSelection = null;
        cx.notify();
      }
      return;
    }
    const resolved = resolveSelectionAnchor(this.mdDoc, selection, { block: null });
    if (resolved?.anchor) {
      this.pendingMdSelection = {
        blockId: "__doc__",
        anchor: resolved.anchor,
        ambiguous: resolved.ambiguous,
        candidates: resolved.candidates,
        candidateIndex: resolved.candidateIndex,
      };
      this.recentMdSelection = this.pendingMdSelection;
      this.recentMdSelectionAt = Date.now();
      cx.notify();
    }
  }

  activePendingMdSelection() {
    if (this.pendingMdSelection?.anchor) return this.pendingMdSelection;
    if (this.recentMdSelection?.anchor && Date.now() - this.recentMdSelectionAt <= 2500) {
      return this.recentMdSelection;
    }
    return null;
  }

  activePendingMdAnchor() {
    return this.activePendingMdSelection()?.anchor ?? null;
  }

  cycleMdSelectionCandidate(delta, cx) {
    const sel = this.activePendingMdSelection();
    if (!sel || !Array.isArray(sel.candidates) || sel.candidates.length <= 1) return;
    const count = sel.candidates.length;
    const nextIdx = ((sel.candidateIndex + delta) % count + count) % count;
    const updated = {
      ...sel,
      candidateIndex: nextIdx,
      anchor: sel.candidates[nextIdx],
    };
    this.pendingMdSelection = updated;
    this.recentMdSelection = updated;
    this.recentMdSelectionAt = Date.now();
    cx.notify();
  }

  clearMdSelection(cx) {
    this.pendingMdSelection = null;
    this.recentMdSelection = null;
    cx.notify();
  }

  openComposerForMarkdownAnchor(anchor, cx) {
    if (!anchor) return;
    const file = this.mdIsSample
      ? SAMPLE_FILE_PATH
      : this.mdCanonicalFile || this.mdFilePath || SAMPLE_FILE_PATH;

    this.composerOpen = true;
    this.composerTarget = {
      kind: "markdown-range",
      file,
      anchor,
    };
    this.composerError = null;
    this.editingId = null;
    this.category = "comment";
    this.pendingMdSelection = null;
    this.recentMdSelection = null;
    this.rightTab = "annotations";
    this.commentInput.set_value("");
    this.commentInput.focus();
    cx.notify();
  }

  // --- Surface switching ---

  switchSurface(nextSurface, cx, { forceFile = null, userInitiated = true } = {}) {
    if (nextSurface !== "diff" && nextSurface !== "markdown") return;
    if (userInitiated) this.userSelectedSurface = true;
    this.mdMenuOpen = false;
    const prevSurface = this.surface;
    const plan = resolveSurfaceSwitch({
      toSurface: nextSurface,
      selectedDiffFile: forceFile ?? this.selectedFile,
      repoRoot: this.repo?.root ?? null,
      currentMarkdownFile: this.mdIsSample ? null : this.mdFilePath,
      discoveredMarkdownFiles: this.discoveredMarkdownFiles,
    });

    this.surface = plan.surface;
    if (this.narrowPanel === "files" || prevSurface !== nextSurface) {
      this.narrowPanel = "main";
    }

    if (plan.surface === "markdown") {
      if (plan.targetMarkdownFile && plan.targetMarkdownFile !== this.mdFilePath) {
        this.loadMarkdownFile(
          plan.targetMarkdownFile,
          this.context?.on ?? this.mdMachine ?? null,
          cx
        );
      } else if (!this.mdDoc) {
        this.loadSampleMarkdown(cx, { silent: true });
      }
    } else if (plan.preferredDiffFile && this.files.some((f) => f.path === plan.preferredDiffFile)) {
      if (this.selectedFile !== plan.preferredDiffFile) {
        this.selectDiffFile(plan.preferredDiffFile, cx);
      }
    }
    cx.notify();
  }

  // --- Shared annotation & composer CRUD ---

  editAnnotation(ann, cx) {
    if (!ann) return;
    this.editingId = ann.id;
    this.activeAnnotationId = ann.id;
    this.composerTarget = ann.target;
    this.composerOpen = true;
    this.composerError = null;
    this.category = ann.category;
    this.rightTab = "annotations";
    this.commentInput.set_value(ann.body);
    this.jumpToAnnotation(ann, cx, { keepComposer: true });
    this.commentInput.focus();
    cx.notify();
  }

  closeComposer(restoreFocus = true) {
    this.composerOpen = false;
    this.composerAgentPickerOpen = false;
    this.composerTarget = null;
    this.composerError = null;
    this.editingId = null;
    this.commentInput.set_value("");
    if (this.typingField === "comment") {
      this.commentInput.blur();
      this.typingField = null;
    }
    if (restoreFocus && !checking()) {
      this.handle.focus();
    }
  }

  saveComposer(cx) {
    const body = this.commentInput.value().trim();
    if (!body) {
      this.composerError = "注釈内容を入力してください";
      cx.notify();
      return;
    }
    if (!this.composerTarget) {
      this.composerError = "注釈対象が選択されていません";
      cx.notify();
      return;
    }

    try {
      const repoRoot = this.repo?.root ?? this.canonicalRootForMd();
      if (this.editingId) {
        this.annotations = updateAnnotation(this.annotations, this.editingId, {
          category: this.category,
          body,
          target: this.composerTarget,
        });
        this.activeAnnotationId = this.editingId;
      } else if (this.composerTarget.kind === "markdown-range") {
        const ann = createMarkdownAnnotation({
          repoRoot,
          doc: this.mdDoc,
          filePath: this.composerTarget.file,
          anchor: this.composerTarget.anchor,
          category: this.category,
          body,
        });
        this.annotations = [...this.annotations, ann];
        this.activeAnnotationId = ann.id;
      } else {
        const ann = createAnnotation({
          repoRoot,
          target: this.composerTarget,
          category: this.category,
          body,
        });
        this.annotations = [...this.annotations, ann];
        this.activeAnnotationId = ann.id;
      }

      if (this.composerTarget.kind !== "markdown-range" || !this.mdIsSample) {
        this.persistStore(cx);
      } else if (this.annotations.some((a) => a.target?.file !== SAMPLE_FILE_PATH)) {
        this.persistStore(cx);
      }
      this.resetDeliveryConfirmFlags();
      if (!(this.initialProps?.handoffRequest && this.handoffResultPath && this.handoffSpaceId === null)) {
        this.deliveryStatus = null;
      }
      this.confirmClearAll = false;
      this.diffSelection = null;
      this.splitSelection = null;
      this.closeComposer(true);
    } catch (e) {
      this.composerError = String(e?.message ?? e);
    }
    cx.notify();
  }

  toggleResolveAnnotation(id, cx) {
    this.annotations = toggleAnnotationStatus(this.annotations, id);
    this.resetDeliveryConfirmFlags();
    this.persistStore(cx);
    cx.notify();
  }

  deleteAnnotation(id, cx) {
    this.annotations = removeAnnotation(this.annotations, id);
    if (this.activeAnnotationId === id) this.activeAnnotationId = null;
    if (this.singleSendId === id) this.singleSendId = null;
    if (this.editingId === id) this.closeComposer(true);
    this.persistStore(cx, { deletedIds: [id] });
    this.resetDeliveryConfirmFlags();
    this.deliveryStatus = null;
    cx.notify();
  }

  clearAllAnnotations(cx) {
    const deletedIds = this.annotations.map((a) => a.id);
    this.annotations = [];
    this.summary = "";
    this.activeAnnotationId = null;
    this.singleSendId = null;
    this.annSurfaceFilter = "all";
    this.annStatusFilter = "all";
    this.summaryInput.set_value("");
    this.confirmClearAll = false;
    this.resetDeliveryConfirmFlags();
    this.closeComposer(true);
    this.persistStore(cx, { deletedIds, cleared: true });
    cx.notify();
  }

  jumpToAnnotation(ann, cx, { keepComposer = false } = {}) {
    if (!ann?.target) return;
    this.activeAnnotationId = ann.id;
    this.narrowPanel = "main";

    if (ann.target.kind === "markdown-range") {
      this.surface = "markdown";
      if (this.mdViewMode === "source") {
        this.mdViewMode = "rich";
      }
      const targetFile = ann.target.file;
      if (targetFile === SAMPLE_FILE_PATH) {
        if (!this.mdIsSample) {
          this.loadSampleMarkdown(cx, { silent: true });
        }
        const block =
          (this.mdDoc?.blocks ?? []).find((b) => b.id === ann.target.anchor?.blockId) ??
          findBlockAtOffset(this.mdDoc, ann.target.anchor?.startOffset ?? 0);
        if (block) this.docScroll.scroll_to_item(block.index);
      } else {
        const root = this.canonicalRootForMd();
        const fullTarget = root ? joinRepoPath(root, targetFile) : targetFile;
        if (this.mdFilePath !== fullTarget || this.mdIsSample) {
          this.loadMarkdownFile(fullTarget, this.context?.on ?? null, cx, {
            jumpLine: ann.target.anchor?.startLine ?? null,
          });
        } else {
          const block =
            (this.mdDoc?.blocks ?? []).find((b) => b.id === ann.target.anchor?.blockId) ??
            findBlockAtOffset(this.mdDoc, ann.target.anchor?.startOffset ?? 0);
          if (block) this.docScroll.scroll_to_item(block.index);
        }
      }
      cx.notify();
      return;
    }

    this.surface = "diff";
    if (!keepComposer && this.composerOpen && this.composerTarget?.kind === "markdown-range") {
      this.closeComposer(false);
    }
    if (ann.target.file) {
      this.selectDiffFile(ann.target.file, cx, ann);
    }
    cx.notify();
  }

  openReviewTab(cx) {
    if (this.singleSendId) this.deliveryStatus = null;
    this.singleSendId = null;
    this.pendingDelivery = null;
    this.rightTab = "review";
    this.narrowPanel = "review";
    cx.notify();
  }

  sendSavedComment(cx) {
    this.saveComposer(cx);
    if (this.composerOpen || !this.activeAnnotationId) return;
    this.singleSendId = this.activeAnnotationId;
    this.rightTab = "review";
    this.narrowPanel = "review";
    this.allowRepoMismatch = false;
    this.resetDeliveryConfirmFlags();
    const loc = this.currentLocation();
    const candidates = listCandidateAgents(agents(), { activeSpaceId: loc.spaceId, panes: panes(), spaces: spaces(), repoRoot: this.repo?.root ?? this.canonicalRootForMd() ?? null });
    if (canAutoPrepareSingleSend(candidates, this.selectedAgentAddress, loc.spaceId)) {
      this.prepareAgentSend(candidates, this.currentCommentPrompt(), cx);
    }
    cx.notify();
  }

  currentCommentPrompt() {
    return formatCommentSend(this.annotations, this.singleSendId, { repoName: this.repo?.repoName ?? '', repoRoot: this.repo?.root ?? this.canonicalRootForMd() ?? '', branch: this.repo?.branch ?? '', scope: this.scope, includeRaw: this.reviewIncludeRaw });
  }

  // --- Copy / Shared / Agent Delivery ---

  copyPrompt(text, message, cx) {
    if (!text) return;
    cx.write_to_clipboard(text);
    this.deliveryStatus = {
      ok: true,
      uncertain: false,
      message,
    };
    cx.notify();
  }

  buildExplicitHandoff() {
    const candidates = listCandidateAgents(agents(), {
      activeSpaceId: this.currentLocation().spaceId, panes: panes(), spaces: spaces(),
      repoRoot: this.repo?.root ?? this.canonicalRootForMd() ?? null,
    });
    const targetAgent = candidates.find((candidate) => candidate.address === this.selectedAgentAddress) ?? null;
    const bundle = buildUnifiedHandoffPayload({
      repoName: this.repo?.repoName ?? "", repoRoot: this.repo?.root ?? this.canonicalRootForMd() ?? "",
      branch: this.repo?.branch ?? "", scope: this.scope, summary: this.singleSendId ? "" : this.summary,
      annotations: this.singleSendId ? this.annotations.filter(annotation => annotation.id === this.singleSendId) : this.annotations,
      doc: this.mdDoc, targetAgent, includeResolved: this.singleSendId ? true : this.reviewIncludeResolved, includeRaw: this.reviewIncludeRaw,
    });
    const request = this.initialProps?.handoffRequest;
    if (request) {
      const location = this.currentLocation();
      const activeSpace = spaces().find((space) => space.id === location.spaceId) ?? null;
      bundle.reviewEvidence = reviewEvidence(request, { ...this, location, activeSpace });
      if (!this.handoffSpaceId || bundle.reviewEvidence.spaceId !== this.handoffSpaceId) {
        throw Error("レビュー時の Space が起動時のローカル Space と一致しません");
      }
    }
    return bundle;
  }

  resolveLocalSpaceId() {
    if (checking()) return null;
    const focus = focused();
    const list = spaces();
    if (!Array.isArray(list)) return null;
    const space = focus?.space
      ? list.find((item) => item?.id === focus.space)
      : list.find((item) => item?.active === true);
    if (!space || space.active !== true || space.machine !== null) return null;
    return space.id;
  }

  isPanelInstance() {
    const mode =
      typeof this.presentation === "string"
        ? this.presentation
        : this.currentPresentation().mode;
    return mode === "pane" && (this.initialProps?.bare === true || props()?.bare === true);
  }

  applyPendingPanelRequest(cx, { fromInit = false } = {}) {
    if (checking() || !this.isPanelInstance()) return false;
    const pending = shared("herdr-annotator.pending-request");
    if (
      !pending ||
      typeof pending !== "object" ||
      pending.targetPresentation !== "panel" ||
      !pending.props ||
      typeof pending.props !== "object"
    ) {
      return false;
    }
    setShared("herdr-annotator.pending-request", null);

    const reqProps = pending.props;
    const reqId =
      typeof pending.id === "string" && pending.id
        ? pending.id
        : typeof reqProps.handoffRequest?.id === "string" && reqProps.handoffRequest.id
          ? reqProps.handoffRequest.id
          : null;
    if (reqId && this.lastAppliedPanelRequestId === reqId) return false;
    if (reqId) this.lastAppliedPanelRequestId = reqId;

    const resolvedHandoffSpaceId =
      (typeof pending.handoffSpaceId === "string" && pending.handoffSpaceId) ||
      (typeof pending.spaceId === "string" && pending.spaceId) ||
      (typeof reqProps.handoffSpaceId === "string" && reqProps.handoffSpaceId) ||
      this.resolveLocalSpaceId();

    const bare = this.initialProps?.bare === true || props()?.bare === true;
    this.initialProps = {
      ...(this.initialProps ?? {}),
      ...(bare ? { bare: true } : {}),
      cwd: reqProps.cwd ?? reqProps.repoRoot ?? null,
      repoRoot: reqProps.repoRoot ?? reqProps.cwd ?? null,
      surface: reqProps.surface === "markdown" ? "markdown" : "diff",
      file: typeof reqProps.file === "string" && reqProps.file ? reqProps.file : null,
      on: reqProps.on ?? null,
      handoffRequest: reqProps.handoffRequest ?? null,
      handoffResultPath: reqProps.handoffResultPath ?? null,
      handoffSharedKey: reqProps.handoffSharedKey ?? null,
      handoffSpaceId: resolvedHandoffSpaceId,
    };

    this.surface = this.initialProps.surface;
    this.scope = "head";
    this.selectedFile =
      !isMarkdownPath(this.initialProps.file) && this.initialProps.file
        ? this.initialProps.file
        : null;
    this.handoffResultPath = validHandoffResultPath(reqProps.handoffResultPath);
    this.handoffSharedKey =
      typeof reqProps.handoffSharedKey === "string" && reqProps.handoffSharedKey
        ? reqProps.handoffSharedKey
        : null;
    this.handoffSpaceId = resolvedHandoffSpaceId;
    this.handoffWriting = false;
    this.handoffWrittenKey = null;
    this.deliveryStatus = null;
    this.userSelectedSurface = false;
    this.autoSwitchedLocKey = null;
    this.mdMenuOpen = false;
    this.composerAgentPickerOpen = false;

    if (!fromInit) {
      this.narrowPanel = "main";
      this.rightTab = "annotations";
      this.singleSendId = null;
      this.pendingDelivery = null;
      this.diffSelection = null;
      this.splitSelection = null;
      this.closeComposer(false);
      this.refresh(cx, true);
      if (this.initialProps.file && isMarkdownPath(this.initialProps.file)) {
        this.loadMarkdownFile(this.initialProps.file, this.initialProps.on ?? null, cx, {
          jumpLine: typeof reqProps.line === "number" ? reqProps.line : null,
        });
      }
      cx.notify();
    }
    return true;
  }

  submitExplicitHandoff(cx) {
    if (this.handoffResultPath) {
      if (this.handoffWriting) return;
      const request = this.initialProps?.handoffRequest ?? null;
      const writtenKey = `${request?.id ?? ""}:${this.handoffResultPath}`;
      if (this.handoffWrittenKey === writtenKey) {
        this.deliveryStatus = {
          ok: true,
          uncertain: false,
          message: "この依頼のレビュー結果は書き出し済みです",
        };
        cx.notify();
        return;
      }
    }

    let bundle;
    try {
      bundle = this.buildExplicitHandoff();
    } catch (error) {
      this.deliveryStatus = {
        ok: false,
        uncertain: false,
        message: String(error?.message ?? error),
      };
      cx.notify();
      return;
    }

    if (this.handoffResultPath) {
      const request = this.initialProps?.handoffRequest ?? null;
      if (!request || !bundle?.reviewEvidence) {
        this.deliveryStatus = {
          ok: false,
          uncertain: false,
          message: "レビュー依頼の証拠を確認できません",
        };
        cx.notify();
        return;
      }
      if (!this.handoffSpaceId || bundle.reviewEvidence.spaceId !== this.handoffSpaceId) {
        this.deliveryStatus = {
          ok: false,
          uncertain: false,
          message: "レビュー時の Space が起動時のローカル Space と一致しません",
        };
        cx.notify();
        return;
      }
      if (checking()) {
        this.deliveryStatus = {
          ok: false,
          uncertain: false,
          message: "チェックモードでは結果ファイルを書き出せません",
        };
        cx.notify();
        return;
      }

      const targetPath = this.handoffResultPath;
      const writtenKey = `${request.id}:${targetPath}`;
      const envelope = JSON.stringify({
        version: 1,
        requestId: request.id,
        outcome: "reviewed",
        bundle,
      });

      this.handoffWriting = true;
      this.deliveryStatus = {
        ok: true,
        uncertain: false,
        message: "レビュー結果を書き出し中…",
      };
      cx.notify();

      cx.spawn(async (cx) => {
        try {
          await writeTextFile(targetPath, envelope, null);
          if (typeof this.onHandoff === "function") {
            try {
              this.onHandoff(bundle);
            } catch {}
          }
          this.handoffWrittenKey = writtenKey;
          this.deliveryStatus = {
            ok: true,
            uncertain: false,
            message: "レビュー結果を依頼元へ返しました",
          };
        } catch (error) {
          this.deliveryStatus = {
            ok: false,
            uncertain: false,
            message: `結果の書き出しに失敗しました: ${String(error?.message ?? error)}`,
          };
        } finally {
          this.handoffWriting = false;
          cx.notify();
        }
      });
      return;
    }

    let res;
    try {
      res = prepareExplicitHandoff(bundle, {
        onHandoff: this.onHandoff,
        writeShared: this.handoffSharedKey ? (k, v) => this.writeSharedBundle(k, v) : null,
        sharedKey: this.handoffSharedKey,
      });
    } catch (error) {
      res = { ok: false, message: String(error?.message ?? error) };
    }
    this.deliveryStatus = { ok: res.ok, uncertain: false, message: res.message };
    cx.notify();
  }

  writeSharedBundle(key, payload) {
    if (!checking() && key) {
      setShared(key, payload);
    }
  }

  prepareAgentSend(candidates, prompt, cx) {
    const target = candidates.find((c) => c.address === this.selectedAgentAddress) ?? null;
    const res = prepareDelivery({
      mode: "herdr-agent",
      targetAgent: target,
      promptText: prompt.text,
      annotationCount: prompt.count,
      repoRoot: this.repo?.root ?? this.canonicalRootForMd() ?? null,
      allowRepoMismatch: this.allowRepoMismatch,
      deliveryLedger: this.deliveryController.getLedger(),
      allowDuplicateResend: this.allowDuplicateResend,
      acknowledgeUncertain: this.acknowledgeUncertain,
    });
    if (!res.ok) {
      this.pendingDelivery = null;
      this.deliveryStatus = { ok: false, uncertain: false, message: res.error };
    } else {
      this.pendingDelivery = res.plan;
      this.deliveryStatus = null;
    }
    cx.notify();
  }

  confirmAgentSend(cx) {
    const plan = this.pendingDelivery;
    if (!plan || this.delivering || this.deliveryController.isInFlight()) return;
    const singleSend = Boolean(this.singleSendId);
    this.delivering = true;
    this.deliveryStatus = null;
    cx.notify();

    const repoRoot = this.repo?.root ?? this.canonicalRootForMd() ?? null;
    const resolveLiveTarget = (addr) => {
      const liveLoc = this.currentLocation();
      const liveCandidates = listCandidateAgents(agents(), {
        activeSpaceId: liveLoc.spaceId,
        panes: panes(),
        spaces: spaces(),
        repoRoot,
      });
      return liveCandidates.find((c) => c.address === addr) ?? null;
    };

    cx.spawn(async (cx) => {
      const result = await this.deliveryController.execute(plan, {
        confirmedToken: plan.token,
        transport: createHcTransport(hc),
        resolveLiveTarget,
        persistLedger: async (deliveryLedger, options) => {
          const store = this.store;
          this.storeEditGeneration += 1;
          if (!store || checking()) return { ok: false, error: "台帳の保存先がありません" };
          if (!this.storeReady) return { ok: false, error: "注釈を読み込み中です" };
          const snapshot = {
            summary: this.summary,
            annotations: this.annotations,
            deliveryLedger,
            prefs: this.currentPrefs(),
          };
          const result = await store.save(snapshot, options);
          if (this.store !== store) return { ok: false, error: "保存先が変更されました" };
          if (result.mergedState) {
            const current = { annotations: this.annotations, summary: this.summary };
            const reconciled = reconcilePendingEdits(snapshot, current, result.mergedState);
            const changedWhileSaving = JSON.stringify(current) !== JSON.stringify({ annotations: snapshot.annotations, summary: snapshot.summary });
            this.annotations = reconciled.annotations;
            this.summary = reconciled.summary;
            if (changedWhileSaving) this.persistStore(cx);
          }
          return result;
        },
        checking: checking(),
      });
      this.delivering = false;
      this.pendingDelivery = null;
      this.allowDuplicateResend = false;
      this.acknowledgeUncertain = false;

      if (result.ok) {
        const turnSuffix = result.turn != null ? ` (turn ${result.turn})` : "";
        this.deliveryStatus = {
          ok: true,
          uncertain: false,
          singleSend,
          message: `送信完了: ${plan.targetAddress}${turnSuffix}`,
        };
      } else if (result.uncertain) {
        this.deliveryStatus = {
          ok: false,
          uncertain: true,
          message: `到達不明（タイムアウト/通信異常）: ${result.error} — 重複送信を防ぐため対象エージェント画面を確認してください`,
        };
      } else {
        this.deliveryStatus = {
          ok: false,
          uncertain: false,
          message: `未送信・安全に中止: ${result.error}`,
        };
      }

      if (result.persistenceWarning) {
        this.storeWarning = "送信結果の保存に失敗しました。再起動後は到達不明として扱われます。";
      }
      cx.notify();
    });
  }

  selectAgentTarget(address, cx) {
    this.selectedAgentAddress = address || null;
    this.allowRepoMismatch = false;
    this.resetDeliveryConfirmFlags();
    this.deliveryStatus = null;
    this.composerAgentPickerOpen = false;
    cx.notify();
  }

  // --- Key handling ---

  handleRootKeyDown(e, cx) {
    // Allow modified chords (pane.go, pane.close, mod.open, pane.split, quit, etc.) to propagate to Herdr.
    if (e.modifiers?.platform || e.modifiers?.control || e.modifiers?.alt) {
      if ((e.keystroke === "cmd-enter" || e.keystroke === "ctrl-enter") && this.composerOpen) {
        this.saveComposer(cx);
        cx.stop_propagation();
      }
      return;
    }

    const presentation = this.currentPresentation();
    const layout = computeLayoutMode({
      width: this.width,
      height: this.height,
      presentationMode: presentation.mode,
      leftDrawerOpen: this.leftDrawerOpen,
      wideLeftOpen: this.wideLeftOpen,
      narrowPanel: this.narrowPanel,
    });

    if (e.key === "escape") {
      if (!this.typingField && this.composerAgentPickerOpen) {
        this.composerAgentPickerOpen = false;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (
        !this.typingField &&
        this.mdMenuOpen &&
        !this.composerOpen &&
        !this.pendingDelivery &&
        !this.confirmClearAll
      ) {
        this.mdMenuOpen = false;
        cx.stop_propagation();
        cx.notify();
        return;
      }

      const action = resolveEscapeAction({
        presentationMode: presentation.mode,
        typingField: this.typingField,
        composerOpen: this.composerOpen,
        hasPendingDelivery: Boolean(this.pendingDelivery),
        confirmClearAll: this.confirmClearAll,
        hasSelection: Boolean(this.diffSelection || this.splitSelection || this.pendingMdSelection),
        leftDrawerOpen: this.leftDrawerOpen,
        layoutTier: layout.tier,
      });

      if (action === "blur_input") {
        this.commentInput.blur();
        this.summaryInput.blur();
        this.typingField = null;
        this.handle.focus();
      } else if (action === "cancel_delivery_confirm") {
        this.pendingDelivery = null;
      } else if (action === "cancel_clear_all") {
        this.confirmClearAll = false;
      } else if (action === "close_composer") {
        this.closeComposer(true);
      } else if (action === "clear_selection") {
        this.diffSelection = null;
        this.splitSelection = null;
        this.pendingMdSelection = null;
        this.recentMdSelection = null;
      } else if (action === "close_left_drawer") {
        this.leftDrawerOpen = false;
      } else if (action === "close_overlay") {
        this.dismiss();
      }

      cx.stop_propagation();
      cx.notify();
      return;
    }

    if (this.typingField) return;

    if (e.key === "r") {
      this.refresh(cx, true);
      cx.stop_propagation();
      cx.notify();
    } else if (e.key === "1") {
      this.switchSurface("diff", cx);
      cx.stop_propagation();
    } else if (e.key === "2") {
      this.switchSurface("markdown", cx);
      cx.stop_propagation();
    }
  }

  // --- Rendering ---

  renderTopHeader(t, layout, presentation, counts, ownPaneId, selectedCandidate = null) {
    const compact = layout.compactHeight || layout.tier === "narrow";
    const narrow = layout.tier === "narrow";
    const repoLabel = this.repo?.isGitRepo
      ? `${this.repo.repoName}${this.repo.branch ? ` (${this.repo.branch})` : ""}`
      : shortPath(this.lastKnownLocation?.cwd || this.initialProps?.cwd || "") || "Annotator";

    return h_flex()
      .min_h(compact ? 32 : 38)
      .flex_none()
      .px(compact ? 8 : 12)
      .py(compact ? 3 : 4)
      .gap(compact ? 6 : 8)
      .flex_wrap()
      .items_center()
      .bg(t.chrome ?? t.surface)
      .border_b(1)
      .border_color(t.border)
      .when(!narrow, (el) =>
        el.child(
          h_flex()
            .gap(6)
            .items_center()
            .child(div().font_semibold().text_size(compact ? 13 : 13.5).text_color(t.accent).child("◆ Annotator"))
        )
      )
      .child(
        div()
          .id("header-repo-label")
          .flex_1()
          .min_w(narrow ? 40 : 60)
          .truncate()
          .text_size(11.5)
          .text_color(t.muted)
          .child(repoLabel)
      )
      .child(
        renderSegmentedGroup(
          [
            {
              id: "surface-diff",
              label: narrow
                ? counts.diff > 0
                  ? `差分 (${counts.diff})`
                  : "差分"
                : counts.diff > 0
                  ? `コード差分 (${counts.diff})`
                  : "コード差分",
              active: this.surface === "diff",
              compact,
              onClick: (_e, cx) => this.switchSurface("diff", cx),
            },
            {
              id: "surface-markdown",
              label: narrow
                ? counts.markdown > 0
                  ? `MD (${counts.markdown})`
                  : "MD"
                : counts.markdown > 0
                  ? `Markdown (${counts.markdown})`
                  : "Markdown",
              active: this.surface === "markdown",
              compact,
              onClick: (_e, cx) => this.switchSurface("markdown", cx),
            },
          ],
          t
        )
      )
      .when(!narrow, (el) =>
        el.child(
          h_flex()
            .id("header-target-chip")
            .px(7)
            .h(24)
            .gap(5)
            .items_center()
            .rounded(5)
            .border_1()
            .border_color(t.border)
            .bg(t.raised)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .tooltip("クリックしてレビュー・送信先を選択")
            .on_click((_e, cx) => this.openReviewTab(cx))
            .child(
              div()
                .size(7)
                .rounded(4)
                .flex_none()
                .bg(selectedCandidate ? agentStatusColor(t, selectedCandidate.status) : t.dim)
            )
            .child(
              div()
                .max_w(160)
                .truncate()
                .text_size(11)
                .text_color(selectedCandidate ? t.foreground : t.muted)
                .child(
                  selectedCandidate
                    ? `宛先: ${selectedCandidate.programName} (${selectedCandidate.address})`
                    : "宛先: 未選択"
                )
            )
        )
      )
      .when(Boolean(this.repo?.isGitRepo) && layout.tier === "wide", (el) =>
        el
          .child(div().text_size(11).text_color(t.ansi2).child(`+${this.repo.totalAdd ?? 0}`))
          .child(div().text_size(11).text_color(t.ansi1).child(`−${this.repo.totalDel ?? 0}`))
      )
      .child(
        div()
          .id("btn-header-refresh")
          .accessibility_label("差分を再読込")
          .tooltip("差分を再読込")
          .px(8)
          .h(24)
          .rounded(5)
          .border_1()
          .border_color(t.border)
          .bg(t.raised)
          .flex()
          .items_center()
          .text_size(11)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.refresh(cx, true))
          .child(this.loading ? "…" : "↻")
      )
      .when(presentation.mode === "popup", (el) =>
        el
          .child(
            div()
              .id("btn-open-right-pane")
              .px(8)
              .h(24)
              .rounded(5)
              .border_1()
              .border_color(t.border)
              .bg(t.raised)
              .flex()
              .items_center()
              .text_size(11)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click(() => this.openInSplitPane("right"))
              .child("Paneで開く")
          )
          .child(
            div()
              .id("btn-close-popup")
              .px(8)
              .h(24)
              .rounded(5)
              .border_1()
              .border_color(t.border)
              .bg(t.raised)
              .flex()
              .items_center()
              .text_size(11)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click(() => this.dismiss())
              .child("閉じる")
          )
      )
      .when(presentation.mode === "pane" && Boolean(ownPaneId), (el) =>
        el.child(
          div()
            .id("btn-close-pane")
            .px(8)
            .h(24)
            .rounded(5)
            .border_1()
            .border_color(t.border)
            .bg(t.raised)
            .flex()
            .items_center()
            .text_size(11)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click(() => this.closeOwnPane())
            .child("閉じる")
        )
      );
  }

  renderNarrowBar(t, layout, counts) {
    if (layout.tier !== "narrow") return null;
    const filesLabel =
      this.surface === "markdown"
        ? `目次・MD (${this.discoveredMarkdownFiles.length})`
        : `変更 (${this.files.length})`;

    const items = [
      { id: "files", label: filesLabel },
      { id: "main", label: this.surface === "markdown" ? "Markdown" : "差分" },
      { id: "annotations", label: `注釈 (${counts.total})` },
      { id: "review", label: "レビュー" },
    ];

    return h_flex()
      .h(28)
      .flex_none()
      .px(8)
      .gap(4)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.surface)
      .children(
        items.map((item) => {
          const active = layout.activeNarrowPanel === item.id;
          return div()
            .id(`narrow-tab-${item.id}`)
            .px(7)
            .h(20)
            .rounded(5)
            .flex()
            .items_center()
            .whitespace_nowrap()
            .text_size(11)
            .bg(active ? t.selected : t.background)
            .text_color(active ? t.foreground : t.muted)
            .when(active, (e) => e.font_semibold())
            .cursor_pointer()
            .on_click((_e, cx) => {
              if (item.id === "review") {
                this.openReviewTab(cx);
                return;
              }
              this.narrowPanel = item.id;
              if (item.id === "annotations") {
                this.rightTab = item.id;
              }
              cx.notify();
            })
            .child(item.label);
        })
      );
  }

  renderFooter(t, prompt, presentation) {
    const hints = this.composerOpen
      ? "Cmd/Ctrl+Enter 保存  Esc キャンセル"
      : presentation.mode === "popup"
        ? "1 差分 / 2 Markdown  r 再読込  Esc 閉じる"
        : "1 差分 / 2 Markdown  r 再読込  Ctrl/Cmd+Alt+矢印 Pane移動";
    const storeTag =
      this.storeSource === "file"
        ? "file CAS"
        : this.storeSource === "fallback"
          ? "localStorage"
          : "ready";
    const statusText = this.error
      ? `git: ${this.error}`
      : prompt.empty
        ? `● v${SCHEMA_VERSION} (${storeTag})`
        : `● ${prompt.count} open (${storeTag})`;

    return h_flex()
      .h(24)
      .flex_none()
      .px(12)
      .gap(10)
      .items_center()
      .border_t(1)
      .border_color(t.border)
      .bg(t.chrome ?? t.surface)
      .text_size(10.5)
      .text_color(t.dim)
      .child(div().flex_1().min_w(0).truncate().child(hints))
      .child(div().text_color(this.error ? t.ansi1 : t.dim).child(statusText));
  }

  render(cx) {
    const configuredFontSize = defaultDocFontSize();
    if (configuredFontSize !== this.docFontSize) {
      this.docFontSize = configuredFontSize;
      if (this.mdViewMode === "source" && this.mdDoc) this.syncSourceEditor();
    }
    if (!checking()) {
      const loc = this.currentLocation();
      const locKey = JSON.stringify([loc.cwd, loc.on]);
      if (locKey !== this.context?.locKey) {
        this.refresh(cx, true);
      }
    }

    const t = theme();
    const zoom = settings()?.zoom ?? 1;
    const fontSize = settings()?.font_size ?? 13;
    const fontFamily = settings()?.font_family ?? "JetBrains Mono";
    const bare = props()?.bare === true;
    const presentation = this.currentPresentation();

    const layout = computeLayoutMode({
      width: this.width,
      height: this.height,
      presentationMode: presentation.mode,
      leftDrawerOpen: this.leftDrawerOpen,
      wideLeftOpen: this.wideLeftOpen,
      narrowPanel: this.narrowPanel,
    });

    const loc = this.currentLocation();
    const annCounts = countAnnotationsByFile(this.annotations);
    const counts = countAnnotationsBySurface(this.annotations);

    const visibleFiles =
      this.fileFilter === "queue"
        ? queueDisplayItems(queueContextIsCurrent(this.queueDisplayContext, this.queueContext()) ? this.queueItems : [], this.files).map(item =>
            this.files.find(file => file.path === item.path) ?? { path: item.path, status: "?", queueUnavailable: true })
        : this.fileFilter === "annotated"
        ? this.files.filter((f) => (annCounts[f.path] ?? 0) > 0)
        : this.files;

    const livePanes = checking() ? [] : panes();
    const liveFocused = checking() ? null : focused();
    const liveSpaces = checking() ? [] : spaces();
    const liveAgents = checking() ? [] : agents();

    const ownPaneId =
      presentation.mode === "pane"
        ? findOwnModPaneId({
            modName: MOD_NAME,
            panesList: livePanes,
            focusedState: liveFocused,
          })
        : null;

    const candidates = listCandidateAgents(liveAgents, {
      activeSpaceId: loc.spaceId,
      panes: livePanes,
      spaces: liveSpaces,
      repoRoot: this.repo?.root ?? this.canonicalRootForMd() ?? null,
    });
    if (
      this.selectedAgentAddress &&
      !candidates.some((c) => c.address === this.selectedAgentAddress)
    ) {
      this.selectedAgentAddress = null;
      this.resetDeliveryConfirmFlags();
    }

    const prompt = this.singleSendId ? this.currentCommentPrompt() : formatUnifiedReviewPrompt({
      repoName: this.repo?.repoName ?? "",
      repoRoot: this.repo?.root ?? this.canonicalRootForMd() ?? "",
      branch: this.repo?.branch ?? "",
      scope: this.scope,
      summary: this.summary,
      annotations: this.annotations,
      includeResolved: this.reviewIncludeResolved,
      includeRaw: this.reviewIncludeRaw,
    });

    const selectedCandidate = this.selectedAgentAddress
      ? candidates.find((c) => c.address === this.selectedAgentAddress) ?? null
      : null;

    const bundle = buildUnifiedHandoffPayload({
      repoName: this.repo?.repoName ?? "",
      repoRoot: this.repo?.root ?? this.canonicalRootForMd() ?? "",
      branch: this.repo?.branch ?? "",
      scope: this.scope,
      summary: this.singleSendId ? "" : this.summary,
      annotations: this.singleSendId ? this.annotations.filter(annotation => annotation.id === this.singleSendId) : this.annotations,
      doc: this.mdDoc,
      targetAgent: selectedCandidate,
      includeResolved: this.singleSendId ? true : this.reviewIncludeResolved,
      includeRaw: this.reviewIncludeRaw,
    });

    const composerInCenter = layout.tier === "narrow" && layout.showCenter;

    const leftPanel =
      this.surface === "markdown"
        ? renderMarkdownLeftPanel(this, t, annCounts, layout.compactHeight)
        : renderDiffFilesPanel(this, t, visibleFiles, annCounts, layout.compactHeight);

    const centerPanel =
      this.surface === "markdown"
        ? renderMarkdownCenter(this, t, layout)
        : renderDiffCenter(this, t, fontFamily, fontSize, layout);

    return v_flex()
      .id("herdr-annotator-root")
      .size_full()
      .min_h(0)
      .min_w(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .when(!bare && presentation.mode === "popup", (el) =>
        el.rounded(10).border_1().border_color(t.border)
      )
      .track_focus(this.handle)
      .on_size_change((size, cx) => {
        const logicalWidth = size.width / (zoom || 1);
        const logicalHeight = size.height / (zoom || 1);
        if (Math.abs(logicalWidth - this.width) > 4 || Math.abs(logicalHeight - this.height) > 4) {
          this.width = logicalWidth;
          this.height = logicalHeight;
          cx.notify();
        }
      })
      .on_modifiers_changed((e) => {
        this.shiftHeld = Boolean(e.modifiers?.shift);
      })
      .on_key_down((e, cx) => this.handleRootKeyDown(e, cx))
      .child(this.renderTopHeader(t, layout, presentation, counts, ownPaneId, selectedCandidate))
      .when(layout.tier === "narrow", (el) => el.child(this.renderNarrowBar(t, layout, counts)))
      .child(
        h_flex()
          .flex_1()
          .min_h(0)
          .min_w(0)
          .w_full()
          .overflow_hidden()
          .when(layout.showLeft, (el) =>
            el
              .child(
                leftPanel
                  .when(layout.tier !== "narrow" && Boolean(layout.leftWidth), (p) =>
                    p.w(layout.leftWidth).flex_none()
                  )
                  .when(layout.tier === "narrow", (p) => p.flex_1().min_w(0))
              )
              .when(layout.tier !== "narrow", (e) => e.child(verticalDivider(t)))
          )
          .when(layout.showCenter, (el) =>
            el
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .h_full()
                  .min_h(0)
                  .child(centerPanel.flex_1().min_h(0))
                  .when(composerInCenter && this.composerOpen && Boolean(this.composerTarget), (c) =>
                    c.child(renderUnifiedComposer(this, t, true, candidates))
                  )
              )
              .when(layout.tier !== "narrow", (e) => e.child(verticalDivider(t)))
          )
          .when(layout.showRight, (el) =>
            el.child(
              renderRightPanel(this, t, candidates, prompt, bundle, layout, composerInCenter)
                .when(layout.tier !== "narrow" && Boolean(layout.rightWidth), (p) =>
                  p.w(layout.rightWidth).flex_none()
                )
                .when(layout.tier === "narrow", (p) => p.flex_1().min_w(0))
            )
          )
      )
      .when(!layout.compactHeight, (el) => el.child(this.renderFooter(t, prompt, presentation)));
  }
}
