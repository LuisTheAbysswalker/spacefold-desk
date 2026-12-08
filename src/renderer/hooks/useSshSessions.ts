import { useCallback, useRef, useState } from 'react';
import type { DeskPreferences, SpacefoldDeskApi, TailscalePeer } from '../../shared/types';
import type { SshTabSession, SshTabState } from '../features/terminal/XtermPane';
import { createClientId, getPeerDisplayName } from '../lib/bridge';

interface SshSessionsState {
  readonly sessions: readonly SshTabSession[];
  readonly activeSessionId: string | null;
}

const INITIAL_SSH_STATE: SshSessionsState = {
  sessions: [],
  activeSessionId: null,
};

export interface UseSshSessionsOptions {
  readonly api: SpacefoldDeskApi;
  readonly peerConfigs: DeskPreferences['peerConfigs'];
  readonly onOpenTerminalTab: () => void;
}

export interface UseSshSessionsResult {
  readonly sshSessions: readonly SshTabSession[];
  readonly activeSshId: string | null;
  readonly selectSshSession: (sessionId: string | null) => void;
  readonly handleOpenPeerSsh: (peer: TailscalePeer) => void;
  readonly handleReconnectSsh: (sessionId: string) => void;
  readonly handleCloseSshSession: (sessionId: string) => Promise<void>;
  readonly handleSshStateChange: (sessionId: string, nextState: SshTabState) => void;
}

export function useSshSessions({
  api,
  peerConfigs,
  onOpenTerminalTab,
}: UseSshSessionsOptions): UseSshSessionsResult {
  const [state, setState] = useState<SshSessionsState>(INITIAL_SSH_STATE);
  const peerConfigsRef = useRef(peerConfigs);
  peerConfigsRef.current = peerConfigs;

  const selectSshSession = useCallback((sessionId: string | null): void => {
    setState((prev) =>
      prev.activeSessionId === sessionId ? prev : { ...prev, activeSessionId: sessionId },
    );
  }, []);

  const handleOpenPeerSsh = useCallback(
    (peer: TailscalePeer): void => {
      const peerConfig = peerConfigsRef.current[peer.ip];
      const display = getPeerDisplayName(peer, peerConfig?.alias);
      const sessionId = createClientId('ssh');
      const newSession: SshTabSession = {
        sessionId,
        peerIp: peer.ip,
        peerName: display.primary,
        username: peerConfig?.sshUser || undefined,
        reconnectSeq: 0,
        state: { status: 'connecting' },
      };
      setState((prev) => ({
        sessions: [...prev.sessions, newSession],
        activeSessionId: sessionId,
      }));
      onOpenTerminalTab();
    },
    [onOpenTerminalTab],
  );

  const handleReconnectSsh = useCallback(
    (sessionId: string): void => {
      void api.closeSshSession(sessionId).catch(() => undefined);
      const nextSessionId = createClientId('ssh');
      setState((prev) => {
        let matched = false;
        const nextSessions = prev.sessions.map((item) => {
          if (item.sessionId !== sessionId) {
            return item;
          }
          matched = true;
          return {
            ...item,
            sessionId: nextSessionId,
            reconnectSeq: item.reconnectSeq + 1,
            state: { status: 'connecting' as const },
          };
        });
        if (!matched) {
          return prev;
        }
        return {
          sessions: nextSessions,
          activeSessionId:
            prev.activeSessionId === sessionId ? nextSessionId : prev.activeSessionId,
        };
      });
    },
    [api],
  );

  const handleCloseSshSession = useCallback(
    async (sessionId: string): Promise<void> => {
      try {
        await api.closeSshSession(sessionId);
      } catch {
        // Best-effort close on already-exited PTY.
      }
      setState((prev) => {
        const remaining = prev.sessions.filter((item) => item.sessionId !== sessionId);
        const nextActiveId =
          prev.activeSessionId === sessionId
            ? (remaining[remaining.length - 1]?.sessionId ?? null)
            : prev.activeSessionId;
        return {
          sessions: remaining,
          activeSessionId: nextActiveId,
        };
      });
    },
    [api],
  );

  const handleSshStateChange = useCallback((sessionId: string, nextState: SshTabState): void => {
    setState((prev) => ({
      ...prev,
      sessions: prev.sessions.map((item) =>
        item.sessionId === sessionId ? { ...item, state: nextState } : item,
      ),
    }));
  }, []);

  return {
    sshSessions: state.sessions,
    activeSshId: state.activeSessionId,
    selectSshSession,
    handleOpenPeerSsh,
    handleReconnectSsh,
    handleCloseSshSession,
    handleSshStateChange,
  };
}
