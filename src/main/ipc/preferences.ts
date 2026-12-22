import { z } from 'zod';
import { IPC_CHANNELS } from '../../shared/ipc-channels';
import {
  SavePeerConfigInputSchema,
  SlackAgyConfigInputSchema,
  SlackEnvPathInputSchema,
  SlackPreferencesPatchSchema,
  SlackSyncHoursSchema,
  ThemeModeSchema,
  UpsertPortPresetInputSchema,
  type DeskPreferences,
} from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import { handleTrustedIpc } from './origin-guard';

const NonEmptyStringSchema = z.string().trim().min(1).max(256);
const FontSizeSchema = z.number().min(10).max(24);
const ShortcutStringSchema = z
  .string()
  .max(128, '快捷键配置过长')
  .refine((v) => !/[\0\r\n]/.test(v), '快捷键包含非法控制字符');

function parseIpcOrThrowClean<TOutput>(
  schema: z.ZodType<TOutput, z.ZodTypeDef, unknown>,
  raw: unknown,
  label: string,
): TOutput {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const pathPrefix = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    const detail = issue ? `${pathPrefix}${issue.message}` : 'invalid';
    throw new Error(`${label}参数无效 (${detail})`);
  }
  return parsed.data;
}

export function registerPreferencesIpc(container: MainServiceContainer): void {
  const { preferencesStore } = container;

  handleTrustedIpc(IPC_CHANNELS.PREFS_GET, async (): Promise<DeskPreferences> => {
    return preferencesStore.load();
  });

  handleTrustedIpc(
    IPC_CHANNELS.PREFS_SET_THEME,
    async (_ev, rawTheme: unknown): Promise<DeskPreferences> => {
      const theme = parseIpcOrThrowClean(ThemeModeSchema, rawTheme, '主题模式');
      const nextPrefs = await preferencesStore.setTheme(theme);
      container.windowTray.setTheme(nextPrefs.theme);
      return nextPrefs;
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.PREFS_SET_SSH_FONT_SIZE,
    async (_ev, rawSize: unknown): Promise<DeskPreferences> => {
      const size = parseIpcOrThrowClean(FontSizeSchema, rawSize, 'SSH 字号');
      return preferencesStore.setSshFontSize(size);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.PREFS_SET_VAULT_QUICK_ACCESS_SHORTCUT,
    async (_ev, rawShortcut: unknown): Promise<DeskPreferences> => {
      const shortcut = parseIpcOrThrowClean(
        ShortcutStringSchema,
        rawShortcut,
        '密码库快速访问快捷键',
      );
      return container.updateVaultQuickAccessShortcut(shortcut);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.PREFS_SET_SLACK_ENV_PATH,
    async (_ev, rawEnvPath: unknown): Promise<DeskPreferences> => {
      const envPath = parseIpcOrThrowClean(
        SlackEnvPathInputSchema,
        rawEnvPath,
        'Slack 配置文件路径',
      );
      const nextPrefs = await preferencesStore.setSlackEnvPath(envPath);
      container.configuredSlackEnvPath = nextPrefs.slackEnvPath;
      await container.initSlackRuntime(true);
      return nextPrefs;
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.PREFS_SET_SLACK_SYNC_HOURS,
    async (_ev, rawHours: unknown): Promise<DeskPreferences> => {
      const hours = parseIpcOrThrowClean(SlackSyncHoursSchema, rawHours, 'Slack 补拉时长');
      const nextPrefs = await preferencesStore.setSlackSyncHours(hours);
      container.configuredSlackSyncHours = nextPrefs.slackSyncHours;
      return nextPrefs;
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.PREFS_SET_SLACK_AGY_CONFIG,
    async (_ev, rawConfig: unknown): Promise<DeskPreferences> => {
      const config = parseIpcOrThrowClean(
        SlackAgyConfigInputSchema,
        rawConfig,
        'Slack AGY 模型配置',
      );
      return container.updateSlackAgyConfig(config);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.PREFS_UPDATE_SLACK_SETTINGS,
    async (_ev, rawPatch: unknown): Promise<DeskPreferences> => {
      const patch = parseIpcOrThrowClean(
        SlackPreferencesPatchSchema,
        rawPatch,
        'Slack 偏好设置',
      );
      return container.updateSlackSettings(patch);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.PREFS_SAVE_PEER_CONFIG,
    async (_ev, rawInput: unknown): Promise<DeskPreferences> => {
      const input = parseIpcOrThrowClean(SavePeerConfigInputSchema, rawInput, '节点配置');
      return preferencesStore.savePeerConfig(input);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.PREFS_UPSERT_PORT_PRESET,
    async (_ev, rawInput: unknown): Promise<DeskPreferences> => {
      const input = parseIpcOrThrowClean(UpsertPortPresetInputSchema, rawInput, '端口预设');
      return preferencesStore.upsertPortPreset(input);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.PREFS_DELETE_PORT_PRESET,
    async (_ev, rawId: unknown): Promise<DeskPreferences> => {
      const id = parseIpcOrThrowClean(NonEmptyStringSchema, rawId, '端口预设 ID');
      return preferencesStore.deletePortPreset(id);
    },
  );
}
