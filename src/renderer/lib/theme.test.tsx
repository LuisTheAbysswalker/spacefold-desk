// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useIsDarkTheme, usePrefersReducedMotion } from './theme';

function ThemeProbe({ id }: { readonly id: string }) {
  const isDark = useIsDarkTheme();
  const reduced = usePrefersReducedMotion();
  return (
    <div
      data-testid={`probe-${id}`}
      data-dark={isDark ? 'true' : 'false'}
      data-reduced={reduced ? 'true' : 'false'}
    />
  );
}

describe('theme.ts shared observers', () => {
  afterEach(() => {
    cleanup();
    document.documentElement.classList.remove('dark');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shares one MutationObserver and one matchMedia listener across multiple subscribers and disconnects on last unmount', () => {
    let observerCount = 0;
    let disconnectCount = 0;
    let activeObserverCallback: MutationCallback | null = null;
    let activeObserverInstance: SpyMutationObserver | null = null;

    class SpyMutationObserver implements MutationObserver {
      constructor(cb: MutationCallback) {
        observerCount += 1;
        activeObserverCallback = cb;
        activeObserverInstance = this;
      }
      observe(): void {
        // tracked via constructor count
      }
      disconnect(): void {
        disconnectCount += 1;
        activeObserverCallback = null;
        activeObserverInstance = null;
      }
      takeRecords(): MutationRecord[] {
        return [];
      }
    }

    vi.stubGlobal('MutationObserver', SpyMutationObserver);

    let reducedMatches = false;
    let addListenerCalls = 0;
    let removeListenerCalls = 0;
    const changeListeners = new Set<EventListener>();

    const mockMediaQuery: MediaQueryList = {
      get matches() {
        return reducedMatches;
      },
      media: '(prefers-reduced-motion: reduce)',
      onchange: null,
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        addListenerCalls += 1;
        if (typeof listener === 'function') {
          changeListeners.add(listener);
        }
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        removeListenerCalls += 1;
        if (typeof listener === 'function') {
          changeListeners.delete(listener);
        }
      },
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    };

    vi.spyOn(window, 'matchMedia').mockReturnValue(mockMediaQuery);
    document.documentElement.classList.add('dark');

    const first = render(
      <>
        <ThemeProbe id="1" />
        <ThemeProbe id="2" />
        <ThemeProbe id="3" />
      </>,
    );

    // 3 mounted subscribers MUST share exactly 1 MutationObserver and 1 matchMedia listener
    expect(observerCount).toBe(1);
    expect(addListenerCalls).toBe(1);
    expect(first.getByTestId('probe-1').getAttribute('data-dark')).toBe('true');
    expect(first.getByTestId('probe-3').getAttribute('data-reduced')).toBe('false');

    // Toggle dark theme -> all 3 subscribers update via shared observer
    act(() => {
      document.documentElement.classList.remove('dark');
      if (activeObserverInstance !== null) {
        activeObserverCallback?.([], activeObserverInstance);
      }
    });
    expect(first.getByTestId('probe-1').getAttribute('data-dark')).toBe('false');
    expect(first.getByTestId('probe-2').getAttribute('data-dark')).toBe('false');
    expect(first.getByTestId('probe-3').getAttribute('data-dark')).toBe('false');

    // Toggle prefers-reduced-motion -> all 3 subscribers update via shared listener
    act(() => {
      reducedMatches = true;
      const changeEvent = new Event('change');
      for (const listener of changeListeners) {
        listener(changeEvent);
      }
    });
    expect(first.getByTestId('probe-1').getAttribute('data-reduced')).toBe('true');
    expect(first.getByTestId('probe-3').getAttribute('data-reduced')).toBe('true');

    // Unmounting all subscribers tears down the shared observer and matchMedia listener
    first.unmount();
    expect(disconnectCount).toBe(1);
    expect(removeListenerCalls).toBe(1);
  });
});
