import { useCallback, useRef, type RefObject } from 'react';
import type {
  LocalImActionPayload,
  LocalImAttachment,
  LocalImBackend,
  LocalImChat,
  LocalImEffort,
  LocalImFolder,
  LocalImMessage,
  LocalImPatchTopicInput,
  LocalImTopic,
  LocalImUnifiedApprovalDecision,
} from '../../../shared/local-im-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import type { StatusTone } from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';
import {
  cancelPendingImDraft,
  chatScopeKey,
  getDraftEntry,
  notifyImComposerCache,
  schedulePersistImDraft,
  type ImComposerCache,
} from './im-ui-utils';

export interface UseImViewActionsOptions {
  readonly api: SpacefoldDeskApi;
  readonly activeFolder: LocalImFolder;
  readonly chats: readonly LocalImChat[];
  readonly selectedChat: LocalImChat | null;
  readonly selectedChatId: string | null;
  readonly selectedTopic: LocalImTopic | null;
  readonly selectedTopicId: string | null;
  readonly isDisconnected: boolean;
  readonly composerCacheRef: RefObject<ImComposerCache>;
  readonly setActiveFolder: (folder: LocalImFolder) => void;
  readonly handleSelectChat: (chatId: string) => Promise<void>;
  readonly handleSendAction: (
    chatId: string,
    action: LocalImActionPayload,
    successToast?: string,
  ) => Promise<void>;
  readonly handleSendMessage: (input: {
    readonly chatId: string;
    readonly topicId: string | null;
    readonly text: string;
    readonly replyToId: string | null;
    readonly attachments: readonly LocalImAttachment[];
  }) => Promise<boolean>;
  readonly handleTogglePinChat: (chat: LocalImChat) => Promise<void>;
  readonly handleToggleMuteChat: (chat: LocalImChat) => Promise<void>;
  readonly handlePatchTopic: (input: LocalImPatchTopicInput) => Promise<boolean>;
  readonly onOpenExternalUrl?: (url: string) => void;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

export function useImViewActions({
  api,
  activeFolder,
  chats,
  selectedChat,
  selectedChatId,
  selectedTopic,
  selectedTopicId,
  isDisconnected,
  composerCacheRef,
  setActiveFolder,
  handleSelectChat,
  handleSendAction,
  handleSendMessage,
  handleTogglePinChat,
  handleToggleMuteChat,
  handlePatchTopic,
  onOpenExternalUrl,
  onNotify,
}: UseImViewActionsOptions) {
  const activeFolderRef = useRef(activeFolder);
  activeFolderRef.current = activeFolder;
  const chatsRef = useRef(chats);
  chatsRef.current = chats;
  const selectedChatRef = useRef(selectedChat);
  selectedChatRef.current = selectedChat;
  const selectedChatIdRef = useRef(selectedChatId);
  selectedChatIdRef.current = selectedChatId;
  const selectedTopicRef = useRef(selectedTopic);
  selectedTopicRef.current = selectedTopic;
  const selectedTopicIdRef = useRef(selectedTopicId);
  selectedTopicIdRef.current = selectedTopicId;
  const isDisconnectedRef = useRef(isDisconnected);
  isDisconnectedRef.current = isDisconnected;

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

  const handleStopRun = useCallback(
    (explicitChatId?: string, explicitTopicId?: string | null): void => {
      const chatId = explicitChatId ?? selectedChatIdRef.current;
      if (!chatId) return;
      const resolvedTopicId =
        explicitChatId !== undefined
          ? explicitTopicId ?? undefined
          : selectedTopicIdRef.current ?? undefined;
      void handleSendAction(
        chatId,
        { type: 'stop', topicId: resolvedTopicId },
        '已发送停止指令',
      );
    },
    [handleSendAction],
  );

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

  const handleUnifiedApprovalDecision = useCallback(
    (message: LocalImMessage, decision: LocalImUnifiedApprovalDecision): void => {
      const approvalId = message.card?.unifiedApproval?.approvalId;
      if (!approvalId) return;
      const fallbackToast =
        decision === 'approve'
          ? '已批准并提交执行'
          : decision === 'save_draft'
            ? '已保存为草稿'
            : '已拒绝该审批请求';
      void handleSendAction(
        message.chatId,
        {
          type: 'unified_approval',
          approvalId,
          decision,
          messageId: message.id,
          topicId: message.topicId ?? undefined,
        },
        fallbackToast,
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
        { type: 'retry', retryKey, topicId: message.topicId ?? undefined },
        '已触发重新执行',
      );
    },
    [handleSendAction],
  );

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
    if (chat) void handleTogglePinChat(chat);
  }, [handleTogglePinChat]);

  const handleHeaderToggleMute = useCallback((): void => {
    const chat = selectedChatRef.current;
    if (chat) void handleToggleMuteChat(chat);
  }, [handleToggleMuteChat]);

  const handleToggleArchiveSelectedTopic = useCallback((): void => {
    const topic = selectedTopicRef.current;
    if (!topic) return;
    const nextStatus = topic.status === 'closed' ? 'open' : 'closed';
    void handlePatchTopic({
      chatId: topic.chatId,
      topicId: topic.id,
      status: nextStatus,
    }).then((ok) => {
      if (ok) {
        onNotify(
          nextStatus === 'open'
            ? `已重新打开专题「${topic.title}」`
            : `已归档专题「${topic.title}」`,
          nextStatus === 'open' ? 'emerald' : 'neutral',
        );
      }
    });
  }, [handlePatchTopic, onNotify]);

  const handleAskAssistant = useCallback(
    (prompt: string): void => {
      const targetChatId = 'assistant:main';
      const targetScope = chatScopeKey(targetChatId, null);
      const cache = composerCacheRef.current;
      cancelPendingImDraft(cache, targetScope);
      const cur = getDraftEntry(cache, targetScope);
      cache.draftsByScope = {
        ...cache.draftsByScope,
        [targetScope]: { ...cur, text: prompt, replyTo: null },
      };
      notifyImComposerCache(cache);
      const targetChat = chatsRef.current.find((c) => c.id === targetChatId);
      schedulePersistImDraft(api.im, cache, targetChatId, null, targetChat?.lastSeq);
      if (activeFolderRef.current === 'channels') {
        setActiveFolder('all');
      }
      void handleSelectChat(targetChatId);
      onNotify('已带入上下文切换至「主助手」，可直接编辑或回车发送', 'emerald');
    },
    [api.im, composerCacheRef, handleSelectChat, onNotify, setActiveFolder],
  );

  return {
    handleCopyText,
    handleOpenUrl,
    handleSelectModel,
    handleSelectEffort,
    handleSetWorkspace,
    handleStopRun,
    handleApprovalDecision,
    handleUnifiedApprovalDecision,
    handlePickerSelectModel,
    handlePickerSelectEffort,
    handleRetryAction,
    handleQuickPrompt,
    handleHeaderTogglePin,
    handleHeaderToggleMute,
    handleToggleArchiveSelectedTopic,
    handleAskAssistant,
  };
}
