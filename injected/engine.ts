import type { AIProvider, BridgeMessage } from '../shared/types';
import { CHATGPT_FOLLOW_UP_LABELS, CHATGPT_STOP_LABELS } from './chatgptLabels';
import { isProviderChallengeActive } from './challenge';
import { buildReportDigest, type ReportElement } from './reportDigest';
import { finalResponseText, serializeResponseText } from './responseSerializer';

type InputStrategyName = 'default' | 'prosemirror-paste' | 'quill-angular';
type SendStrategy = 'click' | 'enter';

interface DetectorObject {
  selector: string;
  textIncludes?: string;
  textExcludes?: string;
}

type Detector = string | DetectorObject;
type ChallengeMutationGuard = () => void;

interface AdapterConfig {
  provider: AIProvider;
  adapterVersion: number;
  inputSelectors: string[];
  sendButtonSelectors: string[];
  responseSelectors: string[];
  loginDetectors: string[];
  loggedOutDetectors?: Detector[];
  thinkingDetectors?: Detector[];
  stopButtonSelectors?: string[];
  inputStrategy: InputStrategyName;
  sendStrategy?: SendStrategy;
  timing?: {
    doneDelayMs?: number;
    chunkDebounceMs?: number;
    statusIntervalMs?: number;
    backupPollMs?: number;
  };
}

// The live controls first shipped against v7 of both providers. Newer hot
// adapters must be able to retire them, including the separate activity checks.
// The bundled grok adapter is v9 (the sign-in hosts), with the same live controls.
function usesGrokLiveControls(config: AdapterConfig): boolean {
  return config.provider === 'grok' && [7, 8, 9].includes(config.adapterVersion);
}

function usesChatGptLiveControls(config: AdapterConfig): boolean {
  return config.provider === 'chatgpt' && [7, 8, 9].includes(config.adapterVersion);
}

// The bundled Claude adapter here is v5; upstream ships the same live controls with v6.
function usesClaudeLiveControls(config: AdapterConfig): boolean {
  return config.provider === 'claude' && [5, 6].includes(config.adapterVersion);
}

// Resolve live controls once for both capture and diagnostics.
export function effectiveAdapter(config: AdapterConfig): AdapterConfig {
  if (usesGrokLiveControls(config)) {
    return {
      ...config,
      inputSelectors: [...GROK_LIVE_TEXTAREA_SELECTORS, ...config.inputSelectors],
      loginDetectors: [...config.loginDetectors, ...GROK_LIVE_TEXTAREA_SELECTORS],
    };
  }
  if (usesChatGptLiveControls(config)) {
    if (config.adapterVersion !== 9) {
      return {
        ...config,
        sendButtonSelectors: [...config.sendButtonSelectors, CHATGPT_SUBMIT_BUTTON, CHATGPT_SEND_MESSAGE_BUTTON],
      };
    }
    return {
      ...config,
      sendButtonSelectors: [...config.sendButtonSelectors, ...CHATGPT_LIVE_SEND_BUTTON_SELECTORS],
      responseSelectors: [
        ...config.responseSelectors,
        '[data-testid="assistant-message"]:not([data-markdown-text-tone="tertiary"])',
        '[data-testid^="conversation-turn-"] [data-turn="assistant"] .markdown',
        '[data-testid^="conversation-turn-"] [data-role="assistant"] .markdown',
      ],
      stopButtonSelectors: [...(config.stopButtonSelectors ?? []), 'button[data-testid="composer-stop-button"]'],
    };
  }
  if (config.provider === 'meta' && config.adapterVersion === 3) {
    const hydrated = [
      '[data-testid="composer-input"][contenteditable="true"]',
      'textarea[data-testid="composer-input"]',
      'input[data-testid="composer-input"]',
    ];
    // The page without data-testid composers: its labels are translated, so match the form.
    const composer = 'form[data-composer] textarea[name="prompt"]';
    // With an image attached, that page hides the textarea and edits the prompt here instead.
    const attachmentEditor = 'form[data-composer] [data-editor][role="textbox"]';
    return {
      ...config,
      inputSelectors: [...hydrated, composer, attachmentEditor, ...config.inputSelectors],
      loginDetectors: [...hydrated, composer, attachmentEditor, ...config.loginDetectors],
      sendButtonSelectors: [...config.sendButtonSelectors, 'form[data-composer] button[type="submit"]'],
      stopButtonSelectors: [...(config.stopButtonSelectors ?? []), 'form[data-composer] button[data-stop]'],
    };
  }
  if (config.provider === 'claude') {
    // Adapter v6 names the transcript body but not the bare reply-text body: the v1.9.8 engine reads
    // the last match, so that selector would cut a transcript reply down to its last fragment there.
    // Here a transcript root takes precedence over its nested reply-text fragments. The bundled
    // v5 adapter gets the same two bodies, and every version gets the whole message.
    const bodies = [
      ...(usesClaudeLiveControls(config)
        ? [
            '[data-testid="assistant-message"] [data-transcript-engine-root]',
            '[data-testid="assistant-message"] [data-perf-reply-text]',
          ]
        : []),
      CLAUDE_ASSISTANT_MESSAGE_SELECTOR,
    ].filter((selector) => !config.responseSelectors.includes(selector));
    if (bodies.length > 0) return { ...config, responseSelectors: [...config.responseSelectors, ...bodies] };
  }
  return config;
}

interface MacEngineState {
  bootId: string;
  adapterVersion: number;
  stop?: () => void;
  finish?: () => void;
  takeLate?: () => string;
}

// The send-time filters a failed wait drops, kept so a reply that lands after the host gave up
// can still be told apart from the replies that were already on the page.
interface LateResponseBaseline {
  responseBaselineEls: Set<Element>;
  responseBaselineTextCounts: Map<string, number>;
  pendingPromptText: string;
  matchingChatGptUserTurnBaseline: number;
  activeChatGptUserTurnAnchor: Element | null;
  chatGptPreSendUserTurns: Element[];
  chatGptUserTurnAnchorLatched: boolean;
  chatGptResponseGenerationObserved: boolean;
}

type InputStrategy = (el: Element, text: string, assertCanMutate: ChallengeMutationGuard) => void | Promise<void>;

interface RetryLookupOptions {
  intervalMs?: number;
  timeoutMs?: number;
}

interface SendActivationResult {
  ok: boolean;
  path: 'button-click' | 'enter-key';
  detail?: string;
}

const SELECTOR_RETRY_INTERVAL_MS = 250;
const INPUT_SELECTOR_TIMEOUT_MS = 2500;
const SEND_BUTTON_SELECTOR_TIMEOUT_MS = 800;
const PRE_SEND_DELAY_MS = 800;
const SEND_RETRY_DELAY_MS = 1500;
const SEND_FINAL_VERIFY_DELAY_MS = 1500;
// A pasted image is uploaded by the provider before it counts as an attachment, and a send fired
// during that upload either drops it or is refused. Wait after each paste.
// notes: a fixed wait, not a signal that the upload finished -- every provider shows that
//        differently. Watch the composer for the thumbnail if a slow connection drops images.
const IMAGE_PASTE_SETTLE_MS = 2000;
// Long enough for ProseMirror to re-render the composer from its own document. A check in the
// same tick reads the DOM we just wrote, not the state the editor will settle on.
const COMPOSER_SETTLE_MS = 300;
// Claude may keep Send disabled while an attached image uploads (not verified on the live page),
// so a turn with images waits this long for the button before reporting it as disabled.
// notes: a fixed ceiling -- an upload slower than this still reports a disabled button. Watch the
//        upload state on the page if that happens.
const IMAGE_UPLOAD_SEND_TIMEOUT_MS = 15_000;
const CHATGPT_INITIAL_SEND_CONFIRMATION_DELAY_MS = 10_000;
const CHATGPT_FALLBACK_SEND_CONFIRMATION_DELAY_MS = 4_000;
const CHATGPT_USER_MESSAGE_SELECTORS = [
  '[data-message-author-role="user"]',
  '[data-testid="user-message"]',
  'div[id^="response-"].items-end',
  '.message-bubble.user',
  '[data-user-message-bubble]',
];
const CHATGPT_USER_MESSAGE_SELECTOR = CHATGPT_USER_MESSAGE_SELECTORS.join(', ');
const CHATGPT_SUBMIT_BUTTON = 'button[data-testid="composer-submit-button"]';
const CHATGPT_SEND_MESSAGE_BUTTON = 'button[aria-label="Send message"]';
const CHATGPT_LIVE_SEND_BUTTON_SELECTORS = [
  CHATGPT_SUBMIT_BUTTON,
  'button[id="composer-submit-button"]:not([data-testid="composer-stop-button"])',
  'button[data-testid="composer-send-button"]',
  CHATGPT_SEND_MESSAGE_BUTTON,
  'button[data-composer-primary-action][type="submit"]',
];
const PRIMARY_ACTION = 'button[data-composer-primary-action]';
const RECORDING_BAR = '[data-dictation-recording-controls], [data-testid="audio-attachment-recording"]';
const EDITORS = 'textarea, .ProseMirror, [contenteditable="true"]';
// ChatGPT puts editable widgets inside long answers, ahead of the composer in the DOM.
const CHATGPT_ANSWER_EDITORS = '[data-oai-writing-block-surface], [data-client-defined-widget]';
const INACTIVE_CONTROL = '[hidden], [inert], [aria-hidden="true"], dialog, [role="dialog"]';
const CLAUDE_SEND = /^(send( message)?|傳送訊息|送出|发送消息|送信|メッセージを送信|senden|nachricht senden|전송|메시지 보내기|envoyer( le message)?|enviar( mensaje| mensagem)?|invia( messaggio)?|kirim( pesan)?|संदेश भेजें)$/i;
const CLAUDE_STOP = new Set([
  '停止', '停止回應', '停止回答', '停止回复', '停止回覆', '応答を停止', '回答を停止', '応答を停止する', '回答を停止する',
  '응답 중지', '답변 중지', '응답 생성 중지', 'Antwort stoppen', 'Antwort anhalten', 'Arrêter la réponse',
  'Detener respuesta', 'Detener la respuesta', 'Interromper resposta', 'Interrompi risposta',
]);
const GEMINI_STOP = new Set(['Stop response', 'Stop', '停止回應', '回答を停止', '대답 생성 중지', 'Antwort stoppen', 'Parar resposta', '停止回覆']);
const GEMINI_STOP_SELECTOR = 'button.send-button.stop, button[data-test-id="stop-button"]';
const CHATGPT_COLLAPSED_PROMPT_MIN_SOURCE_CHARS = 512;
const CHATGPT_COLLAPSED_PROMPT_MIN_VISIBLE_CHARS = 80;
const CHATGPT_COLLAPSED_PROMPT_PREFIX_CHARS = 160;
const GROK_LIVE_STOP_BUTTON_SELECTOR = 'button[data-testid="chat-stop-button"]';
const GROK_LIVE_TEXTAREA_SELECTORS = [
  '[data-testid="chat-input"] textarea[aria-label="Ask Grok anything"]',
  'textarea[aria-label="Ask Grok anything"]',
  '[data-testid="chat-input"] textarea',
];
const CHATGPT_TERMINAL_SAMPLE_INTERVAL_MS = 400;
const CHATGPT_TERMINAL_MIN_STABLE_MS = 1200;
const CHATGPT_TERMINAL_MIN_SAMPLES = 3;
const DOCUMENT_POSITION_DISCONNECTED = 0x01;
const DOCUMENT_POSITION_FOLLOWING = 0x04;
const USER_MESSAGE_ANCESTOR_SELECTOR = [
  '[data-message-author-role="user"]',
  '[data-testid="user-message"]',
  'div[id^="response-"].items-end',
  '.message-bubble.user',
  '[data-user-message-bubble]',
  '[data-content-search-unit-key$=":user"]',
  '[data-chatgpt-search-unit-key$=":user"]',
].join(', ');

// A finished ChatGPT turn grows a copy control, without needing hover. The stop button is removed
// before the last render batch lands, and multi-step answers (search, reasoning) can drop it
// entirely during an intermediate pause, so relying on it alone reads a pause as "finished".
// This second signal covers the window the stop button cannot see.
//
// [data-turn-key] is the signed-in Chat/Work exchange. That layout has no conversation-turn
// testid; one element wraps the user bubble and the reply. .turn-action-controls button is the
// finished-turn row on that layout. zh-TW labels the copy control with something other than
// "Copy", so the selector matches the row and not an aria-label. The user message has its own
// .turn-action-controls row (Copy message / Share prompt / Edit message), so a control inside a
// user message never counts.
//
// This lives in the engine rather than the adapter JSON on purpose: thinkingDetectors is a flat
// selector array that cannot express "the last turn is missing this element", and its seed values
// are pinned by the frozen seed table in scripts/check-adapters.mjs.
const TURN_COMPLETION_SIGNALS: Partial<Record<AIProvider, { turn: string; complete: string }>> = {
  chatgpt: {
    turn: '[data-testid^="conversation-turn-"], [data-turn-key]',
    complete: '[data-testid="copy-turn-action-button"], .turn-action-controls button',
  },
  // Grok needs the same cover, and needs it more: measured on grok.com 2026-08-28, none of its
  // thinkingDetectors fire at all. The stop button carries no data-testid and its aria-label is
  // translated ("停止模型響應"), [data-streaming] never appears, and .thinking-container reads
  // "運作了 6 秒" rather than "Thinking". isThinking() is therefore false for the whole turn, so an
  // answer that pauses over doneDelayMs to run a search was finished on its opening line alone.
  // Every turn owns an .action-buttons bar. It is created empty with the turn and fills with the
  // copy/share/rate buttons only once the answer is complete, so the last bar in the document
  // holding no button is the one signal that survives a UI language change.
  grok: {
    turn: '.action-buttons',
    complete: 'button',
  },
};

const CHATGPT_STRONG_ACTIVITY_SELECTORS = [
  '[aria-busy="true"]',
  '[data-streaming="true"]',
  '[data-is-streaming="true"]',
  'span.loading-shimmer',
  '.loading-shimmer',
  '[class*="loading-shimmer"]',
];
const CHATGPT_PROGRESS_SELECTORS = ['[role="progressbar"]', 'progress'];
const REPLY_ACTIONS = '.turn-action-controls, [data-testid$="-action-button"]';
const CHATGPT_ACTIONS_AND_THINKING = [
  '[data-markdown-text-tone="tertiary"]',
  '[data-testid="thinking-status"]',
  REPLY_ACTIONS,
].join(', ');
const CHATGPT_REPLY_OMISSIONS = `${CHATGPT_ACTIONS_AND_THINKING}, [role="status"]`;
const META_HIDDEN = '.hidden, [hidden], [aria-hidden="true"]';
const META_THINKING_STATUS = '[data-testid="thinking-status"]';
// data-phase is idle between turns; every other value means a reply is in progress.
const META_BUSY_COMPOSER = 'form[data-composer][data-phase]:not([data-phase="idle"])';
// The layout without data-message-item: the reply text is the [data-body] of this message, beside
// the thinking status, the action row and the source list.
const META_ARTICLE_MESSAGE = '[data-testid="assistant-message"]';
const META_ASSISTANT_ARTICLE = '[role="article"][data-role="assistant"]';
const CHATGPT_EXTERNAL_STATUS_SELECTORS = ['[role="status"]'];
const CHATGPT_EXTERNAL_LIVE_REGION_SELECTORS = ['[aria-live]'];
const CHATGPT_VERIFIED_SIDECAR_SELECTORS = ['[data-testid*="thinking"]', '[data-testid*="reasoning"]'];
const CHATGPT_TURN_STATUS_SELECTORS = [
  ...CHATGPT_EXTERNAL_STATUS_SELECTORS,
  ...CHATGPT_EXTERNAL_LIVE_REGION_SELECTORS,
  ...CHATGPT_VERIFIED_SIDECAR_SELECTORS,
  '[class*="thinking"]',
  '[class*="reasoning"]',
];
const CHATGPT_PLAIN_ACTIVITY_ELEMENT_SELECTORS = ['div', 'span', 'p'];
// The current ChatGPT Pro surface renders this observed live phase as plain text without a
// durable role/class. Keep this fallback intentionally literal: answer prose can legitimately
// contain generic words such as "Planning" or "Working" and must not become a busy signal.
const CHATGPT_PLAIN_ACTIVITY_LABELS = ['pro thinking'];
const CHATGPT_ACTIVE_STATUS_LABELS = [
  'thinking',
  'pro thinking',
  'thinking longer for a better answer',
  'reasoning',
  'finalizing answer',
  'finalizing',
  'analyzing',
  'researching',
  'working on it',
  'working',
  'planning',
  'searching the web',
  'searching',
  'reading',
];
const CHATGPT_EXTERNAL_ACTIVE_STATUS_LABELS = [
  'thinking',
  'pro thinking',
  'thinking longer for a better answer',
  'reasoning',
  'finalizing answer',
  'finalizing',
];
const CHATGPT_STRONG_STOP_SELECTORS = [
  '[data-testid="stop-button"]',
  'button[data-testid="composer-stop-button"]',
  'button[aria-label="Stop generating"]',
  'button[aria-label="Stop streaming"]',
  'button[aria-label="Stop"]',
];

// Fail closed after the shipped 10-minute inactivity window if the positive completion signal
// never arrives. A selector rename must surface a retryable error instead of silently returning a
// partial answer, while fresh response text or the ordinary thinking detectors keep the wait alive.
const TURN_COMPLETION_CONFIRM_TIMEOUT_MS = 600_000;

const NATIVE_TURN_POLL_MS = 400;
const NATIVE_TURN_CONFIRM_TIMEOUT_MS = 8000;

interface ChatGptTerminalGateState {
  turn: Element | null;
  response: Element | null;
  completion: Element | null;
  responseText: string;
  stableSince: number;
  samples: number;
}

interface ResponseCandidate {
  element: Element;
  tail: Element;
  text: string;
}

export function isLikelyPromptEcho(responseText: string, promptText: string): boolean {
  const trimmedResponse = responseText.trim();
  const trimmedPrompt = promptText.trim();
  if (trimmedResponse && trimmedResponse === trimmedPrompt) return true;

  const responseKey = promptEchoComparisonKey(responseText);
  const promptKey = promptEchoComparisonKey(promptText);
  if (!responseKey || !promptKey) return false;
  if (responseKey === promptKey) return true;

  const shorterLength = Math.min(responseKey.length, promptKey.length);
  const longerLength = Math.max(responseKey.length, promptKey.length);
  if (shorterLength < 40 || shorterLength / longerLength < 0.9) return false;
  if (responseKey.includes(promptKey) || promptKey.includes(responseKey)) return true;

  const sampleLength = Math.min(80, Math.floor(shorterLength / 3));
  return (
    responseKey.slice(0, sampleLength) === promptKey.slice(0, sampleLength) &&
    responseKey.slice(-sampleLength) === promptKey.slice(-sampleLength)
  );
}

function promptEchoComparisonKey(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/```[^\r\n]*[\r\n]?/g, '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '');
}

export async function retryLookup<T>(lookup: () => T | null | undefined, options: RetryLookupOptions = {}): Promise<T | null> {
  const intervalMs = Math.max(1, options.intervalMs ?? SELECTOR_RETRY_INTERVAL_MS);
  const timeoutMs = Math.max(0, options.timeoutMs ?? INPUT_SELECTOR_TIMEOUT_MS);
  const startedAt = Date.now();

  while (true) {
    const found = lookup();
    if (found) return found;

    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) return null;

    await sleep(Math.min(intervalMs, timeoutMs - elapsed));
  }
}

// Sampled 2026-10-09 in the app's Claude webview: no element carries .font-claude-response any
// more (nodes:0), so every Claude step waited out the full timeout. The answer is now
// [data-testid="assistant-message"], beside [data-testid="user-message"]. The whole message, not
// its .standard-markdown, because one answer can hold several markdown blocks and only the last
// matched element is read; the serializer already drops the action buttons. The seed selectors in
// adapters/claude.json are frozen (scripts/check-adapters.mjs), so the current markup joins here.
const CLAUDE_ASSISTANT_MESSAGE_SELECTOR = '[data-testid="assistant-message"]';

// The assistant-message wrapper also holds the action row, whose relative timestamp ("現在") was
// captured as the answer's last line on 2026-10-09 although the page shows no such text. Read only
// the markdown blocks, in order; a message with none (a file card alone) falls back to the wrapper.
export function claudeMarkdownText(response: Element): string | null {
  if (response.getAttribute?.('data-testid') !== 'assistant-message') return null;
  const blocks = Array.from(response.querySelectorAll?.('.standard-markdown') ?? []);
  const outermost = blocks.filter((block) => !blocks.some((other) => other !== block && other.contains?.(block)));
  const text = outermost
    .map((block) => serializeResponseText(block))
    .filter(Boolean)
    .join('\n\n');
  return text || null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

// The clipboard cannot be read from an injected script, so the image arrives as a data URL and is
// rebuilt into a File here. Pasting that File is what every provider's composer already understands;
// nothing about it is provider-specific, which is why it lives beside the input strategies.
function fileFromDataUrl(dataUrl: string): File | undefined {
  const match = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!match) return undefined;
  try {
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    const subtype = match[1].slice('image/'.length);
    const extension = subtype === 'jpeg' ? 'jpg' : subtype.replace(/[^a-z0-9]/gi, '') || 'png';
    return new File([bytes], `pasted-image.${extension}`, { type: match[1] });
  } catch {
    return undefined;
  }
}

class InputInjectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputInjectionError';
  }
}

class ChallengeActiveError extends Error {
  constructor() {
    super('security challenge is active');
    this.name = 'ChallengeActiveError';
  }
}

class InactiveSendOperationError extends Error {
  constructor() {
    super('send operation is no longer active');
    this.name = 'InactiveSendOperationError';
  }
}

(function engine() {
  if (typeof window === 'undefined') return;
  if (window.self !== window.top) return;
  if (!window.__MAC_BRIDGE__) return;

  const bridge = window.__MAC_BRIDGE__;
  const existing = window.__MAC_ENGINE__ as MacEngineState | undefined;
  if (existing?.bootId === bridge.bootId) return;

  let adapter: AdapterConfig | undefined;
  let statusInterval: number | undefined;
  let responseTimeout: number | undefined;
  let finishResponseTimeout: number | undefined;
  let checkDoneInterval: number | undefined;
  let pollInterval: number | undefined;
  let lastSeenResponseEl: Element | null = null;
  let responseBaselineEls = new Set<Element>();
  let responseBaselineTextCounts = new Map<string, number>();
  let waitingForResponse = false;
  let passivelyCancelled = false;
  let responseGeneration = 0;
  let activeResponseGeneration = 0;
  let nextSendOperation = 0;
  let activeSendOperation: number | undefined;
  let lastResponseText = '';
  let lastMetaOwner: Element | null = null;
  let lastCompletionActivityAt = 0;
  let lastGrokThinking: boolean | undefined;
  let pendingPromptText = '';
  let pendingTurnHasImages = false;
  let injectionStageTrail = '';
  let nativeDraftText = '';
  let nativeResponseBaseline: Element[] = [];
  let nativeAdoptPending = false;
  let matchingChatGptUserTurnBaseline = 0;
  let activeChatGptUserTurnAnchor: Element | null = null;
  let chatGptPreSendUserTurns: Element[] = [];
  // True after this wait has adopted a post-baseline user turn, even if that node later detaches.
  let chatGptUserTurnAnchorLatched = false;
  // Latched only after generation is seen while this wait's baseline is already snapshotted.
  let chatGptResponseGenerationObserved = false;
  let lastChunkTime = 0;
  let lastActivatedInput: Element | null = null;
  let chatGptTerminalGate: ChatGptTerminalGateState = emptyChatGptTerminalGate();
  let lateResponseBaseline: LateResponseBaseline | undefined;

  window.__MAC_ENGINE__ = {
    bootId: bridge.bootId,
    adapterVersion: 0,
    stop,
    // The user can see a finished answer that the detectors have not confirmed yet. finish()
    // ends the wait by reading the response exactly as the normal completion path does.
    finish: () => finishResponse(),
    // The host already gave up on this turn, but the user says the answer arrived afterwards.
    // Returns that answer, or '' when the page holds nothing newer than the send-time baseline.
    takeLate: () => takeLateResponse(),
  };

  (window as unknown as { __MAC_REPORT__?: unknown }).__MAC_REPORT__ = {
    collect(adapterJson: unknown, appVersion: string) {
      try {
        const adapter = typeof adapterJson === 'string' ? JSON.parse(adapterJson) : adapterJson;
        return buildReportDigest(effectiveAdapter(adapter), {
          href: location.href,
          appVersion,
          querySelectorAll: (selector: string) =>
            Array.from(document.querySelectorAll(selector)) as unknown as ReportElement[],
        });
      } catch {
        return null;
      }
    },
  };

  const inputStrategies: Record<InputStrategyName, InputStrategy> = {
    default: defaultInjectInput,
    'prosemirror-paste': prosemirrorPasteInput,
    'quill-angular': quillAngularInput,
  };

  function syncFillTitleTurn(): Promise<void> {
    // emitTitleNow queues emitTitleFrame on titleEmitChain. Every strategy performs its first
    // composer mutation before its own first await, so the queued title write has to take this
    // turn first. Otherwise a wedge inside that mutation emits neither fill:start nor fill:done.
    return Promise.resolve();
  }

  function emitComposerFill(phase: 'start' | 'done', fillChars: number, fillMs?: number): void {
    try {
      if (typeof bridge.emitTitle !== 'function') return;
      const payload: { fill: 'start' | 'done'; fillChars: number; fillMs?: number; bootId: string } = {
        fill: phase,
        fillChars,
        bootId: bridge.bootId,
      };
      if (fillMs !== undefined) payload.fillMs = fillMs;
      bridge.emitTitle('STATUS_REPORT', payload, { immediate: true });
    } catch {
      // best effort diagnostic only
    }
  }

  bridge.onDispatch((message: BridgeMessage) => {
    if (message.action === 'ADAPTER_UPDATE') {
      installAdapter(message.payload as AdapterConfig);
      return;
    }
    if (message.action === 'SEND_MESSAGE' && (!adapter || !message.provider || message.provider === adapter.provider)) {
      const sendOperation = beginSendOperation(message.provider);
      if (sendOperation === undefined) return;
      if (abortAutomationForChallenge(message.provider, true, 'send', sendOperation)) return;
      if (rejectSendWhileProviderGenerating(message.provider, sendOperation)) return;
      const payload = message.payload as { text?: string; images?: string[] } | undefined;
      void sendMessage(payload?.text ?? '', message.provider, sendOperation, payload?.images ?? []);
      return;
    }
    if (message.action === 'FILL_DRAFT' && (!adapter || !message.provider || message.provider === adapter.provider)) {
      const operation = beginSendOperation(message.provider, 'fill');
      if (operation === undefined) return;
      const payload = message.payload as { text?: string } | undefined;
      void fillDraft(payload?.text ?? '', message.provider, operation).finally(() => releaseSendOperation(operation));
      return;
    }
    if (message.action === 'CANCEL_WORKFLOW' && (!adapter || !message.provider || message.provider === adapter.provider)) {
      // Timeout/Skip abandons capture only. Explicit Stop uses the separate stop() click path.
      if (waitingForResponse) {
        passivelyCancelled = true;
        lateResponseBaseline = captureLateResponseBaseline();
      }
      cancelResponseWait();
      activeSendOperation = undefined;
      return;
    }
    if (message.action === 'CHECK_STATUS') {
      reportStatus();
    }
  });

  function installAdapter(next: AdapterConfig & { hostRevision?: number }) {
    try {
      const state = window.__MAC_ENGINE__ as MacEngineState;
      // A newer host installation can explicitly switch sources or downgrade.
      const current = (adapter as typeof next | undefined)?.hostRevision ?? 0;
      const revision = next.hostRevision ?? 0;
      if (adapter && (revision < current || (revision === current && next.adapterVersion < adapter.adapterVersion))) return;
      // Unsupported fallback syntax must not disable a usable adapter on reload.
      // Probe detached from the live transcript and preserve fallback order.
      const candidate = effectiveAdapter(next);
      const probe = document.createElement('div');
      const supported = (detector: Detector) => {
        try {
          probe.querySelector(typeof detector === 'string' ? detector : detector.selector);
          return true;
        } catch {
          return false;
        }
      };
      const inputSelectors = candidate.inputSelectors.filter(supported);
      const responseSelectors = candidate.responseSelectors.filter(supported);
      const loginDetectors = candidate.loginDetectors.filter(supported);
      if (!inputSelectors.length || !responseSelectors.length || !loginDetectors.length) {
        logEngine('adapter update rejected: no usable input, response or login selector');
        return;
      }
      probe.querySelectorAll(responseSelectors.join(', '));
      adapter = {
        ...candidate, inputSelectors, responseSelectors, loginDetectors,
        sendButtonSelectors: candidate.sendButtonSelectors.filter(supported),
        loggedOutDetectors: candidate.loggedOutDetectors?.filter(supported),
        thinkingDetectors: candidate.thinkingDetectors?.filter(supported),
        stopButtonSelectors: candidate.stopButtonSelectors?.filter(supported),
      };
      state.adapterVersion = next.adapterVersion;
      if (statusInterval !== undefined) window.clearInterval(statusInterval);
      reportStatus();
      statusInterval = window.setInterval(reportStatus, timing('statusIntervalMs', 10_000));
      observeResponses();
    } catch {
      logEngine('adapter installation failed');
    }
  }

  function queryFirst(selectors: string[] = []): Element | null {
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el) return el;
    }
    return null;
  }

  function queryFirstVisible(
    selectors: string[] = [],
    accepts: (element: Element) => boolean = () => true,
    root: ParentNode = document,
  ): Element | null {
    for (const selector of selectors) {
      const matches = root.querySelectorAll(selector);
      for (const match of matches) {
        if (accepts(match) && isElementVisible(match)) return match;
      }
      // Lightweight test/fallback DOMs may implement querySelector without querySelectorAll.
      if (!matches.length) {
        const first = root.querySelector(selector);
        if (first && accepts(first) && isElementVisible(first)) return first;
      }
    }
    return null;
  }

  function queryLastVisible(selectors: string[] = []): Element | null {
    const visible: Element[] = [];
    for (const selector of selectors) {
      const matches = Array.from(document.querySelectorAll(selector));
      const first = document.querySelector(selector);
      if (first && !matches.includes(first)) matches.push(first);
      for (const match of matches) {
        if (isElementVisible(match) && !visible.includes(match)) visible.push(match);
      }
    }
    let latest: Element | null = null;
    for (const candidate of visible) {
      if (!latest || elementFollows(latest, candidate) || !elementFollows(candidate, latest)) {
        latest = candidate;
      }
    }
    return latest;
  }

  function isElementVisible(element: Element): boolean {
    const html = element as HTMLElement;
    if (html.hidden || html.getAttribute?.('aria-hidden') === 'true') return false;
    try {
      const getComputedStyle = (window as Window & typeof globalThis).getComputedStyle;
      if (typeof getComputedStyle === 'function') {
        const style = getComputedStyle(element);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          (style.opacity !== '' && Number(style.opacity) === 0)
        ) {
          return false;
        }
      }
    } catch {
      // Treat an element as visible when a provider's custom element rejects style inspection.
    }
    try {
      const getClientRects = (element as HTMLElement).getClientRects;
      if (typeof getClientRects === 'function' && getClientRects.call(element).length === 0) return false;
    } catch {
      // A detached/custom element is handled by the provider's normal selector lifecycle.
    }
    return true;
  }

  function queryFirstUsable(selectors: string[] = []): Element | null {
    for (const selector of selectors) {
      const matches = document.querySelectorAll(selector);
      for (const match of matches) {
        if (isComposerUsable(match)) return match;
      }
    }
    return null;
  }

  function isComposerUsable(element: Element): boolean {
    const html = element as HTMLElement & { disabled?: boolean; readOnly?: boolean; inert?: boolean };
    return (
      isElementVisible(element) &&
      !isDisabled(element) &&
      !html.readOnly &&
      !html.hasAttribute('readonly') &&
      html.getAttribute('aria-readonly') !== 'true' &&
      !html.inert &&
      !element.closest(
        '[inert], [disabled], [data-disabled="true"], [readonly], [aria-readonly="true"], [aria-disabled="true"], [aria-hidden="true"]',
      )
    );
  }

  function queryInput(activeAdapter: AdapterConfig): Element | null {
    if (activeAdapter.provider === 'grok') {
      return queryLastVisible(activeAdapter.inputSelectors);
    }
    if (activeAdapter.provider === 'meta') {
      return queryFirstUsable(activeAdapter.inputSelectors);
    }
    if (activeAdapter.provider === 'chatgpt') {
      for (const selector of activeAdapter.inputSelectors) {
        for (const match of document.querySelectorAll(selector)) {
          if (!match.closest(CHATGPT_ANSWER_EDITORS)) return match;
        }
      }
      return null;
    }
    return queryFirst(activeAdapter.inputSelectors);
  }

  // A second form may hold a draft of its own. The form property also
  // respects buttons associated with a form by ID rather than ancestry.
  function ownsControl(input: Element, button: Element): boolean {
    if (button.closest(INACTIVE_CONTROL)) return false;
    const form = (button as HTMLButtonElement).form ?? button.closest('form');
    if (form && !form.contains(input)) return false;
    const fieldset = button.closest('fieldset');
    if (!form && fieldset && !fieldset.contains(input)) return false;
    // A form can itself contain several independently editable replies.
    for (let parent = button.parentElement; parent; parent = parent.parentElement) {
      if (parent.contains(input)) return true;
      if (parent.querySelector(EDITORS)) return false;
      if (parent === form) break;
    }
    return true;
  }

  function inComposer(button: Element, input: Element | null): boolean {
    if (button.closest(INACTIVE_CONTROL)) return false;
    const container = button.closest('form, fieldset, rich-textarea, .input-area, .input-area-container, .send-button-container')
      ?? button.parentElement?.closest('[data-testid*="composer"]');
    if (!container) return false;
    return input ? ownsControl(input, button) : Boolean(container.querySelector(EDITORS));
  }

  function opensMenu(button: Element): boolean {
    const popup = button.getAttribute('aria-haspopup');
    return Boolean(popup && popup !== 'false');
  }

  function isStopControl(active: AdapterConfig, button: Element, clickable = false): boolean {
    if (button.closest(INACTIVE_CONTROL) || opensMenu(button)) return false;
    if (clickable && (isDisabled(button) || button.closest(RECORDING_BAR) || button.hasAttribute('data-stop-cooldown'))) return false;
    const input = queryInput(active);
    return !input || ownsControl(input, button);
  }

  function liveStopButton(active: AdapterConfig, clickable: boolean): Element | null {
    const { provider, adapterVersion } = active;
    const eligible = (button: Element) => isStopControl(active, button, clickable);
    if (usesGrokLiveControls(active)) return queryFirstVisible([GROK_LIVE_STOP_BUTTON_SELECTOR], eligible);
    if (provider === 'chatgpt' && adapterVersion === 9) {
      return queryFirstVisible([PRIMARY_ACTION], button =>
        eligible(button) && CHATGPT_STOP_LABELS.has(button.getAttribute('aria-label')?.trim() ?? '') &&
        inComposer(button, queryInput(active)));
    }
    const claude = usesClaudeLiveControls(active);
    const gemini = provider === 'gemini' && adapterVersion === 2;
    if (!claude && !gemini) return null;
    const labels = claude ? CLAUDE_STOP : GEMINI_STOP;
    const scoped = (button: Element) => eligible(button) && inComposer(button, queryInput(active));
    if (gemini) {
      const dedicated = queryFirstVisible([GEMINI_STOP_SELECTOR], scoped);
      if (dedicated) return dedicated;
    }
    return queryFirstVisible(['button[aria-label]'], button =>
      labels.has(button.getAttribute('aria-label')?.trim() ?? '') && scoped(button));
  }

  function visibleStopButton(active: AdapterConfig): Element | null {
    return liveStopButton(active, true) ?? queryFirstVisible(active.stopButtonSelectors, button =>
      isStopControl(active, button, true));
  }

  function chatGptStreaming(active: AdapterConfig): boolean {
    if (active.adapterVersion !== 9) return false;
    const queuing = queryFirstVisible([PRIMARY_ACTION], button =>
      button.getAttribute('type') === 'submit' &&
      CHATGPT_FOLLOW_UP_LABELS.has(button.getAttribute('aria-label')?.trim() ?? '') &&
      inComposer(button, queryInput(active)));
    if (queuing) return true;
    // A retained animation on an older answer cannot hold a newer turn open.
    const bodies = document.querySelectorAll('[data-markdown-text-style="assistant-message"], [data-user-message-bubble]');
    const last = bodies[bodies.length - 1];
    return Boolean(last?.hasAttribute('data-markdown-animated') && !last.hasAttribute('data-user-message-bubble') &&
      !last.closest(INACTIVE_CONTROL) && isElementVisible(last));
  }

  function stop() {
    try {
      if (adapter && !abortAutomationForChallenge(adapter.provider, false, 'stop')) {
        const button = visibleStopButton(adapter);
        if (button && typeof (button as HTMLElement).click === 'function') {
          (button as HTMLElement).click();
          passivelyCancelled = false;
        }
      }
    } catch {
      // best effort
    } finally {
      // The host already completed its waiter when it calls stop after a timeout. Release the
      // page-side generation too, or beginSendOperation() rejects every later Retry until reload.
      cancelResponseWait();
      activeSendOperation = undefined;
    }
  }

  function hasDetector(detectors: Detector[] = [], thinkingFor?: AdapterConfig): boolean {
    for (const detector of detectors) {
      const selector = typeof detector === 'string' ? detector : detector.selector;
      const matches = Array.from(document.querySelectorAll(selector));
      const first = document.querySelector(selector);
      if (first && !matches.includes(first)) matches.push(first);
      for (const element of matches) {
        if (!isElementVisible(element)) continue;
        if (thinkingFor?.stopButtonSelectors?.includes(selector) && !isStopControl(thinkingFor, element)) continue;
        if (typeof detector === 'string') return true;
        const text = element.textContent ?? '';
        if (detector.textIncludes && !text.includes(detector.textIncludes)) continue;
        if (detector.textExcludes && text.includes(detector.textExcludes)) continue;
        return true;
      }
    }
    return false;
  }

  function reportStatus() {
    if (!adapter) {
      bridge.emit({ v: 1, action: 'STATUS_REPORT', payload: { dom: 'unknown', bootId: bridge.bootId } });
      return;
    }
    // No detector either way means the page has not rendered its composer or its sign-in form yet,
    // not that nobody is signed in. Reporting 'logged_out' there showed "sign in" for Claude at
    // every startup and swapped it out of the mode's seats until the next report.
    let login: 'unknown' | 'logged_in' | 'logged_out' | 'blocked' = 'unknown';
    if (isProviderChallengeActive(adapter.provider)) {
      login = 'blocked';
    } else if (adapter.provider === 'meta' && queryInput(adapter) !== null) {
      // A usable composer wins. After Facebook/Instagram login the page can still
      // expose a login control or an inert prehydration field beside the real editor.
      login = 'logged_in';
    } else if (hasDetector(adapter.loggedOutDetectors) || adapter.provider === 'meta') {
      // Meta does not treat a visible but gated composer, or Send alone, as logged in.
      login = 'logged_out';
      // notes: gemini.json is the only adapter with an empty loggedOutDetectors, and this reads
      //        like an oversight -- Gemini's signed-out page renders the composer that
      //        loginDetectors look for, so a browser with no Google session still reports
      //        logged_in. It is deliberate. That page answers prompts, and login gates
      //        isSendable, so detecting the missing session would drop a provider that works
      //        from every fan-out. Tried and reverted on 2026-08-20. What it costs is a chip
      //        that says ready without saying "no account attached"; fixing that needs a state
      //        between logged_in and logged_out, not a detector.
    } else if (
      hasDetector(adapter.loginDetectors) ||
      (usesGrokLiveControls(adapter) &&
        (queryInput(adapter) !== null || queryFirstVisible([GROK_LIVE_STOP_BUTTON_SELECTOR]) !== null))
    ) {
      login = 'logged_in';
    } else if (adapter.provider === 'gemini' && location.hostname === 'gemini.google.com') {
      login = 'blocked';
    }
    bridge.emit({
      v: 1,
      action: 'STATUS_REPORT',
      provider: adapter.provider,
      payload: { dom: 'ready', login, thinking: isGenerating(), bootId: bridge.bootId },
    });
  }

  function reportChallengeBlocked(provider: AIProvider) {
    bridge.emit({
      v: 1,
      action: 'STATUS_REPORT',
      provider,
      payload: { dom: 'ready', login: 'blocked', thinking: false, bootId: bridge.bootId },
    });
  }

  function abortAutomationForChallenge(
    providerHint: AIProvider | undefined,
    errorAsDone: boolean,
    operation: 'send' | 'fill' | 'stop',
    sendOperation?: number,
  ): boolean {
    const provider = providerHint ?? adapter?.provider;
    if (!provider || !isProviderChallengeActive(provider)) return false;
    reportChallengeBlocked(provider);
    logEngine(`${provider} ${operation} refused: security challenge is active`);
    if (errorAsDone) doneWithError(`${provider} security challenge is active`, provider, sendOperation);
    return true;
  }

  function beginSendOperation(providerHint: AIProvider | undefined, action: 'send' | 'fill' = 'send'): number | undefined {
    if (activeSendOperation !== undefined || waitingForResponse) {
      logEngine(`${providerHint ?? adapter?.provider ?? 'provider'} ${action} rejected: response in flight`);
      return undefined;
    }
    nextSendOperation += 1;
    activeSendOperation = nextSendOperation;
    return nextSendOperation;
  }

  function isActiveSendOperation(sendOperation: number): boolean {
    return activeSendOperation === sendOperation;
  }

  function releaseSendOperation(sendOperation: number) {
    void Promise.resolve().then(() => {
      if (activeSendOperation === sendOperation && !waitingForResponse) {
        activeSendOperation = undefined;
      }
    });
  }

  async function stageDraftForResponse(
    text: string,
    providerHint: AIProvider | undefined,
    operation: 'send' | 'fill',
    sendOperation: number,
    images: readonly string[] = [],
  ): Promise<{ activeAdapter: AdapterConfig; input: Element; injectionStartedAt: number } | undefined> {
    if (!isActiveSendOperation(sendOperation)) return undefined;
    if (abortAutomationForChallenge(providerHint, true, operation, sendOperation)) {
      return undefined;
    }
    const activeAdapter = adapter;
    if (!activeAdapter) {
      doneWithError('adapter not installed', providerHint, sendOperation);
      return undefined;
    }
    const selected = await retryLookup(() => {
      const input = queryInput(activeAdapter);
      return input && { input, draft: getInputText(input) };
    }, {
      intervalMs: SELECTOR_RETRY_INTERVAL_MS,
      timeoutMs: INPUT_SELECTOR_TIMEOUT_MS,
    });
    const input = selected?.input;
    if (!isActiveSendOperation(sendOperation)) return undefined;
    if (!input) {
      doneWithError(`${activeAdapter.provider} input element not found`, activeAdapter.provider, sendOperation);
      return undefined;
    }
    if (abortAutomationForChallenge(activeAdapter.provider, true, operation, sendOperation)) {
      return undefined;
    }
    if (operation === 'send' && rejectSendWhileProviderGenerating(activeAdapter.provider, sendOperation)) {
      return undefined;
    }

    armResponseWatch(activeAdapter, text);

    const injectionStartedAt = Date.now();
    const assertCanMutate = () => {
      if (!isActiveSendOperation(sendOperation)) {
        throw new InactiveSendOperationError();
      }
      if (abortAutomationForChallenge(activeAdapter.provider, true, operation, sendOperation)) {
        throw new ChallengeActiveError();
      }
    };
    try {
      assertCanMutate();
      const fillChars = text.length;
      emitComposerFill('start', fillChars);
      const fillStartedAt = Date.now();
      await syncFillTitleTurn();
      assertCanMutate();
      assertDraftUnchanged(input, selected.draft, text);
      await inputStrategies[activeAdapter.inputStrategy](input, text, assertCanMutate);
      assertCanMutate();
      emitComposerFill('done', fillChars, Math.max(0, Date.now() - fillStartedAt));
      assertInputLanded(input, text, activeAdapter.inputStrategy);
      // After the text, never before: the paste strategies select the whole editor before pasting,
      // which would take an inline image with it.
      const pasted = await pasteImages(activeAdapter.provider, input, images, assertCanMutate);
      if (pasted > 0) pendingTurnHasImages = true;
    } catch (error) {
      if (error instanceof ChallengeActiveError) {
        return undefined;
      }
      if (error instanceof InactiveSendOperationError) {
        return undefined;
      }
      doneWithError(
        `${activeAdapter.provider} input injection failed: ${errorMessage(error)}`,
        activeAdapter.provider,
        sendOperation,
      );
      return undefined;
    }

    return { activeAdapter, input, injectionStartedAt };
  }

  async function pasteImages(
    provider: AIProvider,
    input: Element,
    images: readonly string[],
    assertCanMutate: ChallengeMutationGuard,
  ) {
    let pasted = 0;
    for (const dataUrl of images) {
      const file = fileFromDataUrl(dataUrl);
      if (!file) {
        logEngine('image paste skipped: not a base64 image data URL');
        continue;
      }
      assertCanMutate();
      tryFocus(input as HTMLElement, 'image paste');
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const unhandled = input.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }),
      );
      assertCanMutate();
      // Until its image notice is accepted, Gemini leaves the paste unhandled and would send the text alone.
      if (unhandled && provider === 'gemini') {
        throw new InputInjectionError(
          'gemini did not take the pasted image; paste one image in the Gemini page and accept its notice, then resend',
        );
      }
      // 2026-12-29: Claude ignores a synthetic paste, while its own file field takes the same file.
      if (unhandled && provider === 'claude') {
        const field = document.querySelector('input[data-testid="file-upload"]') as HTMLInputElement | null;
        if (!field) throw new InputInjectionError('claude did not take the pasted image');
        field.files = transfer.files;
        field.dispatchEvent(new Event('change', { bubbles: true }));
        assertCanMutate();
      }
      pasted += 1;
      await sleep(IMAGE_PASTE_SETTLE_MS);
      assertCanMutate();
    }
    return pasted;
  }

  async function sendMessage(
    text: string,
    providerHint: AIProvider | undefined,
    sendOperation: number,
    images: readonly string[] = [],
  ) {
    const staged = await stageDraftForResponse(text, providerHint, 'send', sendOperation, images);
    if (!staged) return;
    if (!isActiveSendOperation(sendOperation)) return;
    const { activeAdapter, input, injectionStartedAt } = staged;

    const preSendDelayMs = Math.max(0, PRE_SEND_DELAY_MS - (Date.now() - injectionStartedAt));
    window.setTimeout(() => {
      void (async () => {
        if (!isActiveSendOperation(sendOperation) || !waitingForResponse) return;
        if (abortAutomationForChallenge(activeAdapter.provider, true, 'send', sendOperation)) return;
        const firstAttempt = await activateSend(input, sendOperation, true);

        if (!isActiveSendOperation(sendOperation) || !waitingForResponse) return;
        window.setTimeout(() => {
          void retrySendIfStillPending(input, firstAttempt, activeAdapter, sendOperation);
        }, initialSendConfirmationDelay(activeAdapter));
      })();
    }, preSendDelayMs);
  }

  function queryResponses(activeAdapter: AdapterConfig): Element[] {
    return Array.from(document.querySelectorAll(activeAdapter.responseSelectors.join(', ')));
  }

  function armResponseWatch(activeAdapter: AdapterConfig, text: string, baseline?: Element[]) {
    const existingResponses = baseline ?? queryResponses(activeAdapter);
    lastSeenResponseEl = existingResponses.length > 0 ? existingResponses[existingResponses.length - 1] : null;
    responseBaselineEls = new Set(existingResponses);
    responseBaselineTextCounts = countResponseTextKeys(responseGroups(existingResponses));
    lateResponseBaseline = undefined;
    responseGeneration += 1;
    activeResponseGeneration = responseGeneration;
    waitingForResponse = true;
    lastResponseText = '';
    lastChunkTime = -Infinity;
    lastCompletionActivityAt = Date.now();
    pendingPromptText = text;
    pendingTurnHasImages = false;
    injectionStageTrail = '';
    chatGptPreSendUserTurns = matchingChatGptUserTurns(activeAdapter, text);
    matchingChatGptUserTurnBaseline = chatGptPreSendUserTurns.length;
    activeChatGptUserTurnAnchor = null;
    chatGptUserTurnAnchorLatched = false;
    chatGptResponseGenerationObserved = false;
    lastActivatedInput = null;
    resetChatGptTerminalGate();
    startResponsePolling();
  }

  // A question typed straight into the provider's own composer never passes through SEND_MESSAGE
  // or FILL_DRAFT, so nothing arms the response watch and the app records neither the question nor
  // the answer. Watch the composer instead of the rendered user message: inputSelectors are the
  // one prompt-side anchor every adapter already keeps current, while the rendered user bubble has
  // no shared shape across providers. A composer that empties out is the same signal sendStarted()
  // already trusts to tell that a send landed.
  function watchNativeTurn() {
    if (!adapter || waitingForResponse || nativeAdoptPending || activeSendOperation !== undefined) return;
    const composer = adapter.provider === 'chatgpt' ? queryInput(adapter) : queryFirst(adapter.inputSelectors);
    const prompt = composerPromptText(composer);
    if (prompt) {
      nativeDraftText = prompt;
      // The response baseline has to predate the send. A composer that still holds a draft is the
      // proof of that: the provider renders the answer element together with the user's message,
      // so a baseline taken any later already contains it and getLatestResponseText() skips the
      // answer for the whole turn.
      nativeResponseBaseline = queryResponses(adapter);
      return;
    }
    const emptied = nativeDraftText;
    if (!emptied) return;
    nativeDraftText = '';
    nativeAdoptPending = true;
    void adoptNativeTurn(emptied).finally(() => {
      nativeAdoptPending = false;
    });
  }

  function composerPromptText(input: Element | null): string {
    if (!input) return '';
    if (input instanceof HTMLTextAreaElement) return input.value.trim();
    // Not getInputText: textContent runs the paragraphs of a rich composer together, and the
    // question is reported to the app as the user wrote it.
    return serializeResponseText(input).trim();
  }

  async function adoptNativeTurn(prompt: string) {
    const activeAdapter = adapter;
    if (!activeAdapter) return;
    // An emptied composer is not proof of a send: the user can also clear a draft by hand. Wait for
    // the provider to answer for it. A fresh answer element counts alongside the thinking
    // detectors, so a provider whose thinking markup drifted still gets its turn captured. That
    // confirmation compares against what is on screen now, so a hand-cleared draft cannot read as
    // a send; the response watch is armed with the pre-send baseline instead, because everything
    // rendered by the send itself -- the answer element included -- is already here.
    const preSendResponses = nativeResponseBaseline;
    const confirmEls = new Set(queryResponses(activeAdapter));
    const started = await retryLookup(
      () => (isThinking() || queryResponses(activeAdapter).some((el) => !confirmEls.has(el)) ? true : null),
      { intervalMs: NATIVE_TURN_POLL_MS, timeoutMs: NATIVE_TURN_CONFIRM_TIMEOUT_MS },
    );
    if (!started) return;
    if (adapter !== activeAdapter || waitingForResponse || activeSendOperation !== undefined) return;
    armResponseWatch(activeAdapter, prompt, preSendResponses);
    logEngine(`${activeAdapter.provider} adopted a native turn typed in the provider UI`);
    bridge.emit({ v: 1, action: 'NATIVE_PROMPT', provider: activeAdapter.provider, payload: prompt });
  }

  async function fillDraft(text: string, providerHint: AIProvider | undefined, operation: number) {
    const staged = await stageDraftForResponse(text, providerHint, 'fill', operation);
    if (!staged) return;
    logEngine(`${staged.activeAdapter.provider} fill: draft staged, awaiting native send`);
  }

  async function retrySendIfStillPending(
    originalInput: Element,
    firstAttempt: SendActivationResult,
    originalAdapter: AdapterConfig,
    sendOperation: number,
  ) {
    if (!isActiveSendOperation(sendOperation) || !waitingForResponse || !adapter) return;
    if (abortAutomationForChallenge(originalAdapter.provider, true, 'send', sendOperation)) return;
    if (sendStarted(adapter)) return;
    if (adapter.provider === 'chatgpt' && providerStillGeneratingBeforeSend(adapter.provider)) {
      logEngine('chatgpt retry suppressed: native generation became visible');
      return;
    }

    const currentInput = queryInput(adapter);
    if (!currentInput) {
      if (adapter.provider === 'chatgpt') {
        doneWithError(
          'chatgpt send could not be confirmed; composer disappeared before a matching user turn appeared',
          originalAdapter.provider,
          sendOperation,
        );
        return;
      }
      if (!firstAttempt.ok) {
        doneWithError(
          `${originalAdapter.provider} input disappeared before send was confirmed`,
          originalAdapter.provider,
          sendOperation,
        );
      }
      return;
    }
    const inputText = getInputText(currentInput).trim();
    if (!inputText) {
      if (adapter.provider === 'chatgpt') {
        doneWithError(
          'chatgpt send could not be confirmed; composer cleared before a matching user turn appeared',
          originalAdapter.provider,
          sendOperation,
        );
      }
      return;
    }

    if (adapter.provider === 'chatgpt' && !composerTextMatches(currentInput, pendingPromptText)) {
      // The empty case already returned above, so the composer always holds text here.
      const detail = composerMismatchDetail(currentInput, pendingPromptText);
      logEngine(`chatgpt send not confirmed; composer changed: ${detail}`);
      doneWithError(
        `chatgpt send could not be confirmed; composer changed before a matching user turn appeared (${detail})`,
        originalAdapter.provider,
        sendOperation,
      );
      return;
    }

    if (adapter.provider !== 'chatgpt' && firstAttempt.ok && firstAttempt.path === 'button-click') {
      const firstButton = querySendButton(adapter, currentInput);
      if (!firstButton || isDisabled(firstButton)) return;
    }

    const retryInput = currentInput ?? originalInput;
    const retryAttempt = await activateSend(retryInput, sendOperation, false);
    if (!isActiveSendOperation(sendOperation) || !waitingForResponse) return;

    if (!retryAttempt.ok) {
      doneWithError(
        `${originalAdapter.provider} send activation failed: ${retryAttempt.detail ?? firstAttempt.detail ?? retryAttempt.path}`,
        originalAdapter.provider,
        sendOperation,
      );
      return;
    }

    window.setTimeout(() => {
      void verifySendAfterRetry(retryAttempt, originalAdapter, sendOperation);
    }, fallbackSendConfirmationDelay(originalAdapter));
  }

  async function verifySendAfterRetry(
    retryAttempt: SendActivationResult,
    originalAdapter: AdapterConfig,
    sendOperation: number,
  ) {
    const activeAdapter = adapter;
    if (
      !isActiveSendOperation(sendOperation) ||
      !waitingForResponse ||
      !activeAdapter ||
      activeAdapter.provider !== originalAdapter.provider
    ) {
      return;
    }
    if (abortAutomationForChallenge(activeAdapter.provider, true, 'send', sendOperation)) return;
    if (sendStarted(activeAdapter)) return;
    if (activeAdapter.provider === 'chatgpt' && providerStillGeneratingBeforeSend(activeAdapter.provider)) {
      logEngine('chatgpt final send fallback suppressed: native generation is visible');
      return;
    }

    const currentInput = queryInput(activeAdapter);
    if (!currentInput) {
      if (activeAdapter.provider === 'chatgpt') {
        doneWithError(
          'chatgpt send could not be confirmed; composer disappeared before a matching user turn appeared',
          activeAdapter.provider,
          sendOperation,
        );
      }
      return;
    }

    if (activeAdapter.provider === 'chatgpt' && !composerTextMatches(currentInput, pendingPromptText)) {
      // A cleared composer is already fully described by the word "cleared". Only spend the
      // fingerprint on the case where text is present but differs.
      const changed = Boolean(getInputText(currentInput).trim());
      const detail = changed ? ` (${composerMismatchDetail(currentInput, pendingPromptText)})` : '';
      logEngine(`chatgpt send not confirmed after retry; composer ${changed ? 'changed' : 'cleared'}${detail}`);
      doneWithError(
        `chatgpt send could not be confirmed; composer ${changed ? 'changed' : 'cleared'} before a matching user turn appeared${detail}`,
        activeAdapter.provider,
        sendOperation,
      );
      return;
    }

    if (!composerTextMatches(currentInput, pendingPromptText)) {
      doneWithError(activeAdapter.provider + ' composer changed before retry', activeAdapter.provider, sendOperation);
      return;
    }
    const sendButton = querySendButton(activeAdapter, currentInput);
    if (
      activeAdapter.provider !== 'chatgpt' &&
      retryAttempt.path === 'button-click' &&
      (!sendButton || isDisabled(sendButton))
    ) {
      return;
    }
    const hadSendButton = Boolean(sendButton);

    if (abortAutomationForChallenge(activeAdapter.provider, true, 'send', sendOperation)) return;
    const enterOk = dispatchEnter(currentInput);
    logEngine(`${activeAdapter.provider} final send fallback: enter-key${enterOk ? '' : ' failed'}`);
    if (!enterOk) {
      doneWithError(
        `${activeAdapter.provider} send activation failed: enter key dispatch failed`,
        activeAdapter.provider,
        sendOperation,
      );
      return;
    }

    window.setTimeout(() => {
      if (
        !isActiveSendOperation(sendOperation) ||
        !waitingForResponse ||
        !adapter ||
        adapter.provider !== originalAdapter.provider
      ) {
        return;
      }
      if (abortAutomationForChallenge(adapter.provider, true, 'send', sendOperation)) return;
      if (sendStarted(adapter)) return;
      const finalInput = queryInput(adapter);
      if (adapter.provider === 'chatgpt') {
        if (finalInput && composerTextMatches(finalInput, pendingPromptText)) {
          doneWithError(
            'chatgpt send was not accepted; draft is still in composer',
            adapter.provider,
            sendOperation,
          );
        } else {
          const changed = Boolean(finalInput && getInputText(finalInput).trim());
          const composerState = changed ? 'changed' : finalInput ? 'cleared' : 'disappeared';
          // Only "changed" carries a hidden difference worth fingerprinting.
          const detail =
            changed && finalInput ? ` (${composerMismatchDetail(finalInput, pendingPromptText)})` : '';
          logEngine(`chatgpt final send fallback not confirmed; composer ${composerState}${detail}`);
          doneWithError(
            `chatgpt send could not be confirmed; composer ${composerState} before a matching user turn appeared${detail}`,
            adapter.provider,
            sendOperation,
          );
        }
        return;
      }
      const finalButton = finalInput ? querySendButton(adapter, finalInput) : null;
      if (!finalInput || !getInputText(finalInput).trim()) return;
      if (hadSendButton && (!finalButton || isDisabled(finalButton))) return;
      doneWithError(
        `${adapter.provider} send was not accepted; draft is still in composer`,
        adapter.provider,
        sendOperation,
      );
    }, fallbackSendConfirmationDelay(originalAdapter));
  }

  async function activateSend(
    input: Element,
    sendOperation: number,
    allowComposerRestore: boolean,
  ): Promise<SendActivationResult> {
    if (!isActiveSendOperation(sendOperation)) {
      return { ok: false, path: 'enter-key', detail: 'send operation is no longer active' };
    }
    const activeAdapter = adapter;
    if (!activeAdapter) return { ok: false, path: 'enter-key', detail: 'adapter not installed' };
    if (abortAutomationForChallenge(activeAdapter.provider, true, 'send', sendOperation)) {
      return { ok: false, path: 'enter-key', detail: 'security challenge is active' };
    }
    let liveInput = await prepareLiveInputForSend(input, activeAdapter, sendOperation, allowComposerRestore);
    if (!allowComposerRestore && sendStarted(activeAdapter)) {
      return { ok: true, path: 'button-click', detail: 'send confirmed while preparing retry' };
    }
    if (!liveInput) {
      return { ok: false, path: 'enter-key', detail: 'live composer is unavailable' };
    }
    if (allowComposerRestore && rejectSendWhileProviderGenerating(activeAdapter.provider, sendOperation)) {
      return { ok: false, path: 'enter-key', detail: 'provider resumed generation before activation' };
    }
    if (activeAdapter.sendStrategy !== 'enter') {
      // Send can stay disabled while an attached image uploads: verified live on Meta, not on Claude.
      const awaitsUpload = ['claude', 'meta'].includes(activeAdapter.provider) && pendingTurnHasImages;
      await retryLookup(
        () => {
          const button = liveInput ? querySendButton(activeAdapter, liveInput) : null;
          return awaitsUpload && button && isDisabled(button) ? null : button;
        },
        {
          intervalMs: SELECTOR_RETRY_INTERVAL_MS,
          timeoutMs: awaitsUpload ? IMAGE_UPLOAD_SEND_TIMEOUT_MS : SEND_BUTTON_SELECTOR_TIMEOUT_MS,
        },
      );
      if (!isActiveSendOperation(sendOperation)) {
        return { ok: false, path: 'enter-key', detail: 'send operation is no longer active' };
      }
      if (abortAutomationForChallenge(activeAdapter.provider, true, 'send', sendOperation)) {
        return { ok: false, path: 'enter-key', detail: 'security challenge is active' };
      }
      if (!allowComposerRestore && sendStarted(activeAdapter)) {
        return { ok: true, path: 'button-click', detail: 'send confirmed during retry lookup' };
      }
      if (allowComposerRestore && rejectSendWhileProviderGenerating(activeAdapter.provider, sendOperation)) {
        return { ok: false, path: 'button-click', detail: 'provider resumed generation before activation' };
      }
      const revalidatedInput = await prepareLiveInputForSend(
        liveInput,
        activeAdapter,
        sendOperation,
        allowComposerRestore,
      );
      if (!revalidatedInput) {
        return { ok: false, path: 'button-click', detail: 'live composer changed before activation' };
      }
      liveInput = revalidatedInput;
      // A page may replace its Send control without remounting the editor.
      const sendBtn = querySendButton(activeAdapter, liveInput);
      if (sendBtn) {
        if (isDisabled(sendBtn)) {
          if (activeAdapter.provider === 'claude' || awaitsUpload) {
            doneWithError(`${activeAdapter.provider} send button disabled`, activeAdapter.provider, sendOperation);
            return { ok: false, path: 'button-click', detail: 'send button disabled' };
          }
          logEngine(`${activeAdapter.provider} send path: send button disabled; falling back to enter`);
        } else {
          if (allowComposerRestore && rejectSendWhileProviderGenerating(activeAdapter.provider, sendOperation)) {
            return { ok: false, path: 'button-click', detail: 'provider resumed generation before activation' };
          }
          lastActivatedInput = liveInput;
          const clicked = clickElement(sendBtn, `${activeAdapter.provider} send button`);
          logEngine(`${activeAdapter.provider} send path: button-click${clicked ? '' : ' failed; falling back to enter'}`);
          if (clicked) return { ok: true, path: 'button-click' };
        }
      } else {
        logEngine(`${activeAdapter.provider} send path: send button not found; falling back to enter`);
      }
    }

    if (!isActiveSendOperation(sendOperation)) {
      return { ok: false, path: 'enter-key', detail: 'send operation is no longer active' };
    }
    if (abortAutomationForChallenge(activeAdapter.provider, true, 'send', sendOperation)) {
      return { ok: false, path: 'enter-key', detail: 'security challenge is active' };
    }
    if (!allowComposerRestore && sendStarted(activeAdapter)) {
      return { ok: true, path: 'enter-key', detail: 'send confirmed before retry fallback' };
    }
    const revalidatedInput = await prepareLiveInputForSend(
      liveInput,
      activeAdapter,
      sendOperation,
      allowComposerRestore,
    );
    if (!revalidatedInput) {
      return { ok: false, path: 'enter-key', detail: 'live composer changed before activation' };
    }
    liveInput = revalidatedInput;
    if (allowComposerRestore && rejectSendWhileProviderGenerating(activeAdapter.provider, sendOperation)) {
      return { ok: false, path: 'enter-key', detail: 'provider resumed generation before activation' };
    }
    lastActivatedInput = liveInput;
    const ok = dispatchEnter(liveInput);
    logEngine(`${activeAdapter.provider} send path: enter-key${ok ? '' : ' failed'}`);
    return { ok, path: 'enter-key', detail: ok ? undefined : 'enter key dispatch failed' };
  }

  async function prepareLiveInputForSend(
    stagedInput: Element,
    activeAdapter: AdapterConfig,
    sendOperation: number,
    allowComposerRestore: boolean,
  ): Promise<Element | null> {
    const provider = activeAdapter.provider;
    const liveInput = await retryLookup(() => queryInput(activeAdapter), {
      intervalMs: SELECTOR_RETRY_INTERVAL_MS,
      timeoutMs: INPUT_SELECTOR_TIMEOUT_MS,
    });
    if (!isActiveSendOperation(sendOperation) || !waitingForResponse) return null;
    if (allowComposerRestore && rejectSendWhileProviderGenerating(activeAdapter.provider, sendOperation)) {
      return null;
    }
    if (!liveInput) {
      if (allowComposerRestore) {
        doneWithError(`${provider} input disappeared before send`, provider, sendOperation);
      }
      return null;
    }
    if (!allowComposerRestore && sendStarted(activeAdapter)) return liveInput;
    if (composerTextMatches(liveInput, pendingPromptText)) return liveInput;
    if (getInputText(liveInput).trim()) {
      const detail = composerMismatchDetail(liveInput, pendingPromptText);
      logEngine(`${provider} composer changed before send: ${detail}`);
      doneWithError(`${provider} composer changed before send (${detail})`, provider, sendOperation);
      return null;
    }
    if (!allowComposerRestore) return null;
    // Refilling Meta's attachment editor would replace its children, and the image with them.
    const holdsAttachment = provider === 'meta' && liveInput.hasAttribute?.('data-editor');
    if (holdsAttachment || (liveInput === stagedInput && ['claude', 'gemini'].includes(provider))) {
      doneWithError(provider + ' composer changed before send', provider, sendOperation);
      return null;
    }

    const assertCanMutate = () => {
      if (!isActiveSendOperation(sendOperation)) throw new InactiveSendOperationError();
      if (abortAutomationForChallenge(activeAdapter.provider, true, 'send', sendOperation)) {
        throw new ChallengeActiveError();
      }
    };
    try {
      assertCanMutate();
      const fillChars = pendingPromptText.length;
      emitComposerFill('start', fillChars);
      const fillStartedAt = Date.now();
      await syncFillTitleTurn();
      assertCanMutate();
      assertDraftUnchanged(liveInput, '', pendingPromptText);
      await inputStrategies[activeAdapter.inputStrategy](liveInput, pendingPromptText, assertCanMutate);
      emitComposerFill('done', fillChars, Math.max(0, Date.now() - fillStartedAt));
      assertCanMutate();
      assertInputLanded(liveInput, pendingPromptText, activeAdapter.inputStrategy);
      logEngine(`${provider} send path: restored prompt into remounted composer`);
      return liveInput;
    } catch (error) {
      if (error instanceof ChallengeActiveError || error instanceof InactiveSendOperationError) return null;
      doneWithError(
        `${provider} live composer injection failed: ${errorMessage(error)}`,
        provider,
        sendOperation,
      );
      return null;
    }
  }

  // Some editors restore a saved draft synchronously on focus. Never
  // replace text that appeared after this operation chose the editor.
  function assertDraftUnchanged(editor: Element, before: string, text: string) {
    const after = getInputText(editor);
    if (after !== before && after.trim() && !composerTextMatches(editor, text)) {
      throw new InputInjectionError('composer changed during injection');
    }
  }

  function focusForInjection(editor: HTMLElement, text: string, assertCanMutate: ChallengeMutationGuard) {
    assertCanMutate();
    const before = getInputText(editor);
    tryFocus(editor, 'composer');
    assertCanMutate();
    assertDraftUnchanged(editor, before, text);
    return before;
  }

  function defaultInjectInput(input: Element, text: string, assertCanMutate: ChallengeMutationGuard) {
    const el = input as HTMLElement;
    focusForInjection(el, text, assertCanMutate);

    if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
      const inputPrototype = input instanceof HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(inputPrototype, 'value')?.set;
      if (setter) setter.call(input, text);
      else input.value = text;
      assertCanMutate();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      assertCanMutate();
    } else {
      assertCanMutate();
      try {
        const sel = window.getSelection();
        if (!sel) throw new InputInjectionError('selection unavailable');
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      } catch (error) {
        logEngine(`default input selection guard fell back to execCommand: ${errorMessage(error)}`);
      }
      assertCanMutate();
      const inserted = execInsertText(text);
      assertCanMutate();
      if (!inserted) throw new InputInjectionError('execCommand insertText returned false');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      assertCanMutate();
    }
  }

  // A leftover draft is not something the paste below can replace. The synthetic paste and
  // execInsertText both write past ProseMirror's own document, so the editor reverts them from its
  // internal state and the prompt ends up appended to the stale text instead of replacing it.
  // Clearing by hand (Ctrl+A, Delete) does work, so send those keys and verify after a settle:
  // an editor that reads empty in the same tick can still refill from ProseMirror's document a
  // moment later.
  // notes: verified on the ChatGPT composer only. Grok shares this strategy but was never seen
  //        in this state, so there is no second technique here. The clear-keys stage in the
  //        injection error names the length left behind if another editor ignores the keys.
  async function clearProseMirrorComposer(editor: HTMLElement, assertCanMutate: ChallengeMutationGuard) {
    const composerLength = () => compactVisibleText(getInputText(editor)).length;
    if (!composerLength()) return;

    const key = (init: KeyboardEventInit) => {
      editor.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
      editor.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, ...init }));
    };

    assertCanMutate();
    key({ key: 'a', code: 'KeyA', keyCode: 65, which: 65, ctrlKey: true });
    key({ key: 'Delete', code: 'Delete', keyCode: 46, which: 46 });
    await sleep(COMPOSER_SETTLE_MS);
    assertCanMutate();
    recordInjectionStage(`clear-keys:${composerLength()}`);
  }

  async function prosemirrorPasteInput(el: Element, text: string, assertCanMutate: ChallengeMutationGuard) {
    const editor = el as HTMLElement;
    recordInjectionStage(
      `want:${compactVisibleText(text).length} before:${compactVisibleText(getInputText(el)).length}`,
    );
    const before = focusForInjection(editor, text, assertCanMutate);

    // Grok currently serves both ProseMirror and native textarea composer cohorts. The adapter's
    // frozen seed still names the ProseMirror strategy, so route a live textarea through React's
    // native value setter instead of trying to paste/replace DOM children inside it.
    if (el instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      assertCanMutate();
      if (setter) setter.call(el, text);
      else el.value = text;
      assertCanMutate();
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      assertCanMutate();
      recordInjectionStage(`textarea:${compactVisibleText(getInputText(el)).length}`);
      return;
    }

    await clearProseMirrorComposer(editor, assertCanMutate);

    try {
      const selection = window.getSelection();
      if (!selection) throw new InputInjectionError('selection unavailable');
      const range = document.createRange();
      range.selectNodeContents(editor);
      selection.removeAllRanges();
      selection.addRange(range);

      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const pasteEvent = new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      });
      assertCanMutate();
      editor.dispatchEvent(pasteEvent);
      assertCanMutate();
      // ProseMirror applies the paste to its own document and renders it a tick or two later. A
      // microtask is not enough to see it: the composer still reads empty, the fallback below
      // concludes the paste was ignored, and its second insert lands on top of the first once both
      // flush -- the composer then holds the prompt twice and every send after it fails.
      await sleep(COMPOSER_SETTLE_MS);
      assertCanMutate();
      recordInjectionStage(`paste:${compactVisibleText(getInputText(editor)).length}`);
    } catch (error) {
      if (error instanceof ChallengeActiveError || error instanceof InactiveSendOperationError) throw error;
      recordInjectionStage('paste:threw');
      logEngine(`prosemirror synthetic paste failed: ${errorMessage(error)}`);
    }

    assertCanMutate();
    // The paste has settled by now, so a match here is the editor's own state rather than a DOM
    // write about to be reverted. Every fallback that runs on top of a good paste is what puts the
    // prompt in twice.
    if (!composerTextMatches(editor, text)) {
      assertDraftUnchanged(editor, before, text);
      try {
        focusForInjection(editor, text, assertCanMutate);
        const selection = window.getSelection();
        if (!selection) throw new InputInjectionError('selection unavailable');
        const range = document.createRange();
        range.selectNodeContents(editor);
        selection.removeAllRanges();
        selection.addRange(range);
        assertCanMutate();
        const inserted = execInsertText(text);
        assertCanMutate();
        if (inserted) {
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
          assertCanMutate();
          // Same settle as the paste above, for the same reason: judging this write in the same
          // tick is what makes the next fallback insert the prompt a second time.
          await sleep(COMPOSER_SETTLE_MS);
          assertCanMutate();
        }
        recordInjectionStage(`insertText:${compactVisibleText(getInputText(editor)).length}`);
      } catch (error) {
        if (error instanceof ChallengeActiveError || error instanceof InactiveSendOperationError) throw error;
        recordInjectionStage('insertText:threw');
        logEngine(`prosemirror insertText fallback failed: ${errorMessage(error)}`);
      }
    }

    assertCanMutate();
    if (!composerTextMatches(editor, text)) {
      assertDraftUnchanged(editor, before, text);
      assertCanMutate();
      editor.replaceChildren();
      const p = document.createElement('p');
      p.textContent = text;
      editor.appendChild(p);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      assertCanMutate();
      recordInjectionStage(`replaceChildren:${compactVisibleText(getInputText(editor)).length}`);
    }

    // replaceChildren() above writes the DOM past ProseMirror's document, so the editor can read
    // as correct now and revert a moment later. Settle first, then let the caller's
    // assertInputLanded() judge what the composer actually holds. Without this the mismatch stays
    // hidden until send, where the draft is already ruined and the error cannot say why.
    await sleep(COMPOSER_SETTLE_MS);
    assertCanMutate();
    recordInjectionStage(`settled:${compactVisibleText(getInputText(editor)).length}`);
  }

  async function quillAngularInput(el: Element, text: string, assertCanMutate: ChallengeMutationGuard) {
    const editor = el as HTMLElement;
    focusForInjection(editor, text, assertCanMutate);
    // Trusted-Types-safe clear: Gemini enforces Trusted Types (CSP), under which ANY innerHTML
    // assignment — even '' — throws "requires 'TrustedHTML' assignment". replaceChildren() removes
    // all children with no HTML parsing, so it never trips Trusted Types.
    assertCanMutate();
    editor.replaceChildren();

    const lines = text.split('\n');
    const fragment = document.createDocumentFragment();
    for (const line of lines) {
      const p = document.createElement('p');
      p.textContent = line || '\u00A0';
      fragment.appendChild(p);
    }
    editor.appendChild(fragment);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    assertCanMutate();
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    assertCanMutate();

    await Promise.resolve();
    assertCanMutate();
    if (!editor.textContent?.trim()) {
      focusForInjection(editor, text, assertCanMutate);
      const inserted = execInsertText(text);
      assertCanMutate();
      if (!inserted) throw new InputInjectionError('quill fallback execCommand insertText returned false');
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      assertCanMutate();
    }
  }

  // querySelectorAll visits each subtree contiguously, parent first. Keep every
  // match in the group so a remount can be recognized at any matching depth.
  function responseGroups(matches: Iterable<Element>, exclude?: Set<Element>): Element[][] {
    const groups: Element[][] = [];
    let group: Element[] | undefined;
    for (const match of matches) {
      // A new body can appear inside a placeholder or a reused history wrapper.
      if (exclude?.has(match)) continue;
      if (!group || !group[0].contains(match)) {
        group = [];
        groups.push(group);
      }
      group.push(match);
    }
    return groups;
  }

  function readResponseGroup(group: Element[]): ResponseCandidate | null {
    // The common path ends just before the first match that excludes the
    // last one. Reading any deeper would drop a sibling after a fork.
    const last = group[group.length - 1];
    let deepest = 0;
    while (deepest + 1 < group.length && group[deepest + 1].contains(last)) deepest += 1;
    // The whole Claude message's markdown blocks are the answer; a deeper body inside it can be
    // only one part of that.
    if (adapter?.provider === 'claude') {
      for (const element of group) {
        if (isUserMessageElement(element)) continue;
        const text = claudeMarkdownText(element);
        if (text) return { element, tail: element, text };
      }
    }
    // A reply-text fragment can leave code or prose unmarked beside it. Keep
    // the narrower legacy font body when there are no such fragments.
    if (adapter && usesClaudeLiveControls(adapter)) {
      const transcript = group.findIndex(element => element.hasAttribute('data-transcript-engine-root'));
      if (transcript >= 0 && transcript < deepest && group.some(element => element.hasAttribute('data-perf-reply-text'))) {
        deepest = transcript;
      }
    }
    // A fork needs the common ancestor for text, but an action inside that
    // ancestor can precede the final body. Skip empty trailing placeholders.
    let tail: Element | undefined;
    if (adapter?.provider === 'chatgpt') {
      for (let index = group.length - 1; index > deepest; index -= 1) {
        const body = group[index];
        if (!isUserMessageElement(body) && extractResponseText(body)) {
          tail = body;
          break;
        }
      }
    }
    for (let index = deepest; index >= 0; index -= 1) {
      const element = group[index];
      if (isUserMessageElement(element)) continue;
      const text = extractResponseText(element);
      if (text) return { element, tail: tail ?? element, text };
    }
    return null;
  }

  function getLatestResponseText(): string | null {
    return getLatestResponseCandidate()?.text ?? null;
  }

  function getLatestResponseCandidate(): ResponseCandidate | null {
    if (!adapter) return null;
    noteChatGptResponseGeneration();
    const chatGptAnchor = adapter.provider === 'chatgpt' ? refreshChatGptUserTurnAnchor(adapter) : null;
    // A missing anchor used to hard-stop ChatGPT reads. After generation has been seen, fall
    // through to the baseline filters below instead of staying silent.
    if (adapter.provider === 'chatgpt' && !chatGptAnchor && !chatGptMayReadResponseWithoutAnchor()) return null;
    const matches = document.querySelectorAll(adapter.responseSelectors.join(', '));
    const useBaseline = !chatGptAnchor && waitingForResponse;
    const groups = responseGroups(matches, useBaseline ? responseBaselineEls : undefined);
    let currentCounts: Map<string, number> | undefined;
    for (let index = groups.length - 1; index >= 0; index -= 1) {
      const group = groups[index];
      if (chatGptAnchor && !elementFollows(chatGptAnchor, group[0])) continue;
      const candidate = readResponseGroup(group);
      if (!candidate) continue;
      const { text } = candidate;
      if (useBaseline) {
        const key = compactVisibleText(text);
        const baseline = responseBaselineTextCounts.get(key);
        if (baseline !== undefined) {
          // A remount can replace every node at once. Count duplicate answers once per
          // DOM sample, only when a candidate actually collides with the baseline.
          currentCounts ??= countResponseTextKeys(responseGroups(matches));
          if ((currentCounts.get(key) ?? 0) <= baseline) continue;
        }
      }
      if (!isLikelyPromptEcho(text, pendingPromptText)) return candidate;
    }
    return null;
  }

  // An empty capture looks exactly like a provider that answered nothing, and the facts that decide
  // it -- which filter dropped every candidate -- live only in this frame. Name them in the error so
  // the event log and the run snapshot carry the diagnosis instead of a blank answer.
  function describeAnswerLikeMarkup(): string {
    const answerLike = /response|message|assistant|markdown|prose|font-claude|streaming/i;
    const tally = new Map<string, number>();
    const note = (token: string) => tally.set(token, (tally.get(token) ?? 0) + 1);
    for (const el of Array.from(document.querySelectorAll('[class], [data-testid], [data-is-streaming]'))) {
      for (const token of (el.getAttribute('class') ?? '').split(/\s+/)) {
        if (token && answerLike.test(token)) note(`.${token}`);
      }
      const testId = el.getAttribute('data-testid');
      if (testId && answerLike.test(testId)) note(`testid=${testId}`);
      if (el.hasAttribute('data-is-streaming')) note(`streaming=${el.getAttribute('data-is-streaming')}`);
    }
    return [...tally]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([token, total]) => `${token}:${total}`)
      .join(' ');
  }

  function describeEmptyCapture(): string {
    if (!adapter) return 'no adapter';
    const parts = [`cached:${lastResponseText.length}`];
    const chatGptAnchor = adapter.provider === 'chatgpt' ? refreshChatGptUserTurnAnchor(adapter) : null;
    if (adapter.provider === 'chatgpt') {
      parts.push(`anchor:${chatGptAnchor ? 'found' : 'missing'}`);
      if (!chatGptAnchor) {
        // A missing anchor has two very different causes: the page shows no user turn for this send
        // at all, or it shows turns whose text no longer matches the prompt we sent. Only the counts
        // tell them apart.
        const turns = Array.from(document.querySelectorAll(CHATGPT_USER_MESSAGE_SELECTOR));
        parts.push(
          `turns:${turns.length}`,
          `matching:${matchingChatGptUserTurns(adapter, pendingPromptText).length}`,
          `turnBaseline:${matchingChatGptUserTurnBaseline}`,
          `prompt:${pendingPromptText.length}`,
        );
        // Turns on the page that none of the comparisons accepted. Where each one parts company
        // with the prompt says whether the page shortened the message or rewrote it.
        const wanted = compactVisibleText(pendingPromptText);
        turns.slice(-2).forEach((turn, index) => {
          parts.push(`turn${index}:[${textDivergence(compactVisibleText(turn.textContent ?? ''), wanted, 'turn')}]`);
        });
        return parts.join(', ');
      }
    }
    const responseEls = Array.from(document.querySelectorAll(adapter.responseSelectors.join(', ')));
    parts.push(`nodes:${responseEls.length}`);
    // No node at all means the provider renamed its answer markup. Name the classes and test ids
    // that look like answer containers so the next selector comes from the page, not a guess.
    // Structure only: no text leaves the page.
    if (responseEls.length === 0) parts.push(`page:[${describeAnswerLikeMarkup()}]`);
    const currentCounts = countResponseTextKeys(responseGroups(responseEls));
    const rejected = new Map<string, number>();
    const count = (reason: string) => rejected.set(reason, (rejected.get(reason) ?? 0) + 1);
    for (let index = responseEls.length - 1; index >= 0; index -= 1) {
      const response = responseEls[index];
      if (chatGptAnchor && !elementFollows(chatGptAnchor, response)) {
        count('before-anchor');
        continue;
      }
      if (!chatGptAnchor && waitingForResponse && responseBaselineEls.has(response)) {
        count('baseline-element');
        continue;
      }
      if (isUserMessageElement(response)) {
        count('user-message');
        continue;
      }
      const text = extractResponseText(response);
      if (!text) {
        count('no-text');
        continue;
      }
      const key = compactVisibleText(text);
      const baseline = responseBaselineTextCounts.get(key);
      if (!chatGptAnchor && waitingForResponse && baseline !== undefined && (currentCounts.get(key) ?? 0) <= baseline) {
        count('at-baseline');
        continue;
      }
      // A candidate the real read rejected moments ago means the DOM moved between the two reads.
      count(isLikelyPromptEcho(text, pendingPromptText) ? 'prompt-echo' : 'would-match');
    }
    const tally = [...rejected].map(([reason, total]) => `${reason}:${total}`).join(' ');
    return parts.concat(tally || 'nothing scanned').join(', ');
  }

  function isUserMessageElement(response: Element): boolean {
    const closest = (response as Element & { closest?: (selector: string) => Element | null }).closest;
    if (typeof closest !== 'function') return false;
    try {
      return Boolean(closest.call(response, USER_MESSAGE_ANCESTOR_SELECTOR));
    } catch {
      return false;
    }
  }

  function extractResponseText(response: Element): string | null {
    // Serialize the whole row. Meta can interleave plain prose, markdown and
    // code blocks, with a hidden preview alongside the expanded code.
    const meta = adapter?.provider === 'meta';
    const chatGpt = adapter?.provider === 'chatgpt';
    const metaArticle = meta && Boolean(response.matches?.(META_ARTICLE_MESSAGE)
      && response.closest(META_ASSISTANT_ARTICLE));
    if (metaArticle) {
      // Without a body the reply is still thinking: its status text and icon are not an answer.
      const body = response.querySelector('[data-body]');
      if (!body) return null;
      response = body;
    }
    const omitSelector = meta
      ? `.hidden, [hidden], ${META_THINKING_STATUS}${metaArticle ? ', .ur-cite' : ''}`
      : chatGpt ? CHATGPT_REPLY_OMISSIONS
      // Grok heads each reply with a screen-reader "Grok" title, which alone ended the turn before the body.
      : adapter?.provider === 'grok' ? '.thinking-container, h2[id^="turn-heading-"]' : undefined;
    if (!chatGpt && omitSelector && response.closest(omitSelector)) return null;
    if (chatGpt && response.closest(CHATGPT_ACTIONS_AND_THINKING)) return null;
    // A live region can wrap the entire answer. Filter its internal status rows only.
    const text = claudeMarkdownText(response)
      ?? serializeResponseText(response, omitSelector, chatGpt ? isChatGptCopyControl : undefined);
    if (text) return text;
    if (meta) {
      // The thinking row can be a sibling of the matched assistant body.
      const row = response.closest('[data-message-item]') ?? response;
      if (queryFirstVisibleWithin(row, [META_THINKING_STATUS], status =>
        !status.closest(META_HIDDEN) && hasDisplayedText(status))) return null;
    }
    const asset = meta ? loadedGeneratedMedia(response, omitSelector) : responseMedia(response, omitSelector)[0];
    if (!asset) return null;
    const alt = asset instanceof HTMLImageElement ? asset.alt.trim() : '';
    return alt ? `[Image generated: ${alt}]` : '[Image generated]';
  }

  function isChatGptCopyControl(element: Element): boolean {
    return element.matches?.('div[role="button"]') && element.textContent?.trim() === 'Copy';
  }

  function responseMedia(response: Element, omitSelector?: string): Element[] {
    const responseTag = typeof response.tagName === 'string' ? response.tagName.toUpperCase() : '';
    const candidates: Element[] = ['IMG', 'CANVAS', 'VIDEO'].includes(responseTag) ? [response] : [];
    for (const media of Array.from(response.querySelectorAll?.('img, canvas, video') ?? [])) {
      if (!candidates.includes(media)) candidates.push(media);
    }
    const first = response.querySelector?.('img, canvas, video') ?? null;
    if (first && !candidates.includes(first)) candidates.push(first);
    // A completed image can coexist with an empty status row and its spinner.
    if (!omitSelector) return candidates;
    if (adapter?.provider === 'grok') return candidates.filter(media => !media.closest(omitSelector));
    // Prefer standalone assets to control icons, but a zoom button can be the
    // only container for a generated image. Use the same order for completion.
    const standalone: Element[] = [];
    const clickable: Element[] = [];
    for (const media of candidates) {
      if (media.closest('[aria-hidden="true"], [hidden]')) continue;
      const omitted = media.closest(`${omitSelector}, ${REPLY_ACTIONS}, [role="status"]`);
      if (omitted && response.contains(omitted)) continue;
      const button = media.closest('button, [role="button"]');
      if (button && adapter?.provider === 'chatgpt' && isChatGptCopyControl(button)) continue;
      (button ? clickable : standalone).push(media);
    }
    return [...standalone, ...clickable];
  }

  function loadedGeneratedMedia(response: Element, omitSelector = CHATGPT_REPLY_OMISSIONS): Element | null {
    return responseMedia(response, omitSelector)
      .find((media) => isElementVisible(media) && generatedMediaIsLoaded(media)) ?? null;
  }

  function generatedMediaIsLoaded(media: Element): boolean {
    const tag = typeof media.tagName === 'string' ? media.tagName.toUpperCase() : '';
    if (tag === 'IMG') {
      const image = media as HTMLImageElement;
      return image.complete && image.naturalWidth > 0;
    }
    if (tag === 'CANVAS') {
      const canvas = media as HTMLCanvasElement;
      return canvas.width > 0 && canvas.height > 0;
    }
    if (tag === 'VIDEO') {
      return (media as HTMLVideoElement).readyState >= 1;
    }
    return false;
  }

  function chatGptCompletionEvidence(turn: Element, response: ResponseCandidate): Element | null {
    const signal = TURN_COMPLETION_SIGNALS.chatgpt;
    const copyMarker = signal
      ? queryFirstVisibleWithin(turn, [signal.complete], (control) =>
          !isUserMessageElement(control) && completionControlCounts(response.tail, control),
        )
      : null;
    if (copyMarker) return copyMarker;
    return response.text.startsWith('[Image generated') ? loadedGeneratedMedia(response.element) : null;
  }

  // An earlier progress row in the same [data-turn-key] exchange sits before the final answer.
  // A control counts only when it follows that answer or sits inside it. elementFollows covers
  // both in a real document. A DOM without compareDocumentPosition keeps the old "any visible
  // control in the turn" result.
  function completionControlCounts(response: Element, control: Element): boolean {
    if (typeof response.compareDocumentPosition !== 'function') return true;
    return elementFollows(response, control);
  }

  function queryFirstVisibleWithin(
    root: Element,
    selectors: string[],
    accept: (element: Element) => boolean = () => true,
  ): Element | null {
    for (const selector of selectors) {
      const matches = Array.from(root.querySelectorAll(selector));
      const first = root.querySelector(selector);
      if (first && !matches.includes(first)) matches.push(first);
      for (const match of matches) {
        if (isElementVisible(match) && accept(match)) return match;
      }
    }
    return null;
  }

  function currentChatGptCompletionTurn(responseElement?: Element): Element | null {
    if (!adapter || adapter.provider !== 'chatgpt') return null;
    const signal = TURN_COMPLETION_SIGNALS.chatgpt;
    if (!signal) return null;
    noteChatGptResponseGeneration();
    const anchor = refreshChatGptUserTurnAnchor(adapter);
    if (!anchor && !chatGptMayReadResponseWithoutAnchor()) return null;
    const response = responseElement ?? getLatestResponseCandidate()?.element;
    if (!response) return null;
    const eligibleTurns = Array.from(document.querySelectorAll(signal.turn)).filter(
      (turn) =>
        elementContains(turn, response) &&
        (!anchor || elementFollows(anchor, turn) || elementContains(turn, anchor)),
    );
    // The eligible set is a chain of ancestors. The outer [data-turn-key] owns the action row;
    // a nested conversation-turn wrapper can omit it. Legacy pages have one eligible turn.
    return outermostTurn(eligibleTurns);
  }

  function outermostTurn(turns: Element[]): Element | null {
    let outermost: Element | null = null;
    for (const turn of turns) {
      if (!outermost || elementContains(turn, outermost) || elementFollows(turn, outermost)) {
        outermost = turn;
      }
    }
    return outermost;
  }

  function elementContains(container: Element, candidate: Element): boolean {
    if (container === candidate) return true;
    const contains = (container as Element & { contains?: (node: Node | null) => boolean }).contains;
    if (typeof contains === 'function') {
      try {
        return contains.call(container, candidate);
      } catch {
        return false;
      }
    }
    const closest = (candidate as Element & { closest?: (selector: string) => Element | null }).closest;
    if (typeof closest !== 'function') return false;
    try {
      return closest.call(candidate, TURN_COMPLETION_SIGNALS.chatgpt?.turn ?? '') === container;
    } catch {
      return false;
    }
  }

  function latestChatGptTurn(): Element | null {
    const signal = TURN_COMPLETION_SIGNALS.chatgpt;
    if (!signal) return null;
    const turns = Array.from(document.querySelectorAll(signal.turn));
    if (adapter?.provider === 'chatgpt') {
      const responses = Array.from(document.querySelectorAll(adapter.responseSelectors.join(', ')));
      const latestResponse = responses.length > 0 ? responses[responses.length - 1] : null;
      if (latestResponse) {
        const containing = turns.filter((turn) => turn && elementContains(turn, latestResponse));
        // Same outer-exchange choice as completion: the action row may sit outside an inner wrapper.
        if (containing.length > 0) return outermostTurn(containing);
      }
    }
    return turns.length > 0 ? turns[turns.length - 1] : null;
  }

  function chatGptHasStrongActivity(turn?: Element | null): boolean {
    const activeTurn = turn ?? latestChatGptTurn();
    const stopSelectors = adapter?.provider === 'chatgpt' && !usesChatGptLiveControls(adapter)
      ? adapter.stopButtonSelectors : CHATGPT_STRONG_STOP_SELECTORS;
    if (adapter?.provider === 'chatgpt' && (chatGptStreaming(adapter) || liveStopButton(adapter, false))) return true;
    if (queryFirstVisible(stopSelectors, button => !!adapter && isStopControl(adapter, button))) return true;
    if (activeTurn && queryFirstVisibleWithin(activeTurn, CHATGPT_STRONG_ACTIVITY_SELECTORS)) return true;
    if (activeTurn && chatGptTurnHasActiveProgress(activeTurn)) return true;
    if (chatGptHasPlainActivityLabel(activeTurn)) return true;
    if (chatGptHasStrongExternalSidecarActivity(activeTurn)) return true;
    return chatGptHasActiveStatusLabel(activeTurn);
  }

  function chatGptHasPlainActivityLabel(turn?: Element | null): boolean {
    const activeTurn = turn ?? latestChatGptTurn();
    if (!activeTurn) return false;
    // Before a new SEND, a visible copy control makes the latest turn conclusively historical.
    // During an active wait ChatGPT can expose that control between Astra phases while the plain
    // "Pro thinking" label is still live, so do not let the marker end that in-flight phase.
    const completionSelector = TURN_COMPLETION_SIGNALS.chatgpt?.complete;
    const promptAnchor =
      adapter?.provider === 'chatgpt' ? refreshChatGptUserTurnAnchor(adapter) : activeChatGptUserTurnAnchor;
    // A Chat/Work [data-turn-key] contains the user bubble, so the bubble does not follow the
    // exchange. Containment is the same "this wait's turn" test completion already uses.
    const belongsToPendingPrompt = Boolean(
      promptAnchor &&
        (elementFollows(promptAnchor, activeTurn) || elementContains(activeTurn, promptAnchor)),
    );
    if (
      completionSelector &&
      (!waitingForResponse || !belongsToPendingPrompt) &&
      queryFirstVisibleWithin(activeTurn, [completionSelector], (control) =>
        !isUserMessageElement(control),
      )
    ) {
      return false;
    }
    for (const selector of CHATGPT_PLAIN_ACTIVITY_ELEMENT_SELECTORS) {
      for (const element of Array.from(activeTurn.querySelectorAll(selector))) {
        // Text inside the user's own message is never a provider activity label.
        if (isUserMessageElement(element)) continue;
        if (!isElementVisible(element)) continue;
        const label = normalizeActivityLabel(element.textContent ?? '');
        if (!label || label.length > 80 || chatGptStatusLabelIsCompleted(label)) continue;
        if (CHATGPT_PLAIN_ACTIVITY_LABELS.includes(label)) return true;
      }
    }
    return false;
  }

  function chatGptHasStrongExternalSidecarActivity(turn?: Element | null): boolean {
    for (const selector of CHATGPT_VERIFIED_SIDECAR_SELECTORS) {
      const matches = Array.from(document.querySelectorAll(selector));
      const first = document.querySelector(selector);
      if (first && !matches.includes(first)) matches.push(first);
      for (const sidecar of matches) {
        if (
          !isElementVisible(sidecar) ||
          !chatGptExternalStatusBelongsToConversation(sidecar, turn)
        ) {
          continue;
        }
        if (elementHasStrongActivitySignal(sidecar)) return true;
        if (queryFirstVisibleWithin(sidecar, CHATGPT_STRONG_ACTIVITY_SELECTORS)) return true;
        if (chatGptTurnHasActiveProgress(sidecar)) return true;
      }
    }
    return false;
  }

  function elementHasStrongActivitySignal(element: Element): boolean {
    if (
      element.getAttribute('aria-busy') === 'true' ||
      element.getAttribute('data-streaming') === 'true' ||
      element.getAttribute('data-is-streaming') === 'true'
    ) {
      return true;
    }
    return (element.getAttribute('class') ?? '').split(/\s+/).some((name) => name.includes('loading-shimmer'));
  }

  function chatGptTurnHasActiveProgress(turn: Element): boolean {
    for (const selector of CHATGPT_PROGRESS_SELECTORS) {
      const matches = Array.from(turn.querySelectorAll(selector));
      const first = turn.querySelector(selector);
      if (first && !matches.includes(first)) matches.push(first);
      for (const element of matches) {
        if (isElementVisible(element) && progressIsActive(element)) return true;
      }
    }
    return false;
  }

  function progressIsActive(element: Element): boolean {
    const progress = element as Element & { value?: number; max?: number };
    const value = numericAttributeOrProperty(element, 'aria-valuenow', 'value', progress.value);
    const explicitMax = numericAttributeOrProperty(element, 'aria-valuemax', 'max', progress.max);
    const max = explicitMax ?? (element.getAttribute('role') === 'progressbar' ? 100 : null);
    return value === null || max === null || max <= 0 || value < max;
  }

  function numericAttributeOrProperty(
    element: Element,
    ariaName: string,
    attributeName: string,
    propertyValue: number | undefined,
  ): number | null {
    for (const raw of [element.getAttribute(ariaName), element.getAttribute(attributeName), propertyValue]) {
      if (raw === null || raw === undefined || raw === '') continue;
      const value = Number(raw);
      if (Number.isFinite(value)) return value;
    }
    return null;
  }

  function chatGptHasActiveStatusLabel(turn?: Element | null): boolean {
    if (turn && rootHasActiveStatusLabel(turn, CHATGPT_TURN_STATUS_SELECTORS, CHATGPT_ACTIVE_STATUS_LABELS)) {
      return true;
    }
    const belongsToConversation = (element: Element) => chatGptExternalStatusBelongsToConversation(element, turn);
    return (
      rootHasActiveStatusLabel(
        document,
        [...CHATGPT_EXTERNAL_STATUS_SELECTORS, ...CHATGPT_VERIFIED_SIDECAR_SELECTORS],
        CHATGPT_ACTIVE_STATUS_LABELS,
        belongsToConversation,
      ) ||
      rootHasActiveStatusLabel(
        document,
        CHATGPT_EXTERNAL_LIVE_REGION_SELECTORS,
        CHATGPT_EXTERNAL_ACTIVE_STATUS_LABELS,
        belongsToConversation,
      )
    );
  }

  function rootHasActiveStatusLabel(
    root: Document | Element,
    selectors: string[],
    activeLabels: string[],
    acceptElement: (element: Element) => boolean = () => true,
  ): boolean {
    for (const selector of selectors) {
      const matches = Array.from(root.querySelectorAll(selector));
      const first = root.querySelector(selector);
      if (first && !matches.includes(first)) matches.push(first);
      for (const element of matches) {
        if (!isElementVisible(element) || !acceptElement(element)) continue;
        const labels = [element.textContent ?? '', element.getAttribute('aria-label') ?? '']
          .map(normalizeActivityLabel)
          .filter((label) => label.length > 0 && label.length <= 80);
        if (labels.some(chatGptStatusLabelIsCompleted)) continue;
        if (
          labels.some((label) =>
            activeLabels.some((active) => label === active || label.startsWith(`${active} `)),
          )
        ) {
          return true;
        }
      }
    }
    return false;
  }

  function chatGptExternalStatusBelongsToConversation(element: Element, turn?: Element | null): boolean {
    if (turn && elementContains(turn, element)) return true;
    const userTurns = Array.from(document.querySelectorAll(CHATGPT_USER_MESSAGE_SELECTOR));
    const anchor = activeChatGptUserTurnAnchor ?? userTurns[userTurns.length - 1] ?? null;
    return Boolean(anchor && elementFollows(anchor, element));
  }

  function chatGptStatusLabelIsCompleted(label: string): boolean {
    return /^(?:(?:reasoning|(?:pro )?thinking)\s*(?:[·•:—–-]\s*)?)?thought\s+for\s+\d+(?:\.\d+)?\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)(?:\s+\d+(?:\.\d+)?\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?))*\s*(?:[·•:—–-]\s*)?(?:edit)?$/.test(
      label,
    );
  }

  function normalizeActivityLabel(value: string): string {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .replace(/[.…]+$/g, '')
      .trim();
  }

  function providerStillGeneratingBeforeSend(providerHint?: AIProvider): boolean {
    if (!adapter) return false;
    if (providerHint && providerHint !== adapter.provider) return false;
    // Passive indicators like a completed progress bar can outlive the abandoned turn.
    if (passivelyCancelled && visibleStopButton(adapter)) return true;
    if (usesClaudeLiveControls(adapter) ||
        (adapter.provider === 'gemini' && adapter.adapterVersion === 2)) {
      const active = adapter;
      return Boolean(liveStopButton(active, false) || queryFirstVisible(active.stopButtonSelectors, button =>
        isStopControl(active, button) && inComposer(button, queryInput(active))));
    }
    return adapter.provider === 'chatgpt' && chatGptHasStrongActivity();
  }

  function rejectSendWhileProviderGenerating(providerHint: AIProvider | undefined, sendOperation: number): boolean {
    if (!providerStillGeneratingBeforeSend(providerHint)) return false;
    const provider = providerHint ?? adapter?.provider;
    if (!provider) return false;
    doneWithError(`${provider} send rejected: provider is still generating`, provider, sendOperation);
    return true;
  }

  function emptyChatGptTerminalGate(): ChatGptTerminalGateState {
    return { turn: null, response: null, completion: null, responseText: '', stableSince: 0, samples: 0 };
  }

  function resetChatGptTerminalGate() {
    chatGptTerminalGate = emptyChatGptTerminalGate();
  }

  function sampleChatGptTerminalGate(): boolean {
    const response = getLatestResponseCandidate();
    const turn = currentChatGptCompletionTurn(response?.element);
    const responseText = response?.text ?? null;
    const strongActivity = chatGptHasStrongActivity(turn);
    const completion = turn && response ? chatGptCompletionEvidence(turn, response) : null;
    if (!turn || !responseText || isThinking() || strongActivity || !completion) {
      if (strongActivity) lastCompletionActivityAt = Date.now();
      resetChatGptTerminalGate();
      return false;
    }

    const now = Date.now();
    if (
      chatGptTerminalGate.turn !== turn ||
      chatGptTerminalGate.response !== response?.element ||
      chatGptTerminalGate.completion !== completion ||
      chatGptTerminalGate.responseText !== responseText
    ) {
      chatGptTerminalGate = {
        turn,
        response: response?.element ?? null,
        completion,
        responseText,
        stableSince: now,
        samples: 1,
      };
      return false;
    }

    chatGptTerminalGate.samples += 1;
    return (
      chatGptTerminalGate.samples >= CHATGPT_TERMINAL_MIN_SAMPLES &&
      now - chatGptTerminalGate.stableSince >= CHATGPT_TERMINAL_MIN_STABLE_MS
    );
  }

  function isThinking(): boolean {
    const thinking = hasDetector(adapter?.thinkingDetectors, adapter ?? undefined)
      || Boolean(adapter && liveStopButton(adapter, false))
      || Boolean(adapter?.provider === 'meta' && document.querySelector(META_BUSY_COMPOSER));
    if (!thinking) passivelyCancelled = false;
    return thinking;
  }

  // Response completion asks this instead of isThinking(). The split is deliberate: sendStarted()
  // uses isThinking() to decide whether a send landed, and right after a send the last turn is the
  // user message, which carries no copy button. Letting the turn signal reach sendStarted() would
  // make a failed send look accepted and leave the step waiting on a response that never comes.
  function isGenerating(): boolean {
    return (
      isThinking() ||
      (adapter?.provider === 'chatgpt' && chatGptHasStrongActivity(currentChatGptCompletionTurn())) ||
      lastTurnIncomplete()
    );
  }

  // textContent also returns a label the page has hidden.
  function hasDisplayedText(element: Element): boolean {
    return Array.from(element.childNodes).some(node => {
      if (node.nodeType === 3) return Boolean(node.textContent?.trim());
      if (node.nodeType !== 1) return false;
      const child = node as Element;
      return !child.matches(META_HIDDEN) && isElementVisible(child) && hasDisplayedText(child);
    });
  }

  function lastTurnIncomplete(): boolean {
    if (!waitingForResponse || !adapter || !lastResponseText) return false;
    if (adapter.provider === 'meta') {
      const response = getLatestResponseCandidate()?.element;
      // The body can temporarily disappear while its owner is still streaming.
      const row = response?.closest('[data-message-item]') ?? response ?? lastMetaOwner;
      if (!row || !elementIsInDocument(row)) return false;
      // The body can finish before its owner or a later fragment in the same row.
      return [row, ...row.querySelectorAll('[data-streaming-state]')].some(element => {
        if (element !== row) {
          if (element.closest(META_HIDDEN)) return false;
          const status = element.closest(META_THINKING_STATUS);
          if (status && (status !== element || !isElementVisible(status) || !hasDisplayedText(status))) return false;
        }
        const state = element.getAttribute('data-streaming-state');
        return Boolean(state && state !== 'DONE');
      });
    }
    const signal = TURN_COMPLETION_SIGNALS[adapter.provider];
    if (!signal) return false;
    // The evidence below reads ChatGPT's turn markup: currentChatGptCompletionTurn() and
    // chatGptCompletionEvidence() both query TURN_COMPLETION_SIGNALS.chatgpt, not signal. Grok's
    // entry above needs the plain last-turn test it was written against -- routing it through the
    // ChatGPT path finds no turn, reports "still generating" forever, and no answer ever completes.
    if (adapter.provider !== 'chatgpt') {
      const turns = Array.from(document.querySelectorAll(signal.turn));
      const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
      if (!lastTurn || typeof lastTurn.querySelector !== 'function') return false;
      return !lastTurn.querySelector(signal.complete);
    }
    const response = getLatestResponseCandidate();
    const turn = currentChatGptCompletionTurn(response?.element);
    if (!turn) return true;
    return !response || chatGptCompletionEvidence(turn, response) === null;
  }

  function failIfTurnCompletionTimedOut(expectedGeneration: number): boolean {
    const thinking = isThinking();
    const strongTurnActivity = adapter?.provider === 'chatgpt' && chatGptHasStrongActivity(currentChatGptCompletionTurn());
    if (thinking || strongTurnActivity) {
      lastCompletionActivityAt = Date.now();
    }
    if (
      !waitingForResponse ||
      expectedGeneration !== activeResponseGeneration ||
      !adapter ||
      (adapter.provider !== 'meta' && !TURN_COMPLETION_SIGNALS[adapter.provider]) ||
      !lastResponseText ||
      thinking ||
      strongTurnActivity ||
      Date.now() - lastCompletionActivityAt < TURN_COMPLETION_CONFIRM_TIMEOUT_MS ||
      (adapter.provider === 'meta' && !lastTurnIncomplete())
    ) {
      return false;
    }
    const activeProvider = adapter?.provider;
    if (!activeProvider) return false;
    clearCheckDone();
    doneWithError(`${activeProvider} response completion could not be confirmed`, activeProvider, activeSendOperation);
    return true;
  }

  function checkIfDone(expectedGeneration = activeResponseGeneration) {
    if (!waitingForResponse || expectedGeneration !== activeResponseGeneration) return;
    if (failIfTurnCompletionTimedOut(expectedGeneration)) return;
    if (isGenerating()) {
      resetChatGptTerminalGate();
      if (checkDoneInterval === undefined) {
        checkDoneInterval = window.setInterval(() => {
          if (!waitingForResponse || expectedGeneration !== activeResponseGeneration) {
            clearCheckDone();
            return;
          }
          if (failIfTurnCompletionTimedOut(expectedGeneration)) return;
          if (!isGenerating()) {
            clearCheckDone();
            if (adapter?.provider === 'chatgpt') {
              checkIfDone(expectedGeneration);
              return;
            }
            finishResponseTimeout = window.setTimeout(() => {
              finishResponseTimeout = undefined;
              if (!waitingForResponse || expectedGeneration !== activeResponseGeneration) return;
              if (failIfTurnCompletionTimedOut(expectedGeneration)) return;
              if (isGenerating()) {
                checkIfDone(expectedGeneration);
                return;
              }
              finishResponse(expectedGeneration);
            }, timing('doneDelayMs', 3000));
          }
        }, 1000);
      }
      return;
    }
    if (adapter?.provider === 'chatgpt') {
      clearCheckDone();
      if (sampleChatGptTerminalGate()) {
        finishResponse(expectedGeneration);
        return;
      }
      clearFinishResponseTimeout();
      finishResponseTimeout = window.setTimeout(() => {
        finishResponseTimeout = undefined;
        checkIfDone(expectedGeneration);
      }, CHATGPT_TERMINAL_SAMPLE_INTERVAL_MS);
      return;
    }
    finishResponse(expectedGeneration);
  }

  function finishResponse(expectedGeneration = activeResponseGeneration) {
    if (!waitingForResponse || expectedGeneration !== activeResponseGeneration || !adapter) return;
    // Must re-read before cancelResponseWait(): getLatestResponseText filters the send-time
    // baseline through waitingForResponse and responseBaselineEls, so after the reset it would
    // return a message that already existed before the send.
    const payload = finalResponseText(lastResponseText, getLatestResponseText());
    const sendOperation = activeSendOperation;
    if (!payload.trim()) {
      // Report the empty capture before cancelResponseWait() clears the baselines the description
      // reads. The host rejects an empty answer either way; this is what says why it was empty.
      doneWithError(`${adapter.provider} captured an empty response (${describeEmptyCapture()})`, adapter.provider, sendOperation);
      return;
    }
    cancelResponseWait();
    bridge.emit({ v: 1, action: 'RESPONSE_DONE', provider: adapter.provider, payload });
    if (sendOperation !== undefined) releaseSendOperation(sendOperation);
  }

  function cancelResponseWait() {
    waitingForResponse = false;
    // The composer was watched before this turn, not during it. Drop what it held so the empty
    // composer this turn leaves behind cannot read as a second, native send.
    nativeDraftText = '';
    nativeResponseBaseline = [];
    lastMetaOwner = null;
    clearTimersForResponse();
    responseBaselineEls.clear();
    responseBaselineTextCounts.clear();
    pendingPromptText = '';
    matchingChatGptUserTurnBaseline = 0;
    activeChatGptUserTurnAnchor = null;
    chatGptPreSendUserTurns = [];
    chatGptUserTurnAnchorLatched = false;
    chatGptResponseGenerationObserved = false;
    lastActivatedInput = null;
    lastGrokThinking = undefined;
    resetChatGptTerminalGate();
  }

  function captureLateResponseBaseline(): LateResponseBaseline {
    return {
      responseBaselineEls: new Set(responseBaselineEls),
      responseBaselineTextCounts: new Map(responseBaselineTextCounts),
      pendingPromptText,
      matchingChatGptUserTurnBaseline,
      activeChatGptUserTurnAnchor,
      chatGptPreSendUserTurns: [...chatGptPreSendUserTurns],
      chatGptUserTurnAnchorLatched,
      chatGptResponseGenerationObserved,
    };
  }

  function takeLateResponse(): string {
    if (!adapter) return '';
    const live = waitingForResponse;
    if (!live) {
      // Put the failed turn's filters back only for this one read, so the idle page state that
      // native-send and composer checks rely on is exactly what it was before.
      const saved = lateResponseBaseline;
      if (!saved) return '';
      responseBaselineEls = new Set(saved.responseBaselineEls);
      responseBaselineTextCounts = new Map(saved.responseBaselineTextCounts);
      pendingPromptText = saved.pendingPromptText;
      matchingChatGptUserTurnBaseline = saved.matchingChatGptUserTurnBaseline;
      activeChatGptUserTurnAnchor = saved.activeChatGptUserTurnAnchor;
      chatGptPreSendUserTurns = [...saved.chatGptPreSendUserTurns];
      chatGptUserTurnAnchorLatched = saved.chatGptUserTurnAnchorLatched;
      chatGptResponseGenerationObserved = saved.chatGptResponseGenerationObserved;
      waitingForResponse = true;
    }
    // A failed turn's cached text is whatever was seen before it failed, not the late answer.
    const fresh = getLatestResponseText();
    const payload = live ? finalResponseText(lastResponseText, fresh) : (fresh ?? '');
    if (!payload.trim()) {
      if (!live) cancelResponseWait();
      return '';
    }
    const sendOperation = activeSendOperation;
    cancelResponseWait();
    if (live && sendOperation !== undefined) releaseSendOperation(sendOperation);
    lateResponseBaseline = undefined;
    return payload;
  }

  function doneWithError(reason: string, providerHint?: AIProvider, sendOperation?: number) {
    if (sendOperation !== undefined && !isActiveSendOperation(sendOperation)) return;
    const provider = providerHint ?? adapter?.provider;
    if (!provider) {
      if (sendOperation !== undefined) releaseSendOperation(sendOperation);
      return;
    }
    if (waitingForResponse) lateResponseBaseline = captureLateResponseBaseline();
    cancelResponseWait();
    bridge.emit({ v: 1, action: 'RESPONSE_DONE', provider, payload: `[Error: ${reason}]` });
    if (sendOperation !== undefined) releaseSendOperation(sendOperation);
  }

  function recordGrokGenerationActivity() {
    if (adapter?.provider !== 'grok') return;
    const thinking = isThinking();
    const resumed = thinking && lastGrokThinking === false;
    lastGrokThinking = thinking;
    // Before the first answer there is no stability window to restart.
    if (!resumed || !lastResponseText) return;
    // Heavy can resume without changing its intermediate answer. Cancel both the text
    // stability timer and the post-generation timer, then wait for generation to stop again.
    if (responseTimeout !== undefined) window.clearTimeout(responseTimeout);
    responseTimeout = undefined;
    clearFinishResponseTimeout();
    checkIfDone();
  }

  let observerInstalled = false;
  function observeResponses() {
    if (observerInstalled) return;
    if (!document.body) {
      const install = () => {
        document.removeEventListener('DOMContentLoaded', install);
        observeResponses();
      };
      document.addEventListener('DOMContentLoaded', install, { once: true });
      return;
    }
    const observer = new MutationObserver(() => {
      watchNativeTurn();
      if (!waitingForResponse) return;
      recordGrokGenerationActivity();
      // Latch generation before the thinking return, so a reply that lands as thinking
      // clears is still readable. The observer otherwise never reaches the text read.
      noteChatGptResponseGeneration();
      if (isThinking()) return;
      captureResponseChange(true);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    document.addEventListener('input', watchNativeTurn, true);
    observerInstalled = true;
  }

  function startResponsePolling() {
    if (pollInterval !== undefined) return;
    pollInterval = window.setInterval(() => {
      if (!waitingForResponse) {
        if (pollInterval !== undefined) window.clearInterval(pollInterval);
        pollInterval = undefined;
        return;
      }
      recordGrokGenerationActivity();
      captureResponseChange(false);
    }, timing('backupPollMs', 3000));
  }

  function captureResponseChange(debounce: boolean) {
    const candidate = getLatestResponseCandidate();
    if (candidate && adapter?.provider === 'meta') {
      lastMetaOwner = candidate.element.closest('[data-message-item]') ?? candidate.element;
    }
    const currentText = candidate?.text;
    if (!currentText || currentText === lastResponseText) {
      // A watch that never sees one line of text has no other way out: checkIfDone only ever runs
      // after the first chunk, so the wait would stay armed for the life of the page and every
      // later send on this provider would be refused as "response in flight". Same inactivity
      // window as the completion check, and thinking keeps it alive.
      if (
        !lastResponseText &&
        !isThinking() &&
        Date.now() - lastCompletionActivityAt > TURN_COMPLETION_CONFIRM_TIMEOUT_MS
      ) {
        doneWithError(`${adapter?.provider ?? 'provider'} produced no response text`, undefined, activeSendOperation);
      }
      return;
    }
    clearFinishResponseTimeout();
    lastResponseText = currentText;
    lastCompletionActivityAt = Date.now();
    resetChatGptTerminalGate();

    const now = Date.now();
    if (!debounce || now - lastChunkTime >= timing('chunkDebounceMs', 500)) {
      if (debounce) lastChunkTime = now;
      if (adapter) bridge.emit({ v: 1, action: 'RESPONSE_CHUNK', provider: adapter.provider, payload: currentText });
    }
    if (responseTimeout !== undefined) window.clearTimeout(responseTimeout);
    const expectedGeneration = activeResponseGeneration;
    responseTimeout = window.setTimeout(
      () => checkIfDone(expectedGeneration),
      timing('doneDelayMs', 3000),
    );
  }

  function clearCheckDone() {
    if (checkDoneInterval !== undefined) window.clearInterval(checkDoneInterval);
    checkDoneInterval = undefined;
  }

  function clearFinishResponseTimeout() {
    if (finishResponseTimeout !== undefined) window.clearTimeout(finishResponseTimeout);
    finishResponseTimeout = undefined;
  }

  function clearTimersForResponse() {
    if (responseTimeout !== undefined) window.clearTimeout(responseTimeout);
    clearFinishResponseTimeout();
    if (pollInterval !== undefined) window.clearInterval(pollInterval);
    clearCheckDone();
    responseTimeout = undefined;
    pollInterval = undefined;
  }

  function timing(key: keyof NonNullable<AdapterConfig['timing']>, fallback: number): number {
    return adapter?.timing?.[key] ?? fallback;
  }

  function getInputText(input: Element | null): string {
    if (!input) return '';
    if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) return input.value;
    if (input.hasAttribute?.('data-editor')) return attachmentEditorText(input);
    // Quill writes one P per line. Reading innerText can erase indentation
    // under normal white-space rules, while textContent alone joins the lines.
    const nodes = Array.from(input.childNodes ?? []);
    if (nodes.length && nodes.every(node => node.nodeName === 'P' && !(node as Element).querySelector('br'))) {
      return nodes.map(node => node.textContent).join('\n');
    }
    return (input as HTMLElement).innerText || input.textContent || '';
  }

  // Meta keeps the prompt as literal text beside its attachment chips. innerText and textContent
  // both take in the space the page adds after a chip, so read the nodes instead.
  function attachmentEditorText(editor: Element): string {
    let text = '';
    let afterAttachment = false;
    for (const node of Array.from(editor.childNodes ?? [])) {
      if (node.nodeType === 8) continue;
      const element = node.nodeType === 1 ? (node as Element) : undefined;
      if (element?.getAttribute('contenteditable') === 'false') {
        afterAttachment = true;
        continue;
      }
      let part = node.textContent ?? '';
      if (element) part = element.tagName.toUpperCase() === 'BR' ? '\n' : attachmentEditorText(element);
      else if (afterAttachment) part = part.replace(/^[ \u00a0]/, '');
      if (node.textContent || element) afterAttachment = false;
      text += part;
    }
    return text;
  }

  function assertInputLanded(input: Element, text: string, strategy: InputStrategyName) {
    if (!text.trim()) return;
    if (composerTextMatches(input, text)) return;
    if (!getInputText(input).trim()) {
      // Strategies that record no stages say nothing useful here, so leave the suffix off.
      const stages = injectionStageTrail ? ` (stages ${injectionStageTrail})` : '';
      throw new InputInjectionError(`${strategy} left editor empty after injection${stages}`);
    }
    throw new InputInjectionError(
      `${strategy} produced mismatched editor text after injection (${composerMismatchDetail(input, text)})`,
    );
  }

  function composerTextMatches(input: Element, expected: string): boolean {
    // A rich editor may render a run of spaces with nonbreaking spaces,
    // or a blank paragraph with a single one. Keep the actual indentation.
    const normalize = (value: string) => value.replace(/\r\n?/g, '\n');
    const actual = normalize(getInputText(input));
    if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) return actual === normalize(expected);
    const rich = (value: string) => value
      .replace(/^\u00a0$/gm, '')
      .replace(/\u00a0/g, ' ')
      .replace(/\n+/g, '\n')
      .replace(/^\n|\n$/g, '');
    return rich(actual) === rich(normalize(expected));
  }

  function compactVisibleText(value: string): string {
    return value.normalize('NFKC').replace(/\s+/g, '');
  }

  // Which injection stages ran, and the composer length each one left behind. The DOM is not a
  // reliable witness of a ProseMirror document: the last-resort replaceChildren() writes past the
  // editor's own model, so the text can read as correct at injection time and change back later.
  // The trail is what tells a stage apart from the one after it. Reset per send by armResponseWatch.
  function recordInjectionStage(stage: string) {
    injectionStageTrail = injectionStageTrail ? `${injectionStageTrail} > ${stage}` : stage;
  }

  // A bare "composer changed before send" tells a bug reporter nothing: the prompt is still
  // visible in the composer, so the mismatch is in characters nobody can see. Report where the
  // two strings part company so one screenshot is enough to tell truncation from rewriting.
  function composerMismatchDetail(input: Element, expected: string): string {
    const actual = getInputText(input);
    // The compacted form below drops whitespace, so it would report a spacing-only difference as
    // a truncation at the very end.
    const detail = actual.replace(/\s+/g, '') === expected.replace(/\s+/g, '')
      ? 'whitespace differs'
      : textDivergence(compactVisibleText(actual), compactVisibleText(expected), 'composer');
    return `${detail}; stages ${injectionStageTrail || 'none'}`;
  }

  // Where two strings part company, in the compacted form the comparisons use. One line is enough
  // to tell truncation from rewriting, for a composer draft and for a rendered user turn alike.
  function textDivergence(actual: string, wanted: string, subject: string): string {
    let i = 0;
    while (i < actual.length && i < wanted.length && actual[i] === wanted[i]) i += 1;
    const shape = wanted.startsWith(actual)
      ? 'truncated'
      : actual.startsWith(wanted)
        ? 'extended'
        : 'diverged';
    return (
      `${shape} at ${i}/${wanted.length}, ${subject} has ${actual.length}; ` +
      `expected ${JSON.stringify(wanted.slice(i, i + 24))}, got ${JSON.stringify(actual.slice(i, i + 24))}`
    );
  }

  function matchingChatGptUserTurns(activeAdapter: AdapterConfig, prompt: string): Element[] {
    if (activeAdapter.provider !== 'chatgpt' || !prompt.trim()) return [];
    return Array.from(document.querySelectorAll(CHATGPT_USER_MESSAGE_SELECTOR)).filter(
      (turn) => chatGptUserTurnMatchesPrompt(turn.textContent ?? '', prompt),
    );
  }

  function chatGptUserTurnMatchesPrompt(content: string, prompt: string): boolean {
    // The turn element carries its own controls, so its text is the prompt plus chrome: a long
    // message renders with "顯示更多"/"顯示較少" and a reaction button inside the same element.
    // Equality rejected every one of those turns, the anchor stayed missing, and the whole turn
    // captured nothing. The prefix is the part the page echoed back.
    if (compactVisibleText(content).startsWith(compactVisibleText(prompt))) return true;
    const contentKey = promptEchoComparisonKey(content);
    const promptKey = promptEchoComparisonKey(prompt);
    if (!contentKey || !promptKey) return false;
    if (contentKey.startsWith(promptKey)) return true;

    // ChatGPT now collapses long submitted turns behind "Show more" and may keep only a prefix in
    // the live DOM. Require both a genuinely long source prompt and a substantial matching prefix;
    // the pre-send matching-count baseline still prevents an older identical turn from confirming
    // a new send.
    if (
      promptKey.length < CHATGPT_COLLAPSED_PROMPT_MIN_SOURCE_CHARS ||
      contentKey.length < CHATGPT_COLLAPSED_PROMPT_MIN_VISIBLE_CHARS
    ) {
      return false;
    }
    const prefixLength = Math.min(
      CHATGPT_COLLAPSED_PROMPT_PREFIX_CHARS,
      contentKey.length,
      promptKey.length,
    );
    return contentKey.slice(0, prefixLength) === promptKey.slice(0, prefixLength);
  }

  function refreshChatGptUserTurnAnchor(activeAdapter: AdapterConfig): Element | null {
    if (activeAdapter.provider !== 'chatgpt') return null;
    if (activeChatGptUserTurnAnchor && !elementIsInDocument(activeChatGptUserTurnAnchor)) {
      activeChatGptUserTurnAnchor = null;
    }
    const matchingTurns = matchingChatGptUserTurns(activeAdapter, pendingPromptText).filter((turn) =>
      elementIsInDocument(turn),
    );
    if (matchingTurns.length > matchingChatGptUserTurnBaseline) {
      activeChatGptUserTurnAnchor = matchingTurns[matchingTurns.length - 1] ?? null;
      if (activeChatGptUserTurnAnchor) chatGptUserTurnAnchorLatched = true;
      return activeChatGptUserTurnAnchor;
    }
    if (activeChatGptUserTurnAnchor) return activeChatGptUserTurnAnchor;
    // The latched bubble is gone and the live match count did not clear the pre-send baseline
    // (older turns share the language-policy prefix). Re-bind only to a connected match that
    // follows every still-connected pre-send turn. A same-count remount never reaches here.
    if (!chatGptUserTurnAnchorLatched) return null;
    const connectedPreSend = chatGptPreSendUserTurns.filter((turn) => elementIsInDocument(turn));
    const followingPreSend = matchingTurns.filter((turn) =>
      connectedPreSend.every((prior) => elementFollows(prior, turn)),
    );
    activeChatGptUserTurnAnchor =
      followingPreSend.length > 0 ? followingPreSend[followingPreSend.length - 1] : null;
    return activeChatGptUserTurnAnchor;
  }

  function elementIsInDocument(element: Element): boolean {
    if ((element as { isConnected?: boolean }).isConnected === false) return false;
    const root = document.documentElement ?? document.body;
    if (!root || root === element || typeof root.compareDocumentPosition !== 'function') return true;
    try {
      return (root.compareDocumentPosition(element) & DOCUMENT_POSITION_DISCONNECTED) === 0;
    } catch {
      return true;
    }
  }

  // Trigger for reading a ChatGPT reply with no connected user-turn anchor: this wait has
  // already seen provider generation (thinking detector or ChatGPT strong activity) at least
  // once. Pre-send generation is rejected before staging, and the flag flips only while
  // waitingForResponse is already true, so the baseline snapshot exists. A message that was
  // already on screen still has to pass responseBaselineEls, responseBaselineTextCounts,
  // isUserMessageElement, and isLikelyPromptEcho — the same filters the other providers use.
  function chatGptMayReadResponseWithoutAnchor(): boolean {
    return waitingForResponse && chatGptResponseGenerationObserved;
  }

  function noteChatGptResponseGeneration(): void {
    if (chatGptResponseGenerationObserved || !waitingForResponse || adapter?.provider !== 'chatgpt') return;
    if (isThinking() || chatGptHasStrongActivity()) chatGptResponseGenerationObserved = true;
  }

  function elementFollows(anchor: Element, candidate: Element): boolean {
    if (anchor === candidate || typeof anchor.compareDocumentPosition !== 'function') return false;
    try {
      const position = anchor.compareDocumentPosition(candidate);
      return (
        (position & DOCUMENT_POSITION_DISCONNECTED) === 0 &&
        (position & DOCUMENT_POSITION_FOLLOWING) !== 0
      );
    } catch {
      return false;
    }
  }

  function countResponseTextKeys(groups: Element[][]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const group of groups) {
      const keys = new Set<string>();
      for (const element of group) {
        if (isUserMessageElement(element)) continue;
        const text = extractResponseText(element);
        if (text) keys.add(compactVisibleText(text));
      }
      for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }

  function initialSendConfirmationDelay(activeAdapter: AdapterConfig): number {
    return activeAdapter.provider === 'chatgpt'
      ? CHATGPT_INITIAL_SEND_CONFIRMATION_DELAY_MS
      : SEND_RETRY_DELAY_MS;
  }

  function fallbackSendConfirmationDelay(activeAdapter: AdapterConfig): number {
    return activeAdapter.provider === 'chatgpt'
      ? CHATGPT_FALLBACK_SEND_CONFIRMATION_DELAY_MS
      : SEND_FINAL_VERIFY_DELAY_MS;
  }

  function sendStarted(activeAdapter: AdapterConfig): boolean {
    if (!waitingForResponse) return true;
    if (activeAdapter.provider === 'chatgpt') {
      const anchor = refreshChatGptUserTurnAnchor(activeAdapter);
      // Use the same guarded reply evidence as response capture. ChatGPT can omit/remount
      // the user bubble; a reply already accepted after observed generation must survive
      // the send-confirmation deadline while its final controls are still rendering.
      // Without an anchor, getLatestResponseCandidate still requires generation observed
      // during this wait and rejects baseline elements/text, user messages, and prompt echoes.
      if (getLatestResponseCandidate()) return true;
      // A previously adopted bubble can detach, but an optimistic bubble alone does not
      // prove the composer was consumed. Keep the bounded retry for an idle exact draft.
      if (!anchor && !chatGptUserTurnAnchorLatched) return false;
      return !chatGptPendingDraftStillInComposer(activeAdapter);
    }
    if (isThinking()) return true;
    const matches = document.querySelectorAll(activeAdapter.responseSelectors.join(', '));
    const latest = matches[matches.length - 1];
    if (latest && latest !== lastSeenResponseEl) return true;
    const currentInput = queryInput(activeAdapter);
    if (activeAdapter.provider === 'grok') {
      return Boolean(
        currentInput &&
          currentInput === lastActivatedInput &&
          !getInputText(currentInput).trim(),
      );
    }
    return Boolean(currentInput && !getInputText(currentInput).trim());
  }

  function chatGptPendingDraftStillInComposer(activeAdapter: AdapterConfig): boolean {
    if (activeAdapter.provider !== 'chatgpt' || !pendingPromptText) return false;
    const currentInput = queryInput(activeAdapter);
    return Boolean(currentInput && composerTextMatches(currentInput, pendingPromptText));
  }

  function querySendButton(activeAdapter: AdapterConfig, input: Element): Element | null {
    const { provider, adapterVersion, sendButtonSelectors } = activeAdapter;
    const claude = usesClaudeLiveControls(activeAdapter);
    const selectors = claude
      ? ['button[data-testid="send-button"]', ...sendButtonSelectors, 'button[aria-label]', 'fieldset button[type="submit"]']
      : sendButtonSelectors;
    const accepts = (button: Element) => {
      if (!ownsControl(input, button) || button.closest(RECORDING_BAR)) return false;
      const label = button.getAttribute('aria-label')?.trim() ?? '';
      if (provider === 'chatgpt' && adapterVersion === 9 && button.hasAttribute('data-composer-primary-action')) {
        return button.getAttribute('type') === 'submit' && !CHATGPT_STOP_LABELS.has(label) &&
          !CHATGPT_FOLLOW_UP_LABELS.has(label) && inComposer(button, input);
      }
      if (claude) {
        if (opensMenu(button) || CLAUDE_STOP.has(label)) return false;
        return button.getAttribute('data-testid') === 'send-button' || CLAUDE_SEND.test(label) ||
          (!label && button.closest('fieldset')?.contains(input) === true && button.getAttribute('type') === 'submit');
      }
      if (provider === 'gemini' && adapterVersion === 2) {
        if (button.tagName.toLowerCase() !== 'button' || button.closest(GEMINI_STOP_SELECTOR) || GEMINI_STOP.has(label)) return false;
        return Boolean(button.closest('button.send-button, button.send-message-button, button[data-mat-icon-name="send"]')) ||
          inComposer(button, input);
      }
      return true;
    };
    const container = input.closest('form, fieldset, [data-testid*="composer"]');
    return (container && queryFirstVisible(selectors, accepts, container)) ?? queryFirstVisible(selectors, accepts);
  }

  function execInsertText(text: string): boolean {
    if (typeof document.execCommand !== 'function') return false;
    try {
      return document.execCommand('insertText', false, text);
    } catch (error) {
      throw new InputInjectionError(`execCommand insertText threw: ${errorMessage(error)}`);
    }
  }

  function clickElement(el: Element, label: string): boolean {
    if (isDisabled(el)) return false;
    tryFocus(el, label);
    if (!adapter || !waitingForResponse || !lastActivatedInput || queryInput(adapter) !== lastActivatedInput ||
        abortAutomationForChallenge(adapter.provider, true, 'send', activeSendOperation) ||
        !composerTextMatches(lastActivatedInput, pendingPromptText) ||
        querySendButton(adapter, lastActivatedInput) !== el || isDisabled(el)) return false;
    const click = (el as HTMLElement).click;
    if (typeof click !== 'function') return false;
    try {
      click.call(el);
      return true;
    } catch (error) {
      logEngine(`${label} click failed: ${errorMessage(error)}`);
      return false;
    }
  }

  function isDisabled(el: Element): boolean {
    const element = el as HTMLElement & { disabled?: boolean };
    return Boolean(
      element.disabled ||
        element.hasAttribute?.('disabled') ||
        element.getAttribute?.('aria-disabled') === 'true' ||
        element.getAttribute?.('data-disabled') === 'true',
    );
  }

  function dispatchEnter(input: Element): boolean {
    tryFocus(input, 'send input');
    if (!adapter || !waitingForResponse || queryInput(adapter) !== input ||
        abortAutomationForChallenge(adapter.provider, true, 'send', activeSendOperation) ||
        !composerTextMatches(input, pendingPromptText)) return false;
    if (usesClaudeLiveControls(adapter)) {
      const button = querySendButton(adapter, input);
      if (button && isDisabled(button)) return false;
    }
    const focused = document.activeElement;
    const target = focused && input.contains(focused) ? focused : input;
    if (dispatchEnterToTarget(target)) return true;
    if (target !== input) return dispatchEnterToTarget(input);
    return false;
  }

  function dispatchEnterToTarget(target: Element): boolean {
    const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    try {
      const keydown = target.dispatchEvent(new KeyboardEvent('keydown', opts));
      const keypress = target.dispatchEvent(new KeyboardEvent('keypress', opts));
      const keyup = target.dispatchEvent(new KeyboardEvent('keyup', opts));
      if (!keydown || !keypress || !keyup) logEngine('enter event consumed by provider');
      return true;
    } catch (error) {
      logEngine(`enter dispatch failed: ${errorMessage(error)}`);
      return false;
    }
  }

  function tryFocus(el: Element, label: string): boolean {
    const focus = (el as HTMLElement).focus;
    if (typeof focus !== 'function') return false;
    try {
      focus.call(el);
      if (document.activeElement && document.activeElement !== el) {
        logEngine(`${label} focus did not become active`);
      }
      return true;
    } catch (error) {
      logEngine(`${label} focus failed: ${errorMessage(error)}`);
      return false;
    }
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function logEngine(message: string) {
    try {
      console.info(`[MAC engine] ${message}`);
    } catch {
      // best effort diagnostic only
    }
  }
})();
