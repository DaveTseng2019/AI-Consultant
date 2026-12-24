import { useEffect, useRef, useState } from 'react';
import { AI_PROVIDERS, ALL_AI_PROVIDERS, DEFAULT_FREE_TARGET_PROVIDERS } from '../../shared/constants';
import type { AIProvider, ProviderState } from '../../shared/types';
import { resetProviderBootState } from '../bridge/pull';
import { host } from '../host';
import { useI18n } from '../i18n/context';
import { formatI18n } from '../i18n/t';
import type { AdapterPermissionSummary } from './adapterPermissions';
import { MarkdownText } from './MarkdownText';
import type { PresentationByProvider, WebviewPresentationState } from './presentation';
import { chipState, isStuckProvider } from './providerChipState';
import { ProcessTrace } from './ProcessTrace';
import { ProviderLogo } from './ProviderLogo';
import type { ProcessTraceState } from './processTraceModel';
import { StepTimeoutDialog, type StepTimeoutDialogState } from './StepTimeoutDialog';
import { takeVisibleAnswer } from './timeoutActions';

export type CenterSurface = 'text' | 'native';

type ProviderActionState = {
  provider: AIProvider;
  action: 'open' | 'login' | 'reload' | 'browser' | 'reconnect' | 'report';
  status: 'opening' | 'error';
};

export function FocusPane({
  centeredProvider,
  scrollFocusedProvider,
  states,
  presentation,
  centerSurface,
  centerText,
  centerTextFinal,
  userHidden,
  presentationHidden,
  setPaneRef,
  setCenterStageRef,
  changeProviderPresentation,
  onManualFocusControl,
  onEnlargeCenter,
  onCollapseCenter,
  onOpenLogin,
  syncBounds,
  onFocusScroll,
  reportProvider,
  reportBusy,
  onMoreMenuOpenChange,
  processTrace,
  stepTimeout,
  onStepTimeoutClose,
  onTraceDetailOpenChange,
  onChipClick,
  providers = DEFAULT_FREE_TARGET_PROVIDERS,
  stageExpanded = false,
  onToggleStageExpanded,
  stageCollapsed = false,
  onToggleStageCollapsed,
  onOpenSettings,
}: {
  centeredProvider?: AIProvider;
  scrollFocusedProvider?: AIProvider;
  states: Record<AIProvider, ProviderState>;
  presentation: PresentationByProvider;
  centerSurface: CenterSurface;
  centerText?: string;
  centerTextFinal: boolean;
  userHidden: ReadonlySet<AIProvider>;
  presentationHidden: ReadonlySet<AIProvider>;
  setPaneRef: (provider: AIProvider, el: HTMLElement | null) => void;
  setCenterStageRef: (el: HTMLDivElement | null) => void;
  changeProviderPresentation: (provider: AIProvider, state: WebviewPresentationState) => Promise<void>;
  onManualFocusControl: (provider: AIProvider) => void;
  onEnlargeCenter: () => void;
  onCollapseCenter: () => void;
  onOpenLogin: (provider: AIProvider) => Promise<void>;
  syncBounds: (provider: AIProvider) => Promise<void>;
  onFocusScroll?: () => void;
  reportProvider: (provider: AIProvider) => Promise<void>;
  reportBusy: boolean;
  onMoreMenuOpenChange?: (open: boolean) => void;
  processTrace?: ProcessTraceState;
  stepTimeout?: StepTimeoutDialogState;
  onStepTimeoutClose: () => void;
  onTraceDetailOpenChange?: (open: boolean) => void;
  onChipClick?: (provider: AIProvider) => void;
  providers?: readonly AIProvider[];
  stageExpanded?: boolean;
  onOpenSettings: () => void;
  onToggleStageExpanded?: () => void;
  stageCollapsed?: boolean;
  onToggleStageCollapsed: () => void;
}) {
  const { locale, t } = useI18n();
  const [providerAction, setProviderAction] = useState<ProviderActionState | undefined>();
  const providerActionGeneration = useRef(0);
  const reportInFlight = useRef(false);
  const reloadInFlight = useRef(new Set<AIProvider>());
  const loginInFlight = useRef(new Set<AIProvider>());
  useEffect(() => () => {
    providerActionGeneration.current += 1;
  }, []);
  const effectiveStageExpanded = stageExpanded && Boolean(onToggleStageExpanded);

  const runProviderAction = async (provider: AIProvider, action: ProviderActionState['action']) => {
    if (action === 'report') {
      if (reportInFlight.current || reportBusy) return;
      reportInFlight.current = true;
    }
    if (action === 'reload') {
      if (reloadInFlight.current.has(provider)) return;
      reloadInFlight.current.add(provider);
    }
    if (action === 'login') {
      if (loginInFlight.current.has(provider)) return;
      loginInFlight.current.add(provider);
    }
    const generation = (providerActionGeneration.current += 1);
    setProviderAction({ provider, action, status: 'opening' });
    try {
      if (action === 'report') await reportProvider(provider);
      else if (action === 'login') await onOpenLogin(provider);
      else if (action === 'reload') {
        resetProviderBootState(provider);
        await host.provider.reload(provider);
        if (generation !== providerActionGeneration.current) return;
        await syncBounds(provider);
      } else if (action === 'browser') await host.provider.openLoginExternal(provider);
      else if (action === 'reconnect') {
        resetProviderBootState(provider);
        await host.provider.reconnect(provider);
        if (generation !== providerActionGeneration.current) return;
        await changeProviderPresentation(provider, 'center');
      } else await changeProviderPresentation(provider, 'center');
      if (generation === providerActionGeneration.current) setProviderAction(undefined);
    } catch {
      if (generation === providerActionGeneration.current) setProviderAction({ provider, action, status: 'error' });
    } finally {
      if (action === 'report') reportInFlight.current = false;
      if (action === 'reload') reloadInFlight.current.delete(provider);
      if (action === 'login') loginInFlight.current.delete(provider);
    }
  };

  const activateProvider = (provider: AIProvider) => runProviderAction(provider, 'open');
  const openProviderLogin = (provider: AIProvider) => runProviderAction(provider, 'login');
  const reloadProvider = (provider: AIProvider) => runProviderAction(provider, 'reload');
  const openProviderInBrowser = (provider: AIProvider) => runProviderAction(provider, 'browser');
  const reconnectProvider = (provider: AIProvider) => runProviderAction(provider, 'reconnect');
  const openingProvider = providerAction?.status === 'opening' && providerAction.action !== 'report' ? providerAction.provider : undefined;

  return (
    // overflow-y-auto 是極端小視窗下的逃生口，讓連線列在被擠壓時仍可捲到；
    // 捲動時原生 webview 的錨點只是換位置、尺寸不變，ResizeObserver 不會觸發，
    // 故用 onScroll（見 onFocusScroll）即時重新同步 webview 座標。
    <aside className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-white dark:bg-zinc-950 p-3" onScroll={onFocusScroll}>
      {centeredProvider ? (
        <FocusStage
          provider={centeredProvider}
          state={states[centeredProvider]}
          centerSurface={centerSurface}
          centerText={centerText}
          centerTextFinal={centerTextFinal}
          hiddenByUser={userHidden.has(centeredProvider)}
          hiddenByCenter={presentationHidden.has(centeredProvider)}
          setCenterStageRef={setCenterStageRef}
          activateProvider={activateProvider}
          opening={openingProvider === centeredProvider || states[centeredProvider].webview === 'creating'}
          onManualFocusControl={onManualFocusControl}
          onEnlargeCenter={onEnlargeCenter}
          onCollapseCenter={onCollapseCenter}
          onOpenLogin={openProviderLogin}
          onReload={reloadProvider}
          onOpenInBrowser={openProviderInBrowser}
          reportProvider={(provider) => runProviderAction(provider, 'report')}
          reportBusy={reportBusy || (providerAction?.action === 'report' && providerAction.status === 'opening')}
          onMoreMenuOpenChange={onMoreMenuOpenChange}
          stageExpanded={effectiveStageExpanded}
          onToggleStageExpanded={onToggleStageExpanded}
          stageCollapsed={stageCollapsed}
          onToggleStageCollapsed={onToggleStageCollapsed}
          awaitingAnswer={Boolean(stepTimeout && !stepTimeout.timedOut && stepTimeout.provider === centeredProvider)}
        />
      ) : (
        <FirstRunPanel
          providers={providers}
          setCenterStageRef={setCenterStageRef}
          activateProvider={activateProvider}
          openingProvider={openingProvider}
        />
      )}

      {providerAction?.status === 'error' ? (
        <div className="mt-3 flex items-center justify-between gap-3 rounded border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200" role="alert">
          <span>{formatI18n(t(providerAction.action === 'report' ? 'provider.reportFailed' : 'provider.openFailed'), { provider: AI_PROVIDERS[providerAction.provider].name })}</span>
          <button
            type="button"
            className="shrink-0 rounded border border-red-400 px-2 py-1 font-medium hover:bg-red-100 dark:border-red-700 dark:hover:bg-red-900"
            onClick={() => void runProviderAction(providerAction.provider, providerAction.action)}
          >
            {t('provider.retry')}
          </button>
        </div>
      ) : null}

      {/* Above the trace, and never given up to an expanded stage: this is the one notice the
          user has to act on, and in the settings column the native webviews cover it. */}
      {stepTimeout && !stepTimeout.timedOut ? (
        <StepTimeoutDialog event={stepTimeout} onClose={onStepTimeoutClose} locale={locale} />
      ) : null}

      {/* Collapsing the stage is how the user asks to watch the run, so the trace takes the room. */}
      {processTrace && !effectiveStageExpanded ? (
        <ProcessTrace trace={processTrace} locale={locale} onDetailOpenChange={onTraceDetailOpenChange} grow={stageCollapsed} />
      ) : null}

      {/* The strip stays while the stage is expanded: switching AI is the reason to be looking at
          one, and losing the switcher to see it bigger trades the wrong thing away. Only the
          process trace gives up its room. */}
      <StatusStrip
        onOpenSettings={onOpenSettings}
        centeredProvider={centeredProvider}
        scrollFocusedProvider={scrollFocusedProvider}
        states={states}
        presentation={presentation}
        setPaneRef={setPaneRef}
        activateProvider={activateProvider}
        reconnectProvider={reconnectProvider}
        openingProvider={openingProvider}
        onChipClick={onChipClick}
        providers={providers}
      />
    </aside>
  );
}

function FirstRunPanel({
  providers,
  setCenterStageRef,
  activateProvider,
  openingProvider,
}: {
  providers: readonly AIProvider[];
  setCenterStageRef: (el: HTMLDivElement | null) => void;
  activateProvider: (provider: AIProvider) => Promise<void>;
  openingProvider?: AIProvider;
}) {
  const { t } = useI18n();
  return (
    // 固定 px 高度而非 rem：app 的字體大小設定可無上限放大 document root font-size，
    // rem-based min-h 會跟著放大並吃掉下方連線列可用的空間，px 才是真正的 bounded floor。
    <section
      ref={setCenterStageRef}
      aria-labelledby="first-run-title"
      className="grid min-h-[160px] flex-1 place-items-center overflow-auto rounded-lg border border-zinc-200 bg-gradient-to-b from-sky-50 to-white p-4 dark:border-zinc-800 dark:from-sky-950/30 dark:to-zinc-950"
    >
      <div className="w-full max-w-2xl text-center">
        <div className="mx-auto grid h-12 w-12 place-items-center rounded-full bg-sky-100 text-2xl dark:bg-sky-950" aria-hidden="true">
          ✦
        </div>
        <h1 id="first-run-title" className="mt-4 text-xl font-semibold text-zinc-950 dark:text-zinc-50">
          {t('onboarding.title')}
        </h1>
        <p className="mx-auto mt-2 max-w-lg text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">{t('onboarding.description')}</p>
        <div className="mt-5 grid grid-cols-2 gap-2 min-[900px]:grid-cols-3">
          {providers.map((provider) => {
            const opening = openingProvider === provider;
            return (
              <button
                key={provider}
                type="button"
                className="rounded-md border border-zinc-300 bg-white px-4 py-3 text-left text-sm font-medium shadow-sm transition hover:border-sky-500 hover:bg-sky-50 disabled:cursor-wait disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:border-sky-600 dark:hover:bg-sky-950/50"
                disabled={openingProvider !== undefined}
                onClick={() => void activateProvider(provider)}
              >
                <span className="flex items-center gap-2">
                  <span className="default-provider-action-label min-w-0 truncate">{opening ? t('provider.opening') : `${t('provider.open')} ${AI_PROVIDERS[provider].name}`}</span>
                </span>
              </button>
            );
          })}
        </div>
        <p className="mt-4 text-xs text-zinc-500 dark:text-zinc-400">{t('onboarding.hint')}</p>
      </div>
    </section>
  );
}

function FocusStage({
  provider,
  state,
  centerSurface,
  centerText,
  centerTextFinal,
  hiddenByUser,
  hiddenByCenter,
  setCenterStageRef,
  activateProvider,
  opening,
  onManualFocusControl,
  onEnlargeCenter,
  onCollapseCenter,
  onOpenLogin,
  onReload,
  onOpenInBrowser,
  reportProvider,
  reportBusy,
  onMoreMenuOpenChange,
  stageExpanded,
  onToggleStageExpanded,
  stageCollapsed,
  onToggleStageCollapsed,
  awaitingAnswer,
}: {
  provider: AIProvider;
  state: ProviderState;
  centerSurface: CenterSurface;
  centerText?: string;
  centerTextFinal: boolean;
  hiddenByUser: boolean;
  hiddenByCenter: boolean;
  setCenterStageRef: (el: HTMLDivElement | null) => void;
  activateProvider: (provider: AIProvider) => Promise<void>;
  opening: boolean;
  onManualFocusControl: (provider: AIProvider) => void;
  onEnlargeCenter: () => void;
  onCollapseCenter: () => void;
  onOpenLogin: (provider: AIProvider) => Promise<void>;
  onReload: (provider: AIProvider) => Promise<void>;
  onOpenInBrowser: (provider: AIProvider) => Promise<void>;
  reportProvider: (provider: AIProvider) => Promise<void>;
  reportBusy: boolean;
  onMoreMenuOpenChange?: (open: boolean) => void;
  stageExpanded: boolean;
  onToggleStageExpanded?: () => void;
  stageCollapsed: boolean;
  onToggleStageCollapsed: () => void;
  awaitingAnswer: boolean;
}) {
  const { t } = useI18n();
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const hidden = hiddenByUser || hiddenByCenter;
  const showLoginCta = state.login === 'logged_out' || state.login === 'blocked';
  const moreMenuId = `provider-actions-${provider}`;

  useEffect(() => {
    setMoreMenuOpen(false);
  }, [provider]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    onMoreMenuOpenChange?.(true);
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMoreMenuOpen(false);
    };
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && moreMenuRef.current?.contains(target)) return;
      setMoreMenuOpen(false);
    };
    document.addEventListener('keydown', closeOnEscape);
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    return () => {
      document.removeEventListener('keydown', closeOnEscape);
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      onMoreMenuOpenChange?.(false);
    };
  }, [moreMenuOpen, onMoreMenuOpenChange]);

  const collapseToggle = (
    <button
      type="button"
      className="min-w-8 border border-zinc-300 dark:border-zinc-700 px-2 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
      aria-expanded={!stageCollapsed}
      aria-label={stageCollapsed ? t('provider.restoreFromTitle') : t('provider.collapseToTitle')}
      title={stageCollapsed ? t('provider.restoreFromTitle') : t('provider.collapseToTitle')}
      onClick={onToggleStageCollapsed}
    >
      <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        {stageCollapsed ? <path d="M9 6l6 6-6 6" /> : <path d="M6 9l6 6 6-6" />}
      </svg>
    </button>
  );

  // Collapsed keeps the title row and the way back, nothing else: the point is to give the room
  // to whatever is under the stage, so the header must not stay as tall as it is when open.
  if (stageCollapsed) {
    return (
      <section
        className="flex flex-col overflow-hidden border border-sky-300 dark:border-sky-900 bg-zinc-50 dark:bg-zinc-900"
        onPointerDownCapture={() => onManualFocusControl(provider)}
      >
        <div className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
          <span className="flex min-w-0 items-center gap-2 truncate">
            <ProviderLogo provider={provider} />
            <span className="truncate">{AI_PROVIDERS[provider].name}</span>
          </span>
          {collapseToggle}
        </div>
      </section>
    );
  }

  return (
    <section
      className="flex min-h-[160px] flex-1 flex-col overflow-hidden border border-sky-300 dark:border-sky-900 bg-zinc-50 dark:bg-zinc-900"
      onPointerDownCapture={() => onManualFocusControl(provider)}
    >
      <div className="flex items-center justify-between gap-2 border-b border-sky-300 dark:border-sky-900 px-3 py-2 text-sm">
        <span className="flex min-w-0 items-center gap-2 truncate">
          <ProviderLogo provider={provider} />
          <span className="truncate">{AI_PROVIDERS[provider].name}</span>
        </span>
        <div className="flex flex-wrap justify-end gap-2 text-xs">
          {centerSurface === 'text' ? (
            <button type="button" className="border border-zinc-300 dark:border-zinc-700 px-2 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800" onClick={onEnlargeCenter}>
              {t('provider.realPage')}
            </button>
          ) : (
            <button type="button" className="border border-zinc-300 dark:border-zinc-700 px-2 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800" onClick={onCollapseCenter}>
              {t('provider.textView')}
            </button>
          )}
          {/* Next to the page the user is watching: the waiting banner sits in the settings column,
              out of sight while they judge whether this answer is done. */}
          {awaitingAnswer ? (
            <button
              type="button"
              className="border border-amber-400 dark:border-amber-700 bg-amber-50 dark:bg-amber-950 px-2 py-1 text-amber-800 dark:text-amber-100 hover:bg-amber-100 dark:hover:bg-amber-900"
              onClick={() => takeVisibleAnswer(provider)}
            >
              {t('stepTimeout.takeAnswer')}
            </button>
          ) : null}
          {collapseToggle}
          {onToggleStageExpanded ? (
            <button
              type="button"
              className="min-w-8 border border-zinc-300 dark:border-zinc-700 px-2 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              aria-pressed={stageExpanded}
              aria-label={stageExpanded ? t('provider.collapseStage') : t('provider.expandStage')}
              title={stageExpanded ? t('provider.collapseStage') : t('provider.expandStage')}
              onClick={onToggleStageExpanded}
            >
              {/* Same corner-arrow pair the transcript maximise button uses, so one icon means one
                  thing across the app. The word moves to aria-label/title rather than disappearing. */}
              {stageExpanded ? (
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
          ) : null}
          {showLoginCta ? (
            <button
              type="button"
              className="border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950 px-2 py-1 text-amber-800 dark:text-amber-100 hover:bg-amber-100 dark:hover:bg-amber-900"
              onClick={() => void onOpenLogin(provider)}
            >
              {t('provider.login')}
            </button>
          ) : null}
          {/* The menu is HTML, and on the real page the native webview sits on top of it: the popup
              opens behind the site and the button reads as dead. It belongs to the text face only. */}
          {centerSurface === 'text' ? (
          <div ref={moreMenuRef} className="relative">
            <button
              type="button"
              className="min-w-8 border border-zinc-300 dark:border-zinc-700 px-2 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              aria-label={t('provider.moreActions')}
              aria-haspopup="menu"
              aria-expanded={moreMenuOpen}
              aria-controls={moreMenuId}
              onClick={() => setMoreMenuOpen((current) => !current)}
            >
              <span aria-hidden="true">&#8943;</span>
            </button>
            {moreMenuOpen ? (
              <div
                id={moreMenuId}
                role="menu"
                className="absolute right-0 z-20 mt-1 min-w-32 border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 p-1 shadow-lg"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="block w-full px-2 py-1.5 text-left text-xs text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    void onReload(provider);
                  }}
                  disabled={state.webview !== 'loaded'}
                >
                  {t('provider.reload')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="block w-full px-2 py-1.5 text-left text-xs text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    void reportProvider(provider);
                  }}
                  disabled={reportBusy}
                >
                  {t('provider.report')}
                </button>
              </div>
            ) : null}
          </div>
          ) : null}
        </div>
      </div>
      {provider === 'meta' && showLoginCta ? (
        <div className="border-b border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
          {t('provider.metaLoginGuidance')}
        </div>
      ) : null}
      {/* WebView 以此區域定位，讓上方標題列（含「文字檢視」返回鈕）保持可見 */}
      <div ref={setCenterStageRef} className="flex min-h-0 flex-1 flex-col">
      {state.adapter === 'broken' ? (
        <div className="border-b border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950 px-3 py-2 text-xs text-red-800 dark:text-red-200">{t('provider.adapterBroken')}</div>
      ) : null}
      {state.bridge === 'degraded' ? (
        <div className="border-b border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
          {t('provider.bridgeDegradedReload')}
        </div>
      ) : null}
      {(provider === 'gemini' || provider === 'grok') && state.login === 'blocked' ? (
        <div className="flex items-center justify-between gap-2 border-b border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
          <span>{t(provider === 'grok' ? 'provider.grokChallengeActive' : 'provider.embeddedLoginBlocked')}</span>
          <button type="button" className="border border-amber-300 dark:border-amber-700 px-2 py-1 hover:bg-amber-100 dark:hover:bg-amber-900" onClick={() => void onOpenInBrowser(provider)}>
            {t('provider.openInBrowser')}
          </button>
        </div>
      ) : null}
      {/* Both of Grok's gates are invisible to the app: which sign-in buttons exist is decided on the
          x.ai account page, and the age question arrives as a chat message the status detectors read
          as a normal ready page. Said here, while the user is still logged out, because that is the
          moment before they walk into either one. */}
      {provider === 'grok' && state.login === 'logged_out' ? (
        <div className="flex items-start justify-between gap-2 border-b border-sky-300 dark:border-sky-900 bg-sky-50 dark:bg-sky-950 px-3 py-2 text-xs text-sky-800 dark:text-sky-200">
          <span>{t('provider.grokSignInNotes')}</span>
          <button
            type="button"
            className="shrink-0 border border-sky-300 dark:border-sky-700 px-2 py-1 hover:bg-sky-100 dark:hover:bg-sky-900"
            onClick={() => void host.app.openExternal('https://accounts.x.ai/account')}
          >
            {t('provider.grokAccountPage')}
          </button>
        </div>
      ) : null}
      {state.webview !== 'loaded' ? (
        <div className="grid flex-1 place-items-center p-6 text-center" role="status" aria-live="polite">
          {opening || state.webview === 'creating' ? (
            <div className="text-sm text-zinc-600 dark:text-zinc-300">
              <span className="mx-auto mb-3 block h-6 w-6 animate-spin rounded-full border-2 border-zinc-300 border-t-sky-600 motion-reduce:animate-none dark:border-zinc-700 dark:border-t-sky-400" aria-hidden="true" />
              {t('provider.opening')} {AI_PROVIDERS[provider].name}
            </div>
          ) : (
            <button type="button" className="rounded border border-sky-500 bg-sky-50 px-4 py-2 text-sm font-medium text-sky-800 hover:bg-sky-100 dark:border-sky-700 dark:bg-sky-950 dark:text-sky-100 dark:hover:bg-sky-900" onClick={() => void activateProvider(provider)}>
              {t('provider.open')} {AI_PROVIDERS[provider].name}
            </button>
          )}
        </div>
      ) : centerSurface === 'text' ? (
        <TextCenterView
          thinking={state.thinking}
          centerText={centerText}
          centerTextFinal={centerTextFinal}
          idleText={showLoginCta ? t('provider.signInPrompt') : state.dom === 'ready' ? t('provider.centerReady') : t('provider.checking')}
        />
      ) : hidden ? (
        <div className="grid flex-1 place-items-center p-3 text-xs text-zinc-500 dark:text-zinc-500">
          {t('provider.nativeWebviewHidden')}
        </div>
      ) : null}
      </div>
    </section>
  );
}

export function TextCenterView({
  thinking,
  centerText,
  centerTextFinal,
  idleText,
}: {
  thinking: boolean;
  centerText?: string;
  centerTextFinal: boolean;
  idleText?: string;
}) {
  const { t } = useI18n();
  if (thinking && !centerTextFinal) {
    return (
      <div className="grid flex-1 place-items-center p-3">
        <div className="flex items-center gap-3">
          <div className="whitespace-pre-wrap text-sm italic text-zinc-500 dark:text-zinc-500">{t('chat.thinking')}</div>
        </div>
      </div>
    );
  }

  if (centerText) {
    return (
      <div className="flex-1 overflow-auto p-3 text-zinc-900 dark:text-zinc-100">
        <div className="reading-text">
          <MarkdownText text={centerText} />
        </div>
      </div>
    );
  }

  return <div className="grid flex-1 place-items-center p-3 text-center text-sm text-zinc-500 dark:text-zinc-400" role="status">{idleText ?? t('provider.centerIdle')}</div>;
}

function StatusStrip({
  onOpenSettings,
  centeredProvider,
  scrollFocusedProvider,
  states,
  presentation,
  setPaneRef,
  activateProvider,
  reconnectProvider,
  openingProvider,
  onChipClick,
  providers,
}: {
  centeredProvider?: AIProvider;
  scrollFocusedProvider?: AIProvider;
  states: Record<AIProvider, ProviderState>;
  presentation: PresentationByProvider;
  setPaneRef: (provider: AIProvider, el: HTMLElement | null) => void;
  activateProvider: (provider: AIProvider) => Promise<void>;
  reconnectProvider: (provider: AIProvider) => Promise<void>;
  openingProvider?: AIProvider;
  onChipClick?: (provider: AIProvider) => void;
  onOpenSettings: () => void;
  providers: readonly AIProvider[];
}) {
  const { t } = useI18n();
  return (
    <section aria-labelledby="provider-connections-title" className="mt-3 shrink-0 overflow-x-auto overflow-y-hidden rounded border border-zinc-200 bg-white px-2 py-2 dark:border-zinc-800 dark:bg-zinc-950">
      {/* Settings lives here, not in the conversation toolbar: that column is hidden at start-up
          until a provider can receive a question, which is exactly when someone needs to reach
          settings. This strip is on screen from the first frame. */}
      <div className="mb-2 flex items-center justify-between gap-3 px-0.5">
        <h2 id="provider-connections-title" className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">{t('provider.connections')}</h2>
        <div className="flex min-w-0 items-center gap-3">
          <span className="min-w-0 truncate text-xs text-zinc-500 dark:text-zinc-400">{t('provider.connectionsHint')}</span>
          <button
            type="button"
            className="shrink-0 border border-zinc-300 px-2 py-1 text-xs text-zinc-800 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
            onClick={onOpenSettings}
          >
            {t('header.settings')}
          </button>
        </div>
      </div>
      {/* Rows break on each card's content width, then the cards grow to share the row: one row when the history sidebar is
          hidden and there is room for all five, wrapping only when there is not. */}
      <div className="flex flex-wrap gap-1.5">
        {providers.map((provider) => (
          <StatusStripItem
            key={provider}
            provider={provider}
            state={states[provider]}
            presentation={presentation[provider]}
            centered={provider === centeredProvider}
            scrollFocused={provider === scrollFocusedProvider}
            setPaneRef={setPaneRef}
            activateProvider={activateProvider}
            reconnectProvider={reconnectProvider}
            openingProvider={openingProvider}
            onChipClick={onChipClick}
          />
        ))}
      </div>
    </section>
  );
}

function StatusStripItem({
  provider,
  state,
  presentation,
  centered,
  scrollFocused,
  setPaneRef,
  activateProvider,
  reconnectProvider,
  openingProvider,
  onChipClick,
}: {
  provider: AIProvider;
  state: ProviderState;
  presentation: WebviewPresentationState;
  centered: boolean;
  scrollFocused: boolean;
  setPaneRef: (provider: AIProvider, el: HTMLElement | null) => void;
  activateProvider: (provider: AIProvider) => Promise<void>;
  reconnectProvider: (provider: AIProvider) => Promise<void>;
  openingProvider?: AIProvider;
  onChipClick?: (provider: AIProvider) => void;
}) {
  const { t } = useI18n();
  const status = chipState(state, presentation, t);
  const stuck = isStuckProvider(state);
  const accessibleLabel = `${AI_PROVIDERS[provider].name}: ${status.label}${
    stuck ? ` · ${t('provider.clickToRecover')}` : ''
  }${scrollFocused ? ` · ${t('provider.currentlyReading')}` : ''}`;
  const focusProvider = () => {
    onChipClick?.(provider);
    if (stuck) {
      void reconnectProvider(provider);
      return;
    }
    if (centered && state.webview === 'loaded') return;
    void activateProvider(provider);
  };

  return (
    <button
      type="button"
      ref={(el) => setPaneRef(provider, el)}
      aria-label={accessibleLabel}
      aria-pressed={centered}
      title={stuck || scrollFocused ? accessibleLabel : undefined}
      disabled={state.webview === 'creating' || openingProvider !== undefined}
      className={`relative min-w-fit flex-1 basis-0 rounded border px-2 py-1.5 text-left transition-colors disabled:cursor-wait disabled:opacity-70 ${
        centered
          ? 'cursor-default border-sky-400 bg-sky-50 dark:border-sky-700 dark:bg-sky-950/40'
          : 'cursor-pointer border-zinc-200 bg-zinc-50 hover:border-sky-400 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-sky-700'
      }`}
      onClick={focusProvider}
    >
      {scrollFocused ? (
        <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-sky-600 dark:bg-sky-400" aria-hidden="true" />
      ) : null}
      <span className="flex min-w-0 items-center gap-2">
        <ProviderLogo provider={provider} />
        <span className="min-w-0">
          <span className="block truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">{AI_PROVIDERS[provider].name}</span>
          <span className="mt-1 flex min-w-0 items-center gap-1">
            <span className={`h-2 w-2 shrink-0 rounded-full ${status.dotClassName}`} aria-hidden="true" />
            <span className={`min-w-0 truncate text-xs ${status.className}`}>{openingProvider === provider ? t('connection.connecting') : status.label}</span>
          </span>
        </span>
      </span>
    </button>
  );
}

export function AdapterAccessPanel({ id, summary }: { id: string; summary: AdapterPermissionSummary }) {
  const { t } = useI18n();

  return (
    <section id={id} className="border-b border-sky-300 dark:border-sky-900 bg-sky-50 dark:bg-sky-950/30 px-3 py-3 text-xs text-zinc-700 dark:text-zinc-300">
      {/* Heading and the provider list on their own lines: side by side, five logos squeezed the
          heading into two lines. */}
      <div className="mb-3 space-y-2">
        <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{t('provider.access.heading')}</h3>
        {summary.provider ? (
          <span className="flex items-center gap-1 text-xs text-sky-700 dark:text-sky-200">
            <ProviderLogo provider={summary.provider} />
            {summary.providerName}
          </span>
        ) : (
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-sky-700 dark:text-sky-200">
            <span>{t('provider.access.appliesTo')}</span>
            {ALL_AI_PROVIDERS.map((candidate) => (
              <span key={candidate} className="flex items-center gap-1">
                <ProviderLogo provider={candidate} />
                {AI_PROVIDERS[candidate].name}
              </span>
            ))}
          </span>
        )}
      </div>
      <div className="grid gap-3">
        <PermissionGroup title={t('provider.access.readTitle')} lines={summary.reads} />
        <PermissionGroup title={t('provider.access.writeTitle')} lines={summary.writes} />
        <PermissionGroup title={t('provider.access.cannotTitle')} lines={summary.cannot} />
      </div>
      {summary.note ? <p className="mt-3 border-t border-sky-300 dark:border-sky-900 pt-2 text-xs leading-relaxed text-zinc-500 dark:text-zinc-500">{summary.note}</p> : null}
    </section>
  );
}

function PermissionGroup({ title, lines }: { title: string; lines: AdapterPermissionSummary['reads'] }) {
  return (
    <section>
      <div className="mb-1 font-semibold uppercase text-zinc-900 dark:text-zinc-100">{title}</div>
      <ul className="space-y-2">
        {lines.map((line) => (
          <li key={line.title}>
            <span className="font-medium text-zinc-800 dark:text-zinc-200">{line.title}:</span> <span className="leading-relaxed text-zinc-600 dark:text-zinc-400">{line.detail}</span>
            {line.selectors ? (
              <ul className="mt-1 space-y-1 border-l border-zinc-300 dark:border-zinc-700 pl-2">
                {line.selectors.map((selector) => (
                  <li key={selector}>
                    <code className="break-all text-xs text-sky-700 dark:text-sky-200">{selector}</code>
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
