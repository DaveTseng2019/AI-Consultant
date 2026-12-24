import type { AIProvider, BridgeMessage, ProviderState } from '../../shared/types';
import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { onBridgeMessage } from '../bridge/bus';
import type { AdapterNotice, ReportReply } from '../ui/reportBroken';

export interface StoredSnapshotInfo {
  id: string;
  graphId?: string;
  oversized?: boolean;
  createdAt?: string;
  completedAt?: string;
  /** Kept verbatim only at the full-local retention tier; absent for every other tier. */
  question?: string;
}

/** The native update confirmation, already translated: the message and its three buttons. */
export interface UpdatePrompt {
  message: string;
  install: string;
  skip: string;
  later: string;
}

/** What the user chose instead of installing. The window's close button counts as 'later'. */
export type UpdateDecline = 'skip' | 'later';

export interface NavBlockedPayload {
  provider: string;
  host: string;
}

export interface DownloadSavedPayload {
  provider: string;
  name: string;
  path: string;
  /** The file's own bytes when it is text. Absent for an image or an archive. */
  text: string | null;
}

// CSS px × devicePixelRatio = 實體像素。dpr 已包含 WebView2 頁面縮放
// （Windows「文字大小」會變成 ZoomFactor），Logical 座標會少乘這個縮放而錯位。
const toBounds = (rect: DOMRectReadOnly) => {
  const dpr = globalThis.devicePixelRatio || 1;
  return {
    x: Math.round(rect.x * dpr),
    y: Math.round(rect.y * dpr),
    width: Math.round(rect.width * dpr),
    height: Math.round(rect.height * dpr),
  };
};

const SNAPSHOT_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

function safeSnapshotId(snapshotId: string): string {
  if (!SNAPSHOT_ID_RE.test(snapshotId) || snapshotId === '.' || snapshotId === '..') {
    throw new Error('Invalid snapshot id');
  }
  return snapshotId;
}

export const host = {
  app: {
    version: (): Promise<string> => getVersion(),
    /** What to show the user: the local build stamp when there is one, else the package version. */
    versionLabel: (): Promise<string> => invoke('app_version_label'),
    openExternal: (url: string): Promise<void> => invoke('open_external_url', { url }),
    /** Portable builds only: swap this folder for the release zip and relaunch. Resolves with the
        user's answer when they do not install ('skip' = never offer this version again, 'later' =
        ask next time); on approval the app exits instead. */
    portableUpdate: (url: string, prompt: UpdatePrompt): Promise<UpdateDecline> =>
      invoke('portable_update_start', { url, prompt }),
    /** Installed builds only: run the release's NSIS installer over this install. Same contract. */
    installerUpdate: (url: string, prompt: UpdatePrompt): Promise<UpdateDecline> =>
      invoke('installer_update_start', { url, prompt }),
  },
  window: {
    /** The taskbar shows the window title, so the running step stays readable while minimised. */
    setTitle: (title: string): Promise<void> => getCurrentWindow().setTitle(title),
  },
  onNavBlocked: async (handler: (payload: NavBlockedPayload) => void): Promise<() => void> => {
    const unlisten = await listen<NavBlockedPayload>('nav://blocked', (event) => handler(event.payload));
    return unlisten;
  },
  onDownloadSaved: async (handler: (payload: DownloadSavedPayload) => void): Promise<() => void> => {
    const unlisten = await listen<DownloadSavedPayload>('download://saved', (event) => handler(event.payload));
    return unlisten;
  },
  provider: {
    open: (provider: AIProvider, bounds: DOMRectReadOnly): Promise<ProviderState> =>
      invoke('provider_open', { provider, bounds: toBounds(bounds) }),
    close: (provider: AIProvider): Promise<void> => invoke('provider_close', { provider }),
    show: (provider: AIProvider, focus = false): Promise<void> => invoke('provider_show', { provider, focus }),
    hide: (provider: AIProvider): Promise<void> => invoke('provider_hide', { provider }),
    park: async (provider: AIProvider, bounds: DOMRectReadOnly): Promise<void> => {
      await invoke('provider_set_bounds', { provider, bounds: toBounds(bounds) });
      await invoke('provider_show', { provider, focus: false });
    },
    eval: (provider: AIProvider, js: string): Promise<void> => invoke('provider_eval', { provider, js }),
    evalWithCallback: (provider: AIProvider, js: string): Promise<string> =>
      invoke('provider_eval_with_callback', { provider, js }),
    send: (provider: AIProvider, text: string, images: readonly string[] = []): Promise<void> =>
      invoke('provider_eval', {
        provider,
        js: `window.__MAC_BRIDGE__ && window.__MAC_BRIDGE__.dispatch(${JSON.stringify({
          v: 1,
          action: 'SEND_MESSAGE',
          provider,
          payload: images.length > 0 ? { text, images } : { text },
        })});`,
      }),
    fill: (provider: AIProvider, text: string): Promise<void> =>
      invoke('provider_eval', {
        provider,
        js: `window.__MAC_BRIDGE__ && window.__MAC_BRIDGE__.dispatch(${JSON.stringify({
          v: 1,
          action: 'FILL_DRAFT',
          provider,
          payload: { text },
        })});`,
      }),
    stop: (provider: AIProvider): Promise<void> =>
      invoke('provider_eval', {
        provider,
        js: "window.__MAC_ENGINE__ && typeof window.__MAC_ENGINE__.stop === 'function' && window.__MAC_ENGINE__.stop();",
      }),
    openLogin: (provider: AIProvider): Promise<void> => invoke('provider_open_login', { provider }),
    openLoginExternal: (provider: AIProvider): Promise<void> => invoke('provider_open_login_external', { provider }),
    reload: (provider: AIProvider): Promise<void> => invoke('provider_reload', { provider }),
    reconnect: (provider: AIProvider): Promise<void> => invoke('provider_reload', { provider, reconnect: true }),
    newSession: (provider: AIProvider): Promise<void> => invoke('provider_new_session', { provider }),
  },
  adapter: {
    push: (provider: AIProvider, _cfg: unknown): Promise<void> => invoke('adapter_push', { provider }),
    reportBroken: (provider: AIProvider): Promise<ReportReply> => invoke('report_broken', { provider }),
    openIssue: (provider: AIProvider, body: string): Promise<void> =>
      invoke('open_adapter_issue', { provider, body }),
    onNotice: async (handler: (notice: AdapterNotice) => void): Promise<() => void> => {
      const unlisten = await listen<AdapterNotice>('adapter://notice', (event) => handler(event.payload));
      return unlisten;
    },
  },
  connections: {
    get: (): Promise<ProviderState[]> => invoke('connections_get'),
    onUpdate: async (handler: (state: ProviderState) => void): Promise<() => void> => {
      const unlisten = await listen<ProviderState>('connections://update', (event) => handler(event.payload));
      return unlisten;
    },
  },
  layout: {
    setBounds: (provider: AIProvider, rect: DOMRectReadOnly): Promise<void> =>
      invoke('provider_set_bounds', { provider, bounds: toBounds(rect) }),
  },
  bridge: {
    subscribeTitle: async (handler: (message: BridgeMessage) => void): Promise<() => void> => {
      const unlisten = await listen<BridgeMessage>('bridge://msg', (event) => handler(event.payload));
      return unlisten;
    },
    subscribe: async (handler: (message: BridgeMessage) => void): Promise<() => void> =>
      Promise.resolve(onBridgeMessage(handler)),
    onMessage: async (handler: (message: BridgeMessage) => void): Promise<() => void> => {
      return onBridgeMessage(handler);
    },
  },
  dev: {
    /** Dev-only: forward a line to the Rust stdout so headless harness runs can capture it. */
    log: (message: string): Promise<void> => invoke('dev_log', { message }),
    /** Provider lifecycle trace; Rust drops the line unless provider-trace.on is present. */
    trace: (line: string): Promise<void> => invoke<void>('provider_trace_ui', { line }).catch(() => undefined),
  },
  settings: {
    get: (): Promise<unknown> => invoke('settings_get'),
    set: (settings: unknown): Promise<void> => invoke('settings_set', { settings }),
  },
  snapshot: {
    save: async (snapshotId: string, snapshotJson: string): Promise<void> =>
      invoke('snapshot_save', { snapshotId: safeSnapshotId(snapshotId), snapshotJson }),
    list: (): Promise<StoredSnapshotInfo[]> => invoke('snapshot_list'),
    load: async (snapshotId: string): Promise<string | null> =>
      invoke('snapshot_load', { snapshotId: safeSnapshotId(snapshotId) }),
    delete: async (snapshotId: string): Promise<void> => invoke('snapshot_delete', { snapshotId: safeSnapshotId(snapshotId) }),
  },
  sessionCheckpoint: {
    save: (json: string): Promise<void> => invoke('session_checkpoint_save', { json }),
    load: (): Promise<string | null> => invoke('session_checkpoint_load'),
    clear: (): Promise<void> => invoke('session_checkpoint_clear'),
  },
  share: {
    exportMarkdown: (suggestedName: string, content: string): Promise<string | null> =>
      invoke('export_markdown', { suggestedName, content }),
    /** Resolves with the chosen .ps1 path, or null when the dialog was dismissed. */
    pickArchiveScript: (): Promise<string | null> => invoke('pick_archive_script'),
    /**
     * Runs one toolbar action. The script path is not sent from here: Rust looks up `actionId` in
     * the saved settings, so a path the frontend never held cannot be substituted.
     *
     * Resolves with the script's last line of output, or null when `confirm` was shown and declined.
     * Rejects with the script's exit code and stderr. Pass `confirm` to require approval first.
     */
    runCustomAction: async (
      actionId: string,
      snapshotId: string | null,
      markdown: { name: string; content: string } | null,
      confirm?: string,
    ): Promise<string | null> =>
      invoke('run_custom_action', {
        actionId,
        snapshotId: snapshotId === null ? null : safeSnapshotId(snapshotId),
        markdownName: markdown?.name ?? null,
        markdownContent: markdown?.content ?? null,
        confirm: confirm ?? null,
      }),
  },
};
