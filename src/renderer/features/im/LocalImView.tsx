import { memo, useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import type {
  LocalImBackend,
  LocalImChat,
  LocalImEffort,
  LocalImMessage,
  SpacefoldDeskApi,
} from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldModal,
  type StatusTone,
} from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';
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
import { ImFolderRail } from './ImFolderRail';
import { ImMessageStream } from './ImMessageStream';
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
    handleDeleteChat,
    handleSendAction,
    handleSendMessage,
    handleToggleMuteChat,
    handleTogglePinChat,
    setFtsMode,
  } = store;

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
      void api
        .copyToClipboard(text)
        .then((res) => {
          if (res.ok) {
            onNotify(toastLabel, 'emerald');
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

  // UI State 1: Initial Loading
  if (store.initialLoading) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-sf-surface px-6">
        <EmptyErrorState
          kind="loading"
          variant="bare"
          title="正在连接本地 Agent IM 引擎…"
          description="正在同步会话目录、未读状态与实时消息流。"
        />
      </div>
    );
  }

  // UI State 2: Disconnected / Offline / Initial Fetch Error State
  if (isDisconnected && store.chats.length === 0) {
    const disabledByUser = store.status?.enabled === false;
    const errorDetail = store.status?.error || store.errorBanner;
    return (
      <div className="flex h-full w-full items-center justify-center bg-sf-surface px-6">
        <EmptyErrorState
          kind={disabledByUser ? 'action' : 'error'}
          glyph="agentIm"
          title={disabledByUser ? 'Agent IM 桌面桥接已关闭' : '未连接到本地 Agent IM 引擎'}
          description={
            disabledByUser
              ? '前往系统设置开启 Agent IM 桥接后，即可在此使用 Telegram 风格三栏多助手对话、专题与主动推送。'
              : `${errorDetail ? `${errorDetail}\n` : ''}目标地址：${store.status?.url ?? 'http://127.0.0.1:3890'}\n请确认 local-im-agent 守护进程正在本机运行，或在系统设置中核对端口与认证 Token。`
          }
          actions={
            <>
              <SpacefoldButton
                variant="primary"
                size="sm"
                icon="orbitalSync"
                loading={store.reconnecting}
                onClick={() => void store.handleReconnect()}
              >
                立即重连
              </SpacefoldButton>
              {onOpenSettings ? (
                <SpacefoldButton
                  variant="secondary"
                  size="sm"
                  icon="astrolabe"
                  onClick={onOpenSettings}
                >
                  前往设置配置
                </SpacefoldButton>
              ) : null}
            </>
          }
        />
      </div>
    );
  }

  const composerDisabled = isDisconnected || store.selectedTopic?.status === 'closed';

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-sf-surface">
      {/* Top Error / Offline Recovery Banner */}
      {isDisconnected || store.errorBanner ? (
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

      {/* Telegram-Style 3-Column Workspace (ZERO nested backdrop-blur) */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {/* Column 1: Narrow Folder Rail */}
        <ImFolderRail
          activeFolder={store.activeFolder}
          counts={store.folderCounts}
          status={store.status}
          onSelectFolder={store.setActiveFolder}
          onOpenCreateModal={handleOpenCreateChatModal}
          onOpenSettings={onOpenSettings}
        />

        {/* Column 2: Chats & Topics List */}
        <ImChatList
          activeFolder={store.activeFolder}
          chats={store.chats}
          topicsByChatId={store.topicsByChatId}
          selectedChatId={store.selectedChatId}
          selectedTopicId={store.selectedTopicId}
          drilledForumChatId={store.drilledForumChatId}
          loadingChats={store.loadingChats}
          loadingTopics={store.loadingTopics}
          localDraftTextByScope={store.localDraftTextByScope}
          searchQuery={store.searchQuery}
          ftsMode={store.ftsMode}
          ftsLoading={store.ftsLoading}
          ftsResults={store.ftsResults}
          ftsError={store.ftsError}
          searchInputRef={searchInputRef}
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

        {/* Column 3: Main Message Stream + Live Session Context Pill + Composer */}
        <main className="flex flex-1 min-w-0 flex-col overflow-hidden bg-sf-surface">
          {!store.selectedChat ? (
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
                onTogglePin={handleHeaderTogglePin}
                onToggleMute={handleHeaderToggleMute}
                onOpenSearch={handleOpenSearch}
              />

              <ImMessageStream
                api={api}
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
