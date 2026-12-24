import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FOCUS_PANE_WIDTH,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  clampFocusPaneWidth,
  clampSidebarWidth,
  dragFocusPaneWidth,
  driveCenteredProviderToStage,
  focusGridTemplateColumns,
  nonEmptyRect,
  scaleFocusPaneWidth,
  throttleWithFrame,
} from '../ui/focusLayout';
import { applyPresentationTransitionCommand, waitForPresentationTargetBounds, type PresentationCommandHost } from '../ui/presentationCommands';
import { DEFAULT_FONT_SIZE, DEFAULT_READING_FONT_SIZE, MIN_FONT_SIZE, normalizeSettings } from '../ui/settingsModel';

function rect(width: number, height: number): DOMRectReadOnly {
  return { x: 10, y: 20, width, height, top: 20, left: 10, right: 10 + width, bottom: 20 + height, toJSON: () => ({}) };
}

function commandHost(): PresentationCommandHost {
  return {
    close: vi.fn().mockResolvedValue(undefined),
    hide: vi.fn().mockResolvedValue(undefined),
    open: vi.fn().mockResolvedValue(undefined),
    setBounds: vi.fn().mockResolvedValue(undefined),
    show: vi.fn().mockResolvedValue(undefined),
  };
}

describe('focus pane split across a window resize', () => {
  // Maximizing kept the pane at its pixel width and gave every new pixel to the other column, so
  // the split the user had set looked different after the window grew.
  it('keeps the share of the container when the window is maximized and restored', () => {
    const maximized = clampFocusPaneWidth(scaleFocusPaneWidth(600, 1200, 1800), 1800);
    expect(maximized).toBe(900);
    expect(clampFocusPaneWidth(scaleFocusPaneWidth(maximized, 1800, 1200), 1200)).toBe(600);
  });

  it('leaves the width alone when there is no earlier measurement to scale from', () => {
    expect(scaleFocusPaneWidth(600, 0, 1800)).toBe(600);
  });
});

describe('focus layout helpers', () => {
  it('clamps focus pane width while preserving control-pane minimum space', () => {
    expect(clampFocusPaneWidth(100, 1400)).toBe(420);
    expect(clampFocusPaneWidth(620.4, 1400)).toBe(620);
    expect(clampFocusPaneWidth(1200, 1000)).toBe(474);
    expect(clampFocusPaneWidth(900, 700)).toBe(420);
  });

  it('keeps a saved split independent of the temporary window limit', () => {
    const preferred = normalizeSettings({ focusPaneWidth: 620 }).focusPaneWidth;
    expect([1280, 960, 1440, 1280].map((width) => clampFocusPaneWidth(preferred, width)))
      // This repo keeps a wider minimum center column, so a narrow window clamps the pane further.
      .toEqual([620, 434, 620, 620]);
  });

  it('emits the focus two-pane grid template string', () => {
    expect(focusGridTemplateColumns(620)).toBe('620px 6px minmax(520px, 1fr)');
    expect(focusGridTemplateColumns(620.6)).toBe('621px 6px minmax(520px, 1fr)');
  });

  it('clamps dragged focus pane width', () => {
    expect(dragFocusPaneWidth(620, -500, 420, 900)).toBe(420);
    expect(dragFocusPaneWidth(620, 500, 420, 900)).toBe(900);
    expect(dragFocusPaneWidth(620, 25, 420, 900)).toBe(645);
  });

  it('filters zero-area rectangles until layout has real bounds', () => {
    const zero = rect(0, 0);
    const zeroWidth = rect(0, 320);
    const zeroHeight = rect(420, 0);
    const real = rect(420, 320);

    expect(nonEmptyRect(null)).toBeUndefined();
    expect(nonEmptyRect(undefined)).toBeUndefined();
    expect(nonEmptyRect(zero)).toBeUndefined();
    expect(nonEmptyRect(zeroWidth)).toBeUndefined();
    expect(nonEmptyRect(zeroHeight)).toBeUndefined();
    expect(nonEmptyRect(real)).toBe(real);
  });

  it('waits past a first-boot 0x0 center rect before opening the provider', async () => {
    const host = commandHost();
    const zero = rect(0, 0);
    const real = rect(760, 440);
    const reads = [zero, real];

    const bounds = await waitForPresentationTargetBounds({
      getBounds: () => nonEmptyRect(reads.shift()),
      waitFrame: async () => {},
    });

    if (bounds) {
      await applyPresentationTransitionCommand({
        host,
        provider: 'grok',
        state: 'center',
        bounds,
        webview: 'none',
      });
    }

    expect(host.open).toHaveBeenCalledWith('grok', real);
    expect(host.open).not.toHaveBeenCalledWith('grok', zero);
    expect(host.setBounds).not.toHaveBeenCalledWith('grok', zero);
  });

  it('drives center-stage resize recovery with loaded-only setBounds and no provider open', async () => {
    const host = commandHost();
    const zero = rect(0, 0);
    const real = rect(760, 440);

    for (const webview of ['none', 'creating', 'loaded'] as const) {
      await driveCenteredProviderToStage({
        provider: 'grok',
        presentation: 'center',
        webview,
        bounds: real,
        setBounds: host.setBounds,
      });
    }

    await driveCenteredProviderToStage({
      provider: 'grok',
      presentation: 'center',
      webview: 'loaded',
      bounds: zero,
      setBounds: host.setBounds,
    });
    await driveCenteredProviderToStage({
      provider: 'grok',
      presentation: 'side',
      webview: 'loaded',
      bounds: real,
      setBounds: host.setBounds,
    });

    expect(host.setBounds).toHaveBeenCalledTimes(1);
    expect(host.setBounds).toHaveBeenCalledWith('grok', real);
    expect(host.setBounds).not.toHaveBeenCalledWith('grok', zero);
    expect(host.open).not.toHaveBeenCalled();
  });

  it('normalizes focus settings and migrates width from legacy left column', () => {
    expect(normalizeSettings({}).focusPaneWidth).toBe(DEFAULT_FOCUS_PANE_WIDTH);
    expect(normalizeSettings({ layoutMode: 'quadrant', focusPaneWidth: 700 }).layoutMode).toBe('focus');
    expect(normalizeSettings({ focusPaneWidth: 250 }).focusPaneWidth).toBe(420);
    expect(normalizeSettings({ columnWidths: { left: 500, right: 320 } }).focusPaneWidth).toBe(500);
  });

  it('collapses bursts of scroll-driven bounds syncs into one call per frame', () => {
    const fn = vi.fn();
    const frameCallbacks: Array<() => void> = [];
    const scheduleFrame = vi.fn((cb: () => void) => frameCallbacks.push(cb));
    const throttled = throttleWithFrame(fn, scheduleFrame);

    throttled();
    throttled();
    throttled();
    expect(scheduleFrame).toHaveBeenCalledTimes(1);
    expect(fn).not.toHaveBeenCalled();

    frameCallbacks.shift()?.();
    expect(fn).toHaveBeenCalledTimes(1);

    throttled();
    expect(scheduleFrame).toHaveBeenCalledTimes(2);
  });

  it('normalizes font size: configured minimum, no upper limit, invalid falls back to default', () => {
    expect(normalizeSettings({}).fontSize).toBe(DEFAULT_FONT_SIZE);
    expect(normalizeSettings({ fontSize: 18 }).fontSize).toBe(18);
    expect(normalizeSettings({ fontSize: 72 }).fontSize).toBe(72);
    expect(normalizeSettings({ fontSize: MIN_FONT_SIZE - 1 }).fontSize).toBe(DEFAULT_FONT_SIZE);
    expect(normalizeSettings({ fontSize: '18' }).fontSize).toBe(DEFAULT_FONT_SIZE);
    expect(normalizeSettings({ fontSize: Number.NaN }).fontSize).toBe(DEFAULT_FONT_SIZE);
  });

  it('normalizes the reading size on its own, so one bad value cannot move the interface', () => {
    expect(normalizeSettings({}).readingFontSize).toBe(DEFAULT_READING_FONT_SIZE);
    expect(normalizeSettings({ readingFontSize: 28 }).readingFontSize).toBe(28);
    expect(normalizeSettings({ readingFontSize: MIN_FONT_SIZE - 1 }).readingFontSize).toBe(DEFAULT_READING_FONT_SIZE);
    // Settings written before the split carry no reading size; the interface size they do carry
    // must stay where the user put it.
    const legacy = normalizeSettings({ fontSize: 18 });
    expect(legacy.fontSize).toBe(18);
    expect(legacy.readingFontSize).toBe(DEFAULT_READING_FONT_SIZE);
  });
});

describe('conversation sidebar width', () => {
  it('keeps the rail between its bounds', () => {
    expect(clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH)).toBe(DEFAULT_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(10)).toBe(MIN_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(9000)).toBe(MAX_SIDEBAR_WIDTH);
  });

  it('leaves room for the stage beside it, and never inverts when the column is tiny', () => {
    // The rail lives inside the focus column, so dragging it must not squeeze the stage away.
    expect(clampSidebarWidth(9000, 560)).toBe(320);
    expect(clampSidebarWidth(9000, 300)).toBe(MIN_SIDEBAR_WIDTH);
  });

  it('survives a round trip through saved settings', () => {
    expect(normalizeSettings({ sessionSidebarWidth: 9000 }).sessionSidebarWidth).toBe(MAX_SIDEBAR_WIDTH);
    expect(normalizeSettings({}).sessionSidebarWidth).toBe(DEFAULT_SIDEBAR_WIDTH);
  });
});
