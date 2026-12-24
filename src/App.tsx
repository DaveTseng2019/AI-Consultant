import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AI_PROVIDERS, CHAT_MODES, DEFAULT_FREE_TARGET_PROVIDERS, isSeatedProvider, seatedProviders } from '../shared/constants';
import type { AIProvider, BridgeMessage, ChatMode, ProviderState, WorkflowPresetId } from '../shared/types';
import { onNativeTurnDropped, startBridgePull, resetProviderBootState, resetProviderPullState } from './bridge/pull';
import { isRenderableResponseMessage } from './bridge/render';
import { publishBridgeMessage } from './bridge/bus';
import { getRuntimeAppVersion } from './appVersion';
import { host } from './host';
import { useI18n } from './i18n/context';
import { MODE_NAME_KEYS } from './i18n/modes';
import type { Locale } from './i18n/resolve';
import { formatI18n, t as translateKey } from './i18n/t';
import { mergePullBridgeState, type PullBridgeState } from './appBridgeState';
import { onCheckpoint, type PendingCheckpoint } from './workflow/checkpoint';
import { clearRunImages, isSendable, onStepTimeoutEvent, runWorkflow, setRunImages } from './workflow';
import { createResponseLanguagePolicy } from './workflow/responseLanguage';
import type { PreflightResult } from './workflow/preflight';
import { bubbleAuthorLabel } from './bubbleAuthorLabel';
import {
  manualFocusLockForControl,
  pointerDebounceLock,
  providerFromRoleAssignment,
  refreshManualLockOnRoleAssignment,
  shouldAutoFocus,
  type ManualFocusLock,
  type ManualFocusPointerDown,
} from './ui/autoFocus';
import { CheckpointCard } from './ui/CheckpointCard';
import { ConversationSidebar } from './ui/ConversationSidebar';
import {
  beginNewConversationSession,
  createConversationSession,
  loadConversationSessions,
  removeConversationSession,
  saveConversationSessionsWithQuotaRecovery,
  sessionContentChanged,
  titleFromFirstUserMessage,
  upsertConversationSession,
  type ConversationSession,
  type ConversationSessionMessage,
} from './ui/conversationSessions';
import {
  buildConversationReplayContext,
  createActiveProviderResponse,
  createConversationMessageId,
  ensureFreshProviderSessions,
  pendingProviderSessionResets,
  ProviderSessionResetError,
  type ActiveProviderResponse,
} from './ui/conversationContinuity';
import { createConnectionStartup } from './ui/connectionStartup';
import { FocusPane, type CenterSurface } from './ui/FocusPane';
import { InputBar } from './ui/InputBar';
import { MarkdownText } from './ui/MarkdownText';
import { makeFileDragGuard } from './ui/fileDrop';
import { PreflightDialog } from './ui/PreflightDialog';
import { PresetCatalog } from './ui/PresetCatalog';
import { createProcessTrace, reduceProcessTraceEvent, responseInterruption, settleProcessTrace, type ProcessTraceState } from './ui/processTraceModel';
import { ReplayPanel, type ReplaySource } from './ui/ReplayPanel';
import { SessionCheckpointNotice } from './ui/SessionCheckpointNotice';
import { loadSessionSidebarCollapsed, saveSessionSidebarCollapsed } from './ui/sessionSidebarPreference';
import { StepTimeoutDialog, type StepTimeoutDialogState } from './ui/StepTimeoutDialog';
import { TargetChips } from './ui/TargetChips';
import { findScrollActiveProvider, isTranscriptNearEnd, scrollTranscriptToEnd, scrollTranscriptToProviderMessage } from './ui/transcriptScroll';
import {
  DEFAULT_FOCUS_LAYOUT_CONSTRAINTS,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  clampFocusPaneWidth,
  clampSidebarWidth,
  dragFocusPaneWidth,
  driveCenteredProviderToStage as driveCenteredProviderToStageCommand,
  focusGridTemplateColumns,
  nonEmptyRect,
  scaleFocusPaneWidth,
  throttleWithFrame,
} from './ui/focusLayout';
import { isSerialMode } from './ui/modeRoles';
import { isDefaultModeRoles, MODE_ROLE_LABEL_KEYS, restoreModeRoles, toggleOptionalSeat } from './ui/modeRoleAssignment';
import {
  centerHiddenProviders,
  centerPresentationProvider,
  centerStageDecision,
  defaultPresentation,
  restorableOpenProviders,
  setProviderPresentation,
  type PresentationByProvider,
  type WebviewPresentationState,
} from './ui/presentation';
import {
  applyCenterHiddenCommands,
  applyCenterStageCommand,
  applyPresentationTransitionCommand,
  type PresentationCommandHost,
  waitForPresentationTargetBounds,
} from './ui/presentationCommands';
import { preflightGraph, workflowGraphs } from './workflow/graph';
import { defaultRolesForPreset, plannedRolesForPreset, presetForId, seatedProvidersForPreset } from './ui/presetCatalogData';
import { buildPreflightDialogModel } from './ui/preflightModel';
import { preflightFromResult, type PreflightSubject } from './ui/preflightFromResult';
import { processingAfterSend, processingAfterSettle, processingAfterWorkflowStatus } from './ui/processing';
import { Resizer } from './ui/Resizer';
import { SettingsModal, type SettingsTab } from './ui/SettingsModal';
import {
  compareVersions,
  fetchLatestRelease,
  isLocalBuild,
  isSkippedVersion,
  selfUpdateLane,
  updatePrompt,
} from './ui/updateCheck';
import {
  activeProvidersForStandby,
  defaultSettings,
  mergeSettings,
  normalizeSettings,
  type AppSettings,
} from './ui/settingsModel';
import {
  clearStartupSessionCheckpointNotice,
  loadStartupSessionCheckpointNotice,
  type StartupSessionCheckpointNotice,
} from './ui/sessionCheckpointStartup';
import { nextStepTimeoutState } from './ui/stepTimeoutState';
import {
  defaultTargets,
  freeModeTargets,
  hasEffectiveFreeModeTargets,
  markFreeTargetsTouched,
  waitForProvidersSendable,
  type FreeTargetSelection,
} from './ui/targets';
import { loadFreeTargetSelection, saveFreeTargetSelection } from './ui/freeTargetSelectionPreference';
import { loadWorkflowPreset, saveWorkflowPreset } from './ui/workflowPresetPreference';
import { useOverlayGuard } from './ui/useOverlayGuard';
import { buildMarkdown, exportFilename, matchingSnapshotForConversation, storedSnapshotIdForConversation, type SnapshotOrigin } from './ui/exportMarkdown';
import { buildHtml } from './ui/exportHtml';
import { ProviderLogo } from './ui/ProviderLogo';
import { formatReportBody, parseReportDigest, type AdapterNotice, type ReportDigest } from './ui/reportBroken';
import type { CustomAction } from './ui/settingsModel';
import { persistSnapshotIfEnabled, writeSnapshot } from './workflow/snapshot/persistence';
import { getCurrentSnapshot, getLastSnapshot } from './workflow/snapshot/recorder';
import { onFirstDispatch } from './workflow/state';
import { createLinkedSnapshotId, matchesReplayConversation, snapshotQuestionMessage } from './workflow/snapshot/conversation';
import type { PrepareReplay, ReplayPlan } from './workflow/snapshot/replay';
import type { ExecutionSnapshot } from './workflow/snapshot/types';
import {
  eventFromAdapterNotice,
  eventFromBridgeMessage,
  eventFromNavBlocked,
  eventFromProviderState,
  eventFromStepTimeout,
  eventFromWorkflowPreflightBlocked,
  eventFromWorkflowSettled,
  eventFromWorkflowStart,
} from './diagnostics/eventLog';
import { recordEventLog } from './diagnostics/eventLogStore';
import { ReportPreviewDialog } from './ui/ReportPreviewDialog';

interface Bubble {
  id: string;
  provider?: AIProvider | 'system' | (string & {});
  authorLabel?: string;
  role: 'user' | 'ai';
  content: string;
  final?: boolean;
  truncated?: boolean;
  modeRole?: string;
}

const PROVIDERS = Object.keys(AI_PROVIDERS) as AIProvider[];
/** What tells a dev window from an installed one in the taskbar. Rides along on whatever the
 *  title currently says, because the running step replaces the name outright. */
const BUILD_TAG = import.meta.env.DEV ? ' DEV' : '';
/** Mirrors `app.windows[0].title` in tauri.conf.json. Shown only while nothing is running. */
const APP_WINDOW_TITLE = `AI Consultant${BUILD_TAG}`;

function initialConversationState(): { sessions: ConversationSession[]; active: ConversationSession } {
  const loaded = loadConversationSessions();
  const active = loaded[0] ?? createConversationSession();
  return { sessions: upsertConversationSession(loaded, active), active };
}

function restoredContext(session: ConversationSession) {
  // Freeze the restored history so later provider-specific turns cannot be
  // swept into a different provider's first send.
  const context = buildConversationReplayContext(session.messages);
  return context ? { sessionId: session.id, context, pending: new Set(PROVIDERS) } : undefined;
}

function conversationMessages(messages: readonly Bubble[]): ConversationSessionMessage[] {
  return messages.map((message) => ({
    id: message.id,
    role: message.role,
    content: message.content,
    ...(message.provider ? { provider: message.provider } : {}),
    ...(message.authorLabel ? { authorLabel: message.authorLabel } : {}),
    ...(message.modeRole ? { modeRole: message.modeRole } : {}),
    ...(typeof message.final === 'boolean' ? { final: message.final } : {}),
    ...(typeof message.truncated === 'boolean' ? { truncated: message.truncated } : {}),
  }));
}

function persistConversationSessions(
  sessions: readonly ConversationSession[],
  activeSessionId: string,
  protectedSessionIds?: readonly string[],
) {
  const result = saveConversationSessionsWithQuotaRecovery(sessions, undefined, activeSessionId, protectedSessionIds);
  if (!result.saved) {
    recordEventLog({
      kind: 'workflow-error',
      summary: 'Conversation history save failed; recent messages may be lost on restart',
      detail: { sessions: sessions.length, reason: result.reason ?? 'unknown' },
    });
  }
  return result;
}

function bubblesFromSession(session: ConversationSession): Bubble[] {
  return session.messages.map((message) => ({
    id: message.id,
    role: message.role,
    content: message.content,
    ...(message.provider ? { provider: message.provider } : {}),
    ...(message.authorLabel ? { authorLabel: message.authorLabel } : {}),
    ...(message.modeRole ? { modeRole: message.modeRole } : {}),
    ...(typeof message.final === 'boolean' ? { final: message.final } : {}),
    ...(typeof message.truncated === 'boolean' ? { truncated: message.truncated } : {}),
  }));
}

const presentationHost: PresentationCommandHost = {
  close: host.provider.close,
  hide: (provider) => host.provider.park(provider, hiddenProviderLoadBounds()),
  open: host.provider.open,
  setBounds: host.layout.setBounds,
  show: host.provider.show,
};

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => window.requestAnimationFrame(() => resolve()));
}

function providerSetEquals(left: ReadonlySet<AIProvider>, right: ReadonlySet<AIProvider>): boolean {
  if (left.size !== right.size) return false;
  for (const provider of left) {
    if (!right.has(provider)) return false;
  }
  return true;
}

function hiddenProviderLoadBounds(): DOMRectReadOnly {
  return {
    x: -10_000,
    y: -10_000,
    width: 420,
    height: 320,
    top: -10_000,
    left: -10_000,
    right: -9_580,
    bottom: -9_680,
    toJSON: () => ({}),
  };
}

// eslint-disable-next-line react-refresh/only-export-components
export function presentationHiddenProvidersForCenterSurface({
  centerSurface,
  presentation,
  states,
  userHidden,
  providers,
  centerTransitionsInFlight = new Set(),
}: {
  centerSurface: CenterSurface;
  presentation: PresentationByProvider;
  states: Record<AIProvider, ProviderState>;
  userHidden: ReadonlySet<AIProvider>;
  providers: readonly AIProvider[];
  centerTransitionsInFlight?: ReadonlySet<AIProvider>;
}): Set<AIProvider> {
  if (centerSurface === 'native') {
    return new Set(centerHiddenProviders(presentation, states, userHidden, providers, centerTransitionsInFlight));
  }

  const centered = centerPresentationProvider(presentation);
  if (!centered) return new Set();
  if (states[centered]?.webview !== 'loaded' && !centerTransitionsInFlight.has(centered)) return new Set();
  return new Set([centered]);
}

function renderablePayload(payload: unknown): { content: string; truncated: boolean } {
  if (typeof payload === 'string') return { content: payload, truncated: false };
  if (payload && typeof payload === 'object' && 'text' in payload) {
    const typed = payload as { text?: unknown; truncated?: unknown };
    return {
      content: typeof typed.text === 'string' ? typed.text : '',
      truncated: typed.truncated === true,
    };
  }
  return { content: JSON.stringify(payload ?? ''), truncated: false };
}

function isGeneratedImageResponse(content: string): boolean {
  return /^\[Image generated(?::[^\]]+)?\]$/.test(content.trim());
}

export default function App() {
  const { locale, t: translate, setLanguage } = useI18n();
  useEffect(() => {
    void Promise.resolve()
      .then(() => host.dev.log('[MAC_AGENT] READY control-pane'))
      .catch(() => undefined);
  }, []);
  const initialConversation = useMemo(initialConversationState, []);
  const [states, setStates] = useState<Record<AIProvider, ProviderState>>(() =>
    Object.fromEntries(
      PROVIDERS.map((provider) => [
        provider,
        { provider, webview: 'none', dom: 'unknown', login: 'unknown', thinking: false, lastStatusAt: 0 },
      ]),
    ) as Record<AIProvider, ProviderState>,
  );
  const [{ sessions, saved: historySaved }, setSessions] = useState({ sessions: initialConversation.sessions, saved: true });
  const [activeSessionId, setActiveSessionId] = useState(initialConversation.active.id);
  const [sessionSidebarCollapsed, setSessionSidebarCollapsed] = useState(loadSessionSidebarCollapsed);
  const [messages, setMessages] = useState<Bubble[]>(() => bubblesFromSession(initialConversation.active));
  const [workflowStatus, setWorkflowStatus] = useState('');
  const [mode, setMode] = useState<ChatMode>(initialConversation.active.mode);
  const [presetId, setPresetId] = useState<WorkflowPresetId>(initialConversation.active.presetId ?? initialConversation.active.mode);
  const [presetDetailsId, setPresetDetailsId] = useState<WorkflowPresetId | undefined>();
  const [replayDrawerOpen, setReplayDrawerOpen] = useState(false);
  const [processTrace, setProcessTrace] = useState<ProcessTraceState | undefined>();
  const [processTraceDetailOpen, setProcessTraceDetailOpen] = useState(false);
  const [targetSelection, setTargetSelection] = useState<FreeTargetSelection>(() => {
    const restored = loadFreeTargetSelection(PROVIDERS);
    if (restored?.userTouched && restored.targets.length > 0) {
      return { targets: restored.targets, defaultsInitialized: true, userTouched: true };
    }
    return { targets: [...DEFAULT_FREE_TARGET_PROVIDERS], defaultsInitialized: true, userTouched: false };
  });
  const [checkpoint, setCheckpoint] = useState<PendingCheckpoint | undefined>();
  const [checkpointDraft, setCheckpointDraft] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [preflightLoginPending, setPreflightLoginPending] = useState(false);
  const [preflight, setPreflight] = useState<{ mode: PreflightSubject; result: PreflightResult } | undefined>();
  const [stepTimeout, setStepTimeout] = useState<StepTimeoutDialogState | undefined>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>();
  const [startupUpdate, setStartupUpdate] = useState<{ tagName: string; error?: string }>();
  const [shareNotice, setShareNotice] = useState<{ kind: 'ok' | 'info' | 'error'; text: string } | undefined>();
  const [sessionCheckpointNotice, setSessionCheckpointNotice] = useState<StartupSessionCheckpointNotice | undefined>();
  const [sessionCheckpointReplayBusy, setSessionCheckpointReplayBusy] = useState(false);
  const [reportPreview, setReportPreview] = useState<{ provider: AIProvider; digest: ReportDigest; body: string } | null>(null);
  const [reportBusy, setReportBusy] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [adapterNotices, setAdapterNotices] = useState<AdapterNotice[]>([]);
  const adapterNotice = adapterNotices[0];
  const [sharing, setSharing] = useState(false);
  const [appSettings, setAppSettings] = useState<AppSettings>(() => defaultSettings());
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [initialRestoreComplete, setInitialRestoreComplete] = useState(false);
  const [connectionRetrying, setConnectionRetrying] = useState(false);
  const [connectionSnapshotLoaded, setConnectionSnapshotLoaded] = useState(false);
  const [focusPaneWidth, setFocusPaneWidth] = useState(() => defaultSettings().focusPaneWidth);
  const [sidebarWidth, setSidebarWidth] = useState(() => defaultSettings().sessionSidebarWidth);
  // Why the stage grew matters to the mode picker below it: a stage the app expanded on its own
  // (a signed-out provider) must not take the picker away, a stage the user asked for gets it.
  // So only 'manual' counts as expanded here -- the button reads "collapse" exactly when a press
  // would give the picker back, and one press from any state covers the picker.
  const [stageExpand, setStageExpand] = useState<'none' | 'auto' | 'manual'>('none');
  const stageExpanded = stageExpand === 'manual';
  // Collapsed to its title row. Independent of the expand above: that one picks how much room the
  // stage takes, this one takes the stage away and leaves the header to say which provider it was.
  const [stageCollapsed, setStageCollapsed] = useState(false);
  const [messagesMaximized, setMessagesMaximized] = useState(false);
  const [scrollFocusedProvider, setScrollFocusedProvider] = useState<AIProvider | undefined>();
  const [presentation, setPresentation] = useState<PresentationByProvider>(() => defaultPresentation());
  const [centerSurface, setCenterSurface] = useState<CenterSurface>('text');
  const [userHidden, setUserHidden] = useState<Set<AIProvider>>(() => new Set());
  const [centerHidden, setCenterHidden] = useState<Set<AIProvider>>(() => new Set());
  const [centerTransitionsInFlight, setCenterTransitionsInFlight] = useState<Set<AIProvider>>(() => new Set());
  const paneRefs = useRef<Record<string, HTMLElement | null>>({});
  const centerStageRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const transcriptStickToEndRef = useRef(true);
  const transcriptSessionRef = useRef<string>();
  const snapshotOriginRef = useRef<SnapshotOrigin>();
  const transcriptLastMessageIdRef = useRef<string>();
  const statesRef = useRef(states);
  const userHiddenRef = useRef<Set<AIProvider>>(userHidden);
  const settingsRef = useRef<AppSettings>(appSettings);
  const localeRef = useRef(locale);
  const autoFollowEnabledRef = useRef(true);
  const manualFocusLockRef = useRef<ManualFocusLock | undefined>();
  const manualFocusPointerDownRef = useRef<ManualFocusPointerDown | undefined>();
  const manualFocusIdlePausedRef = useRef(false);
  const manualFocusIdlePauseStartedAtRef = useRef<number | undefined>();
  const presentationRef = useRef<PresentationByProvider>(presentation);
  const centerSurfaceRef = useRef<CenterSurface>(centerSurface);
  const forcedNativeCenterProviderRef = useRef<AIProvider | undefined>();
  /** Which centred provider the stage/surface decision was already made for. */
  const stageDecisionRef = useRef<AIProvider | undefined>();
  /** Chip click asks for the stage of the provider it centres, so the login decision cannot collapse it. */
  const chipExpandRequestRef = useRef<AIProvider | undefined>();
  const isProcessingRef = useRef(false);
  const changeProviderPresentationRef = useRef<(provider: AIProvider, state: WebviewPresentationState) => Promise<void>>(async () => {});
  const centerHiddenRef = useRef<Set<AIProvider>>(centerHidden);
  const centerTransitionsInFlightRef = useRef<Set<AIProvider>>(centerTransitionsInFlight);
  const centerTransitionGenerations = useRef<Map<AIProvider, number>>(new Map());
  const presentationTransitionGenerations = useRef<Record<AIProvider, number>>(
    Object.fromEntries(PROVIDERS.map((provider) => [provider, 0])) as Record<AIProvider, number>,
  );
  const overlayGuardOpenRef = useRef(false);
  const stageCollapsedRef = useRef(false);
  const pendingRestore = useRef<Set<AIProvider>>(new Set());
  const dragStartFocusPaneWidth = useRef(defaultSettings().focusPaneWidth);
  const lastLayoutWidthsRef = useRef<{ window: number; container: number } | undefined>(undefined);
  const dragStartSidebarWidth = useRef(defaultSettings().sessionSidebarWidth);
  const activeResponses = useRef(new Map<AIProvider, ActiveProviderResponse>());
  // Answers to questions typed on a provider page. They belong to no workflow run.
  const nativeResponses = useRef(new Map<AIProvider, ActiveProviderResponse>());
  const initialContext = useMemo(() => restoredContext(initialConversation.active), [initialConversation]);
  const replayContextSessionRef = useRef(initialContext);
  const pendingProviderResetRef = useRef<Set<AIProvider>>(new Set());
  const currentSessionRef = useRef(activeSessionId);
  const workflowExecutionGenerationRef = useRef(0);
  const replayExecutionGenerationRef = useRef<number>();
  const workflowExecutionTailRef = useRef<Promise<void>>(Promise.resolve());
  const pullBridge = useRef(new Map<AIProvider, PullBridgeState>());
  const replayPanelRef = useRef<ReplayPanel | null>(null);
  const targets = targetSelection.targets;
  const activeProviders = useMemo(
    () => activeProvidersForStandby(appSettings.standbyProvider),
    [appSettings.standbyProvider],
  );
  const centeredProvider = useMemo(() => centerPresentationProvider(presentation), [presentation]);
  const centeredLogin = centeredProvider ? states[centeredProvider].login : undefined;
  const presentationHidden = useMemo(() => {
    const next = new Set(centerHidden);
    if (centerSurface === 'text' && centeredProvider) next.add(centeredProvider);
    return next;
  }, [centerHidden, centeredProvider, centerSurface]);
  const modalHiddenProviders = useMemo(() => {
    const next = new Set<AIProvider>([...userHidden, ...presentationHidden]);
    return next;
  }, [presentationHidden, userHidden]);
  const loadedModalProviders = useMemo(() => {
    const centered = centerPresentationProvider(presentation);
    if (centerSurface !== 'native' || !centered) return [];
    if (states[centered].webview !== 'loaded') return [];
    if (modalHiddenProviders.has(centered)) return [];
    return [centered];
  }, [centerSurface, modalHiddenProviders, presentation, states]);
  const hasFreeModeTargets = useMemo(() => hasEffectiveFreeModeTargets(targets, states), [states, targets]);
  const anySendableTargets = useMemo(() => defaultTargets(states, activeProviders), [activeProviders, states]);
  const plannedModeRoles = useMemo(
    () => plannedRolesForPreset(mode, presetId, appSettings.modeRoles, states, activeProviders, appSettings.standbyProvider),
    [mode, presetId, appSettings.modeRoles, appSettings.standbyProvider, states, activeProviders],
  );
  const requiredModeProviders = useMemo(
    () => (plannedModeRoles ? seatedProviders(plannedModeRoles) : presetForId(presetId).requiredProviders),
    [plannedModeRoles, presetId],
  );
  // Each chip in a role mode shows the role its AI plays instead of the AI's name.
  const modeRoleBadges = useMemo(() => {
    if (!plannedModeRoles) return undefined;
    const labelMode = presetId === 'brainstorm' ? 'roundtable' : (mode as keyof typeof MODE_ROLE_LABEL_KEYS);
    const separator = locale === 'zh-TW' || locale === 'ja' ? '、' : ', ';
    const badges: Partial<Record<AIProvider, string>> = {};
    for (const [role, provider] of Object.entries(plannedModeRoles)) {
      if (!isSeatedProvider(provider)) continue;
      const label = translate(MODE_ROLE_LABEL_KEYS[labelMode][role]);
      badges[provider] = badges[provider] ? badges[provider] + separator + label : label;
    }
    return badges;
  }, [plannedModeRoles, presetId, mode, locale, translate]);
  const roleMode = presetId !== 'brainstorm' && isSerialMode(mode) ? mode : undefined;
  const seatToggle = (provider: AIProvider) =>
    roleMode ? toggleOptionalSeat(appSettings.modeRoles, roleMode, provider) : undefined;
  const toggleSeatFromStrip = async (provider: AIProvider) => {
    const next = seatToggle(provider);
    if (next) await persistSettingsPatch({ modeRoles: next });
  };
  const readyModeProviders = useMemo(
    () => requiredModeProviders.filter((provider) => isSendable(states[provider])),
    [requiredModeProviders, states],
  );
  const missingModeProviderCount = Math.max(0, requiredModeProviders.length - readyModeProviders.length);
  const noSendableProviders = !settingsLoaded || (presetId === 'brainstorm'
    ? readyModeProviders.length === 0
    : mode === 'free'
      ? !hasFreeModeTargets
      : anySendableTargets.length === 0);
  const modeSendBlocked = (mode !== 'free' || presetId === 'brainstorm') && missingModeProviderCount > 0;
  const openProviders = useMemo(
    // 'creating' counts as open: a provider that is still loading is meant to stay open.
    () => activeProviders.filter((provider) => states[provider].webview !== 'none'),
    [activeProviders, states],
  );
  const latestCenterBubble = useMemo(() => {
    if (!centeredProvider) return undefined;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role === 'ai' && message.provider === centeredProvider) return message;
    }
    return undefined;
  }, [centeredProvider, messages]);
  const centerText = latestCenterBubble?.content;
  const centerTextFinal = latestCenterBubble?.final === true;

  const overlayGuardOpen =
    (Boolean(preflight) && !preflightLoginPending) || Boolean(stepTimeout?.timedOut) || settingsOpen ||
    // Report closes the menu before its preview opens; stay guarded while the report is collected.
    moreMenuOpen || reportBusy || Boolean(reportPreview) || processTraceDetailOpen || messagesMaximized;
  const manualFocusIdlePaused = Boolean(checkpoint) || Boolean(stepTimeout);
  overlayGuardOpenRef.current = overlayGuardOpen;
  stageCollapsedRef.current = stageCollapsed;
  isProcessingRef.current = isProcessing;

  const setCenterSurfaceMode = useCallback((surface: CenterSurface) => {
    centerSurfaceRef.current = surface;
    setCenterSurface(surface);
  }, []);

  useEffect(() => {
    if (!centeredProvider) {
      stageDecisionRef.current = undefined;
      forcedNativeCenterProviderRef.current = undefined;
      setCenterSurfaceMode('text');
      return;
    }
    // A provider reports `unknown` until its webview has spoken, which on a restart is still the
    // case when the presentation restores. Deciding on that would treat a signed-in account as
    // signed out, so nothing happens until the first real report arrives.
    const decision = centerStageDecision(centeredLogin, settingsRef.current.centerSurface);
    if (!decision) return;
    // Signing in is the one thing that needs the whole pane: a login form, its consent screens and
    // whatever challenge the site throws are their own layout at their own size, not something a
    // strip of stage can hold. So the size tracks the login state on every change -- expand while
    // signed out, back to normal the moment the provider reports it is signed in, whether that is
    // the startup report or the user finishing the sign-in on screen. It is never persisted: the
    // expand is a login affordance, not a preference. A manual expand lasts until the next login
    // change, the next card centred, or the next new conversation.
    // ...except when the user centred this provider by clicking its chip: the click asks for the
    // big stage, and it is this decision -- which lands after the centring -- that would undo it.
    // A request that has waited for its provider to report is dropped, not honoured, once a
    // question is in flight: the stage would then grow on the Enter key, which asked for no such
    // thing. The click asks for the stage of an idle app only.
    const chipExpandRequested = chipExpandRequestRef.current === centeredProvider;
    if (chipExpandRequested) chipExpandRequestRef.current = undefined;
    setStageExpand(decision.stageExpanded ? 'auto' : chipExpandRequested && !isProcessingRef.current ? 'manual' : 'none');
    // The face, in contrast, is decided once per centring. Completing a sign-in must not swap the
    // page the user just landed on for the empty text view of a brand new session.
    if (stageDecisionRef.current === centeredProvider) return;
    stageDecisionRef.current = centeredProvider;
    if (forcedNativeCenterProviderRef.current === centeredProvider) {
      forcedNativeCenterProviderRef.current = undefined;
      setCenterSurfaceMode('native');
      return;
    }
    forcedNativeCenterProviderRef.current = undefined;
    // A provider that is not signed in has nothing for the text view to digest, and the sign-in can
    // only be done on the real page. Centring it therefore shows the site itself; a signed-in one
    // reopens on whichever face the user last chose, restored from settings across restarts.
    setCenterSurfaceMode(decision.surface);
  }, [centeredLogin, centeredProvider, setCenterSurfaceMode]);

  useOverlayGuard(overlayGuardOpen, loadedModalProviders);

  useEffect(() => {
    const guard = makeFileDragGuard();
    window.addEventListener('dragover', guard);
    window.addEventListener('drop', guard);
    return () => {
      window.removeEventListener('dragover', guard);
      window.removeEventListener('drop', guard);
    };
  }, []);

  useEffect(() => {
    statesRef.current = states;
  }, [states]);

  useEffect(() => {
    userHiddenRef.current = userHidden;
  }, [userHidden]);

  useEffect(() => {
    settingsRef.current = appSettings;
  }, [appSettings]);

  // A conversation reopened from history has no run in memory, so a "run" action looks the question
  // up on disk instead. Keyed on the question, not on messages, so streaming answers do not re-list.
  const lastQuestion = [...messages].reverse().find((message) => message.role === 'user')?.content;
  const [storedRunId, setStoredRunId] = useState<string | undefined>();
  useEffect(() => {
    setStoredRunId(undefined);
    if (lastQuestion === undefined) return;
    let cancelled = false;
    host.snapshot
      .list()
      .then((stored) => {
        if (!cancelled) setStoredRunId(storedSnapshotIdForConversation([{ role: 'user', content: lastQuestion }], stored));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [lastQuestion]);

  // `system` keeps listening: the OS switch flips while the app is open, and the window has to
  // follow it without a restart.
  useEffect(() => {
    const apply = (dark: boolean) => document.documentElement.classList.toggle('dark', dark);
    if (appSettings.theme !== 'system') {
      apply(appSettings.theme === 'dark');
      return;
    }
    const query = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!query) {
      apply(false);
      return;
    }
    const onChange = () => apply(query.matches);
    onChange();
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [appSettings.theme]);

  useEffect(() => {
    document.documentElement.style.fontSize = `${appSettings.fontSize}px`;
  }, [appSettings.fontSize]);

  useEffect(() => {
    document.documentElement.style.setProperty('--reading-font-size', `${appSettings.readingFontSize}px`);
  }, [appSettings.readingFontSize]);

  useEffect(() => {
    document.documentElement.classList.toggle('app-mono', appSettings.monospaceFont);
  }, [appSettings.monospaceFont]);

  useEffect(() => {
    localeRef.current = locale;
  }, [locale]);

  useEffect(() => {
    saveSessionSidebarCollapsed(sessionSidebarCollapsed);
  }, [sessionSidebarCollapsed]);

  const pendingConversationSave = useRef<(protectedSessionIds?: readonly string[]) => void>();
  useEffect(() => {
    if (!targetSelection.userTouched) return;
    saveFreeTargetSelection({ targets: targetSelection.targets, userTouched: true });
  }, [targetSelection]);

  useEffect(() => {
    const flush = (protectedSessionIds?: readonly string[]) => {
      if (pendingConversationSave.current !== flush) return;
      pendingConversationSave.current = undefined;
      const existing = sessions.find((session) => session.id === activeSessionId);
      const storedMessages = conversationMessages(messages);
      const storedPresetId = conversationPresetId(presetId, mode);
      if (existing && !sessionContentChanged(existing, storedMessages, mode, storedPresetId)) return;
      const base = existing ?? createConversationSession({ id: activeSessionId, mode, presetId: storedPresetId });
      const updatedAt = Date.now();
      const next = upsertConversationSession(sessions, {
        ...base,
        title: titleFromFirstUserMessage(storedMessages),
        createdAt: Math.min(base.createdAt, updatedAt),
        updatedAt,
        mode,
        presetId: storedPresetId,
        messages: storedMessages,
      });
      // A page closing may never run another React state updater.
      setSessions(persistConversationSessions(next, activeSessionId, protectedSessionIds));
    };
    pendingConversationSave.current = flush;
    const timer = window.setTimeout(flush, 300);
    const onExit = () => flush();
    window.addEventListener('pagehide', onExit);
    window.addEventListener('beforeunload', onExit);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', onExit);
      window.removeEventListener('beforeunload', onExit);
    };
  }, [activeSessionId, messages, mode, presetId, sessions]);

  useEffect(() => () => pendingConversationSave.current?.(), []);

  const setManualFocusLock = useCallback((lock: ManualFocusLock | undefined) => {
    manualFocusLockRef.current = lock;
  }, []);

  const markManualFocusControl = useCallback((provider: AIProvider) => {
    const now = Date.now();
    manualFocusPointerDownRef.current = { provider, at: now };
    const lock = manualFocusLockForControl(provider, presentationRef.current[provider], now);
    if (lock) setManualFocusLock(lock);
  }, [setManualFocusLock]);

  useEffect(() => {
    presentationRef.current = presentation;
  }, [presentation]);

  useEffect(() => {
    centerHiddenRef.current = centerHidden;
  }, [centerHidden]);

  useEffect(() => {
    centerTransitionsInFlightRef.current = centerTransitionsInFlight;
  }, [centerTransitionsInFlight]);

  useEffect(() => {
    return onCheckpoint((pending) => {
      setCheckpoint(pending);
      setCheckpointDraft(pending?.draft ?? '');
    });
  }, []);

  useEffect(() => {
    manualFocusIdlePausedRef.current = manualFocusIdlePaused;
    if (manualFocusIdlePaused) {
      manualFocusIdlePauseStartedAtRef.current ??= Date.now();
      return;
    }

    if (manualFocusIdlePauseStartedAtRef.current !== undefined) {
      manualFocusIdlePauseStartedAtRef.current = undefined;
      if (manualFocusLockRef.current) setManualFocusLock({ ...manualFocusLockRef.current, at: Date.now() });
    }
  }, [manualFocusIdlePaused, setManualFocusLock]);

  useEffect(() => {
    if (!shareNotice) return;
    // A download notice names a path the user may want to read off the screen, so it stays up
    // twice as long as the app's own success messages.
    const t = window.setTimeout(() => setShareNotice(undefined), shareNotice.kind === 'info' ? 10_000 : 5000);
    return () => window.clearTimeout(t);
  }, [shareNotice]);

  useEffect(() => {
    if (!adapterNotice) return;
    const t = window.setTimeout(() => {
      setAdapterNotices((current) => current[0] === adapterNotice ? current.slice(1) : current);
    }, 5000);
    return () => window.clearTimeout(t);
  }, [adapterNotice]);

  useEffect(() => {
    let disposed = false;
    void loadStartupSessionCheckpointNotice()
      .then((notice) => {
        if (!disposed) setSessionCheckpointNotice(notice);
      })
      .catch(() => {
        // Startup interruption detection is best-effort.
      });
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void host.adapter
      .onNotice((notice) => {
        if (disposed) return;
        setAdapterNotices((current) => {
          // Keep each warning and downgrade visible for its full interval.
          // Only the latest routine success needs a banner.
          const queued = current.filter((item) => item.kind !== 'updated');
          if (queued.some((item) => item.provider === notice.provider && item.kind === notice.kind && item.version === notice.version)) {
            return current;
          }
          return [...queued, notice];
        });
        recordEventLog(eventFromAdapterNotice(notice));
      })
      .then((fn) => {
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
      })
      .catch(() => {
        // Adapter notices are diagnostic-only and must not interrupt startup.
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void host.onNavBlocked((payload) => {
      recordEventLog(eventFromNavBlocked(payload));
    }).then((fn) => {
      if (disposed) {
        fn();
        return;
      }
      unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Claude answers a long request by writing a document and offering it for download, leaving the
  // conversation with only a viewer panel. The saved file is that answer, so it belongs in the
  // transcript -- and therefore in the export -- rather than only in the Downloads folder.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void host.onDownloadSaved((payload) => {
      const provider = PROVIDERS.find((known) => known === payload.provider);
      if (provider && payload.text?.trim()) {
        setMessages((current) => [
          ...current,
          {
            id: createConversationMessageId('ai'),
            role: 'ai',
            provider,
            authorLabel: `${AI_PROVIDERS[provider].name} · ${payload.name}`,
            content: payload.text ?? '',
            final: true,
          },
        ]);
      }
      setShareNotice({
        kind: 'info',
        text: formatI18n(translateKey('download.saved', localeRef.current), { path: payload.path }),
      });
    }).then((fn) => {
      if (disposed) {
        fn();
        return;
      }
      unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const writeSettings = useCallback(async (settings: AppSettings) => {
    try {
      await host.settings.set(settings);
    } catch {
      setShareNotice({ kind: 'error', text: translateKey('settings.saveFailed', localeRef.current) });
    }
  }, []);

  const persistSettingsPatch = useCallback(async (patch: Partial<AppSettings>) => {
    const next = mergeSettings(settingsRef.current, patch);
    settingsRef.current = next;
    setAppSettings(next);
    setLanguage(next.language);
    await writeSettings(next);
  }, [setLanguage, writeSettings]);

  // "Skip this version", from the startup notice or the install dialog. The notice goes away with it.
  const skipUpdateVersion = useCallback(async (tagName: string) => {
    setStartupUpdate(undefined);
    await persistSettingsPatch({ skippedUpdateVersion: tagName });
  }, [persistSettingsPatch]);

  useEffect(() => {
    // Before settings load, activeProviders is the default lineup, where Meta is the standby.
    // Filtering a restored selection against it dropped Meta, and the save effect persisted that.
    if (!settingsLoaded) return;
    setTargetSelection((current) => {
      const nextTargets = current.userTouched
        ? current.targets.filter((provider) => activeProviders.includes(provider))
        : [...activeProviders];
      if (
        current.defaultsInitialized &&
        nextTargets.length === current.targets.length &&
        nextTargets.every((provider, index) => provider === current.targets[index])
      ) {
        return current;
      }
      return { ...current, targets: nextTargets, defaultsInitialized: true };
    });
  }, [activeProviders, settingsLoaded]);

  useEffect(() => {
    let disposed = false;
    void host.settings
      .get()
      .then((value) => {
        if (disposed) return;
        const loaded = normalizeSettings(value);
        settingsRef.current = loaded;
        setAppSettings(loaded);
        setLanguage(loaded.language);
        setFocusPaneWidth(loaded.focusPaneWidth);
        setSidebarWidth(loaded.sessionSidebarWidth);
        // Start on the remembered face so the stage does not flip once the login report lands.
        setCenterSurfaceMode(loaded.centerSurface);
        setPresentation(loaded.presentation);
        // The pane and stage ref callbacks restore providers during the next commit, before the
        // effect that syncs this ref runs. Left at the default, the ref still says 'chip' for the
        // default standby (Meta), and a Meta saved as open was dropped without being opened.
        presentationRef.current = loaded.presentation;
        pendingRestore.current = new Set(restorableOpenProviders(loaded.openProviders, loaded.presentation));
        void host.dev.trace(`load open=${loaded.openProviders.join(",")} pending=${Array.from(pendingRestore.current).join(",")}`);
        setInitialRestoreComplete(pendingRestore.current.size === 0);
      })
      .catch(() => {
        if (disposed) return;
        const defaults = defaultSettings();
        settingsRef.current = defaults;
        setAppSettings(defaults);
        setLanguage(defaults.language);
        setPresentation(defaults.presentation);
        setInitialRestoreComplete(true);
      })
      .finally(() => {
        if (!disposed) setSettingsLoaded(true);
      });
    return () => {
      disposed = true;
    };
  }, [setCenterSurfaceMode, setLanguage]);

  const markResponsesCancelled = useCallback((responses: Iterable<ActiveProviderResponse>) => {
    const interrupted = new Set([...responses].map(({ id }) => id));
    if (!interrupted.size) return;
    const cancelled = translateKey('chat.cancelled', localeRef.current);
    setMessages((current) => current.map((bubble) =>
      bubble.role === 'ai' && !bubble.final && interrupted.has(bubble.id)
        ? { ...bubble, final: true, modeRole: [bubble.modeRole, cancelled].filter(Boolean).join(' · ') }
        : bubble,
    ));
  }, []);

  const finalizeInterruptedResponses = useCallback(() => {
    markResponsesCancelled(activeResponses.current.values());
    activeResponses.current.clear();
  }, [markResponsesCancelled]);

  // A host send or a page reload ends a native turn early; nothing else will finish its bubble.
  useEffect(() => onNativeTurnDropped((provider) => {
    const response = nativeResponses.current.get(provider);
    if (!response) return;
    nativeResponses.current.delete(provider);
    markResponsesCancelled([response]);
  }), [markResponsesCancelled]);

  useEffect(() => {
    const handleBridgeMessage = (message: BridgeMessage) => {
      recordEventLog(eventFromBridgeMessage(message));
      if (message.action === 'STATUS_REPORT' && message.provider) {
        const payload = message.payload as { bridge?: unknown; reason?: unknown } | undefined;
        const bridge = payload?.bridge;
        if (bridge === 'ok' || bridge === 'degraded') {
          const reason = typeof payload?.reason === 'string' ? payload.reason : undefined;
          if (message.transport === 'local') {
            if (bridge === 'degraded') pullBridge.current.set(message.provider, { bridge, reason });
            else pullBridge.current.delete(message.provider);
          }
          setStates((current) => ({
            ...current,
            [message.provider as AIProvider]: {
              ...current[message.provider as AIProvider],
              bridge,
              bridgeReason: reason,
            },
          }));
        }
        return;
      }
      if (message.action === 'WORKFLOW_STATUS') {
        const status = typeof message.payload === 'string' ? message.payload : '';
        setWorkflowStatus(status);
        setProcessTrace((current) => (current ? reduceProcessTraceEvent(current, message, localeRef.current) : current));
        if (status === '') {
          finalizeInterruptedResponses();
          setManualFocusLock(undefined);
          setStepTimeout((current) => nextStepTimeoutState(current, { type: 'settle' }));
        }
        setIsProcessing((current) => processingAfterWorkflowStatus(current, status));
        return;
      }
      if (message.action === 'ROLE_ASSIGNMENT') {
        const provider = providerFromRoleAssignment(message);
        if (!provider) return;
        const payload = message.payload as { label?: unknown } | undefined;
        activeResponses.current.set(
          provider,
          createActiveProviderResponse(provider, typeof payload?.label === 'string' ? payload.label : undefined),
        );
        setProcessTrace((current) => (current ? reduceProcessTraceEvent(current, message, localeRef.current) : current));
        const now = Date.now();
        const refreshedLock = refreshManualLockOnRoleAssignment(manualFocusLockRef.current, now, {
          idlePaused: manualFocusIdlePausedRef.current,
        });
        setManualFocusLock(refreshedLock);
        const manualLock = refreshedLock ?? pointerDebounceLock(manualFocusPointerDownRef.current, now);
        if (
          shouldAutoFocus({
            autoFollowEnabled: autoFollowEnabledRef.current,
            manualLock,
            candidate: provider,
            centered: centerPresentationProvider(presentationRef.current),
          })
        ) {
          void changeProviderPresentationRef.current(provider, 'center');
        }
        return;
      }
      if (message.action === 'NATIVE_PROMPT') {
        const prompt = typeof message.payload === 'string' ? message.payload.trim() : '';
        if (!prompt || !message.provider) return;
        nativeResponses.current.set(message.provider, createActiveProviderResponse(message.provider));
        setMessages((current) => [
          ...current,
          { id: createConversationMessageId('user'), role: 'user', provider: message.provider, content: prompt, final: true },
        ]);
        return;
      }
      if (!isRenderableResponseMessage(message) || !message.provider) return;
      // Only the page sends the text of a native turn; local outcomes belong to the run.
      const native = message.transport === 'pull' ? nativeResponses.current.get(message.provider) : undefined;
      if (!native) {
        setProcessTrace((current) => (current ? reduceProcessTraceEvent(current, message, localeRef.current) : current));
      }
      let active = native ?? activeResponses.current.get(message.provider);
      if (!active) {
        active = createActiveProviderResponse(message.provider);
        activeResponses.current.set(message.provider, active);
      }
      const { content, truncated } = renderablePayload(message.payload);
      const outcome = responseInterruption(message);
      const interrupted = outcome !== undefined;
      const interruptionLabel = outcome === 'error' && content !== translateKey('stepTimeout.title', localeRef.current)
        ? translateKey('processTrace.error', localeRef.current) : content;
      if (
        message.action === 'RESPONSE_DONE' &&
        isGeneratedImageResponse(content) &&
        centerPresentationProvider(presentationRef.current) === message.provider
      ) {
        setCenterSurfaceMode('native');
      }
      setMessages((current) => {
        const id = active.id;
        const existing = current.find((bubble) => bubble.id === id);
        if (existing) {
          return current.map((bubble) =>
            bubble.id === id
              ? {
                  ...bubble,
                  content: interrupted ? bubble.content : content,
                  modeRole: interrupted ? [bubble.modeRole, interruptionLabel].filter(Boolean).join(' · ') : bubble.modeRole,
                  truncated: interrupted ? bubble.truncated : truncated,
                  final: message.action === 'RESPONSE_DONE' ? true : bubble.final,
                }
              : bubble,
          );
        }
        // Skip without a partial has only a trace row. A silent Free failure uses
        // the same non-replayable error shape as a provider error.
        if (outcome === 'skipped') return current;
        return [
          ...current,
          {
            id,
            role: 'ai',
            provider: message.provider,
            modeRole: active.label,
            content: outcome === 'error' && message.transport === 'local' && typeof message.payload === 'object'
              ? `[Error: ${content}]` : content,
            truncated,
            final: message.action === 'RESPONSE_DONE',
          },
        ];
      });
      if (message.action === 'RESPONSE_DONE') {
        (native ? nativeResponses : activeResponses).current.delete(message.provider);
      }
    };

    let disposed = false;
    const { initialize, dispose } = createConnectionStartup(setConnectionRetrying);
    initialize(startBridgePull);
    initialize(() => host.bridge.onMessage(handleBridgeMessage));
    initialize(async () => {
      // Listen before taking the snapshot so a change during recovery cannot be missed.
      const updated = new Set<AIProvider>();
      const cleanup = await host.connections.onUpdate((state) => {
        if (disposed) return;
        updated.add(state.provider);
        const merged = mergePullBridgeState(state, pullBridge.current.get(state.provider));
        recordEventLog(eventFromProviderState(merged));
        setStates((current) => ({ ...current, [state.provider]: merged }));
      });
      if (!disposed) initialize(async () => {
        updated.clear();
        const snapshot = await host.connections.get();
        if (disposed) return;
        const mergedSnapshot = snapshot
          .filter((state) => !updated.has(state.provider))
          .map((state) => mergePullBridgeState(state, pullBridge.current.get(state.provider)));
        for (const state of mergedSnapshot) recordEventLog(eventFromProviderState(state, 'snapshot'));
        setStates((current) => ({
          ...current,
          ...Object.fromEntries(mergedSnapshot.map((state) => [state.provider, state])),
        }));
        setConnectionSnapshotLoaded(true);
      });
      return cleanup;
    });
    const cleanupTimeout = onStepTimeoutEvent((event) => {
      recordEventLog(eventFromStepTimeout(event));
      setStepTimeout((current) => nextStepTimeoutState(current, event));
    });

    return () => {
      disposed = true;
      dispose();
      cleanupTimeout();
    };
  }, [finalizeInterruptedResponses, setCenterSurfaceMode, setManualFocusLock]);

  const handleTargetsChange = useCallback((nextTargets: AIProvider[]) => {
    setTargetSelection((current) => markFreeTargetsTouched(current, nextTargets));
  }, []);

  const boundsForProvider = useCallback((provider: AIProvider): DOMRectReadOnly | undefined => {
    if (presentationRef.current[provider] === 'center') {
      return nonEmptyRect(centerStageRef.current?.getBoundingClientRect());
    }
    return nonEmptyRect(paneRefs.current[provider]?.getBoundingClientRect());
  }, []);

  const fallbackBoundsForProvider = useCallback(
    (provider: AIProvider): DOMRectReadOnly => boundsForProvider(provider) ?? new DOMRect(24, 24, 420, 320),
    [boundsForProvider],
  );

  const boundsForPresentationTarget = useCallback((_provider: AIProvider, state: WebviewPresentationState): DOMRectReadOnly | undefined => {
    if (state === 'center') return nonEmptyRect(centerStageRef.current?.getBoundingClientRect());
    if (state === 'side') return hiddenProviderLoadBounds();
    return undefined;
  }, []);

  const beginPresentationTransition = useCallback((provider: AIProvider): number => {
    const generation = presentationTransitionGenerations.current[provider] + 1;
    presentationTransitionGenerations.current[provider] = generation;
    return generation;
  }, []);

  const presentationTransitionCurrent = useCallback(
    (provider: AIProvider, state: WebviewPresentationState, generation: number): boolean =>
      presentationTransitionGenerations.current[provider] === generation && presentationRef.current[provider] === state,
    [],
  );

  const publishCenterTransitionsInFlight = useCallback(() => {
    const next = new Set(centerTransitionGenerations.current.keys());
    centerTransitionsInFlightRef.current = next;
    setCenterTransitionsInFlight(next);
  }, []);

  const startCenterTransitionInFlight = useCallback(
    (provider: AIProvider, generation: number) => {
      centerTransitionGenerations.current.set(provider, generation);
      publishCenterTransitionsInFlight();
    },
    [publishCenterTransitionsInFlight],
  );

  const clearCenterTransitionInFlight = useCallback(
    (provider: AIProvider, generation?: number) => {
      if (generation !== undefined && centerTransitionGenerations.current.get(provider) !== generation) return;
      if (!centerTransitionGenerations.current.delete(provider)) return;
      publishCenterTransitionsInFlight();
    },
    [publishCenterTransitionsInFlight],
  );

  const clearUserHiddenProvider = useCallback((provider: AIProvider) => {
    setUserHidden((current) => {
      if (!current.has(provider)) {
        userHiddenRef.current = current;
        return current;
      }
      const copy = new Set(current);
      copy.delete(provider);
      userHiddenRef.current = copy;
      return copy;
    });
  }, []);

  const waitForProviderPresentationBounds = useCallback(
    (provider: AIProvider, state: WebviewPresentationState, generation: number): Promise<DOMRectReadOnly | undefined> =>
      waitForPresentationTargetBounds({
        getBounds: () => boundsForPresentationTarget(provider, state),
        waitFrame: nextAnimationFrame,
        shouldContinue: () =>
          presentationTransitionCurrent(provider, state, generation) &&
          (state !== 'center' || (centerSurfaceRef.current === 'native' && !overlayGuardOpenRef.current)),
      }),
    [boundsForPresentationTarget, presentationTransitionCurrent],
  );

  const openProvider = useCallback(async (provider: AIProvider) => {
    const rect = fallbackBoundsForProvider(provider);
    resetProviderBootState(provider);
    await host.provider.open(provider, rect);
  }, [fallbackBoundsForProvider]);

  const ensureProviderLoadedHidden = useCallback(
    async (provider: AIProvider, bounds: DOMRectReadOnly, shouldContinue: () => boolean = () => true) => {
      if (!shouldContinue()) return;
      if (statesRef.current[provider].webview !== 'loaded') {
        resetProviderBootState(provider);
        await host.provider.open(provider, bounds);
      }
      if (!shouldContinue()) return;
      await host.provider.park(provider, bounds);
    },
    [],
  );

  const restoreProvider = useCallback(
    async (provider: AIProvider) => {
      const target = presentationRef.current[provider];
      void host.dev.trace(`restore ${provider} target=${target} webview=${statesRef.current[provider].webview}`);
      if (target === 'chip') return;
      if (target === 'side') {
        await ensureProviderLoadedHidden(
          provider,
          hiddenProviderLoadBounds(),
          () => presentationRef.current[provider] === 'side',
        );
        return;
      }
      if (target === 'center' && centerSurfaceRef.current === 'text') {
        await ensureProviderLoadedHidden(
          provider,
          hiddenProviderLoadBounds(),
          () => presentationRef.current[provider] === 'center' && centerSurfaceRef.current === 'text',
        );
        return;
      }
      await openProvider(provider);
    },
    [ensureProviderLoadedHidden, openProvider],
  );

  // Restore is complete only when no provider is waiting and none is still opening. Marking it
  // complete when the first restore settled let the openProviders save run mid-startup, writing
  // only the providers loaded so far; a provider still opening (or slow to load) was then dropped
  // from settings for good.
  const restoresInFlight = useRef(0);
  const startRestore = useCallback(
    (provider: AIProvider) => {
      pendingRestore.current.delete(provider);
      restoresInFlight.current += 1;
      void restoreProvider(provider).finally(() => {
        restoresInFlight.current -= 1;
        if (pendingRestore.current.size === 0 && restoresInFlight.current === 0) setInitialRestoreComplete(true);
      });
    },
    [restoreProvider],
  );

  const syncBounds = useCallback(async (provider: AIProvider) => {
    if (statesRef.current[provider].webview !== 'loaded') return;
    const shouldPaintCenter =
      presentationRef.current[provider] === 'center' &&
      centerSurfaceRef.current === 'native' &&
      !userHiddenRef.current.has(provider) &&
      !stageCollapsedRef.current &&
      !overlayGuardOpenRef.current;
    if (!shouldPaintCenter) {
      await host.provider.park(provider, hiddenProviderLoadBounds());
      return;
    }
    const rect = boundsForProvider(provider);
    if (!rect) return;
    await host.layout.setBounds(provider, rect);
  }, [boundsForProvider]);

  const syncAllBounds = useCallback(() => {
    for (const provider of PROVIDERS) {
      void syncBounds(provider);
    }
  }, [syncBounds]);

  const driveCenteredProviderToStage = useCallback(async (provider: AIProvider) => {
    if (centerSurfaceRef.current !== 'native') return;
    if (stageCollapsedRef.current) return;
    // overlay(設定、preflight 等)開啟時 guard 已 hide webview；此處若照常把
    // bounds 推回舞台，syncBounds 的 park→show 會讓 webview 重新蓋在 overlay 上。
    if (overlayGuardOpenRef.current) return;
    await driveCenteredProviderToStageCommand({
      provider,
      presentation: presentationRef.current[provider],
      webview: statesRef.current[provider].webview,
      bounds: centerStageRef.current?.getBoundingClientRect(),
      setBounds: host.layout.setBounds,
    });
  }, []);

  const setPaneRef = useCallback(
    (provider: AIProvider, el: HTMLElement | null) => {
      paneRefs.current[provider] = el;
      if (!el) return;
      void syncBounds(provider);
      if (pendingRestore.current.has(provider)) startRestore(provider);
    },
    [startRestore, syncBounds],
  );

  const resyncNativeBounds = useCallback(() => {
    syncAllBounds();
    if (centeredProvider && centerSurfaceRef.current === 'native') void driveCenteredProviderToStage(centeredProvider);
  }, [centeredProvider, driveCenteredProviderToStage, syncAllBounds]);

  // FocusPane 面板在極端小視窗下允許捲動；捲動不會觸發 ResizeObserver（尺寸沒變，只是位置變了），
  // 靠這個 onScroll 立即重新同步原生 webview 座標，而不是只依賴既有的 2.5s 輪詢 fallback。
  const handleFocusPaneScroll = useMemo(() => throttleWithFrame(resyncNativeBounds), [resyncNativeBounds]);

  const updateScrollFocusedProvider = useCallback(() => {
    const container = transcriptRef.current;
    if (!container) return;
    const provider = findScrollActiveProvider(container);
    setScrollFocusedProvider((current) => (current === provider ? current : provider));
  }, []);

  // 訊息面板捲動時，換左側對應 chip 反白，讓長回應也能看得出是哪個 AI 講的。
  const handleTranscriptScroll = useMemo(() => throttleWithFrame(updateScrollFocusedProvider), [updateScrollFocusedProvider]);

  useEffect(() => {
    handleTranscriptScroll();
  }, [messages, handleTranscriptScroll]);

  useEffect(() => {
    const container = transcriptRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(handleTranscriptScroll);
    observer.observe(container);
    return () => observer.disconnect();
  }, [handleTranscriptScroll]);

  const setCenterStageRef = useCallback(
    (el: HTMLDivElement | null) => {
      centerStageRef.current = el;
      if (!el) return;
      const provider = centerPresentationProvider(presentationRef.current);
      if (!provider) return;
      if (centerSurfaceRef.current === 'native') void syncBounds(provider);
      if (pendingRestore.current.has(provider)) startRestore(provider);
    },
    [startRestore, syncBounds],
  );

  useEffect(() => {
    if (!settingsLoaded || initialRestoreComplete || pendingRestore.current.size === 0) return;

    for (const provider of Array.from(pendingRestore.current)) {
      const state = presentation[provider];
      if (state === 'chip') {
        pendingRestore.current.delete(provider);
        continue;
      }
      const hasPlaceholder = state === 'center' ? Boolean(centerStageRef.current) : Boolean(paneRefs.current[provider]);
      if (!hasPlaceholder) continue;
      startRestore(provider);
    }

    if (pendingRestore.current.size === 0 && restoresInFlight.current === 0) setInitialRestoreComplete(true);
  }, [centeredProvider, initialRestoreComplete, presentation, settingsLoaded, startRestore]);

  const persistPresentation = useCallback(
    async (next: PresentationByProvider) => {
      presentationRef.current = next;
      setPresentation(next);
      await persistSettingsPatch({ presentation: next });
      if (presentationRef.current !== next) {
        await writeSettings(settingsRef.current);
      }
    },
    [persistSettingsPatch, writeSettings],
  );

  const hideCenterSiblingsForTransition = useCallback(
    async (provider: AIProvider, generation: number) => {
      if (centerSurfaceRef.current !== 'native') return;
      const previous = centerHiddenRef.current;
      const next = new Set(
        centerHiddenProviders(
          presentationRef.current,
          statesRef.current,
          userHiddenRef.current,
          PROVIDERS,
          centerTransitionsInFlightRef.current,
        ),
      );
      const snapshot = () => ({
        states: statesRef.current,
        presentation: presentationRef.current,
        userHidden: userHiddenRef.current,
        overlayGuardOpen: overlayGuardOpenRef.current,
      });
      const shouldContinueNative = () => presentationTransitionCurrent(provider, 'center', generation) && centerSurfaceRef.current === 'native';

      await applyCenterHiddenCommands({
        host: presentationHost,
        previousHidden: previous,
        nextHidden: next,
        snapshot,
        shouldContinue: shouldContinueNative,
        restoreRemoved: false,
      });

      if (shouldContinueNative() && !providerSetEquals(previous, next)) {
        centerHiddenRef.current = next;
        setCenterHidden(next);
      } else if (centerSurfaceRef.current !== 'native') {
        await applyCenterHiddenCommands({
          host: presentationHost,
          previousHidden: next,
          nextHidden: new Set(),
          snapshot,
          shouldContinue: () => centerSurfaceRef.current !== 'native',
        });
      }
    },
    [presentationTransitionCurrent],
  );

  const changeProviderPresentation = useCallback(
    async (provider: AIProvider, state: WebviewPresentationState) => {
      if (!activeProvidersForStandby(settingsRef.current.standbyProvider).includes(provider)) return;
      const generation = beginPresentationTransition(provider);
      const next = setProviderPresentation(presentationRef.current, provider, state);
      if (state === 'center') startCenterTransitionInFlight(provider, generation);
      else clearCenterTransitionInFlight(provider);

      await persistPresentation(next);
      clearUserHiddenProvider(provider);

      if (state === 'chip') {
        await applyPresentationTransitionCommand({
          host: presentationHost,
          provider,
          state,
          bounds: new DOMRect(0, 0, 0, 0),
          webview: statesRef.current[provider].webview,
          currentWebview: () => statesRef.current[provider].webview,
          shouldContinue: () => presentationTransitionCurrent(provider, state, generation),
        });
        if (presentationTransitionCurrent(provider, state, generation)) resetProviderBootState(provider);
        return;
      }

      const ensureTextCenterLoadedHidden = async () => {
        try {
          await ensureProviderLoadedHidden(
            provider,
            hiddenProviderLoadBounds(),
            () => presentationTransitionCurrent(provider, 'center', generation) && centerSurfaceRef.current === 'text',
          );
        } catch (error) {
          clearCenterTransitionInFlight(provider, generation);
          throw error;
        }
      };

      if (state === 'center' && centerSurfaceRef.current !== 'native') {
        await ensureTextCenterLoadedHidden();
        return;
      }

      const bounds = await waitForProviderPresentationBounds(provider, state, generation);
      if (!bounds) {
        if (state === 'center' && centerSurfaceRef.current === 'text') {
          await ensureTextCenterLoadedHidden();
        } else if (state === 'center') {
          clearCenterTransitionInFlight(provider, generation);
        }
        return;
      }

      if (state === 'center' && centerSurfaceRef.current !== 'native') {
        await ensureTextCenterLoadedHidden();
        return;
      }

      if (state === 'center') await hideCenterSiblingsForTransition(provider, generation);
      if (!presentationTransitionCurrent(provider, state, generation)) return;

      try {
        const shouldContinue = () =>
          presentationTransitionCurrent(provider, state, generation) &&
          (state !== 'center' || (centerSurfaceRef.current === 'native' && !overlayGuardOpenRef.current && !userHiddenRef.current.has(provider)));
        if (statesRef.current[provider].webview !== 'loaded') resetProviderBootState(provider);
        await applyPresentationTransitionCommand({
          host: presentationHost,
          provider,
          state,
          bounds,
          webview: statesRef.current[provider].webview,
          currentWebview: () => statesRef.current[provider].webview,
          shouldContinue,
        });
        if (state === 'center' && !shouldContinue() && statesRef.current[provider].webview === 'loaded') {
          await host.provider.park(provider, hiddenProviderLoadBounds());
        }
      } catch (error) {
        if (state === 'center') clearCenterTransitionInFlight(provider, generation);
        throw error;
      }
    },
    [
      beginPresentationTransition,
      clearCenterTransitionInFlight,
      clearUserHiddenProvider,
      ensureProviderLoadedHidden,
      hideCenterSiblingsForTransition,
      persistPresentation,
      presentationTransitionCurrent,
      startCenterTransitionInFlight,
      waitForProviderPresentationBounds,
    ],
  );

  useEffect(() => {
    changeProviderPresentationRef.current = changeProviderPresentation;
  }, [changeProviderPresentation]);

  const forceProviderNativeCenter = useCallback(
    async (provider: AIProvider) => {
      if (!activeProvidersForStandby(settingsRef.current.standbyProvider).includes(provider)) {
        throw new Error(`${provider} is configured as the standby provider`);
      }
      forcedNativeCenterProviderRef.current = provider;
      setCenterSurfaceMode('native');
      markManualFocusControl(provider);
      try {
        await changeProviderPresentationRef.current(provider, 'center');
      } finally {
        if (centerPresentationProvider(presentationRef.current) === provider) {
          setCenterSurfaceMode('native');
        } else if (forcedNativeCenterProviderRef.current === provider) {
          forcedNativeCenterProviderRef.current = undefined;
        }
      }
    },
    [markManualFocusControl, setCenterSurfaceMode],
  );

  const changeProviderPresentationManually = useCallback(
    async (provider: AIProvider, state: WebviewPresentationState) => {
      markManualFocusControl(provider);
      await changeProviderPresentation(provider, state);
    },
    [changeProviderPresentation, markManualFocusControl],
  );

  const autoFocusRunCandidate = useCallback((candidate: AIProvider | undefined) => {
    if (!candidate) return;
    const now = Date.now();
    const refreshedLock = refreshManualLockOnRoleAssignment(manualFocusLockRef.current, now, {
      idlePaused: manualFocusIdlePausedRef.current,
    });
    setManualFocusLock(refreshedLock);
    const manualLock = refreshedLock ?? pointerDebounceLock(manualFocusPointerDownRef.current, now);
    if (
      shouldAutoFocus({
        autoFollowEnabled: autoFollowEnabledRef.current,
        manualLock,
        candidate,
        centered: centerPresentationProvider(presentationRef.current),
      })
    ) {
      void changeProviderPresentationRef.current(candidate, 'center');
    }
  }, [setManualFocusLock]);

  useEffect(() => {
    const nativeCenterSurface = centerSurfaceRef.current === 'native';
    const next = presentationHiddenProvidersForCenterSurface({
      centerSurface: nativeCenterSurface ? 'native' : 'text',
      presentation,
      states,
      userHidden,
      providers: PROVIDERS,
      centerTransitionsInFlight,
    });
    const previous = centerHiddenRef.current;
    const centered = centerPresentationProvider(presentation);
    const snapshot = () => ({
      states: statesRef.current,
      presentation: presentationRef.current,
      userHidden: userHiddenRef.current,
      overlayGuardOpen: overlayGuardOpenRef.current,
    });

    if (centered && states[centered].webview === 'loaded') {
      if (nativeCenterSurface) {
        const bounds = nonEmptyRect(centerStageRef.current?.getBoundingClientRect());
        if (bounds) {
          const shouldPaintCenter = () =>
            presentationRef.current[centered] === 'center' &&
            centerSurfaceRef.current === 'native' &&
            !userHiddenRef.current.has(centered) &&
            !overlayGuardOpenRef.current;
          void (async () => {
            await applyPresentationTransitionCommand({
              host: presentationHost,
              provider: centered,
              state: 'center',
              bounds,
              webview: statesRef.current[centered].webview,
              currentWebview: () => statesRef.current[centered].webview,
              shouldContinue: shouldPaintCenter,
            });
            if (!shouldPaintCenter()) {
              if (presentationRef.current[centered] === 'center' && statesRef.current[centered].webview === 'loaded') {
                await host.provider.park(centered, hiddenProviderLoadBounds());
              }
              return;
            }
            await applyCenterStageCommand({
              host: presentationHost,
              provider: centered,
              bounds,
              overlappingProviders: Array.from(next),
              currentWebview: (candidate) => statesRef.current[candidate].webview,
              shouldContinue: () => presentationRef.current[centered] === 'center' && centerSurfaceRef.current === 'native',
            });
            if (centerSurfaceRef.current !== 'native') {
              if (presentationRef.current[centered] === 'center' && statesRef.current[centered].webview === 'loaded') {
                await host.provider.park(centered, hiddenProviderLoadBounds());
              }
              await applyCenterHiddenCommands({
                host: presentationHost,
                previousHidden: next,
                nextHidden: new Set(),
                snapshot,
                shouldContinue: () => centerSurfaceRef.current !== 'native',
              });
            }
          })();
        }
      }
    }

    void applyCenterHiddenCommands({
      host: presentationHost,
      previousHidden: previous,
      nextHidden: next,
      snapshot,
    });

    if (!providerSetEquals(previous, next)) {
      centerHiddenRef.current = next;
      setCenterHidden(next);
    }
  }, [centerSurface, centerTransitionsInFlight, presentation, states, userHidden]);

  useEffect(() => {
    for (const provider of Array.from(centerTransitionsInFlight)) {
      if (presentation[provider] !== 'center' || states[provider].webview === 'loaded') {
        clearCenterTransitionInFlight(provider);
      }
    }
  }, [centerTransitionsInFlight, clearCenterTransitionInFlight, presentation, states]);

  useEffect(() => {
    if (
      !settingsLoaded ||
      !connectionSnapshotLoaded ||
      !initialRestoreComplete ||
      settingsOpen ||
      openProviders.join('|') === settingsRef.current.openProviders.join('|')
    ) {
      return;
    }
    void host.dev.trace(`persist openProviders=${openProviders.join(",")}`);
    void persistSettingsPatch({ openProviders });
  }, [connectionSnapshotLoaded, initialRestoreComplete, openProviders, persistSettingsPatch, settingsLoaded, settingsOpen]);

  useEffect(() => {
    const onResize = () => {
      const containerWidth = gridRef.current?.getBoundingClientRect().width ?? window.innerWidth;
      // Only a change of window size rescales; this also runs on a timer and when the sidebar moves.
      const previous = lastLayoutWidthsRef.current;
      const windowResized = previous !== undefined && previous.window !== window.innerWidth;
      lastLayoutWidthsRef.current = { window: window.innerWidth, container: containerWidth };
      setFocusPaneWidth((current) =>
        clampFocusPaneWidth(
          windowResized ? scaleFocusPaneWidth(current, previous.container, containerWidth) : current,
          containerWidth,
        ),
      );
      resyncNativeBounds();
    };
    window.addEventListener('resize', onResize);

    const observers: ResizeObserver[] = [];
    if ('ResizeObserver' in window) {
      for (const provider of PROVIDERS) {
        const el = paneRefs.current[provider];
        if (!el) continue;
        const observer = new ResizeObserver(() => {
          void syncBounds(provider);
        });
        observer.observe(el);
        observers.push(observer);
      }
      if (centeredProvider && centerSurface === 'native' && centerStageRef.current) {
        const observer = new ResizeObserver(() => {
          void driveCenteredProviderToStage(centeredProvider);
        });
        observer.observe(centerStageRef.current);
        observers.push(observer);
      }
    }

    const timer = window.setInterval(onResize, 2500);
    onResize();
    return () => {
      window.removeEventListener('resize', onResize);
      window.clearInterval(timer);
      for (const observer of observers) observer.disconnect();
    };
  }, [centerSurface, centeredProvider, driveCenteredProviderToStage, resyncNativeBounds, syncBounds]);

  // The conversation column has a 520px floor it cannot go below, so an empty transcript squeezes
  // the setup column beside it at exactly the moment there is most to set up. Give the width back
  // until there is either a conversation or a provider that can receive one. The composer it takes
  // with it is disabled in that state anyway, and the column returns the moment sending is possible,
  // so this can never strand anyone with nowhere to type.
  const conversationCollapsed =
    messages.length === 0 && !(Object.keys(states) as AIProvider[]).some((provider) => isSendable(states[provider]));

  useEffect(() => {
    syncAllBounds();
  }, [conversationCollapsed, focusPaneWidth, sidebarWidth, presentation, syncAllBounds]);

  useEffect(() => {
    const container = transcriptRef.current;
    if (!container) return;
    const sessionChanged = transcriptSessionRef.current !== activeSessionId;
    const latestMessage = messages[messages.length - 1];
    const userSentMessage =
      latestMessage?.role === 'user' && transcriptLastMessageIdRef.current !== latestMessage.id;
    transcriptSessionRef.current = activeSessionId;
    transcriptLastMessageIdRef.current = latestMessage?.id;
    if (sessionChanged || userSentMessage) transcriptStickToEndRef.current = true;
    if (transcriptStickToEndRef.current) scrollTranscriptToEnd(container);
  }, [activeSessionId, messages]);

  // 收合／展開都要立刻動到原生 webview：收合時舞台沒有錨點元素，webview 會留在原位蓋住下方。
  useEffect(() => {
    if (centeredProvider) void syncBounds(centeredProvider);
  }, [centeredProvider, stageCollapsed, syncBounds]);

  // Centring another provider is a request to look at it, so it never lands inside a collapsed stage.
  useEffect(() => {
    setStageCollapsed(false);
  }, [centeredProvider]);

  // overlay 關閉後立即把置中的 webview 推回舞台，不等 2.5 秒的定時同步。
  useEffect(() => {
    if (overlayGuardOpen) return;
    if (centeredProvider && centerSurfaceRef.current === 'native') void driveCenteredProviderToStage(centeredProvider);
  }, [overlayGuardOpen, centeredProvider, driveCenteredProviderToStage]);

  const appendWorkflowQuestion = useCallback((snapshot: Parameters<typeof snapshotQuestionMessage>[0]) => {
    const message = snapshotQuestionMessage(snapshot);
    // Keep accepted questions visible, but out of restored prompts until dispatch.
    setMessages((current) => [...current, { ...message, final: false }]);
  }, []);

  const onSnapshotSaveFailed = useCallback((reason: 'too-large' | 'write-failed') => {
    const key = reason === 'too-large' ? 'replay.saveTooLarge' : 'replay.saveFailed';
    setShareNotice({ kind: 'error', text: translateKey(key, localeRef.current) });
  }, []);

  useEffect(() => onFirstDispatch(() => {
    const snapshot = getCurrentSnapshot();
    if (!snapshot) return;
    const id = `user-${snapshot.snapshotId}`;
    setMessages((current) => current.map((bubble) => bubble.id === id ? { ...bubble, final: true } : bubble));
  }), []);

  const executeSend = async (
    trimmed: string, snapshotId: string, workflowTargets: AIProvider[] | undefined, skippedTargets: AIProvider[], isCurrent: () => boolean,
    images: readonly string[],
  ) => {
    const brainstorm = presetId === 'brainstorm';
    const previousWorkflowExecution = workflowExecutionTailRef.current;
    let releaseWorkflowExecution = () => {};
    workflowExecutionTailRef.current = new Promise<void>((resolve) => {
      releaseWorkflowExecution = resolve;
    });
    await previousWorkflowExecution;
    try {
      if (!isCurrent()) return;
      if (mode === 'free') {
        const brainstormRoles = brainstorm ? defaultRolesForPreset(mode, presetId, settingsRef.current.modeRoles) : undefined;
        autoFocusRunCandidate(brainstormRoles ? seatedProviders(brainstormRoles)[0] : workflowTargets?.[0]);
      }
      const replayContext =
        replayContextSessionRef.current?.sessionId === activeSessionId ? replayContextSessionRef.current : undefined;
      setProcessTrace(createProcessTrace(mode, workflowTargets ?? [], localeRef.current, presetId, skippedTargets));
      const workflowStartedAt = Date.now();
      const snapshotSettings = settingsRef.current;
      const workflowRoles = defaultRolesForPreset(mode, presetId, snapshotSettings.modeRoles);
      recordEventLog(eventFromWorkflowStart(mode, trimmed.length, workflowTargets?.length));
      // Set here rather than passed down: the images belong to the run, and every layer between
      // this call and the send would otherwise carry a parameter it does nothing with.
      setRunImages(images);
      const result = await runWorkflow({
        isCurrent,
        text: trimmed,
        context: replayContext?.context,
        pendingContextProviders: replayContext?.pending,
        mode,
        presetId,
        roles: workflowRoles,
        targets: workflowTargets,
        activeProviders: activeProvidersForStandby(snapshotSettings.standbyProvider),
        standbyProvider: snapshotSettings.standbyProvider,
        locale: localeRef.current,
        snapshotId,
        onSnapshotRecorded: (recordedId) => {
          snapshotOriginRef.current = { snapshotId: recordedId, sessionId: activeSessionId, messageId: `user-${snapshotId}` };
        },
        snapshotPersistence: snapshotSettings.snapshotPersistence,
        onSnapshotSaveFailed,
        snapshotRedactionTier: snapshotSettings.snapshotRedactionTier,
        responseLanguagePolicy: createResponseLanguagePolicy(snapshotSettings.responseLanguage, localeRef.current),
      });
      if (!isCurrent()) return;
      const blockedPreflight = preflightFromResult(mode, result, presetId);
      if (blockedPreflight) {
        recordEventLog(
          eventFromWorkflowPreflightBlocked(mode, blockedPreflight.result.unavailable.length + blockedPreflight.result.aliased.length),
        );
        setPreflight(blockedPreflight);
        setProcessTrace((current) => (current?.steps.length === 0 ? undefined : current));
      }
      recordEventLog(eventFromWorkflowSettled(mode, Date.now() - workflowStartedAt));
      setStepTimeout(undefined);
      setCheckpoint(undefined);
      setCheckpointDraft('');
      finalizeInterruptedResponses();
      clearRunImages();
      setIsProcessing(processingAfterSettle());
    } finally {
      releaseWorkflowExecution();
    }
  };

  const prepareProviderSessions = async (participants: AIProvider[], isCurrent: () => boolean): Promise<boolean> => {
    const providersToFreshen = pendingProviderSessionResets(
      pendingProviderResetRef.current,
      participants,
      (provider) => statesRef.current[provider].webview === 'loaded',
    );
    if (providersToFreshen.length > 0) {
      setWorkflowStatus(translate('input.preparingSession'));
      try {
        await ensureFreshProviderSessions(providersToFreshen, {
          // The provider may start the new chat in-page now, keeping its document and bootId.
          // Clearing the boot state there would re-deliver outbox entries already consumed.
          resetBootState: resetProviderPullState,
          newSession: (provider) => host.provider.newSession(provider),
        });
        if (!isCurrent()) return false;
        for (const provider of providersToFreshen) pendingProviderResetRef.current.delete(provider);
        // 重置後頁面重新導航，login 狀態要等下一輪 STATUS_REPORT 才回穩；
        // 不等的話 fan-out 目標會被暫時性的 logged_out/blocked 誤過濾掉。
        await waitForProvidersSendable(
          providersToFreshen,
          () => statesRef.current,
          undefined,
          undefined,
          () => !isCurrent(),
        );
        if (!isCurrent()) return false;
        setWorkflowStatus('');
      } catch (reason) {
        if (!isCurrent()) return false;
        const resetError = reason instanceof ProviderSessionResetError ? reason : undefined;
        for (const provider of resetError?.completedProviders ?? []) pendingProviderResetRef.current.delete(provider);
        const failures = resetError?.failures ?? providersToFreshen.map((provider) => ({ provider, reason }));
        for (const failure of failures) {
          recordEventLog({
            kind: 'workflow-error',
            provider: failure.provider,
            summary: `${AI_PROVIDERS[failure.provider].name} session restore reset failed`,
            detail: { failure: failure.reason instanceof Error ? failure.reason.message : String(failure.reason) },
          });
        }
        setWorkflowStatus(translate('input.sessionResetFailed'));
        setIsProcessing(false);
        return false;
      }
    }

    return true;
  };

  const send = async (trimmed: string, images: readonly string[] = []): Promise<boolean> => {
    if ((!trimmed && images.length === 0) || currentSessionRef.current !== activeSessionId) return false;
    // Claim the controls before any reset, preflight or previous run can settle.
    const generation = ++workflowExecutionGenerationRef.current;
    const isCurrent = () => generation === workflowExecutionGenerationRef.current && currentSessionRef.current === activeSessionId;
    setIsProcessing(processingAfterSend());
    const brainstorm = presetId === 'brainstorm';
    const serialMode = isSerialMode(mode) ? mode as Exclude<ChatMode, 'free'> : undefined;
    const modeRoles = settingsRef.current.modeRoles;
    const workflowRoles = brainstorm
      ? defaultRolesForPreset(mode, presetId, modeRoles)
      : serialMode
        ? defaultRolesForPreset(serialMode, undefined, modeRoles)
        : undefined;
    const participants = workflowRoles
      ? seatedProvidersForPreset(
          mode,
          presetId,
          modeRoles,
          statesRef.current,
          activeProvidersForStandby(settingsRef.current.standbyProvider),
          settingsRef.current.standbyProvider,
        ) ?? []
      : freeModeTargets(targets, statesRef.current);

    if (!(await prepareProviderSessions(participants, isCurrent)) || !isCurrent()) return false;

    const serialGraph = brainstorm ? workflowGraphs.brainstorm : serialMode ? workflowGraphs[serialMode] : undefined;
    if (serialGraph) {
      try {
        const result = await preflightGraph(
          serialGraph,
          workflowRoles,
          activeProvidersForStandby(settingsRef.current.standbyProvider),
          settingsRef.current.standbyProvider,
        );
        if (!isCurrent()) return false;
        if (!result.ok) {
          recordEventLog(eventFromWorkflowPreflightBlocked(mode, result.unavailable.length + result.aliased.length));
          setPreflight({ mode: brainstorm ? 'brainstorm' : serialMode!, result });
          setIsProcessing(false);
          return false;
        }
      } catch {
        if (!isCurrent()) return false;
        setWorkflowStatus(translate('input.sendFailed'));
        setIsProcessing(false);
        return false;
      }
    }

    // A selected provider can become ready while another provider resets.
    // Leave it pending for its own reset before sharing this conversation.
    const readyTargets = serialGraph ? undefined : freeModeTargets(targets, statesRef.current);
    const skippedTargets = readyTargets?.filter((provider) => pendingProviderResetRef.current.has(provider)) ?? [];
    const workflowTargets = readyTargets?.filter((provider) => !skippedTargets.includes(provider));
    if (workflowTargets?.length === 0) {
      if (skippedTargets.length) setProcessTrace(createProcessTrace(mode, [], localeRef.current, presetId, skippedTargets));
      setWorkflowStatus(translate('input.sendFailed'));
      setIsProcessing(false);
      return false;
    }

    // Save the finished turn on its own first: a follow-up that exceeds the quota must not cost it its place.
    pendingConversationSave.current?.();
    // The composer clears on acceptance, even if Stop cancels this send in the queue.
    const snapshotId = createLinkedSnapshotId();
    appendWorkflowQuestion({ snapshotId, userQuestion: { text: trimmed } });
    void executeSend(trimmed, snapshotId, workflowTargets, skippedTargets, isCurrent, images);
    return true;
  };

  const dismissStartupSessionCheckpoint = useCallback(() => {
    setSessionCheckpointNotice(undefined);
    void clearStartupSessionCheckpointNotice();
  }, []);

  const replayStartupSessionCheckpoint = useCallback(() => {
    if (!sessionCheckpointNotice?.replaySnapshot) return;
    const source: ReplaySource = {
      kind: 'stored',
      snapshotId: sessionCheckpointNotice.replaySnapshot.id,
      info: sessionCheckpointNotice.replaySnapshot,
      checkpoint: sessionCheckpointNotice.checkpoint,
    };
    setReplayDrawerOpen(true);
    setSessionCheckpointReplayBusy(true);
    const replay = replayPanelRef.current?.startReplay(source);
    if (replay) {
      void replay.finally(() => setSessionCheckpointReplayBusy(false));
    } else {
      setSessionCheckpointReplayBusy(false);
    }
  }, [sessionCheckpointNotice]);

  const cancelWorkflow = useCallback(() => {
    workflowExecutionGenerationRef.current += 1;
    publishBridgeMessage({ v: 1, action: 'CANCEL_WORKFLOW', transport: 'local' });
    setManualFocusLock(undefined);
    setIsProcessing(false);
    setWorkflowStatus('');
    setStepTimeout(undefined);
    setCheckpoint(undefined);
    setCheckpointDraft('');
    finalizeInterruptedResponses();
    clearRunImages();
    setProcessTrace((current) => (current ? settleProcessTrace(current) : current));
  }, [finalizeInterruptedResponses, setManualFocusLock]);

  const startNewConversation = useCallback(() => {
    if (isProcessing) cancelWorkflow();
    const now = Date.now();
    const transition = beginNewConversationSession({
      sessions,
      activeSessionId,
      messages: conversationMessages(messages),
      mode,
      presetId: conversationPresetId(presetId, mode),
      now,
    });
    pendingConversationSave.current = undefined; // The transition already archives the outgoing turn.
    setSessions(persistConversationSessions(transition.sessions, transition.active.id));
    currentSessionRef.current = transition.active.id;
    setActiveSessionId(transition.active.id);
    replayContextSessionRef.current = undefined;
    setMessages([]);
    setPresetDetailsId(undefined);
    setWorkflowStatus('');
    setProcessTrace(undefined);
    setReplayDrawerOpen(false);
    // A manual expand outlives the conversation it was opened for, and the mode shelf stays hidden
    // behind it -- so a fresh, empty conversation would open with no way to pick a mode.
    setStageExpand('none');
    setTargetSelection({ targets: [...activeProviders], defaultsInitialized: true, userTouched: false });
    activeResponses.current.clear();
    nativeResponses.current.clear();
    const providersToClear = activeProviders.filter((provider) => statesRef.current[provider].webview === 'loaded');
    pendingProviderResetRef.current = new Set(providersToClear);
    // Clear the provider panes now instead of at the next send. They stay in the pending set
    // until the fresh pages are sendable again, so a send during the reload still waits for them.
    void ensureFreshProviderSessions(providersToClear, {
      resetBootState: resetProviderPullState,
      newSession: (provider) => host.provider.newSession(provider),
    })
      .then(() => waitForProvidersSendable(providersToClear, () => statesRef.current))
      .then(() => {
        for (const provider of providersToClear) pendingProviderResetRef.current.delete(provider);
      })
      .catch(() => undefined);
  }, [activeProviders, activeSessionId, cancelWorkflow, isProcessing, messages, mode, presetId, sessions]);

  // Once per launch, on the setting as loaded. A failed request stays silent: the manual check in
  // Settings is where a network error gets reported.
  const startupUpdateCheckedRef = useRef(false);
  useEffect(() => {
    if (!settingsLoaded || startupUpdateCheckedRef.current) return;
    startupUpdateCheckedRef.current = true;
    if (!appSettings.checkUpdatesOnStartup) return;
    void (async () => {
      const currentVersion = await host.app.version().catch(() => '');
      if (!currentVersion || isLocalBuild(currentVersion)) return;
      const latest = await fetchLatestRelease();
      if (!latest || !compareVersions(currentVersion, latest.tagName)) return;
      // "Skip this version" silences only this tag; the next release is offered as usual.
      if (isSkippedVersion(appSettings.skippedUpdateVersion, latest.tagName)) return;
      // The notice goes up either way: it stays if the user picks "Later" in the install's dialog,
      // and an install that fails has to say so rather than look like nothing was found.
      setStartupUpdate({ tagName: latest.tagName });
      const lane = appSettings.autoUpdateOnStartup ? selfUpdateLane(appSettings, latest) : undefined;
      if (!lane) return;
      try {
        const prompt = updatePrompt(lane, currentVersion, latest.tagName, (key) => translateKey(key, localeRef.current));
        const answer =
          lane.kind === 'portable'
            ? await host.app.portableUpdate(lane.url, prompt)
            : await host.app.installerUpdate(lane.url, prompt);
        if (answer === 'skip') await skipUpdateVersion(latest.tagName);
      } catch (reason) {
        setStartupUpdate({
          tagName: latest.tagName,
          error: `${translateKey('settings.portableUpdateFailed', localeRef.current)} ${reason instanceof Error ? reason.message : String(reason)}`,
        });
      }
    })();
  }, [appSettings, settingsLoaded, skipUpdateVersion]);

  const autoNewConversationAppliedRef = useRef(false);
  useEffect(() => {
    if (!settingsLoaded || autoNewConversationAppliedRef.current) return;
    autoNewConversationAppliedRef.current = true;
    if (appSettings.autoNewConversationOnStart) {
      startNewConversation();
      const restoredPreset = loadWorkflowPreset();
      if (restoredPreset) {
        const preset = presetForId(restoredPreset);
        setMode(preset.graphId);
        setPresetId(preset.id);
      }
      const restored = loadFreeTargetSelection(PROVIDERS);
      if (restored?.userTouched && restored.targets.length > 0) {
        setTargetSelection({ targets: restored.targets, defaultsInitialized: true, userTouched: true });
      }
    }
  }, [appSettings.autoNewConversationOnStart, settingsLoaded, startNewConversation]);

  const selectConversationSession = useCallback(
    (session: ConversationSession) => {
      if (isProcessing || session.id === activeSessionId) return;
      pendingConversationSave.current?.([session.id]);
      currentSessionRef.current = session.id;
      setActiveSessionId(session.id);
      replayContextSessionRef.current = restoredContext(session);
      setMessages(bubblesFromSession(session));
      setMode(session.mode);
      setPresetId(session.presetId ?? session.mode);
      setPresetDetailsId(undefined);
      setWorkflowStatus('');
      setProcessTrace(undefined);
      setReplayDrawerOpen(false);
      setTargetSelection({ targets: [...activeProviders], defaultsInitialized: true, userTouched: false });
      activeResponses.current.clear();
      nativeResponses.current.clear();
      // 切換歷史只換本地畫面，保留 provider webview 原連線（不重連）讓使用者能繼續瀏覽；
      // 遠端 thread 仍屬於前一個 session，真正送出前 executeSend 會先建立乾淨 provider session。
      pendingProviderResetRef.current = new Set(
        activeProviders.filter((provider) => statesRef.current[provider].webview === 'loaded'),
      );
    },
    [activeProviders, activeSessionId, isProcessing],
  );

  const deleteConversationSession = useCallback(
    (session: ConversationSession) => {
      if (isProcessing) return;
      const remaining = removeConversationSession(sessions, session.id);
      if (session.id !== activeSessionId) {
        setSessions(persistConversationSessions(remaining, activeSessionId));
        return;
      }

      pendingConversationSave.current = undefined; // Do not restore the deleted conversation.
      const nextActive = remaining[0] ?? createConversationSession();
      const next = upsertConversationSession(remaining, nextActive);
      setSessions(persistConversationSessions(next, nextActive.id));
      selectConversationSession(nextActive);
    },
    [activeSessionId, isProcessing, selectConversationSession, sessions],
  );

  // The conversation as a file, for whoever needs it: either export button, or an action that asked
  // for the conversation as markdown.
  const conversationDocument = async (format: 'md' | 'html') => {
    const now = new Date();
    const appVersion = await getRuntimeAppVersion();
    const snapshot = matchingSnapshotForConversation(messages, getLastSnapshot(), activeSessionId, snapshotOriginRef.current);
    const exportPreset =
      presetId === 'brainstorm'
        ? {
            id: presetId,
            icon: '✨',
            name: translateKey('preset.brainstorm.displayName', localeRef.current),
          }
        : undefined;
    const provenance = { appVersion, snapshot, preset: exportPreset };
    const { content } =
      format === 'md'
        ? buildMarkdown(messages, mode, now, provenance)
        : await buildHtml(messages, mode, now, provenance, {
            key: translateKey('export.tableKeyColumn', localeRef.current),
            value: translateKey('export.tableValueColumn', localeRef.current),
          });
    // The name is stamped with when the CONVERSATION started, not when the button was pressed, so
    // exporting the same conversation twice rewrites one file instead of leaving a trail of copies
    // that differ only in their timestamp.
    const session = sessions.find((entry) => entry.id === activeSessionId);
    const startedAt = session?.createdAt;
    return {
      name: exportFilename(session?.title ?? '', startedAt === undefined ? now : new Date(startedAt), format),
      content,
    };
  };

  const conversationMarkdown = () => conversationDocument('md');

  const exportConversation = async (format: 'md' | 'html') => {
    if (messages.length === 0 || sharing) return;
    setSharing(true);
    try {
      const { name, content } = await conversationDocument(format);
      const saved = await host.share.exportMarkdown(name, content);
      if (saved) setShareNotice({ kind: 'ok', text: formatI18n(translateKey('share.exported', localeRef.current), { path: saved }) });
    } catch (reason) {
      recordEventLog({
        ts: Date.now(),
        kind: 'workflow-error',
        summary: translateKey('share.exportFailed', localeRef.current),
        detail: { operation: 'export', error: reason instanceof Error ? reason.message : String(reason) },
      });
      setShareNotice({ kind: 'error', text: translateKey('share.exportFailed', localeRef.current) });
    } finally {
      setSharing(false);
    }
  };

  // Runs one toolbar action. An action that asked for the run gets ONE run, not the history:
  // matchingSnapshotForConversation returns the snapshot only when it belongs to the question
  // currently on screen, so a stale snapshot from an earlier session cannot be handed over by
  // mistake. Without one in memory, the stored run of that same question stands in; it is already
  // on disk, so it needs no temporary copy. An action that did not ask for a run is a plain utility
  // and runs with no argument.
  const runCustomAction = async (action: CustomAction) => {
    if (sharing) return;
    const snapshot = action.payload === 'run' ? matchingSnapshotForConversation(messages, getLastSnapshot(), activeSessionId, snapshotOriginRef.current) : undefined;
    const runId = action.payload === 'run' ? (snapshot?.snapshotId ?? storedRunId) : undefined;
    if (action.payload === 'run' && !runId) {
      setShareNotice({ kind: 'error', text: translateKey('archive.noSnapshot', localeRef.current) });
      return;
    }
    const markdown = action.payload === 'markdown' ? await conversationMarkdown() : null;
    const confirmPrompt = action.confirm
      ? formatI18n(translateKey('archive.confirmMessage', localeRef.current), {
          script: action.script,
          snapshot: runId ?? translateKey('archive.noRunArgument', localeRef.current),
        })
      : undefined;
    setSharing(true);
    setShareNotice({ kind: 'ok', text: translateKey('archive.running', localeRef.current) });
    // With durable snapshots off there is no file for the script to read, so this run is written
    // just for the export and removed again in the finally: "off" is about what STAYS on disk, and
    // pressing the button is an explicit request to archive THIS run's text. Written at full-local
    // whatever the tier setting says, because the redacting tiers would archive placeholders and a
    // note holding "(no text)" is worth nothing. A file that is already there is left alone -- and
    // left behind, so a durable snapshot is never deleted by an export.
    // notes: snapshot_save prunes to the newest 50. Writing a temporary one can therefore drop the
    //        oldest durable snapshot. Give snapshot_save a no-prune flag if that ever bites.
    let temporary = false;
    try {
      if (snapshot && settingsRef.current.snapshotPersistence !== true) {
        temporary = (await host.snapshot.load(snapshot.snapshotId)) === null;
        if (temporary) await writeSnapshot(snapshot, 'full-local');
      }
      const detail = await host.share.runCustomAction(action.id, runId ?? null, markdown, confirmPrompt);
      // null means the confirmation was declined -- nothing ran, so say nothing rather than
      // leaving "正在存檔…" on screen as if it were still going.
      setShareNotice(
        detail === null
          ? undefined
          : {
              kind: 'ok',
              text: formatI18n(translateKey('archive.done', localeRef.current), { detail: detail || action.name }),
            },
      );
    } catch (reason) {
      const detail = reason instanceof Error ? reason.message : String(reason);
      recordEventLog({
        ts: Date.now(),
        kind: 'workflow-error',
        summary: translateKey('archive.failed', localeRef.current),
        detail: { operation: 'archive', error: detail },
      });
      setShareNotice({ kind: 'error', text: formatI18n(translateKey('archive.failed', localeRef.current), { detail }) });
    } finally {
      if (temporary && snapshot) await host.snapshot.delete(snapshot.snapshotId);
      setSharing(false);
    }
  };

  const reportProvider = useCallback(
    async (provider: AIProvider) => {
      if (reportBusy) return;
      setReportBusy(true);
      try {
        const raw = await host.adapter.reportBroken(provider);
        const digest = parseReportDigest(raw, provider);
        setReportPreview({ provider, digest, body: formatReportBody(digest) });
      } finally {
        setReportBusy(false);
      }
    },
    [reportBusy],
  );

  const openReportIssue = async () => {
    if (!reportPreview || reportBusy) return;
    setReportBusy(true);
    try {
      await host.adapter.openIssue(reportPreview.provider, reportPreview.body);
    } finally {
      setReportBusy(false);
    }
  };

  const dragFocusPane = (deltaX: number, phase: 'start' | 'move' | 'end') => {
    if (phase === 'start') {
      dragStartFocusPaneWidth.current = focusPaneWidth;
      return;
    }
    const containerWidth = gridRef.current?.getBoundingClientRect().width ?? window.innerWidth;
    const maxWidth = Math.max(
      DEFAULT_FOCUS_LAYOUT_CONSTRAINTS.minFocusPaneWidth,
      containerWidth - DEFAULT_FOCUS_LAYOUT_CONSTRAINTS.minCenterWidth - DEFAULT_FOCUS_LAYOUT_CONSTRAINTS.resizerWidth,
    );
    const nextWidth = dragFocusPaneWidth(
      dragStartFocusPaneWidth.current,
      deltaX,
      DEFAULT_FOCUS_LAYOUT_CONSTRAINTS.minFocusPaneWidth,
      maxWidth,
    );
    setFocusPaneWidth(nextWidth);
    if (phase === 'end') void persistSettingsPatch({ focusPaneWidth: nextWidth });
  };

  const dragSidebar = (deltaX: number, phase: 'start' | 'move' | 'end') => {
    if (phase === 'start') {
      dragStartSidebarWidth.current = sidebarWidth;
      return;
    }
    const nextWidth = clampSidebarWidth(dragStartSidebarWidth.current + deltaX, focusPaneWidth);
    setSidebarWidth(nextWidth);
    if (phase === 'end') void persistSettingsPatch({ sessionSidebarWidth: nextWidth });
  };

  const enlargeCenter = useCallback(() => {
    const provider = centerPresentationProvider(presentationRef.current);
    setCenterSurfaceMode('native');
    void persistSettingsPatch({ centerSurface: 'native' });
    if (provider) void changeProviderPresentationRef.current(provider, 'center');
  }, [persistSettingsPatch, setCenterSurfaceMode]);

  const collapseCenter = useCallback(() => {
    const provider = centerPresentationProvider(presentationRef.current);
    forcedNativeCenterProviderRef.current = undefined;
    if (provider) {
      beginPresentationTransition(provider);
      clearCenterTransitionInFlight(provider);
    }
    setCenterSurfaceMode('text');
    void persistSettingsPatch({ centerSurface: 'text' });
    if (provider && statesRef.current[provider].webview === 'loaded') {
      void host.provider.park(provider, hiddenProviderLoadBounds());
    }
  }, [beginPresentationTransition, clearCenterTransitionInFlight, persistSettingsPatch, setCenterSurfaceMode]);

  const openProviderLogin = useCallback(
    async (provider: AIProvider) => {
      if (!activeProvidersForStandby(settingsRef.current.standbyProvider).includes(provider)) {
        throw new Error(`${provider} is configured as the standby provider`);
      }
      setMessagesMaximized(false);
      for (let attempt = 0; attempt < 8 && overlayGuardOpenRef.current; attempt += 1) {
        await nextAnimationFrame();
      }
      if (overlayGuardOpenRef.current) throw new Error('Cannot open provider login while an overlay is active');
      await nextAnimationFrame();
      await forceProviderNativeCenter(provider);
      await host.provider.openLogin(provider);
    },
    [forceProviderNativeCenter],
  );

  // The header button fires this with `void`, so without a catch here any failure is indistinguishable
  // from a dead button -- which is exactly how the same-URL navigation bug presented.
  const openProviderLoginReported = useCallback(
    async (provider: AIProvider) => {
      try {
        await openProviderLogin(provider);
      } catch {
        setWorkflowStatus(translate('provider.loginFailed'));
      }
    },
    [openProviderLogin, translate],
  );

  const openPreflightLogin = useCallback(
    async (provider: AIProvider) => {
      setPreflightLoginPending(true);
      try {
        await openProviderLogin(provider);
      } finally {
        setPreflightLoginPending(false);
      }
    },
    [openProviderLogin],
  );

  const applySavedSettings = (settings: AppSettings) => {
    // A standby change only reorders the lineup; nothing is closed, untargeted or re-assigned.
    settingsRef.current = settings;
    presentationRef.current = settings.presentation;
    setAppSettings(settings);
    setLanguage(settings.language);
    setFocusPaneWidth(settings.focusPaneWidth);
    setSidebarWidth(settings.sessionSidebarWidth);
    setPresentation(settings.presentation);
  };

  const selectPreset = useCallback(
    (nextPresetId: WorkflowPresetId) => {
      if (isProcessing) return;
      const nextPreset = presetForId(nextPresetId);
      setMode(nextPreset.graphId);
      setPresetId(nextPreset.id);
      saveWorkflowPreset(nextPreset.id);
      setPresetDetailsId((current) => (current === nextPreset.id ? undefined : nextPreset.id));
      if (nextPreset.id === 'brainstorm') {
        setTargetSelection({ targets: [...activeProviders], defaultsInitialized: true, userTouched: false });
      }
    },
    [activeProviders, isProcessing],
  );

  const persistReplaySnapshot = useCallback((snapshot: ExecutionSnapshot) => {
    snapshotOriginRef.current = {
      snapshotId: snapshot.snapshotId,
      sessionId: activeSessionId,
      messageId: snapshotQuestionMessage(snapshot).id,
    };
    const snapshotSettings = settingsRef.current;
    return persistSnapshotIfEnabled(snapshot, {
      enabled: snapshotSettings.snapshotPersistence,
      tier: snapshotSettings.snapshotRedactionTier,
      onFailure: onSnapshotSaveFailed,
    });
  }, [activeSessionId, onSnapshotSaveFailed]);

  const startReplayPreparation = useCallback(() => {
    const generation = ++workflowExecutionGenerationRef.current;
    setIsProcessing(processingAfterSend());
    return () => {
      // A validated replay takes its own generation at graph start.
      if (generation === workflowExecutionGenerationRef.current) setIsProcessing(processingAfterSettle());
    };
  }, []);

  const prepareReplay: PrepareReplay = async (snapshot, question, participants) => {
    const generation = workflowExecutionGenerationRef.current;
    const isCurrent = () => generation === workflowExecutionGenerationRef.current && currentSessionRef.current === activeSessionId;
    const matches = await matchesReplayConversation(snapshot, question, activeSessionId, messages, sessions, participants);
    if (!matches || !isCurrent()) return 'wrong-conversation';
    if (!(await prepareProviderSessions(participants, isCurrent))) return 'reset-failed';
    if (!isCurrent()) return 'wrong-conversation';
    if (participants.some((provider) => !isSendable(statesRef.current[provider]))) {
      setIsProcessing(false);
      return 'reset-failed';
    }
    activeResponses.current.clear();
    return undefined;
  };

  const prepareReplayTrace = useCallback((plan: ReplayPlan) => {
    const replayMode = modeFromReplayPlan(plan);
    if (!replayMode) return;
    replayExecutionGenerationRef.current = ++workflowExecutionGenerationRef.current;
    const replayTargets = replayMode === 'free' ? plan.targets ?? [] : [];
    const replayPreset = plan.graph?.id === 'brainstorm' ? 'brainstorm' : undefined;
    setProcessTrace(createProcessTrace(replayMode, replayTargets, localeRef.current, replayPreset));
    setIsProcessing(processingAfterSend());
    recordEventLog(eventFromWorkflowStart(replayMode, plan.question?.length ?? 0, replayTargets.length || undefined));
  }, []);

  const settleReplayTrace = useCallback(() => {
    // Status can clear before snapshot persistence finishes. A subsequent
    // send owns the controls as soon as it starts preparing.
    if (replayExecutionGenerationRef.current !== workflowExecutionGenerationRef.current) return;
    replayExecutionGenerationRef.current = undefined;
    setWorkflowStatus('');
    finalizeInterruptedResponses();
    setProcessTrace((current) => (current ? settleProcessTrace(current) : current));
    setManualFocusLock(undefined);
    setStepTimeout(undefined);
    setIsProcessing(processingAfterSettle());
  }, [finalizeInterruptedResponses, setManualFocusLock]);

  const layoutWidth = gridRef.current?.getBoundingClientRect().width ?? (typeof window === 'undefined' ? 1280 : window.innerWidth);
  const focusPaneMaxWidth = Math.max(
    DEFAULT_FOCUS_LAYOUT_CONSTRAINTS.minFocusPaneWidth,
    layoutWidth - DEFAULT_FOCUS_LAYOUT_CONSTRAINTS.minCenterWidth - DEFAULT_FOCUS_LAYOUT_CONSTRAINTS.resizerWidth,
  );
  const modeBlockedMessage = modeSendBlocked
    ? formatI18n(translate('input.modeNotReady'), { remaining: missingModeProviderCount })
    : undefined;
  const showSendTargets = mode === 'free' && presetId !== 'brainstorm';
  // The composer's placeholder was the app's only word about why nothing can be sent -- and the
  // conversation column it lives in is collapsed for exactly as long as that stays true, so at
  // startup the message was written where nobody could read it. Say it in the column that is
  // always on screen instead.
  // "Connect a provider" is an instruction, and at startup there is nothing for the user to do: the
  // providers they already registered are opening on their own. Say which of the two it is.
  const providersOpening = PROVIDERS.some(
    (provider) => states[provider].webview !== 'none' && states[provider].login === 'unknown',
  );
  const sendBlockedNotice = isProcessing
    ? undefined
    : noSendableProviders
      ? translate(providersOpening ? 'input.connectingProviders' : 'input.connectProvider')
      : modeBlockedMessage;

  // The taskbar button is the only thing visible while the app is minimised, and both connecting
  // and a run take minutes. Whatever the app is currently busy with takes the title over entirely
  // -- a taskbar button is a few characters wide, and the app name is the half you already know.
  // Same two lines the user reads on screen, in the same order: the running step wins, and before
  // anything can run at all it is the reason the composer is blocked. The name comes back on idle.
  const titleStatus = workflowStatus || sendBlockedNotice;
  useEffect(() => {
    void host.window.setTitle(titleStatus ? `${titleStatus}${BUILD_TAG}` : APP_WINDOW_TITLE);
  }, [titleStatus]);

  return (
    <main className="app-shell h-screen overflow-hidden bg-white text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <div
        ref={gridRef}
        className="grid h-full min-h-0 grid-rows-[minmax(0,1fr)]"
        style={{
          gridTemplateColumns: messagesMaximized
            ? '0px 0px minmax(0,1fr)'
            : conversationCollapsed
              ? 'minmax(0,1fr) 0px 0px'
              : focusGridTemplateColumns(focusPaneWidth),
        }}
      >
        <div
          aria-hidden={messagesMaximized || undefined}
          className={`flex min-h-0 min-w-0 border-r border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950 ${
            messagesMaximized ? 'invisible overflow-hidden pointer-events-none' : ''
          }`}
        >
          <ConversationSidebar
            collapsed={sessionSidebarCollapsed}
            width={sidebarWidth}
            sessions={sessions}
            activeSessionId={activeSessionId}
            disabled={isProcessing}
            locale={locale}
            labels={{
              toggle: translate('conversation.toggle'),
              newConversation: translate('conversation.new'),
              history: translate('conversation.history'),
              empty: translate('conversation.empty'),
              deleteConversation: translate('conversation.delete'),
              confirmDeleteConversation: translate('conversation.deleteConfirm'),
            }}
            onToggle={() => setSessionSidebarCollapsed((current) => !current)}
            onNewConversation={() => {
              startNewConversation();
              if (appSettings.collapseHistoryOnNewConversation) setSessionSidebarCollapsed(true);
            }}
            onSelectSession={selectConversationSession}
            onDeleteSession={deleteConversationSession}
          />
          {!sessionSidebarCollapsed ? (
            <div className="shrink-0" style={{ width: DEFAULT_FOCUS_LAYOUT_CONSTRAINTS.resizerWidth }}>
              <Resizer
                label={translate('layout.resizeSidebar')}
                onDrag={dragSidebar}
                value={sidebarWidth}
                min={MIN_SIDEBAR_WIDTH}
                max={MAX_SIDEBAR_WIDTH}
              />
            </div>
          ) : null}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {/* The mode is chosen before the conversation, so this shelf lives only while the
                transcript is empty: the first message settles the mode, the badge in the
                conversation header keeps saying which one, and New conversation brings the picker
                back. Hidden for the same reason while a run is in flight.
                Also hidden when the user presses Expand on the stage: that press asks for the whole
                column, and this shelf is the room it asks for -- which is how a provider sign-in
                gets the full height on first run. Only the user's press: the stage also expands on
                its own at start-up, while the providers still report signed-out, and hiding then
                took the picker away exactly when the empty transcript was asking for a mode.
                A checkpoint renders inline here and needs its input and buttons, so it stays open
                even mid-run. */}
            <section
              id="workflow-control-shelf"
              aria-label={translate('preset.catalog.aria')}
              className={`shrink-0 overflow-auto border-b border-zinc-200 bg-zinc-50/80 p-3 dark:border-zinc-800 dark:bg-zinc-900/70 ${
                (isProcessing || stageExpand === 'manual' || messages.length > 0) && !checkpoint ? 'hidden' : 'max-h-[42vh]'
              }`}
            >
              <PresetCatalog
                mode={mode}
                selectedPresetId={presetId}
                onSelectPreset={selectPreset}
                locale={locale}
                states={states}
                modeRoles={appSettings.modeRoles}
                activeProviders={activeProviders}
                standbyProvider={appSettings.standbyProvider}
                disabled={isProcessing}
                detailsPresetId={presetDetailsId}
                layout="sidebar"
              />
              {checkpoint ? (
                <details className="mt-2 border border-amber-300 bg-white dark:border-amber-900 dark:bg-zinc-950" open>
                  <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-amber-800 hover:bg-amber-100 dark:text-amber-100 dark:hover:bg-amber-950">
                    {translate('checkpoint.confirmEachStep')}
                  </summary>
                  <div className="border-t border-amber-300 px-3 pb-3 dark:border-amber-900">
                    <CheckpointCard
                      checkpoint={checkpoint}
                      draft={checkpointDraft}
                      onDraftChange={setCheckpointDraft}
                      onNativeEdit={(provider) => {
                        void forceProviderNativeCenter(provider);
                      }}
                      locale={locale}
                    />
                  </div>
                </details>
              ) : null}
            </section>
            {/* Outside the shelf above on purpose. That shelf is hidden while the centred provider
                signs in, and the conversation column beside it is collapsed until some provider can
                receive a message -- both true for the whole of startup, which is exactly when the
                send targets and the reason nothing can be sent have to be readable. */}
            {/* On screen in every mode while a question can still be composed: before sending, the
                one thing the user has to be able to read is who the question goes to. Free mode lets them choose it here; the
                other modes take their participants from the mode's role settings, so the same strip
                shows that list rather than disappearing and leaving the question unanswered. */}
            {/* Once a question has been asked, a manual Expand is allowed to take this room too, and
                the stage reaches the top of the column: mid-run the chips are disabled anyway, and
                with a transcript on screen the user is reading answers, not picking who to ask.
                Restore brings the strip back before the next question. A blocked-send notice is the
                exception -- it is the one thing here that still has to be read. */}
            {(showSendTargets || requiredModeProviders.length > 0 || sendBlockedNotice) &&
            !(stageExpand === 'manual' && (isProcessing || messages.length > 0) && !sendBlockedNotice) ? (
              <section
                aria-label={translate('input.sendSelectedProviders')}
                className="shrink-0 border-b border-zinc-200 bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-950"
              >
                {showSendTargets ? (
                  <>
                    <div className="mb-2 text-xs font-semibold uppercase text-zinc-600 dark:text-zinc-400">{translate('input.sendSelectedProviders')}</div>
                    <div className="flex flex-wrap gap-1.5">
                      <TargetChips providers={activeProviders} states={states} selected={targets} onChange={handleTargetsChange} disabled={isProcessing} />
                    </div>
                  </>
                ) : requiredModeProviders.length > 0 ? (
                  <>
                    <div className="mb-2 flex flex-wrap items-baseline gap-2">
                      <span className="text-xs font-semibold uppercase text-zinc-600 dark:text-zinc-400">{translate('input.sendSelectedProviders')}</span>
                      <span className="text-xs text-zinc-500 dark:text-zinc-500">{translate('input.sendTargetsByRole')}</span>
                      {roleMode ? (
                        <button
                          type="button"
                          disabled={isProcessing || isDefaultModeRoles(appSettings.modeRoles, roleMode)}
                          onClick={() => void persistSettingsPatch({ modeRoles: restoreModeRoles(appSettings.modeRoles, roleMode) })}
                          className="border border-zinc-300 px-2 py-0.5 text-xs text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                        >
                          {translate('settings.restoreDefaults')}
                        </button>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {/* The same chips, ticked. A tick means "this one is being asked" wherever it
                          appears; a second way of saying it would only have to be learned. The roles
                          decide who takes part, so only a chip for an optional seat can be changed. */}
                      <TargetChips
                        providers={activeProviders}
                        states={states}
                        selected={requiredModeProviders}
                        onChange={(_next, provider) => void toggleSeatFromStrip(provider)}
                        disabled={isProcessing}
                        canToggle={(provider) => seatToggle(provider) !== undefined}
                        roleBadges={modeRoleBadges}
                      />
                    </div>
                  </>
                ) : null}
                {sendBlockedNotice ? (
                  <div role="status" className={`text-xs text-amber-700 dark:text-amber-300 ${showSendTargets || requiredModeProviders.length > 0 ? 'mt-2' : ''}`}>
                    {sendBlockedNotice}
                  </div>
                ) : null}
              </section>
            ) : null}
            <FocusPane
              providers={activeProviders}
              centeredProvider={centeredProvider}
              scrollFocusedProvider={scrollFocusedProvider}
              states={states}
              presentation={presentation}
              centerSurface={centerSurface}
              centerText={centerText}
              centerTextFinal={centerTextFinal}
              userHidden={userHidden}
              presentationHidden={presentationHidden}
              setPaneRef={setPaneRef}
              setCenterStageRef={setCenterStageRef}
              changeProviderPresentation={changeProviderPresentationManually}
              onManualFocusControl={markManualFocusControl}
              onEnlargeCenter={enlargeCenter}
              onCollapseCenter={collapseCenter}
              onOpenLogin={openProviderLoginReported}
              syncBounds={syncBounds}
              onFocusScroll={handleFocusPaneScroll}
              reportProvider={reportProvider}
              reportBusy={reportBusy}
              onMoreMenuOpenChange={setMoreMenuOpen}
              processTrace={processTrace}
              stepTimeout={stepTimeout}
              onStepTimeoutClose={() => setStepTimeout(undefined)}
              onTraceDetailOpenChange={setProcessTraceDetailOpen}
              onChipClick={(provider) => {
                const container = transcriptRef.current;
                if (container) scrollTranscriptToProviderMessage(container, provider);
                // Not while an answer is still coming in: switching chips mid-run is how the user
                // watches the answers arrive, and a stage that grows under them reads as a fault.
                if (isProcessing) return;
                // Already centred: no stage decision is coming, so expand right here.
                if (provider === centeredProvider) setStageExpand('manual');
                else chipExpandRequestRef.current = provider;
              }}
              stageExpanded={stageExpanded}
              onToggleStageExpanded={() => setStageExpand((current) => (current === 'manual' ? 'none' : 'manual'))}
              stageCollapsed={stageCollapsed}
              onToggleStageCollapsed={() =>
                setStageCollapsed((current) => {
                  if (!current) setStageExpand('none');
                  return !current;
                })
              }
              onOpenSettings={() => setSettingsOpen(true)}
            />
          </div>
        </div>

        <div
          aria-hidden={messagesMaximized || conversationCollapsed || undefined}
          className={`min-h-0 min-w-0 ${messagesMaximized || conversationCollapsed ? 'invisible overflow-hidden pointer-events-none' : ''}`}
        >
          <Resizer
            label={translate('layout.resizeFocusPane')}
            onDrag={dragFocusPane}
            value={focusPaneWidth}
            min={DEFAULT_FOCUS_LAYOUT_CONSTRAINTS.minFocusPaneWidth}
            max={focusPaneMaxWidth}
          />
        </div>

        <section
          aria-hidden={conversationCollapsed || undefined}
          className={`flex min-h-0 min-w-0 flex-col border-l border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 p-4 ${
            conversationCollapsed ? 'invisible overflow-hidden pointer-events-none' : ''
          }`}
        >
          <div className="border-b border-zinc-200 dark:border-zinc-800 pb-3">
            <div className="flex flex-wrap items-start gap-3">
              {/* The floor is what makes the row wrap: at min-w-0 this block collapses instead, so the
                  buttons keep squeezing the badge and flex-wrap never fires. */}
              <div className="min-w-[11rem] flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="shrink-0 border border-sky-300 dark:border-sky-800 bg-sky-50 dark:bg-sky-950 px-2 py-1 text-xs font-medium text-sky-700 dark:text-sky-100">
                    <span className="mr-1">{presetId === 'brainstorm' ? '✨' : CHAT_MODES[mode].icon}</span>
                    {presetId === 'brainstorm' ? translate(presetForId(presetId).displayNameKey) : translate(MODE_NAME_KEYS[mode])}
                  </span>
                  <span className="min-w-0 truncate text-xs text-zinc-600 dark:text-zinc-400">{workflowStatus || translate('processTrace.settled')}</span>
                </div>
              </div>
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={`flex h-7 items-center justify-center gap-1.5 border px-2 text-xs text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 ${
                    replayDrawerOpen ? 'border-sky-400 bg-sky-50 dark:border-sky-800 dark:bg-sky-950' : 'border-zinc-300 dark:border-zinc-700'
                  }`}
                  aria-label={translate('replay.historyToggle')}
                  title={translate('replay.historyToggle')}
                  aria-expanded={replayDrawerOpen}
                  aria-controls="replay-history-panel"
                  onClick={() => setReplayDrawerOpen((open) => !open)}
                >
                  <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 12a9 9 0 1 0 3-6.7" />
                    <path d="M3 4v5h5" />
                    <path d="M12 7v5l3 2" />
                  </svg>
                  <span>{translate('replay.historyToggle')}</span>
                  {/* The sky tint alone reads as "selected", not "expanded" - people pressed it
                      twice without seeing that the second press closed the drawer again. */}
                  <svg viewBox="0 0 24 24" className={`h-3.5 w-3.5 transition-transform ${replayDrawerOpen ? 'rotate-180' : ''}`} aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="border border-zinc-300 dark:border-zinc-700 px-2 py-1 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
                  onClick={() => void exportConversation('md')}
                  disabled={messages.length === 0 || sharing}
                >
                  {translate('header.exportMarkdown')}
                </button>
                {/* The same conversation for a browser instead of a markdown viewer: it is the one
                    that draws the tables. */}
                <button
                  type="button"
                  className="border border-zinc-300 dark:border-zinc-700 px-2 py-1 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
                  onClick={() => void exportConversation('html')}
                  disabled={messages.length === 0 || sharing}
                >
                  {translate('header.exportHtml')}
                </button>
                {/* One button per configured action, in the saved order. The note is the tooltip:
                    a caption short enough for a toolbar cannot also say what the script does. */}
                {appSettings.customActions.map((action) => {
                  // An action that wants the run cannot do anything without one. A conversation
                  // restored from history falls back to its stored run; one whose run was pruned or
                  // stored without the question text has none. Saying so on a greyed-out button
                  // beats letting the press fail.
                  const missingRun =
                    action.payload === 'run' &&
                    !matchingSnapshotForConversation(messages, getLastSnapshot(), activeSessionId, snapshotOriginRef.current) &&
                    !storedRunId;
                  return (
                    <button
                      key={action.id}
                      type="button"
                      className="border border-zinc-300 dark:border-zinc-700 px-2 py-1 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
                      title={missingRun ? translate('archive.noSnapshot') : action.note || undefined}
                      onClick={() => void runCustomAction(action)}
                      disabled={sharing || missingRun || (action.payload !== 'none' && messages.length === 0)}
                    >
                      {action.name || translate('settings.customActionUnnamed')}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className={`flex h-7 w-7 items-center justify-center border text-xs text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 ${
                    messagesMaximized ? 'border-sky-400 bg-sky-50 dark:border-sky-800 dark:bg-sky-950' : 'border-zinc-300 dark:border-zinc-700'
                  }`}
                  aria-label={translate(messagesMaximized ? 'header.restoreMessages' : 'header.maximizeMessages')}
                  title={translate(messagesMaximized ? 'header.restoreMessages' : 'header.maximizeMessages')}
                  aria-pressed={messagesMaximized}
                  onClick={() => setMessagesMaximized((current) => !current)}
                >
                  {messagesMaximized ? (
                    <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M9 3v4a2 2 0 0 1-2 2H3" />
                      <path d="M21 9h-4a2 2 0 0 1-2-2V3" />
                      <path d="M3 15h4a2 2 0 0 1 2 2v4" />
                      <path d="M15 21v-4a2 2 0 0 1 2-2h4" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3 9V3h6" />
                      <path d="M21 9V3h-6" />
                      <path d="M3 15v6h6" />
                      <path d="M21 15v6h-6" />
                    </svg>
                  )}
                </button>
              </div>
            </div>
          </div>
          <div
            id="replay-history-panel"
            hidden={!replayDrawerOpen}
            className="mt-3 border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 px-3 pb-3"
          >
            <ReplayPanel
              ref={replayPanelRef}
              locale={locale}
              responseLanguagePolicy={createResponseLanguagePolicy(appSettings.responseLanguage, locale)}
              activeProviders={activeProviders}
              processing={isProcessing}
              onReplayPreparing={startReplayPreparation}
              prepareReplay={prepareReplay}
              onSnapshotStart={appendWorkflowQuestion}
              onReplayWillRun={prepareReplayTrace}
              onReplaySettled={settleReplayTrace}
              onSnapshotComplete={persistReplaySnapshot}
              onOpenLogin={openProviderLoginReported}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          </div>
          {sessionCheckpointNotice ? (
            <SessionCheckpointNotice
              notice={sessionCheckpointNotice}
              replaying={sessionCheckpointReplayBusy}
              onDismiss={dismissStartupSessionCheckpoint}
              onReplay={sessionCheckpointNotice.replaySnapshot ? replayStartupSessionCheckpoint : undefined}
              locale={locale}
            />
          ) : null}
          {startupUpdate ? (
            <div role={startupUpdate.error ? 'alert' : 'status'} className="mt-3 flex flex-wrap items-center justify-between gap-2 border border-sky-300 dark:border-sky-900 bg-sky-50 dark:bg-sky-950 px-3 py-2 text-xs text-sky-800 dark:text-sky-200">
              <span>
                {translate('settings.newVersionAvailable').replace('{version}', startupUpdate.tagName)}
                {startupUpdate.error ? <span className="ml-2 text-red-700 dark:text-red-300">{startupUpdate.error}</span> : null}
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="border border-sky-400 dark:border-sky-700 px-2 py-1 hover:bg-sky-100 dark:hover:bg-sky-900"
                  onClick={() => {
                    setStartupUpdate(undefined);
                    setSettingsTab('updates');
                    setSettingsOpen(true);
                  }}
                >
                  {translate('updateNotice.open')}
                </button>
                <button
                  type="button"
                  className="border border-sky-400 dark:border-sky-700 px-2 py-1 hover:bg-sky-100 dark:hover:bg-sky-900"
                  onClick={() => void skipUpdateVersion(startupUpdate.tagName)}
                >
                  {translate('updateNotice.skip')}
                </button>
                <button
                  type="button"
                  className="border border-sky-400 dark:border-sky-700 px-2 py-1 hover:bg-sky-100 dark:hover:bg-sky-900"
                  onClick={() => setStartupUpdate(undefined)}
                >
                  {translate('updateNotice.dismiss')}
                </button>
              </div>
            </div>
          ) : null}
          {connectionRetrying ? (
            <div role="alert" className="mt-3 border border-amber-500 px-3 py-2 text-xs">
              {translate('connection.retrying')}
            </div>
          ) : null}
          {!historySaved ? (
            <div role="alert" className="mt-3 border border-amber-500 px-3 py-2 text-xs">
              {translate('conversation.saveFailed')}
            </div>
          ) : null}
          {shareNotice ? (
            <div
              role={shareNotice.kind === 'error' ? 'alert' : 'status'}
              className={
                shareNotice.kind === 'error'
                  ? 'mt-3 border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950 px-3 py-2 text-xs text-red-800 dark:text-red-200'
                  : shareNotice.kind === 'info'
                    // A file arriving from a provider is not the app reporting its own success, so it
                    // reads in amber rather than the green the export notice uses. Bright yellow text
                    // only works on the dark ground; on the light one the yellow has to be the ground.
                    ? 'mt-3 border border-amber-400 dark:border-amber-500 bg-amber-100 dark:bg-amber-950 px-3 py-2 text-xs font-medium text-amber-900 dark:text-amber-300'
                    : 'mt-3 border border-emerald-300 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200'
              }
            >
              {shareNotice.text}
            </div>
          ) : null}
          {adapterNotice ? (
            <div role={adapterNotice.kind.endsWith('failed') ? 'alert' : 'status'} className={`mt-3 border px-3 py-2 text-xs ${adapterNoticeClass(adapterNotice.kind)}`}>
              {adapterNoticeText(adapterNotice, locale)}
            </div>
          ) : null}
          {/* The drawer takes over this column: leaving the transcript and the composer under it
              gives the user two scrollers and a text box that has nothing to do with what they
              opened. Hidden rather than unmounted, so the transcript keeps its scroll position and
              transcriptRef stays attached. */}
          <div
            ref={transcriptRef}
            hidden={replayDrawerOpen}
            className="mt-3 min-h-0 flex-1 overflow-auto border-y border-zinc-200 dark:border-zinc-800 py-3"
            onScroll={(event) => {
              transcriptStickToEndRef.current = isTranscriptNearEnd(event.currentTarget);
              handleTranscriptScroll();
            }}
          >
            <ChatArea messages={messages} locale={locale} states={states} />
          </div>
          <div hidden={replayDrawerOpen} className="shrink-0 border-t border-zinc-200 pt-2 dark:border-zinc-800">
            <InputBar
              onSend={send}
              onCancel={cancelWorkflow}
              disabled={noSendableProviders}
              sendBlocked={modeSendBlocked}
              blockedMessage={modeBlockedMessage}
              isProcessing={isProcessing}
              locale={locale}
            />
          </div>
        </section>
      </div>
      {preflight ? (
        <PreflightDialog
          model={buildPreflightDialogModel(preflight.mode, preflight.result, states, locale)}
          hidden={preflightLoginPending}
          activeProviders={activeProviders}
          onOpenLogin={openPreflightLogin}
          onOpenSettings={() => {
            setPreflight(undefined);
            setSettingsOpen(true);
          }}
          onClose={() => setPreflight(undefined)}
          onSwitchMode={() => {
            setMode('free');
            setPresetId('free');
            setPreflight(undefined);
          }}
          locale={locale}
        />
      ) : null}
      {stepTimeout?.timedOut ? <StepTimeoutDialog event={stepTimeout} onClose={() => setStepTimeout(undefined)} locale={locale} /> : null}
      <SettingsModal
        open={settingsOpen}
        openProviders={openProviders}
        focusPaneWidth={focusPaneWidth}
        presentation={presentation}
        providerStates={states}
        providerSelectionDisabled={isProcessing}
        activeModeRoleSettings={presetId === 'brainstorm' ? 'roundtable' : mode === 'free' ? undefined : mode}
        initialTab={settingsTab}
        onClose={() => {
          setSettingsOpen(false);
          setSettingsTab(undefined);
        }}
        onSaved={applySavedSettings}
      />
      {reportPreview ? (
        <ReportPreviewDialog
          preview={reportPreview}
          busy={reportBusy}
          onOpenIssue={openReportIssue}
          onCancel={() => setReportPreview(null)}
          locale={locale}
        />
      ) : null}
    </main>
  );
}

function adapterNoticeClass(kind: string): string {
  if (kind === 'updated' || kind === 'downgraded') return 'border-emerald-300 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-200';
  if (kind === 'report-failed') return 'border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950 text-red-800 dark:text-red-200';
  if (kind.endsWith('-failed')) return 'border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-200';
  return 'border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 text-zinc-800 dark:text-zinc-200';
}

function adapterNoticeText(notice: AdapterNotice, locale: Locale): string {
  const provider = notice.provider in AI_PROVIDERS ? AI_PROVIDERS[notice.provider as AIProvider].name : notice.provider;
  if (notice.kind === 'cache-failed') return `${provider}: ${translateKey('provider.adapterCacheFailed', locale)}`;
  if (notice.kind === 'push-failed') return `${provider}: ${translateKey('provider.adapterPushFailed', locale)}`;
  if (notice.kind === 'validation-failed') return `${provider}: ${translateKey('provider.adapterValidationFailed', locale)}`;
  if (notice.kind === 'fetch-failed') return `${provider}: ${translateKey('provider.adapterFetchFailed', locale)}`;
  if (notice.kind === 'updated' || notice.kind === 'downgraded') {
    const version = notice.version != null ? ` to v${notice.version}` : '';
    return `${provider} adapter ${notice.kind}${version}.`;
  }
  return `${provider}: ${notice.message || notice.kind}`;
}

export const ChatMessage = memo(function ChatMessage({
  message,
  locale,
  thinking,
}: {
  message: Bubble;
  locale: Locale;
  thinking: boolean;
}) {
  const p = message.provider;
  const isProvider = typeof p === 'string' && p in AI_PROVIDERS;
  const statusLabel =
    message.role === 'ai' && !message.final ? translateKey(thinking ? 'chat.thinking' : 'chat.streaming', locale) : '';

  return (
    <article
      className="border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 p-3"
      data-provider={isProvider ? p : undefined}
    >
      <div className="mb-1 flex items-center gap-2">
        <div className="flex items-center gap-1.5 text-xs uppercase text-zinc-500 dark:text-zinc-500">
          {/* A role label ("Reviewer") replaces the provider name, so the mark is what still
              says which AI wrote the bubble. */}
          {isProvider ? <ProviderLogo provider={p as AIProvider} /> : null}
          <span>
            {bubbleAuthorLabel(message)}
            {message.modeRole ? ` · ${message.modeRole}` : ''}
            {statusLabel ? ` ${statusLabel}` : ''}
          </span>
        </div>
      </div>
      {thinking ? (
        <div className="whitespace-pre-wrap text-sm italic text-zinc-500 dark:text-zinc-500">{translateKey('chat.thinking', locale)}</div>
      ) : (
        <div className="reading-text">
          <MarkdownText text={message.content} />
        </div>
      )}
      {message.truncated ? <div className="mt-2 text-xs text-amber-700 dark:text-amber-300">{translateKey('chat.truncated', locale)}</div> : null}
    </article>
  );
});

export const ChatArea = memo(function ChatArea({
  messages,
  locale,
  states,
}: {
  messages: Bubble[];
  locale: Locale;
  states: Record<AIProvider, ProviderState>;
}) {
  if (messages.length === 0) {
    const anyReady = (Object.keys(states) as AIProvider[]).some((provider) => isSendable(states[provider]));
    return (
      <div className="grid min-h-32 place-items-center p-6 text-center" role="status">
        <div>
          <div className="text-sm font-medium text-zinc-700 dark:text-zinc-200">{translateKey('chat.noMessages', locale)}</div>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            {translateKey(anyReady ? 'chat.readyPrompt' : 'chat.noProviders', locale)}
          </p>
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-3 p-2">
      {messages.map((message) => {
        const p = message.provider;
        const isProvider = typeof p === 'string' && p in AI_PROVIDERS;
        const thinking = isProvider && !message.final && states[p as AIProvider]?.thinking === true;

        return (
          <ChatMessage
            key={message.id}
            message={message}
            locale={locale}
            thinking={thinking}
          />
        );
      })}
    </div>
  );
});

function modeFromReplayPlan(plan: ReplayPlan): ChatMode | undefined {
  const candidate = plan.graph?.mode ?? plan.graph?.id;
  return typeof candidate === 'string' && candidate in CHAT_MODES ? (candidate as ChatMode) : undefined;
}

function conversationPresetId(presetId: WorkflowPresetId, mode: ChatMode): WorkflowPresetId | undefined {
  return presetId === 'brainstorm' && mode === 'free' ? presetId : undefined;
}
