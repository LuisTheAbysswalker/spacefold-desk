import { app, dialog } from 'electron';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { IPC_CHANNELS } from '../../shared/ipc-channels';
import type {
  ActionResult,
  PickSlackEnvFileResult,
  SlackActionResult,
  SlackContextResult,
  SlackDoctorResult,
  SlackDraftsResult,
  SlackFilePreviewResult,
  SlackFrequentReactionsResult,
  SlackLinkThreadResult,
  SlackListResult,
  SlackListenerState,
  SlackMentionTargetsResult,
  SlackPermalinkPreviewResult,
  SlackReplyAssistResult,
  SlackReplyByLinkResult,
} from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import { runSlackDoctor } from '../slack/api';
import { formatDisplayHomePath, resolveSlackEnvFilePath } from '../slack/env';
import { detectExternalSlackListener } from '../slack/listener';
import { handleTrustedIpc } from './origin-guard';

export function registerSlackIpc(container: MainServiceContainer): void {
  const { slackInboxService } = container;

  handleTrustedIpc(IPC_CHANNELS.SLACK_GET_LISTENER_STATE, async (): Promise<SlackListenerState> => {
    await container.waitForSlackReady();
    return slackInboxService.getListenerState();
  });

  handleTrustedIpc(IPC_CHANNELS.SLACK_RESTART_LISTENER, async (): Promise<ActionResult> => {
    return container.runTrackedSlackOp(() => slackInboxService.restartListener());
  });

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_LIST_TODOS,
    async (_ev, rawFilter: unknown): Promise<SlackListResult> => {
      return container.runTrackedSlackOp(() => Promise.resolve(slackInboxService.listTodos(rawFilter)));
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_GET_CONTEXT,
    async (_ev, rawTodoId: unknown): Promise<SlackContextResult> => {
      return container.runTrackedSlackOp(() => slackInboxService.getTodoContext(rawTodoId));
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_RESOLVE_PERMALINK,
    async (_ev, rawInput: unknown): Promise<SlackPermalinkPreviewResult> => {
      return container.runTrackedSlackOp(() => slackInboxService.resolvePermalinkPreview(rawInput));
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_GET_THREAD_BY_LINK,
    async (_ev, rawInput: unknown): Promise<SlackLinkThreadResult> => {
      return container.runTrackedSlackOp(() => slackInboxService.getThreadByLink(rawInput));
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_REPLY_BY_LINK,
    async (_ev, rawInput: unknown): Promise<SlackReplyByLinkResult> => {
      return container.runTrackedSlackOp(() => slackInboxService.replyByLink(rawInput));
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_FETCH_FILE_PREVIEW,
    async (_ev, rawInput: unknown): Promise<SlackFilePreviewResult> => {
      return container.runTrackedSlackOp(() => slackInboxService.fetchFilePreview(rawInput));
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_UPDATE_STATUS,
    async (_ev, rawInput: unknown): Promise<SlackActionResult> => {
      return container.runTrackedSlackOp(() =>
        Promise.resolve(slackInboxService.updateTodoStatus(rawInput)),
      );
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_BATCH_UPDATE_STATUS,
    async (_ev, rawInput: unknown): Promise<SlackActionResult> => {
      return container.runTrackedSlackOp(() =>
        Promise.resolve(slackInboxService.batchUpdateStatus(rawInput)),
      );
    },
  );

  handleTrustedIpc(IPC_CHANNELS.SLACK_LIST_DRAFTS, async (): Promise<SlackDraftsResult> => {
    return container.runTrackedSlackOp(() => Promise.resolve(slackInboxService.listDrafts()));
  });

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_SAVE_DRAFT,
    async (_ev, rawInput: unknown): Promise<ActionResult> => {
      return container.runTrackedSlackOp(() => Promise.resolve(slackInboxService.saveDraft(rawInput)));
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_SYNC,
    async (_ev, rawHours: unknown): Promise<SlackActionResult> => {
      return container.runTrackedSlackOp(() => slackInboxService.syncTodos(rawHours));
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_REPLY,
    async (_ev, rawInput: unknown): Promise<SlackActionResult> => {
      return container.runTrackedSlackOp(() => slackInboxService.replyTodo(rawInput));
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_REACT,
    async (_ev, rawInput: unknown): Promise<SlackActionResult> => {
      return container.runTrackedSlackOp(() => slackInboxService.reactTodo(rawInput));
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_GET_FREQUENT_REACTIONS,
    async (_ev, rawInput: unknown): Promise<SlackFrequentReactionsResult> => {
      return container.runTrackedSlackOp(() => slackInboxService.getFrequentReactions(rawInput));
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_LIST_MENTION_TARGETS,
    async (_ev, rawInput: unknown): Promise<SlackMentionTargetsResult> => {
      return container.runTrackedSlackOp(() => slackInboxService.listMentionTargets(rawInput));
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.SLACK_ASSIST_REPLY,
    async (_ev, rawInput: unknown): Promise<SlackReplyAssistResult> => {
      return container.runTrackedSlackOp(() => slackInboxService.assistReply(rawInput));
    },
  );

  handleTrustedIpc(IPC_CHANNELS.SLACK_CANCEL_ASSIST, async (): Promise<ActionResult> => {
    return slackInboxService.cancelAssist();
  });

  handleTrustedIpc(IPC_CHANNELS.SLACK_DOCTOR, async (): Promise<SlackDoctorResult> => {
    return container.runTrackedSlackOp(async () => {
      const env = container.loadActiveSlackEnv();
      const dbOk = container.slackStore ? container.slackStore.checkWritable() : false;
      const externalListenerRunning = await detectExternalSlackListener().catch(() => false);
      return runSlackDoctor({
        env,
        dbOk,
        externalListenerRunning,
      });
    });
  });

  handleTrustedIpc(IPC_CHANNELS.SLACK_PICK_ENV_FILE, async (): Promise<PickSlackEnvFileResult> => {
    const currentResolved = resolveSlackEnvFilePath(container.configuredSlackEnvPath);
    const parentDir = dirname(currentResolved);
    const defaultPath = existsSync(currentResolved)
      ? currentResolved
      : existsSync(parentDir)
        ? parentDir
        : app.getPath('home');

    const dialogOptions: Electron.OpenDialogOptions = {
      title: '选择 Slack 配置文件 (.env)',
      buttonLabel: '选择配置文件',
      defaultPath,
      properties: ['openFile', 'showHiddenFiles'],
    };
    const mainWindow = container.windowTray.getMainWindow();
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);

    if (res.canceled || res.filePaths.length === 0 || !res.filePaths[0]) {
      return { canceled: true };
    }
    return {
      canceled: false,
      filePath: formatDisplayHomePath(res.filePaths[0]),
    };
  });
}
