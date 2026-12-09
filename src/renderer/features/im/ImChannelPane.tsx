import { memo, useCallback, useEffect, useState, type ReactElement } from 'react';
import type { LocalImChat, LocalImManagedChannelId } from '../../../shared/local-im-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import { EmptyErrorState, SpacefoldButton, type StatusTone } from '../../components/ui';
import { ImAlertsChannel } from './channels/ImAlertsChannel';
import { ImBriefingChannel } from './channels/ImBriefingChannel';
import { ImChannelHeader } from './channels/ImChannelHeader';
import { ImCronChannel } from './channels/ImCronChannel';
import { ImIntelChannel } from './channels/ImIntelChannel';
import { useChannelFeed } from './channels/useChannelFeed';

export interface ImChannelPaneProps {
  readonly api: SpacefoldDeskApi;
  readonly chat: LocalImChat;
  readonly channelId: LocalImManagedChannelId;
  readonly disconnected: boolean;
  readonly refreshSignal: string;
  readonly onTogglePin: () => void;
  readonly onToggleMute: () => void;
  readonly onCopyText: (text: string, label?: string) => void;
  readonly onOpenUrl: (url: string) => void;
  readonly onOpenFileChip: (fileUrl: string, label: string) => void;
  readonly onAskAssistant: (prompt: string) => void;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

export const ImChannelPane = memo(function ImChannelPane({
  api,
  chat,
  channelId,
  disconnected,
  refreshSignal,
  onTogglePin,
  onToggleMute,
  onCopyText,
  onOpenUrl,
  onOpenFileChip,
  onAskAssistant,
  onNotify,
}: ImChannelPaneProps): ReactElement {
  const [showCreateCron, setShowCreateCron] = useState(false);

  useEffect(() => {
    setShowCreateCron(false);
  }, [channelId]);

  const {
    feed,
    loading,
    errorText,
    setErrorText,
    busyAction,
    selectedIntelTopicId,
    setSelectedIntelTopicId,
    switchingIntelTopic,
    headerSummary,
    loadFeed,
    runAction,
  } = useChannelFeed({
    api,
    chat,
    channelId,
    disconnected,
    refreshSignal,
    onNotify,
  });

  const handleToggleShowCreateCron = useCallback((): void => {
    setShowCreateCron((prev) => !prev);
  }, []);

  const handleRefreshSilent = useCallback((): void => {
    void loadFeed({ silent: true });
  }, [loadFeed]);

  const handleDismissError = useCallback((): void => {
    setErrorText(null);
  }, [setErrorText]);

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-hidden bg-[var(--sf-im-backdrop)]">
      <ImChannelHeader
        chat={chat}
        channelId={channelId}
        feed={feed}
        headerSummary={headerSummary}
        loading={loading}
        errorText={errorText}
        busyAction={busyAction}
        disconnected={disconnected}
        selectedIntelTopicId={selectedIntelTopicId}
        showCreateCron={showCreateCron}
        onToggleShowCreateCron={handleToggleShowCreateCron}
        onRunAction={runAction}
        onRefresh={handleRefreshSilent}
        onDismissError={handleDismissError}
        onToggleMute={onToggleMute}
        onTogglePin={onTogglePin}
      />

      {loading && !feed ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyErrorState
            kind="loading"
            variant="bare"
            title={`正在加载「${chat.title}」内容…`}
            description="正在从本地引擎同步最新状态与历史记录。"
          />
        </div>
      ) : errorText && !feed ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyErrorState
            kind="error"
            variant="bare"
            title={`无法加载「${chat.title}」`}
            description={errorText}
            actions={
              <SpacefoldButton
                variant="primary"
                size="sm"
                icon="orbitalSync"
                onClick={() => void loadFeed()}
              >
                重试加载
              </SpacefoldButton>
            }
          />
        </div>
      ) : !feed ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyErrorState
            kind="empty"
            variant="bare"
            title="等待引擎连接"
            description="连接到本地 local-im-agent 后即可查看实时频道内容。"
          />
        </div>
      ) : feed.kind === 'alerts' ? (
        <ImAlertsChannel
          data={feed}
          busyAction={busyAction}
          disconnected={disconnected}
          onRunAction={runAction}
          onAskAssistant={onAskAssistant}
        />
      ) : feed.kind === 'briefing' ? (
        <ImBriefingChannel
          data={feed}
          busyAction={busyAction}
          disconnected={disconnected}
          onRunAction={runAction}
          onCopyText={onCopyText}
          onOpenUrl={onOpenUrl}
          onOpenFileChip={onOpenFileChip}
          onAskAssistant={onAskAssistant}
        />
      ) : feed.kind === 'cron' ? (
        <ImCronChannel
          data={feed}
          busyAction={busyAction}
          disconnected={disconnected}
          showCreateCron={showCreateCron}
          onChangeShowCreateCron={setShowCreateCron}
          onRunAction={runAction}
          onAskAssistant={onAskAssistant}
          onNotify={onNotify}
        />
      ) : (
        <ImIntelChannel
          data={feed}
          busyAction={busyAction}
          disconnected={disconnected}
          selectedIntelTopicId={selectedIntelTopicId}
          switchingIntelTopic={switchingIntelTopic}
          onSelectIntelTopic={setSelectedIntelTopicId}
          onRunAction={runAction}
          onCopyText={onCopyText}
          onOpenUrl={onOpenUrl}
          onOpenFileChip={onOpenFileChip}
          onAskAssistant={onAskAssistant}
        />
      )}
    </div>
  );
});
