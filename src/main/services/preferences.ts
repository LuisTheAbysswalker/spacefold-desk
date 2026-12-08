import { copyFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_SLACK_ENV_DISPLAY_PATH,
  DeskPreferencesSchema,
  DesktopUpdateFeedUrlInputSchema,
  SavePeerConfigInputSchema,
  SlackAgyConfigInputSchema,
  SlackEnvPathInputSchema,
  SlackPreferencesPatchSchema,
  SlackSyncHoursSchema,
  ThemeModeSchema,
  UpsertPortPresetInputSchema,
  clampAgyEffortForModel,
  stripAgyEffortSuffix,
  type DeskPreferences,
  type SavePeerConfigInput,
  type SlackAgyConfigInput,
  type SlackPreferencesPatch,
  type SlackSyncHours,
  type ThemeMode,
  type UpsertPortPresetInput,
} from '../../shared/types';
import { isValidIpAddress, isValidSshUsername } from './net-validation';

const PREFERENCES_FILENAME = 'spacefold-desk.json';
const ShortcutInputSchema = z
  .string()
  .max(128, '快捷键配置过长')
  .refine((v) => !/[\0\r\n]/.test(v), '快捷键包含非法控制字符');

const RawRecordSchema = z.record(z.string(), z.unknown());

function recoverPreferencesPerField(rawObj: Record<string, unknown>): DeskPreferences {
  const shape = DeskPreferencesSchema.shape;
  const recovered: Record<string, unknown> = {};
  for (const [key, fieldSchema] of Object.entries(shape)) {
    if (Object.prototype.hasOwnProperty.call(rawObj, key)) {
      const fieldResult = fieldSchema.safeParse(rawObj[key]);
      if (fieldResult.success) {
        recovered[key] = fieldResult.data;
      }
    }
  }
  return DeskPreferencesSchema.parse(recovered);
}

export class PreferencesStore {
  private readonly filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private lastBackedUpCorruptRaw: string | null = null;

  constructor(baseDir: string) {
    this.filePath = join(baseDir, PREFERENCES_FILENAME);
  }

  get path(): string {
    return this.filePath;
  }

  async drainWrites(): Promise<void> {
    await this.writeQueue.catch(() => undefined);
  }

  private async backupCorruptFile(raw: string, moveOutOfWay: boolean): Promise<void> {
    if (this.lastBackedUpCorruptRaw === raw) {
      return;
    }
    this.lastBackedUpCorruptRaw = raw;
    const backupPath = `${this.filePath}.corrupt.${Date.now()}`;
    try {
      if (moveOutOfWay) {
        await rename(this.filePath, backupPath);
      } else {
        await copyFile(this.filePath, backupPath);
      }
    } catch {
      // Best-effort backup; never block recovery
    }
  }

  async load(): Promise<DeskPreferences> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (err: unknown) {
      if (isNodeErrno(err) && err.code === 'ENOENT') {
        return DeskPreferencesSchema.parse({});
      }
      return DeskPreferencesSchema.parse({});
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      // Corrupted JSON: back up the file and fall back to clean validated defaults
      await this.backupCorruptFile(raw, true);
      return DeskPreferencesSchema.parse({});
    }

    const parsed = DeskPreferencesSchema.safeParse(parsedJson);
    if (parsed.success) {
      return parsed.data;
    }

    const recordParsed = RawRecordSchema.safeParse(parsedJson);
    if (recordParsed.success) {
      // Partial schema corruption: back up original file and recover every valid field individually
      await this.backupCorruptFile(raw, false);
      return recoverPreferencesPerField(recordParsed.data);
    }

    await this.backupCorruptFile(raw, true);
    return DeskPreferencesSchema.parse({});
  }

  async update(mutator: (current: DeskPreferences) => DeskPreferences): Promise<DeskPreferences> {
    let result: DeskPreferences = DeskPreferencesSchema.parse({});
    await this.enqueueWrite(async () => {
      const current = await this.load();
      const candidate = mutator(current);
      const validated = DeskPreferencesSchema.parse(candidate);
      await this.writeAtomic(validated);
      result = validated;
    });
    return result;
  }

  private async writeAtomic(validated: DeskPreferences): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    const payload = `${JSON.stringify(validated, null, 2)}\n`;
    try {
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await rename(tmpPath, this.filePath);
    } catch (writeErr: unknown) {
      await unlink(tmpPath).catch(() => undefined);
      throw writeErr;
    }
  }

  async setTheme(theme: ThemeMode): Promise<DeskPreferences> {
    const validTheme = ThemeModeSchema.parse(theme);
    return this.update((prev) => ({ ...prev, theme: validTheme }));
  }

  async setSshFontSize(fontSize: number): Promise<DeskPreferences> {
    const clamped = Math.max(10, Math.min(24, Math.round(fontSize)));
    return this.update((prev) => ({ ...prev, sshFontSize: clamped }));
  }

  async setDesktopUpdateFeedUrl(rawUrl: string): Promise<DeskPreferences> {
    const cleaned = DesktopUpdateFeedUrlInputSchema.parse(rawUrl).trim();
    return this.update((prev) => ({ ...prev, desktopUpdateFeedUrl: cleaned }));
  }

  async setSlackEnvPath(envPath: string): Promise<DeskPreferences> {
    const validated = SlackEnvPathInputSchema.parse(envPath);
    const trimmed = validated.trim();
    const normalized =
      trimmed.length === 0 || trimmed === DEFAULT_SLACK_ENV_DISPLAY_PATH ? '' : trimmed;
    return this.update((prev) => ({ ...prev, slackEnvPath: normalized }));
  }

  async setSlackSyncHours(hours: SlackSyncHours): Promise<DeskPreferences> {
    const validated = SlackSyncHoursSchema.parse(hours);
    return this.update((prev) => ({ ...prev, slackSyncHours: validated }));
  }

  async setSlackAgyConfig(input: SlackAgyConfigInput): Promise<DeskPreferences> {
    const validated = SlackAgyConfigInputSchema.parse(input);
    const normalizedModel = stripAgyEffortSuffix(validated.model);
    const clampedEffort = clampAgyEffortForModel(normalizedModel, validated.effort);
    return this.update((prev) => ({
      ...prev,
      slackAgyModel: normalizedModel,
      slackAgyEffort: clampedEffort,
    }));
  }

  async updateSlackSettings(patch: SlackPreferencesPatch): Promise<DeskPreferences> {
    const validated = SlackPreferencesPatchSchema.parse(patch);
    return this.update((prev) => ({
      ...prev,
      ...(validated.slackAgyStylePrompt !== undefined
        ? { slackAgyStylePrompt: validated.slackAgyStylePrompt }
        : {}),
      ...(validated.slackMutedChannelIds !== undefined
        ? { slackMutedChannelIds: Array.from(new Set(validated.slackMutedChannelIds)) }
        : {}),
      ...(validated.slackMutedChannelNames !== undefined
        ? { slackMutedChannelNames: { ...validated.slackMutedChannelNames } }
        : {}),
      ...(validated.slackMutedBotIds !== undefined
        ? { slackMutedBotIds: Array.from(new Set(validated.slackMutedBotIds)) }
        : {}),
      ...(validated.slackAllowedBotIds !== undefined
        ? { slackAllowedBotIds: Array.from(new Set(validated.slackAllowedBotIds)) }
        : {}),
      ...(validated.slackNotifyDmOnly !== undefined
        ? { slackNotifyDmOnly: validated.slackNotifyDmOnly }
        : {}),
      ...(validated.slackDndStart !== undefined
        ? { slackDndStart: validated.slackDndStart }
        : {}),
      ...(validated.slackDndEnd !== undefined ? { slackDndEnd: validated.slackDndEnd } : {}),
    }));
  }

  async setMobileCompanionEnabled(enabled: boolean): Promise<DeskPreferences> {
    const validated = z.boolean().parse(enabled);
    return this.update((prev) => ({ ...prev, mobileCompanionEnabled: validated }));
  }

  async setSendClipboardShortcut(shortcut: string): Promise<DeskPreferences> {
    const validated = ShortcutInputSchema.parse(shortcut).trim();
    return this.update((prev) => ({ ...prev, sendClipboardShortcut: validated }));
  }

  async savePeerConfig(input: SavePeerConfigInput): Promise<DeskPreferences> {
    const parsed = SavePeerConfigInputSchema.parse(input);
    if (!isValidIpAddress(parsed.peerIp)) {
      throw new Error('Invalid peer IP address');
    }
    const trimmedUser = parsed.sshUser.trim();
    if (trimmedUser.length > 0 && !isValidSshUsername(trimmedUser)) {
      throw new Error('Invalid SSH username');
    }
    const trimmedAlias = parsed.alias.trim();
    return this.update((prev) => {
      const nextPeerConfigs = { ...prev.peerConfigs };
      if (trimmedAlias.length === 0 && trimmedUser.length === 0) {
        delete nextPeerConfigs[parsed.peerIp];
      } else {
        nextPeerConfigs[parsed.peerIp] = {
          alias: trimmedAlias,
          sshUser: trimmedUser,
        };
      }
      return {
        ...prev,
        peerConfigs: nextPeerConfigs,
      };
    });
  }

  async upsertPortPreset(input: UpsertPortPresetInput): Promise<DeskPreferences> {
    const parsed = UpsertPortPresetInputSchema.parse(input);
    if (!isValidIpAddress(parsed.peerIp)) {
      throw new Error('Invalid peer IP address');
    }
    return this.update((prev) => {
      const exists = prev.portPresets.some((item) => item.id === parsed.id);
      const nextPresets = exists
        ? prev.portPresets.map((item) => (item.id === parsed.id ? parsed : item))
        : [...prev.portPresets, parsed];
      return {
        ...prev,
        portPresets: nextPresets,
      };
    });
  }

  async deletePortPreset(presetId: string): Promise<DeskPreferences> {
    const trimmed = presetId.trim();
    if (trimmed.length === 0) {
      throw new Error('Preset ID is required');
    }
    return this.update((prev) => ({
      ...prev,
      portPresets: prev.portPresets.filter((item) => item.id !== trimmed),
    }));
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.catch(() => undefined);
    return run;
  }
}

function isNodeErrno(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}
