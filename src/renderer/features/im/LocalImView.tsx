import { memo, useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import {
  LocalImManagedChannelIdSchema,
  type LocalImBackend,
  type LocalImChat,
  type LocalImEffort,
  type LocalImMessage,
  type SpacefoldDeskApi,
} from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldModal,
  StatusPill,
  type StatusTone,
} from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';
import { ImChannelPane } from './ImChannelPane';
import { ImChatList } from './ImChatList';
import { ImComposer } from './ImComposer';
import { ImContextHeader } from './ImContextHeader';
import { ImCreateModal, type ImCreateModalMode } from './ImCreateModal';
import {
  ImFilePreviewModal,
  ImImageLightboxModal,
  type ImFilePreviewTarget,
  type ImLightboxImage,
} from './ImFilePreviewModal';
import { ImMessageStream } from './ImMessageStream';
import { chatScopeKey, getDraftEntry, notifyImComposerCache } from './im-ui-utils';
import { useLocalImStore, type ImFocusTarget } from './useLocalImStore';

export type { ImFocusTarget };

export interface LocalImViewProps {
  readonly api: SpacefoldDeskApi;
  readonly isActive?: boolean;
  readonly focusTarget: ImFocusTarget | null;
  readonly onClearFocusTarget: () => void;
  readonly onUnreadTotalChange?: (total: number) => void;
  readonly onOpenSettings?: () => void;
  readonly onOpenExternalUrl?: (url: string) => void;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

export const LocalImView = memo(function LocalImView({
  api,
  isActive = true,
  focusTarget,
  onClearFocusTarget,
  onUnreadTotalChange,
  onOpenSettings,
  onOpenExternalUrl,
  onNotify,
}: LocalImViewProps): ReactElement {
  const store = useLocalImStore({
    api,
    isActive,
    focusTarget,
    onClearFocusTarget,
    onUnreadTotalChange,
    onNotify,
  });

  const [createModalMode, setCreateModalMode] = useState<ImCreateModalMode | null>(null);
  const [pendingDeleteChat, setPendingDeleteChat] = useState<LocalImChat | null>(null);
  const [deletingChat, setDeletingChat] = useState(false);
  const [filePreviewTarget, setFilePreviewTarget] = useState<ImFilePreviewTarget | null>(null);
  const [lightboxImage, setLightboxImage] = useState<ImLightboxImage | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Stable window keydown listener with ref + IME guard (per [react/keydown-effect-stale-closure])
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const focusSearchRef = useRef((): void => {
    const input = searchInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!isActiveRef.current) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        if (event.key.toLowerCase() === 'f') {
          event.preventDefault();
          focusSearchRef.current();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Stable callbacks for React.memo child components (per [react/memo-callback-stability])
  const handleOpenCreateChatModal = useCallback((): void => {
    setCreateModalMode({ kind: 'chat' });
  }, []);

  const handleOpenCreateTopicModal = useCallback((chat: LocalImChat): void => {
    setCreateModalMode({ kind: 'topic', chatId: chat.id, forumTitle: chat.title });
  }, []);

  const handleCloseCreateModal = useCallback((): void => {
    setCreateModalMode(null);
  }, []);

  const handleRequestDeleteChat = useCallback((chat: LocalImChat): void => {
    setPendingDeleteChat(chat);
  }, []);

  const {
    composerCacheRef,
    handleDeleteChat,
    handlePatchTopic,
    handleSelectChat,
    handleSendAction,
    handleSendMessage,
    handleToggleMuteChat,
    handleTogglePinChat,
    setActiveFolder,
    setFtsMode,
  } = store;

  const activeFolderRef = useRef(store.activeFolder);
  activeFolderRef.current = store.activeFolder;

  const selectedChatRef = useRef(store.selectedChat);
  selectedChatRef.current = store.selectedChat;
  const selectedChatIdRef = useRef(store.selectedChatId);
  selectedChatIdRef.current = store.selectedChatId;
  const selectedTopicIdRef = useRef(store.selectedTopicId);
  selectedTopicIdRef.current = store.selectedTopicId;

  const handleConfirmDeleteChat = useCallback(async (): Promise<void> => {
    if (!pendingDeleteChat) return;
    setDeletingChat(true);
    try {
      const ok = await handleDeleteChat(pendingDeleteChat);
      if (ok) {
        setPendingDeleteChat(null);
      }
    } finally {
      setDeletingChat(false);
    }
  }, [handleDeleteChat, pendingDeleteChat]);

  const handleCopyText = useCallback(
    (text: string, toastLabel = '已复制到剪贴板'): void => {
      const normalizedLabel = toastLabel.startsWith('已复制') ? toastLabel : `已复制${toastLabel}`;
      void api
        .copyToClipboard(text)
        .then((res) => {
          if (res.ok) {
            onNotify(normalizedLabel, 'emerald');
          } else {
            onNotify(res.message, 'crimson');
          }
        })
        .catch((error: unknown) => {
          onNotify(getErrorMessage(error, '复制失败'), 'crimson');
        });
    },
    [api, onNotify],
  );

  const handleOpenUrl = useCallback(
    (url: string): void => {
      if (onOpenExternalUrl) {
        onOpenExternalUrl(url);
        return;
      }
      void api.openExternalUrl(url).catch(() => undefined);
    },
    [api, onOpenExternalUrl],
  );

  const handleOpenFileChip = useCallback((fileUrl: string, label: string): void => {
    setFilePreviewTarget({ fileUrl, label });
  }, []);

  const handleCloseFilePreview = useCallback((): void => {
    setFilePreviewTarget(null);
  }, []);

  const handleCloseLightbox = useCallback((): void => {
    setLightboxImage(null);
  }, []);

  const handleOpenSearch = useCallback((): void => {
    setFtsMode(true);
    focusSearchRef.current();
  }, [setFtsMode]);

  const handleSelectModel = useCallback(
    (backend: LocalImBackend, model?: string, switchBackend?: boolean): void => {
      const chatId = selectedChatIdRef.current;
      if (!chatId) return;
      void handleSendAction(
        chatId,
        {
          type: 'model_select',
          backend,
          model,
          switchBackend,
          topicId: selectedTopicIdRef.current ?? undefined,
        },
        model ? `已切换模型为 ${model}` : `已切换后端为 ${backend}`,
      );
    },
    [handleSendAction],
  );

  const handleSelectEffort = useCallback(
    (backend: LocalImBackend, effort: LocalImEffort): void => {
      const chatId = selectedChatIdRef.current;
      if (!chatId) return;
      void handleSendAction(
        chatId,
        {
          type: 'effort_select',
          backend,
          effort,
          topicId: selectedTopicIdRef.current ?? undefined,
        },
        `思考深度已设为 ${effort}`,
      );
    },
    [handleSendAction],
  );

  const handleSetWorkspace = useCallback(
    (workspacePath: string): void => {
      const chatId = selectedChatIdRef.current;
      if (!chatId) return;
      void handleSendAction(
        chatId,
        {
          type: 'workspace_set',
          workspacePath,
          topicId: selectedTopicIdRef.current ?? undefined,
        },
        `工作区已切换至 ${workspacePath}`,
      );
    },
    [handleSendAction],
  );

  const handleStopRun = useCallback((): void => {
    const chatId = selectedChatIdRef.current;
    if (!chatId) return;
    void handleSendAction(
      chatId,
      {
        type: 'stop',
        topicId: selectedTopicIdRef.current ?? undefined,
      },
      '已发送停止指令',
    );
  }, [handleSendAction]);

  const handleApprovalDecision = useCallback(
    (message: LocalImMessage, approved: boolean): void => {
      void handleSendAction(
        message.chatId,
        {
          type: 'approval',
          approved,
          messageId: message.id,
          topicId: message.topicId ?? undefined,
        },
        approved ? '已批准写入执行' : '已拒绝该写入操作',
      );
    },
    [handleSendAction],
  );

  const handlePickerSelectModel = useCallback(
    (message: LocalImMessage, backend: LocalImBackend, model: string): void => {
      void handleSendAction(
        message.chatId,
        {
          type: 'model_select',
          backend,
          model,
          messageId: message.id,
          topicId: message.topicId ?? undefined,
        },
        `已切换模型为 ${model}`,
      );
    },
    [handleSendAction],
  );

  const handlePickerSelectEffort = useCallback(
    (message: LocalImMessage, backend: LocalImBackend, effort: LocalImEffort): void => {
      void handleSendAction(
        message.chatId,
        {
          type: 'effort_select',
          backend,
          effort,
          messageId: message.id,
          fromModelPanel: true,
          topicId: message.topicId ?? undefined,
        },
        `已调整思考深度为 ${effort}`,
      );
    },
    [handleSendAction],
  );

  const handleRetryAction = useCallback(
    (message: LocalImMessage, retryKey: string): void => {
      void handleSendAction(
        message.chatId,
        {
          type: 'retry',
          retryKey,
          topicId: message.topicId ?? undefined,
        },
        '已触发重新执行',
      );
    },
    [handleSendAction],
  );

  const selectedTopicRef = useRef(store.selectedTopic);
  selectedTopicRef.current = store.selectedTopic;
  const isDisconnectedRef = useRef<boolean>(false);
  const isDisconnected = store.status === null || !store.status.connected;
  isDisconnectedRef.current = isDisconnected;

  const handleQuickPrompt = useCallback(
    (prompt: string): void => {
      const chatId = selectedChatIdRef.current;
      if (!chatId || isDisconnectedRef.current || selectedTopicRef.current?.status === 'closed') {
        return;
      }
      void handleSendMessage({
        chatId,
        topicId: selectedTopicIdRef.current ?? null,
        text: prompt,
        replyToId: null,
        attachments: [],
      });
    },
    [handleSendMessage],
  );

  const handleHeaderTogglePin = useCallback((): void => {
    const chat = selectedChatRef.current;
    if (chat) {
      void handleTogglePinChat(chat);
    }
  }, [handleTogglePinChat]);

  const handleHeaderToggleMute = useCallback((): void => {
    const chat = selectedChatRef.current;
    if (chat) {
      void handleToggleMuteChat(chat);
    }
  }, [handleToggleMuteChat]);

  const handleCreateTopicForSelected = useCallback((): void => {
    const chat = selectedChatRef.current;
    if (chat) {
      setCreateModalMode({ kind: 'topic', chatId: chat.id, forumTitle: chat.title });
    }
  }, []);

  const handleReopenSelectedTopic = useCallback((): void => {
    const topic = selectedTopicRef.current;
    if (!topic || topic.status !== 'closed') return;
    void handlePatchTopic({
      chatId: topic.chatId,
      topicId: topic.id,
      status: 'open',
    }).then((ok) => {
      if (ok) {
        onNotify(`已重新打开专题「${topic.title}」`, 'emerald');
      }
    });
  }, [handlePatchTopic, onNotify]);

  const handleAskAssistant = useCallback(
    (prompt: string): void => {
      const targetChatId = 'assistant:main';
      const targetScope = chatScopeKey(targetChatId, null);
      const cache = composerCacheRef.current;
      const cur = getDraftEntry(cache, targetScope);
      cache.draftsByScope = {
        ...cache.draftsByScope,
        [targetScope]: { ...cur, text: prompt, replyTo: null },
      };
      notifyImComposerCache(cache);
      if (activeFolderRef.current === 'channels') {
        setActiveFolder('all');
      }
      void handleSelectChat(targetChatId);
      onNotify('已带入上下文切换至「主助手」，可直接编辑或回车发送', 'emerald');
    },
    [composerCacheRef, handleSelectChat, onNotify, setActiveFolder],
  );

  const parsedManagedChannel =
    store.selectedChat?.kind === 'channel'
      ? LocalImManagedChannelIdSchema.safeParse(store.selectedChat.id)
      : null;
  const managedChannelId = parsedManagedChannel?.success ? parsedManagedChannel.data : null;

  const composerDisabled = isDisconnected || store.selectedTopic?.status === 'closed';
  const composerDisabledReason = isDisconnected
    ? '与本地 Agent IM 引擎断开连接，恢复连接后可继续发送'
    : store.selectedTopic?.status === 'closed'
      ? '该专题已关闭，点击顶部「重新打开」后可继续对话'
      : null;
  const showFullBleedOfflinePane = !store.initialLoading && isDisconnected && store.chats.length === 0;
  const showTopRecoveryBanner =
    !store.initialLoading && !showFullBleedOfflinePane && (isDisconnected || Boolean(store.errorBanner));
  const disabledByUser = store.status?.enabled === false;
  const offlineErrorDetail = store.status?.error || store.errorBanner;
  const targetEngineUrl = store.status?.url ?? 'http://127.0.0.1:3890';

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--sf-im-backdrop)]">
      {/* Top Error / Offline Recovery Banner (shown when cached chats exist or connected error occurs) */}
      {showTopRecoveryBanner ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-3 border-b border-sf-amber/25 bg-[var(--sf-amber-soft)] px-4 py-2 text-xs text-sf-amber"
        >
          <div className="flex min-w-0 items-center gap-2">
            <CosmicIcon glyph="warning" size={14} className="shrink-0" />
            <span className="truncate">
              {isDisconnected
                ? `与本地 Agent IM 引擎断开连接（${store.status?.error || store.status?.url || '127.0.0.1'}）`
                : store.errorBanner}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {isDisconnected ? (
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="orbitalSync"
                loading={store.reconnecting}
                onClick={() => void store.handleReconnect()}
              >
                立即重连
              </SpacefoldButton>
            ) : null}
            {onOpenSettings && isDisconnected ? (
              <SpacefoldButton variant="ghost" size="xs" onClick={onOpenSettings}>
                前往设置配置
              </SpacefoldButton>
            ) : null}
            {store.errorBanner && !isDisconnected ? (
              <>
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="orbitalSync"
                  onClick={store.handleRetryHydrate}
                >
                  重新加载
                </SpacefoldButton>
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  icon="closeX"
                  aria-label="关闭错误提示"
                  onClick={() => store.setErrorBanner(null)}
                />
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Full-Bleed Unified 2-Column IM Workspace (Zero double sidebar, ZERO centered floating cards) */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {/* Column 1: Unified Chats, Folders & Topics Sidebar */}
        <ImChatList
          activeFolder={store.activeFolder}
          folderCounts={store.folderCounts}
          status={store.status}
          chats={store.chats}
          topicsByChatId={store.topicsByChatId}
          selectedChatId={store.selectedChatId}
          selectedTopicId={store.selectedTopicId}
          drilledForumChatId={store.drilledForumChatId}
          loadingChats={store.loadingChats || store.initialLoading}
          loadingTopics={store.loadingTopics}
          disconnected={isDisconnected}
          localDraftTextByScope={store.localDraftTextByScope}
          searchQuery={store.searchQuery}
          ftsMode={store.ftsMode}
          ftsLoading={store.ftsLoading}
          ftsResults={store.ftsResults}
          ftsError={store.ftsError}
          searchInputRef={searchInputRef}
          onSelectFolder={store.setActiveFolder}
          onOpenCreateModal={handleOpenCreateChatModal}
          onOpenSettings={onOpenSettings}
          onChangeSearchQuery={store.setSearchQuery}
          onToggleFtsMode={store.setFtsMode}
          onSelectChat={store.handleSelectChat}
          onSelectTopic={store.handleSelectTopic}
          onExitForumDrill={store.handleExitForumDrill}
          onSelectSearchResult={store.handleSelectSearchResult}
          onOpenCreateTopic={handleOpenCreateTopicModal}
          onTogglePinChat={store.handleTogglePinChat}
          onToggleMuteChat={store.handleToggleMuteChat}
          onDeleteChat={handleRequestDeleteChat}
          onTogglePinTopic={store.handleTogglePinTopic}
          onToggleCloseTopic={store.handleToggleCloseTopic}
        />

        {/* Column 2: Main Content / Real Channel Dashboard / Chat Stream */}
        <main className="flex flex-1 min-w-0 flex-col overflow-hidden bg-[var(--sf-im-backdrop)]">
          {store.initialLoading ? (
            <div className="flex flex-1 items-center justify-center px-6">
              <EmptyErrorState
                kind="loading"
                variant="bare"
                title="正在连接本地 Agent IM 引擎…"
                description="正在同步会话目录、未读状态与实时消息流。"
              />
            </div>
          ) : showFullBleedOfflinePane ? (
            <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
              {/* Full-width workspace header bar */}
              <header className="flex shrink-0 flex-wrap items-center justify-between gap-4 border-b border-[var(--sf-border-subtle)] px-6 py-4">
                <div className="flex min-w-0 items-center gap-3">
                  <div
                    className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${
                      disabledByUser
                        ? 'border-sf-amber/25 bg-[var(--sf-amber-soft)] text-sf-amber'
                        : 'border-sf-crimson/25 bg-[var(--sf-crimson-soft)] text-sf-crimson'
                    }`}
                  >
                    <CosmicIcon glyph="agentIm" size={17} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-[15px] font-semibold tracking-tight text-sf-text">
                        {disabledByUser ? 'Agent IM 桌面桥接已关闭' : '未连接到本地 Agent IM 引擎'}
                      </h2>
                      <StatusPill tone={disabledByUser ? 'amber' : 'crimson'} indicator="dot">
                        {disabledByUser ? '已关闭' : '未连接'}
                      </StatusPill>
                    </div>
                    <p className="mt-0.5 text-xs text-sf-muted">
                      {disabledByUser
                        ? '开启桥接后将自动连接本机 local-im-agent 守护进程，提供多助手、专题群组与主动推送体验。'
                        : 'Spacefold Desk 通过本机回环自动连接 local-im-agent，守护进程启动后会自动恢复在线。'}
                    </p>
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {disabledByUser ? (
                    <>
                      {onOpenSettings ? (
                        <SpacefoldButton
                          variant="primary"
                          size="sm"
                          icon="astrolabe"
                          onClick={onOpenSettings}
                        >
                          前往设置开启桥接
                        </SpacefoldButton>
                      ) : null}
                      <SpacefoldButton
                        variant="secondary"
                        size="sm"
                        icon="orbitalSync"
                        loading={store.reconnecting}
                        disabled={store.serviceActionBusy}
                        onClick={() => void store.handleReconnect()}
                      >
                        立即重连
                      </SpacefoldButton>
                    </>
                  ) : (
                    <>
                      {store.serviceStatus?.projectValid ? (
                        <SpacefoldButton
                          variant="primary"
                          size="sm"
                          icon="pulsarOps"
                          loading={store.serviceActionBusy || store.serviceStatus.state === 'starting'}
                          disabled={store.serviceActionBusy || store.reconnecting}
                          onClick={() => void store.handleStartService()}
                        >
                          一键启动服务
                        </SpacefoldButton>
                      ) : (
                        <SpacefoldButton
                          variant="primary"
                          size="sm"
                          icon="pulsarOps"
                          loading={store.serviceActionBusy}
                          disabled={store.serviceActionBusy || store.reconnecting}
                          onClick={() => void store.handlePickAndStartService()}
                        >
                          选择项目并启动
                        </SpacefoldButton>
                      )}
                      <SpacefoldButton
                        variant="secondary"
                        size="sm"
                        icon="orbitalSync"
                        loading={store.reconnecting}
                        disabled={store.serviceActionBusy}
                        onClick={() => void store.handleReconnect()}
                      >
                        立即重连
                      </SpacefoldButton>
                      {onOpenSettings ? (
                        <SpacefoldButton
                          variant="ghost"
                          size="sm"
                          icon="astrolabe"
                          onClick={onOpenSettings}
                        >
                          前往设置配置
                        </SpacefoldButton>
                      ) : null}
                    </>
                  )}
                </div>
              </header>

              {/* Full-bleed edge-to-edge diagnostic & quick-start workspace */}
              <div className="flex-1 overflow-y-auto px-6 py-6 space-y-6">
                {offlineErrorDetail && !disabledByUser ? (
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-4 py-3 text-xs leading-relaxed text-sf-crimson"
                  >
                    <CosmicIcon glyph="warning" size={15} className="mt-0.5 shrink-0" />
                    <span className="font-mono break-all">{offlineErrorDetail}</span>
                  </div>
                ) : null}

                <section
                  aria-label="连接参数"
                  className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-3"
                >
                  <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
                    <p className="text-[11px] font-medium text-sf-muted">目标回环地址</p>
                    <code className="mt-1 block truncate font-mono text-xs text-sf-text">
                      {targetEngineUrl}
                    </code>
                  </div>
                  <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[11px] font-medium text-sf-muted">本地项目目录</p>
                      <button
                        type="button"
                        onClick={() => void store.handlePickProjectDir()}
                        className="text-[10.5px] font-medium text-sf-text/80 underline-offset-2 hover:text-sf-text hover:underline"
                      >
                        {store.serviceStatus?.projectPath ? '更换目录' : '选择目录'}
                      </button>
                    </div>
                    <p
                      title={store.serviceStatus?.projectPath || undefined}
                      className={`mt-1 truncate font-mono text-xs ${
                        store.serviceStatus?.projectPath && !store.serviceStatus.projectValid
                          ? 'text-sf-amber'
                          : 'text-sf-text'
                      }`}
                    >
                      {store.serviceStatus?.projectPath || '未绑定（点击上方按钮选择 local-im-agent）'}
                    </p>
                  </div>
                  <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
                    <p className="text-[11px] font-medium text-sf-muted">本地认证与运行模式</p>
                    <p className="mt-1 text-xs font-medium text-sf-text">
                      {store.status?.hasToken ? 'Token 已加密' : '未设 Token'} · 独立守护进程
                    </p>
                  </div>
                </section>

                {disabledByUser ? (
                  <section
                    aria-label="开启桌面桥接"
                    className="border-t border-[var(--sf-border-subtle)] pt-5 space-y-2"
                  >
                    <h3 className="text-xs font-semibold tracking-tight text-sf-text">
                      如何重新启用桌面桥接
                    </h3>
                    <p className="text-xs leading-relaxed text-sf-muted">
                      当前已在设置中手动关闭 Agent IM 桌面桥接。点击右上角「前往设置开启桥接」打开开关后，Spacefold Desk 将自动重新连接本地{' '}
                      <code className="font-mono text-sf-text">local-im-agent</code> 引擎并恢复会话同步。
                    </p>
                  </section>
                ) : (
                  <section
                    aria-label="快速启动指引"
                    className="border-t border-[var(--sf-border-subtle)] pt-5 space-y-3"
                  >
                    <h3 className="text-xs font-semibold tracking-tight text-sf-text">
                      桌面一键拉起或手动启动
                    </h3>
                    <p className="text-xs leading-relaxed text-sf-muted">
                      绑定本机 <code className="font-mono text-sf-text">local-im-agent</code>{' '}
                      项目目录后，可直接点击右上角一键后台启动（退出 Spacefold Desk 后守护进程仍可常驻运行）；也可以在终端手动运行。若服务端配置了{' '}
                      <code className="font-mono text-sf-text">LOCAL_IM_TOKEN</code> 或{' '}
                      <code className="font-mono text-sf-text">ADMIN_TOKEN</code>
                      ，在系统设置的 Agent IM 卡片中填入一次即可加密保存。
                    </p>
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-2.5">
                      <code className="font-mono text-xs text-sf-text">npm start</code>
                      <SpacefoldButton
                        variant="ghost"
                        size="xs"
                        icon="holoCopy"
                        onClick={() => handleCopyText('npm start', '已复制启动命令')}
                      >
                        复制命令
                      </SpacefoldButton>
                    </div>
                  </section>
                )}

                <section
                  aria-label="就绪能力概览"
                  className="border-t border-[var(--sf-border-subtle)] pt-5 space-y-3"
                >
                  <h3 className="text-xs font-semibold tracking-tight text-sf-text">
                    连接就绪后自动激活
                  </h3>
                  <div className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-3">
                    <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
                      <p className="text-xs font-semibold text-sf-text">独立助手与专题群</p>
                      <p className="mt-1 text-[11.5px] leading-relaxed text-sf-muted">
                        支持独立助手 DM 与 Forum 多专题隔离会话，顶栏实时切换后端、模型、推理强度与工作区。
                      </p>
                    </div>
                    <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
                      <p className="text-xs font-semibold text-sf-text">交互卡片与工具追踪</p>
                      <p className="mt-1 text-[11.5px] leading-relaxed text-sf-muted">
                        原生渲染流式输出、可折叠 Tool Trace、写入审批卡片、
                        <code className="font-mono text-sf-text">/</code> 命令面板与{' '}
                        <code className="font-mono text-sf-text">file:///</code> 源码预览。
                      </p>
                    </div>
                    <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
                      <p className="text-xs font-semibold text-sf-text">4 类主动推送频道</p>
                      <p className="mt-1 text-[11.5px] leading-relaxed text-sf-muted">
                        早报频道、系统告警、定时任务与情报雷达自动镜像入列，支持静音、置顶与引用追问。
                      </p>
                    </div>
                  </div>
                </section>
              </div>
            </div>
          ) : !store.selectedChat ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyErrorState
                kind="empty"
                variant="bare"
                glyph="agentIm"
                title="选择一个会话或新建助手"
                description="左侧可按「全部 / 对话 / 专题 / 推送」快速切换，或点击「+」创建独立助手与多专题 Forum 群组。"
                actions={
                  <SpacefoldButton
                    variant="primary"
                    size="sm"
                    icon="plus"
                    disabled={isDisconnected}
                    onClick={handleOpenCreateChatModal}
                  >
                    新建助手或群组
                  </SpacefoldButton>
                }
              />
            </div>
          ) : store.selectedChat.kind === 'forum' && !store.selectedTopic ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyErrorState
                kind="empty"
                variant="bare"
                glyph="stellarVault"
                title={`「${store.selectedChat.title}」暂无选中的专题`}
                description="在左侧专题列表中选择一个专题，或新建专题开始独立上下文协作。"
                actions={
                  <SpacefoldButton
                    variant="primary"
                    size="sm"
                    icon="plus"
                    disabled={isDisconnected}
                    onClick={handleCreateTopicForSelected}
                  >
                    新建专题
                  </SpacefoldButton>
                }
              />
            </div>
          ) : managedChannelId ? (
            <ImChannelPane
              key={store.selectedChat.id}
              api={api}
              chat={store.selectedChat}
              channelId={managedChannelId}
              disconnected={isDisconnected}
              refreshSignal={`${store.selectedChat.lastSeq}:${store.selectedChat.updatedAt}`}
              onTogglePin={handleHeaderTogglePin}
              onToggleMute={handleHeaderToggleMute}
              onCopyText={handleCopyText}
              onOpenUrl={handleOpenUrl}
              onOpenFileChip={handleOpenFileChip}
              onAskAssistant={handleAskAssistant}
              onNotify={onNotify}
            />
          ) : (
            <>
              <ImContextHeader
                chat={store.selectedChat}
                topic={store.selectedTopic}
                session={store.activeSession}
                actionBusy={store.actionBusy}
                onSelectModel={handleSelectModel}
                onSelectEffort={handleSelectEffort}
                onSetWorkspace={handleSetWorkspace}
                onStopRun={handleStopRun}
                onReopenTopic={
                  store.selectedTopic?.status === 'closed'
                    ? handleReopenSelectedTopic
                    : undefined
                }
                onTogglePin={handleHeaderTogglePin}
                onToggleMute={handleHeaderToggleMute}
                onOpenSearch={handleOpenSearch}
              />

              <ImMessageStream
                api={api}
                isActive={isActive}
                chat={store.selectedChat}
                topic={store.selectedTopic}
                messages={store.activeMessages}
                loading={store.loadingMessages}
                loadingMore={store.loadingEarlier}
                hasMore={store.activeHasMore}
                actionBusy={store.actionBusy}
                composerDisabled={composerDisabled}
                highlightedMessageId={store.highlightedMessageId}
                highlightNonce={store.highlightNonce}
                imageCacheRef={store.imageCacheRef}
                onLoadEarlier={store.handleLoadEarlier}
                onReply={store.handleSetReplyTarget}
                onJumpToMessage={store.highlightMessage}
                onCopyText={handleCopyText}
                onOpenUrl={handleOpenUrl}
                onOpenFileChip={handleOpenFileChip}
                onOpenLightbox={setLightboxImage}
                onApprovalDecision={handleApprovalDecision}
                onPickerSelectModel={handlePickerSelectModel}
                onPickerSelectEffort={handlePickerSelectEffort}
                onRetryAction={handleRetryAction}
                onStopRun={handleStopRun}
                onQuickPrompt={handleQuickPrompt}
              />

              <ImComposer
                api={api}
                chat={store.selectedChat}
                topic={store.selectedTopic}
                disabled={composerDisabled}
                disabledReason={composerDisabledReason}
                composerCacheRef={store.composerCacheRef}
                onSendMessage={store.handleSendMessage}
                onNotify={onNotify}
              />
            </>
          )}
        </main>
      </div>

      {/* Create Chat / Forum / Topic Modal */}
      {createModalMode ? (
        <ImCreateModal
          mode={createModalMode}
          status={store.status}
          busy={store.createBusy}
          onCreateChat={store.handleCreateChat}
          onCreateTopic={store.handleCreateTopic}
          onClose={handleCloseCreateModal}
        />
      ) : null}

      {/* Delete Chat Confirmation Modal */}
      {pendingDeleteChat ? (
        <SpacefoldModal
          title="确认删除该会话？"
          subtitle={pendingDeleteChat.title}
          busy={deletingChat}
          maxWidthClass="max-w-md"
          onClose={() => {
            if (!deletingChat) {
              setPendingDeleteChat(null);
            }
          }}
          footer={
            <>
              <SpacefoldButton
                variant="ghost"
                size="sm"
                disabled={deletingChat}
                onClick={() => setPendingDeleteChat(null)}
              >
                取消
              </SpacefoldButton>
              <SpacefoldButton
                variant="danger"
                size="sm"
                icon="trash"
                loading={deletingChat}
                onClick={() => void handleConfirmDeleteChat()}
              >
                确认删除
              </SpacefoldButton>
            </>
          }
        >
          <p className="text-xs leading-relaxed text-sf-muted">
            将永久删除会话{' '}
            <strong className="font-semibold text-sf-text">{pendingDeleteChat.title}</strong>{' '}
            及其本地消息历史记录，此操作不可撤销。
          </p>
        </SpacefoldModal>
      ) : null}

      {/* In-App file:/// Artifact Markdown / Code Preview Modal */}
      {filePreviewTarget ? (
        <ImFilePreviewModal
          api={api}
          target={filePreviewTarget}
          onOpenUrl={handleOpenUrl}
          onCopyText={handleCopyText}
          onClose={handleCloseFilePreview}
        />
      ) : null}

      {/* Full-Resolution Image Attachment Lightbox */}
      {lightboxImage ? (
        <ImImageLightboxModal
          image={lightboxImage}
          onClose={handleCloseLightbox}
        />
      ) : null}
    </div>
  );
});
