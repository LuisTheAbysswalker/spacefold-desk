import { useCallback, useEffect, useRef, type ReactElement } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITheme } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { SpacefoldDeskApi, SshSessionEvent } from '../../../shared/types';
import { getErrorMessage } from '../../lib/bridge';
import { assertNever } from '../../lib/exhaustive';

export type SshTabState =
  | { readonly status: 'connecting' }
  | { readonly status: 'connected' }
  | { readonly status: 'exited'; readonly code: number | null; readonly reason?: string }
  | { readonly status: 'error'; readonly message: string };

export interface SshTabSession {
  readonly sessionId: string;
  readonly peerIp: string;
  readonly peerName: string;
  readonly username?: string;
  readonly reconnectSeq: number;
  readonly state: SshTabState;
}

export interface XtermPaneProps {
  readonly api: SpacefoldDeskApi;
  readonly session: SshTabSession;
  readonly fontSize: number;
  readonly visible: boolean;
  readonly onStateChange: (sessionId: string, nextState: SshTabState) => void;
}

const RESIZE_DEBOUNCE_MS = 120;

/**
 * Monochrome obsidian xterm theme aligned with AbyssColors (zero purple tones).
 * Brightened brightBlack & blue for WCAG AA readability on #060609.
 */
const SPACEFOLD_XTERM_THEME: ITheme = {
  background: '#060609',
  foreground: '#F5F5F7',
  cursor: '#F4F4F7',
  cursorAccent: '#0B0B0F',
  selectionBackground: 'rgba(244, 244, 247, 0.22)',
  black: '#121217',
  red: '#F43F5E',
  green: '#34D399',
  yellow: '#F59E0B',
  blue: '#8CC8F0',
  magenta: '#B4B4C4',
  cyan: '#A1A1B2',
  white: '#E4E4EC',
  brightBlack: '#7C7D92',
  brightRed: '#FB7185',
  brightGreen: '#6EE7B7',
  brightYellow: '#FBBF24',
  brightBlue: '#B8E0FA',
  brightMagenta: '#D4D4DF',
  brightCyan: '#E4E4EC',
  brightWhite: '#FFFFFF',
};

export function XtermPane({
  api,
  session,
  fontSize,
  visible,
  onStateChange,
}: XtermPaneProps): ReactElement {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const initialFontSizeRef = useRef<number>(fontSize);
  const visibleRef = useRef<boolean>(visible);
  visibleRef.current = visible;
  const lastSentSizeRef = useRef<{ readonly cols: number; readonly rows: number } | null>(null);
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;

  const fitAndResize = useCallback(
    (options?: { readonly focus?: boolean }): void => {
      if (!visibleRef.current) {
        return;
      }
      const term = terminalRef.current;
      const fitAddon = fitAddonRef.current;
      if (!term || !fitAddon) {
        return;
      }
      try {
        fitAddon.fit();
        const cols = Math.max(20, Math.min(500, term.cols));
        const rows = Math.max(5, Math.min(200, term.rows));
        const prev = lastSentSizeRef.current;
        if (!prev || prev.cols !== cols || prev.rows !== rows) {
          lastSentSizeRef.current = { cols, rows };
          void api
            .resizeSshSession({ sessionId: session.sessionId, cols, rows })
            .catch(() => undefined);
        }
        if (options?.focus) {
          term.focus();
        }
      } catch {
        // Ignore transient hidden-tab or headless measurement errors.
      }
    },
    [api, session.sessionId],
  );
  const fitAndResizeRef = useRef(fitAndResize);
  fitAndResizeRef.current = fitAndResize;

  // Initialize xterm instance and wire PTY lifecycle per (sessionId, reconnectSeq)
  useEffect(() => {
    const container = hostRef.current;
    if (!container) {
      return;
    }

    let disposed = false;
    let term: Terminal | null = null;
    let fitAddon: FitAddon | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;

    const unsubscribe = api.onSshEvent((event: SshSessionEvent) => {
      if (disposed || event.sessionId !== session.sessionId) {
        return;
      }
      switch (event.type) {
        case 'data':
          term?.write(event.data);
          break;
        case 'exit':
          onStateChangeRef.current(session.sessionId, {
            status: 'exited',
            code: event.code,
            reason: event.reason,
          });
          break;
        case 'error':
          onStateChangeRef.current(session.sessionId, {
            status: 'error',
            message: event.message,
          });
          break;
        default:
          assertNever(event, 'Unhandled SshSessionEvent');
      }
    });

    try {
      term = new Terminal({
        fontFamily: '"SF Mono", Menlo, Monaco, ui-monospace, monospace',
        fontSize: initialFontSizeRef.current,
        lineHeight: 1.32,
        cursorBlink: true,
        cursorStyle: 'bar',
        scrollback: 5000,
        theme: SPACEFOLD_XTERM_THEME,
      });
      fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.open(container);
      terminalRef.current = term;
      fitAddonRef.current = fitAddon;

      try {
        fitAddon.fit();
      } catch {
        // Container may have zero layout dimensions in headless/jsdom environments.
      }

      term.onData((data) => {
        if (!disposed) {
          void api.writeSshInput({ sessionId: session.sessionId, data }).catch(() => undefined);
        }
      });

      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => {
          if (disposed || !visibleRef.current) {
            return;
          }
          if (resizeTimer !== null) {
            clearTimeout(resizeTimer);
          }
          resizeTimer = setTimeout(() => {
            resizeTimer = null;
            if (!disposed) {
              fitAndResizeRef.current();
            }
          }, RESIZE_DEBOUNCE_MS);
        });
        resizeObserver.observe(container);
      }
    } catch {
      // Fallback for jsdom environments without full canvas metrics; PTY session still starts.
    }

    const initialCols = Math.max(20, Math.min(500, term?.cols ?? 100));
    const initialRows = Math.max(5, Math.min(200, term?.rows ?? 32));
    lastSentSizeRef.current = { cols: initialCols, rows: initialRows };

    onStateChangeRef.current(session.sessionId, { status: 'connecting' });

    void api
      .startSshSession({
        sessionId: session.sessionId,
        peerIp: session.peerIp,
        peerName: session.peerName,
        username: session.username || undefined,
        cols: initialCols,
        rows: initialRows,
      })
      .then((res) => {
        if (disposed) {
          return;
        }
        if (res.ok) {
          onStateChangeRef.current(session.sessionId, { status: 'connected' });
          term?.focus();
        } else {
          onStateChangeRef.current(session.sessionId, {
            status: 'error',
            message: res.message,
          });
        }
      })
      .catch((error: unknown) => {
        if (!disposed) {
          onStateChangeRef.current(session.sessionId, {
            status: 'error',
            message: getErrorMessage(error, '启动 SSH 终端失败'),
          });
        }
      });

    return () => {
      disposed = true;
      if (resizeTimer !== null) {
        clearTimeout(resizeTimer);
        resizeTimer = null;
      }
      unsubscribe();
      resizeObserver?.disconnect();
      term?.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
      lastSentSizeRef.current = null;
    };
  }, [api, session.sessionId, session.peerIp, session.peerName, session.username, session.reconnectSeq]);

  // Apply font size changes live without restarting PTY
  useEffect(() => {
    const term = terminalRef.current;
    if (!term) {
      return;
    }
    if (term.options.fontSize === fontSize) {
      return;
    }
    term.options.fontSize = fontSize;
    fitAndResizeRef.current();
  }, [fontSize]);

  // Fit & focus once when switching back to this tab
  useEffect(() => {
    if (!visible) {
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      fitAndResizeRef.current({ focus: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [visible]);

  return (
    <div
      ref={hostRef}
      data-testid={`xterm-pane-${session.sessionId}`}
      className={`sf-xterm-host h-full w-full bg-[#060609] ${visible ? 'block' : 'hidden'}`}
    />
  );
}
