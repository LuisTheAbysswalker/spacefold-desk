import { memo, useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import {
  LocalImManagedChannelIdSchema,
  type LocalImChat,
} from '../../../shared/local-im-types';
import { parseGitHubLink, type ParsedGitHubLink } from '../../../shared/github-link';
import {
  parseSlackPermalink,
  type ParsedSlackPermalink,
} from '../../../shared/slack-permalink';
import type { SpacefoldDeskApi } from '../../../shared/types';
import {
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldModal,
  type StatusTone,
} from '../../components/ui';
import type { ImAttachmentImage } from './ImAttachmentGallery';
import { ImChannelPane } from './ImChannelPane';
import { ImChatList } from './ImChatList';
import { ImComposer } from './ImComposer';
import { ImContextHeader } from './ImContextHeader';
import { ImCreateModal, type ImCreateModalMode } from './ImCreateModal';
import {
  ImFilePreviewModal,
  ImImageLightboxModal,
  type ImFilePreviewTarget,
} from './ImFilePreviewModal';
import { ImMessageStream } from './ImMessageStream';
import { ImOfflineWorkspace } from './ImOfflineWorkspace';
import { ImRecoveryBanner } from './ImRecoveryBanner';
import { GitHubLinkDetailDrawer } from '../messages/GitHubLinkDetailDrawer';
import { SlackPermalinkThreadDrawer } from '../slack/SlackPermalinkThreadDrawer';
import { useImViewActions } from './useImViewActions';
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
  const [lightboxImage, setLightboxImage] = useState<ImAttachmentImage | null>(null);
  const [slackDrawerTarget, setSlackDrawerTarget] = useState<ParsedSlackPermalink | null>(null);
  const [githubDrawerTarget, setGithubDrawerTarget] = useState<ParsedGitHubLink | null>(null);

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

  const isDisconnected = store.status === null || !store.status.connected;
  const selectedChatRef = useRef(store.selectedChat);
  selectedChatRef.current = store.selectedChat;

  const actions = useImViewActions({
    api,
    activeFolder: store.activeFolder,
    chats: store.chats,
    selectedChat: store.selectedChat,
    selectedChatId: store.selectedChatId,
    selectedTopic: store.selectedTopic,
    selectedTopicId: store.selectedTopicId,
    isDisconnected,
    composerCacheRef: store.composerCacheRef,
    setActiveFolder: store.setActiveFolder,
    handleSelectChat: store.handleSelectChat,
    handleSendAction: store.handleSendAction,
    handleSendMessage: store.handleSendMessage,
    handleTogglePinChat: store.handleTogglePinChat,
    handleToggleMuteChat: store.handleToggleMuteChat,
    handlePatchTopic: store.handlePatchTopic,
    onOpenExternalUrl,
    onNotify,
  });

  const { handleDeleteChat, handleMarkAllRead, setErrorBanner, setFtsMode } = store;

  // Stable callbacks for React.memo child components (per [react/memo-callback-stability])
  const handleMarkAllReadAll = useCallback((): void => {
    void handleMarkAllRead({ folder: 'all' });
  }, [handleMarkAllRead]);

  const handleOpenCreateChatModal = useCallback((): void => {
    setCreateModalMode({ kind: 'chat' });
  }, []);

  const handleOpenCreateTopicModal = useCallback((chat: LocalImChat): void => {
    setCreateModalMode({ kind: 'topic', chatId: chat.id, forumTitle: chat.title });
  }, []);

  const handleCreateTopicForSelected = useCallback((): void => {
    const chat = selectedChatRef.current;
    if (chat) {
      setCreateModalMode({ kind: 'topic', chatId: chat.id, forumTitle: chat.title });
    }
  }, []);

  const handleCloseCreateModal = useCallback((): void => {
    setCreateModalMode(null);
  }, []);

  const handleRequestDeleteChat = useCallback((chat: LocalImChat): void => {
    setPendingDeleteChat(chat);
  }, []);

  const handleDismissErrorBanner = useCallback((): void => {
    setErrorBanner(null);
  }, [setErrorBanner]);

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

  const handleConfirmDeleteChat = useCallback(async (): Promise<void> => {
    if (!pendingDeleteChat) return;
    setDeletingChat(true);
    try {
      const ok = await handleDeleteChat(pendingDeleteChat);
      if (ok) setPendingDeleteChat(null);
    } finally {
      setDeletingChat(false);
    }
  }, [handleDeleteChat, pendingDeleteChat]);

  const handleCloseSlackDrawer = useCallback((): void => {
    setSlackDrawerTarget(null);
  }, []);

  const handleCloseGitHubDrawer = useCallback((): void => {
    setGithubDrawerTarget(null);
  }, []);

  const handleOpenSlackPermalinkInApp = useCallback(
    (rawUrl: string): void => {
      const parsed = parseSlackPermalink(rawUrl);
      if (!parsed) {
        actions.handleOpenUrl(rawUrl);
        return;
      }
      setGithubDrawerTarget(null);
      setSlackDrawerTarget(parsed);
    },
    [actions.handleOpenUrl],
  );

  const handleOpenGitHubLinkInApp = useCallback(
    (rawUrl: string): void => {
      const parsed = parseGitHubLink(rawUrl);
      if (!parsed) {
        actions.handleOpenUrl(rawUrl);
        return;
      }
      setSlackDrawerTarget(null);
      setGithubDrawerTarget(parsed);
    },
    [actions.handleOpenUrl],
  );

  const handleOpenUrlWithSlackIntercept = useCallback(
    (url: string): void => {
      if (parseSlackPermalink(url)) {
        handleOpenSlackPermalinkInApp(url);
        return;
      }
      if (parseGitHubLink(url)) {
        handleOpenGitHubLinkInApp(url);
        return;
      }
      actions.handleOpenUrl(url);
    },
    [actions.handleOpenUrl, handleOpenGitHubLinkInApp, handleOpenSlackPermalinkInApp],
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

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--sf-im-backdrop)]">
      {showTopRecoveryBanner ? (
        <ImRecoveryBanner
          isDisconnected={isDisconnected}
          status={store.status}
          errorBanner={store.errorBanner}
          reconnecting={store.reconnecting}
          onReconnect={store.handleReconnect}
          onOpenSettings={onOpenSettings}
          onRetryHydrate={store.handleRetryHydrate}
          onDismissError={handleDismissErrorBanner}
        />
      ) : null}

      {/* Full-Bleed Unified 2-Column IM Workspace (Zero double sidebar, ZERO centered floating cards) */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        <ImChatList
          activeFolder={store.activeFolder}
          folderCounts={store.folderCounts}
          status={store.status}
          chats={store.chats}
          topicsByChatId={store.topicsByChatId}
          selectedChatId={store.selectedChatId}
          selectedTopicId={store.selectedTopicId}
          forumExpandOverrides={store.forumExpandOverrides}
          loadingChats={store.loadingChats || store.initialLoading}
          loadingTopicsChatIds={store.loadingTopicsChatIds}
          markAllReadBusy={store.markAllReadBusy}
          disconnected={isDisconnected}
          localDraftTextByScope={store.localDraftTextByScope}
          searchQuery={store.searchQuery}
          ftsMode={store.ftsMode}
          ftsLoading={store.ftsLoading}
          ftsResults={store.ftsResults}
          ftsError={store.ftsError}
          searchInputRef={searchInputRef}
          onSelectFolder={store.setActiveFolder}
          onMarkAllRead={handleMarkAllReadAll}
          onMarkChatRead={store.handleMarkChatRead}
          onMarkTopicRead={store.handleMarkTopicRead}
          onOpenCreateModal={handleOpenCreateChatModal}
          onOpenSettings={onOpenSettings}
          onChangeSearchQuery={store.setSearchQuery}
          onToggleFtsMode={store.setFtsMode}
          onSelectChat={store.handleSelectChat}
          onSelectTopic={store.handleSelectTopic}
          onToggleForumExpanded={store.handleToggleForumExpanded}
          onSelectSearchResult={store.handleSelectSearchResult}
          onOpenCreateTopic={handleOpenCreateTopicModal}
          onTogglePinChat={store.handleTogglePinChat}
          onToggleMuteChat={store.handleToggleMuteChat}
          onDeleteChat={handleRequestDeleteChat}
          onTogglePinTopic={store.handleTogglePinTopic}
          onToggleCloseTopic={store.handleToggleCloseTopic}
        />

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
            <ImOfflineWorkspace
              status={store.status}
              serviceStatus={store.serviceStatus}
              serviceActionBusy={store.serviceActionBusy}
              reconnecting={store.reconnecting}
              errorBanner={store.errorBanner}
              onOpenSettings={onOpenSettings}
              onStartService={store.handleStartService}
              onPickAndStartService={store.handlePickAndStartService}
              onPickProjectDir={store.handlePickProjectDir}
              onReconnect={store.handleReconnect}
              onCopyText={actions.handleCopyText}
            />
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
              refreshSignal={`${store.selectedChat.lastSeq}:${store.selectedChat.readSeq}:${store.selectedChat.updatedAt}`}
              onTogglePin={actions.handleHeaderTogglePin}
              onToggleMute={actions.handleHeaderToggleMute}
              onCopyText={actions.handleCopyText}
              onOpenUrl={handleOpenUrlWithSlackIntercept}
              onOpenFileChip={handleOpenFileChip}
              onAskAssistant={actions.handleAskAssistant}
              onNotify={onNotify}
            />
          ) : (
            <>
              <ImContextHeader
                chat={store.selectedChat}
                topic={store.selectedTopic}
                session={store.activeSession}
                actionBusy={store.actionBusy}
                stopBusy={store.stopBusy}
                onSelectModel={actions.handleSelectModel}
                onSelectEffort={actions.handleSelectEffort}
                onSetWorkspace={actions.handleSetWorkspace}
                onStopRun={actions.handleStopRun}
                onOpenUrl={actions.handleOpenUrl}
                onToggleArchiveTopic={
                  store.selectedTopic ? actions.handleToggleArchiveSelectedTopic : undefined
                }
                onTogglePin={actions.handleHeaderTogglePin}
                onToggleMute={actions.handleHeaderToggleMute}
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
                stopBusy={store.stopBusy}
                busyApprovalIds={store.busyApprovalIds}
                composerDisabled={composerDisabled}
                highlightedMessageId={store.highlightedMessageId}
                highlightNonce={store.highlightNonce}
                reactionEmojis={store.status?.reactionEmojis}
                imageCacheRef={store.imageCacheRef}
                onLoadEarlier={store.handleLoadEarlier}
                onReply={store.handleSetReplyTarget}
                onJumpToMessage={store.highlightMessage}
                onCopyText={actions.handleCopyText}
                onOpenUrl={handleOpenUrlWithSlackIntercept}
                onOpenExternalUrl={actions.handleOpenUrl}
                onOpenSlackPermalink={handleOpenSlackPermalinkInApp}
                onOpenGitHubLink={handleOpenGitHubLinkInApp}
                onOpenFileChip={handleOpenFileChip}
                onOpenLightbox={setLightboxImage}
                onApprovalDecision={actions.handleApprovalDecision}
                onUnifiedApprovalDecision={actions.handleUnifiedApprovalDecision}
                onPickerSelectModel={actions.handlePickerSelectModel}
                onPickerSelectEffort={actions.handlePickerSelectEffort}
                onRetryAction={actions.handleRetryAction}
                onStopRun={actions.handleStopRun}
                onQuickPrompt={actions.handleQuickPrompt}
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

      {pendingDeleteChat ? (
        <SpacefoldModal
          title="确认删除该会话？"
          subtitle={pendingDeleteChat.title}
          busy={deletingChat}
          maxWidthClass="max-w-md"
          onClose={() => {
            if (!deletingChat) setPendingDeleteChat(null);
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

      {filePreviewTarget ? (
        <ImFilePreviewModal
          api={api}
          target={filePreviewTarget}
          onOpenUrl={actions.handleOpenUrl}
          onOpenFileChip={handleOpenFileChip}
          onCopyText={actions.handleCopyText}
          onNotify={onNotify}
          onClose={handleCloseFilePreview}
        />
      ) : null}

      {lightboxImage ? (
        <ImImageLightboxModal image={lightboxImage} onClose={handleCloseLightbox} />
      ) : null}

      {slackDrawerTarget ? (
        <SlackPermalinkThreadDrawer
          api={api}
          target={slackDrawerTarget}
          onClose={handleCloseSlackDrawer}
          onNavigatePermalink={handleOpenSlackPermalinkInApp}
          onOpenGitHubLink={handleOpenGitHubLinkInApp}
          onOpenExternalUrl={actions.handleOpenUrl}
          onNotify={onNotify}
        />
      ) : null}

      {githubDrawerTarget ? (
        <GitHubLinkDetailDrawer
          api={api}
          target={githubDrawerTarget}
          onClose={handleCloseGitHubDrawer}
          onOpenUrl={handleOpenUrlWithSlackIntercept}
          onOpenExternalUrl={actions.handleOpenUrl}
          onCopyText={actions.handleCopyText}
        />
      ) : null}
    </div>
  );
});
