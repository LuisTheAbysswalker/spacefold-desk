import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import {
  DEFAULT_SLACK_AGY_EFFORT,
  DEFAULT_SLACK_AGY_MODEL,
  DEFAULT_SLACK_ENV_DISPLAY_PATH,
  clampAgyEffortForModel,
  formatAgyModelEffortSummary,
  stripAgyEffortSuffix,
  type AgyEffortLevel,
  type SlackSyncHours,
} from '../../../../shared/constants';
import type {
  PickSlackEnvFileResult,
  SlackAgyConfigInput,
  SlackDoctorResult,
  SlackListenerState,
  SlackPreferencesPatch,
} from '../../../../shared/types';
import {
  CosmicIcon,
  GlassCard,
  SpacefoldButton,
  StatusPill,
} from '../../../components/ui';
import { getErrorMessage } from '../../../lib/bridge';
import { assertNever, type AsyncState } from '../../../lib/exhaustive';
import { AgyModelEffortPicker } from '../../slack/AgyModelEffortPicker';
import { SlackDoctorPanel } from '../../slack/SlackDoctorPanel';
import { SlackSyncHoursControl } from '../../slack/SlackSyncHoursControl';

type DoctorSliceState = AsyncState<SlackDoctorResult> | { readonly status: 'idle' };

interface LocalDoctorSnapshot {
  readonly state: DoctorSliceState;
  readonly checkedAt: number | null;
}

export interface SlackSettingsSectionProps {
  readonly slackEnvPath: string;
  readonly slackSyncHours: SlackSyncHours;
  readonly slackAgyModel: string;
  readonly slackAgyEffort: AgyEffortLevel;
  readonly slackAgyStylePrompt?: string;
  readonly slackMutedChannelIds?: readonly string[];
  readonly slackMutedChannelNames?: Readonly<Record<string, string>>;
  readonly slackMutedBotIds?: readonly string[];
  readonly slackAllowedBotIds?: readonly string[];
  readonly slackNotifyDmOnly?: boolean;
  readonly slackDndStart?: string;
  readonly slackDndEnd?: string;
  readonly slackListenerState: SlackListenerState;
  readonly slackDoctorState?: DoctorSliceState;
  readonly slackDoctorCheckedAt?: number | null;
  readonly onRunSlackDoctor: () => Promise<SlackDoctorResult>;
  readonly onSaveSlackEnvPath: (envPath: string) => Promise<void>;
  readonly onPickSlackEnvFile: () => Promise<PickSlackEnvFileResult>;
  readonly onChangeSlackSyncHours?: (hours: SlackSyncHours) => Promise<void>;
  readonly onChangeSlackAgyConfig?: (input: SlackAgyConfigInput) => Promise<void>;
  readonly onUpdateSlackSettings?: (patch: SlackPreferencesPatch) => Promise<void>;
  readonly onOpenMobileSettings?: () => void;
}

const EMPTY_STRING_LIST: readonly string[] = [];
const EMPTY_STRING_MAP: Readonly<Record<string, string>> = {};
const DND_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function renderSlackHeaderBadge(state: SlackListenerState): ReactElement {
  switch (state.status) {
    case 'connected':
      return (
        <StatusPill tone="emerald" indicator="pulse">
          实时监听中 · {state.userLabel}
        </StatusPill>
      );
    case 'connecting':
      return (
        <StatusPill tone="amber" indicator="orb">
          连接中
        </StatusPill>
      );
    case 'paused_external_conflict':
      return (
        <StatusPill tone="amber" indicator="dot">
          外部监听冲突
        </StatusPill>
      );
    case 'unconfigured':
      return (
        <StatusPill tone="neutral" indicator="dot">
          未配置凭据
        </StatusPill>
      );
    case 'error':
      return (
        <StatusPill tone="crimson" indicator="dot">
          连接异常
        </StatusPill>
      );
    default:
      return assertNever(state, 'Unhandled SlackListenerState');
  }
}

export function SlackSettingsSection({
  slackEnvPath,
  slackSyncHours,
  slackAgyModel,
  slackAgyEffort,
  slackAgyStylePrompt = '',
  slackMutedChannelIds = EMPTY_STRING_LIST,
  slackMutedChannelNames = EMPTY_STRING_MAP,
  slackMutedBotIds = EMPTY_STRING_LIST,
  slackAllowedBotIds = EMPTY_STRING_LIST,
  slackNotifyDmOnly = false,
  slackDndStart = '',
  slackDndEnd = '',
  slackListenerState,
  slackDoctorState,
  slackDoctorCheckedAt,
  onRunSlackDoctor,
  onSaveSlackEnvPath,
  onPickSlackEnvFile,
  onChangeSlackSyncHours,
  onChangeSlackAgyConfig,
  onUpdateSlackSettings,
  onOpenMobileSettings,
}: SlackSettingsSectionProps): ReactElement {
  const isDoctorControlled = slackDoctorState !== undefined;
  const [localDoctor, setLocalDoctor] = useState<LocalDoctorSnapshot>({
    state: { status: 'idle' },
    checkedAt: null,
  });

  const doctorState: DoctorSliceState = isDoctorControlled
    ? slackDoctorState
    : localDoctor.state;
  const doctorCheckedAt: number | null = isDoctorControlled
    ? (slackDoctorCheckedAt ?? null)
    : localDoctor.checkedAt;

  const savedSlackEnvRaw = slackEnvPath.trim();
  const savedSlackEnvDisplay = savedSlackEnvRaw || DEFAULT_SLACK_ENV_DISPLAY_PATH;
  const [slackEnvDraft, setSlackEnvDraft] = useState<string>(savedSlackEnvDisplay);
  const [savingSlackEnv, setSavingSlackEnv] = useState<boolean>(false);
  const [pickingSlackEnv, setPickingSlackEnv] = useState<boolean>(false);
  const [savingAgyConfig, setSavingAgyConfig] = useState<boolean>(false);
  const savingAgyConfigRef = useRef<boolean>(false);

  // Personal AGY style memory & mute/bot/DND settings local states
  const [stylePromptDraft, setStylePromptDraft] = useState<string>(slackAgyStylePrompt);
  const [savingStylePrompt, setSavingStylePrompt] = useState<boolean>(false);
  const [stylePromptError, setStylePromptError] = useState<string | null>(null);
  const [mutedBotInput, setMutedBotInput] = useState<string>('');
  const [allowedBotInput, setAllowedBotInput] = useState<string>('');
  const [dndStartDraft, setDndStartDraft] = useState<string>(slackDndStart);
  const [dndEndDraft, setDndEndDraft] = useState<string>(slackDndEnd);
  const [savingFilterPrefs, setSavingFilterPrefs] = useState<boolean>(false);
  const [filterPrefsError, setFilterPrefsError] = useState<string | null>(null);

  useEffect(() => {
    setStylePromptDraft(slackAgyStylePrompt);
  }, [slackAgyStylePrompt]);

  useEffect(() => {
    setDndStartDraft(slackDndStart);
  }, [slackDndStart]);

  useEffect(() => {
    setDndEndDraft(slackDndEnd);
  }, [slackDndEnd]);

  const activeAgyModel = stripAgyEffortSuffix(slackAgyModel || DEFAULT_SLACK_AGY_MODEL);
  const activeAgyEffort = clampAgyEffortForModel(
    activeAgyModel,
    slackAgyEffort || DEFAULT_SLACK_AGY_EFFORT,
  );

  useEffect(() => {
    setSlackEnvDraft(slackEnvPath.trim() || DEFAULT_SLACK_ENV_DISPLAY_PATH);
  }, [slackEnvPath]);

  const handleRunDoctor = async (): Promise<void> => {
    if (!isDoctorControlled) {
      setLocalDoctor((prev) => ({ state: { status: 'loading' }, checkedAt: prev.checkedAt }));
    }
    try {
      const report = await onRunSlackDoctor();
      if (!isDoctorControlled) {
        setLocalDoctor({ state: { status: 'ready', data: report }, checkedAt: Date.now() });
      }
    } catch (error: unknown) {
      if (!isDoctorControlled) {
        setLocalDoctor((prev) => ({
          state: {
            status: 'error',
            message: getErrorMessage(error, 'Slack 收件箱诊断失败'),
          },
          checkedAt: prev.checkedAt,
        }));
      }
    }
  };

  const applySlackEnvPath = async (rawPath: string): Promise<void> => {
    if (savingSlackEnv) {
      return;
    }
    setSavingSlackEnv(true);
    try {
      await onSaveSlackEnvPath(rawPath);
      if (doctorState.status !== 'idle') {
        await handleRunDoctor();
      }
    } finally {
      setSavingSlackEnv(false);
    }
  };

  const handleSubmitSlackEnvPath = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void applySlackEnvPath(slackEnvDraft);
  };

  const handlePickSlackEnvFile = async (): Promise<void> => {
    if (pickingSlackEnv || savingSlackEnv) {
      return;
    }
    setPickingSlackEnv(true);
    try {
      const picked = await onPickSlackEnvFile();
      if (!picked.canceled) {
        setSlackEnvDraft(picked.filePath);
        await applySlackEnvPath(picked.filePath);
      }
    } finally {
      setPickingSlackEnv(false);
    }
  };

  const handleUpdateAgyConfig = useCallback(
    async (input: SlackAgyConfigInput): Promise<void> => {
      if (!onChangeSlackAgyConfig || savingAgyConfigRef.current) {
        return;
      }
      const clampedEffort = clampAgyEffortForModel(input.model, input.effort);
      savingAgyConfigRef.current = true;
      setSavingAgyConfig(true);
      try {
        await onChangeSlackAgyConfig({ model: input.model, effort: clampedEffort });
      } finally {
        savingAgyConfigRef.current = false;
        setSavingAgyConfig(false);
      }
    },
    [onChangeSlackAgyConfig],
  );

  const applySlackPatch = async (patch: SlackPreferencesPatch): Promise<boolean> => {
    if (!onUpdateSlackSettings || savingFilterPrefs) {
      return false;
    }
    setSavingFilterPrefs(true);
    setFilterPrefsError(null);
    try {
      await onUpdateSlackSettings(patch);
      return true;
    } catch (error: unknown) {
      setFilterPrefsError(getErrorMessage(error, '保存 Slack 偏好设置失败'));
      return false;
    } finally {
      setSavingFilterPrefs(false);
    }
  };

  const handleSaveStylePrompt = async (nextPrompt: string): Promise<boolean> => {
    if (!onUpdateSlackSettings || savingStylePrompt) {
      return false;
    }
    setSavingStylePrompt(true);
    setStylePromptError(null);
    try {
      await onUpdateSlackSettings({ slackAgyStylePrompt: nextPrompt.slice(0, 1000) });
      return true;
    } catch (error: unknown) {
      setStylePromptError(getErrorMessage(error, '保存个人回复风格失败'));
      return false;
    } finally {
      setSavingStylePrompt(false);
    }
  };

  const handleClearStylePrompt = async (): Promise<void> => {
    const ok = await handleSaveStylePrompt('');
    if (ok) {
      setStylePromptDraft('');
    }
  };

  const handleUnmuteChannel = (channelId: string): void => {
    const nextIds = slackMutedChannelIds.filter((id) => id !== channelId);
    const nextNames = { ...slackMutedChannelNames };
    delete nextNames[channelId];
    void applySlackPatch({
      slackMutedChannelIds: nextIds,
      slackMutedChannelNames: nextNames,
    });
  };

  const handleAddMutedBot = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const cleaned = mutedBotInput.trim();
    if (!cleaned || slackMutedBotIds.includes(cleaned)) {
      setMutedBotInput('');
      return;
    }
    const ok = await applySlackPatch({ slackMutedBotIds: [...slackMutedBotIds, cleaned] });
    if (ok) {
      setMutedBotInput('');
    }
  };

  const handleRemoveMutedBot = (botId: string): void => {
    void applySlackPatch({
      slackMutedBotIds: slackMutedBotIds.filter((id) => id !== botId),
    });
  };

  const handleAddAllowedBot = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const cleaned = allowedBotInput.trim();
    if (!cleaned || slackAllowedBotIds.includes(cleaned)) {
      setAllowedBotInput('');
      return;
    }
    const ok = await applySlackPatch({ slackAllowedBotIds: [...slackAllowedBotIds, cleaned] });
    if (ok) {
      setAllowedBotInput('');
    }
  };

  const handleRemoveAllowedBot = (botId: string): void => {
    void applySlackPatch({
      slackAllowedBotIds: slackAllowedBotIds.filter((id) => id !== botId),
    });
  };

  const handleCommitDndTime = async (
    field: 'slackDndStart' | 'slackDndEnd',
    value: string,
  ): Promise<void> => {
    const normalized = value.trim();
    const savedValue = field === 'slackDndStart' ? slackDndStart : slackDndEnd;
    if (normalized === savedValue) {
      return;
    }
    if (normalized !== '' && !DND_TIME_RE.test(normalized)) {
      setFilterPrefsError('免打扰时间格式须为 HH:MM');
      return;
    }
    await applySlackPatch({ [field]: normalized });
  };

  const handleClearDndWindow = async (): Promise<void> => {
    const ok = await applySlackPatch({ slackDndStart: '', slackDndEnd: '' });
    if (ok) {
      setDndStartDraft('');
      setDndEndDraft('');
    }
  };

  const isStylePromptDirty = stylePromptDraft !== slackAgyStylePrompt;

  const normalizedDraft = slackEnvDraft.trim();
  const normalizedSaved = savedSlackEnvDisplay.trim();
  const isCustomSlackPathSaved = savedSlackEnvRaw.length > 0;
  const isSlackDraftDirty = normalizedDraft !== normalizedSaved;

  return (
    <div className="space-y-4">
      {/* AGY Reply Assistant Model & Thinking Effort Config Card */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="pulsarOps" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">
                AGY 写作助手模型与思考深度
              </h2>
            </div>
            <StatusPill tone="neutral" indicator="none">
              {formatAgyModelEffortSummary(activeAgyModel, activeAgyEffort)}
            </StatusPill>
          </div>
        }
      >
        <div className="space-y-4">
          <AgyModelEffortPicker
            variant="cards"
            model={activeAgyModel}
            effort={activeAgyEffort}
            disabled={!onChangeSlackAgyConfig}
            saving={savingAgyConfig}
            onChange={handleUpdateAgyConfig}
          />

          {/* Personal AGY Reply Style Memory */}
          <GlassCard variant="recessed" padding="sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="sf-slack-agy-style" className="text-xs font-medium text-sf-text">
                个人回复风格记忆（AGY）
              </label>
              <span className="text-[10.5px] text-sf-muted sf-tabular">
                {stylePromptDraft.length} / 1000
              </span>
            </div>
            <textarea
              id="sf-slack-agy-style"
              rows={3}
              maxLength={1000}
              value={stylePromptDraft}
              disabled={!onUpdateSlackSettings || savingStylePrompt}
              onChange={(event) => setStylePromptDraft(event.target.value)}
              placeholder="例如：回复简短直接、优先中文、避免客套话、尽量给出明确时间点"
              className="mt-2 block w-full resize-y rounded-xl border border-[var(--sf-border)] bg-sf-surface px-3 py-2 text-xs leading-relaxed text-sf-text placeholder:text-sf-muted/70 transition focus:border-[var(--sf-border-strong)] focus:outline-none disabled:opacity-50"
            />
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] text-sf-muted">
                AGY 拟草稿、润色与翻译时会自动遵循此风格偏好（仅本地存储）。
              </p>
              <div className="flex items-center gap-1.5">
                {slackAgyStylePrompt.length > 0 ? (
                  <SpacefoldButton
                    variant="ghost"
                    size="xs"
                    disabled={!onUpdateSlackSettings || savingStylePrompt}
                    onClick={() => void handleClearStylePrompt()}
                  >
                    清空
                  </SpacefoldButton>
                ) : null}
                <SpacefoldButton
                  variant="primary"
                  size="xs"
                  icon="checkMark"
                  loading={savingStylePrompt}
                  disabled={!onUpdateSlackSettings || !isStylePromptDirty}
                  onClick={() => void handleSaveStylePrompt(stylePromptDraft)}
                >
                  保存风格
                </SpacefoldButton>
              </div>
            </div>
            {stylePromptError ? (
              <p role="alert" className="mt-2 text-[11px] text-sf-crimson">
                {stylePromptError}
              </p>
            ) : null}
          </GlassCard>
        </div>
      </GlassCard>

      {/* Channel Mute, Bot Filtering & Notification DND Card */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="snoozeClock" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">
                频道静音、Bot 过滤与通知免打扰
              </h2>
            </div>
            <StatusPill tone="neutral" indicator="none">
              {slackMutedChannelIds.length} 静音 · {slackMutedBotIds.length} 屏蔽 Bot
            </StatusPill>
          </div>
        }
      >
        <div className="space-y-3.5">
          {/* Muted Channels */}
          <GlassCard variant="recessed" padding="sm">
            <p className="text-xs font-medium text-sf-text">已静音频道</p>
            {slackMutedChannelIds.length === 0 ? (
              <p className="mt-1.5 text-[11px] text-sf-muted">
                暂无已静音频道（可在 Slack 收件箱消息头部一键「静音此频道」）。
              </p>
            ) : (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {slackMutedChannelIds.map((channelId) => {
                  const rawName = slackMutedChannelNames[channelId]?.trim() || channelId;
                  const displayName = rawName.startsWith('#') ? rawName : `#${rawName}`;
                  return (
                    <span
                      key={channelId}
                      title={`${displayName} (${channelId})`}
                      className="inline-flex items-center gap-1.5 rounded-full border border-[var(--sf-border)] bg-sf-surface px-2.5 py-0.5 text-[11px] text-sf-text"
                    >
                      <span>{displayName}</span>
                      <button
                        type="button"
                        disabled={!onUpdateSlackSettings || savingFilterPrefs}
                        aria-label={`解除静音 ${displayName}`}
                        onClick={() => handleUnmuteChannel(channelId)}
                        className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-sf-muted transition hover:text-sf-crimson disabled:opacity-40"
                      >
                        <CosmicIcon glyph="closeX" size={10} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
          </GlassCard>

          {/* Muted Bots & Allowed Bots */}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <GlassCard variant="recessed" padding="sm">
              <label htmlFor="sf-muted-bot-input" className="text-xs font-medium text-sf-text">
                屏蔽的 Bot IDs
              </label>
              <form onSubmit={(e) => void handleAddMutedBot(e)} className="mt-2 flex items-center gap-1.5">
                <input
                  id="sf-muted-bot-input"
                  type="text"
                  value={mutedBotInput}
                  disabled={!onUpdateSlackSettings || savingFilterPrefs}
                  onChange={(e) => setMutedBotInput(e.target.value)}
                  placeholder="如 B0123ABC"
                  spellCheck={false}
                  className="h-7 min-w-0 flex-1 rounded-lg border border-[var(--sf-border)] bg-sf-surface px-2.5 font-mono text-[11px] text-sf-text placeholder:text-sf-muted/65 focus:border-[var(--sf-border-strong)] focus:outline-none disabled:opacity-50"
                />
                <SpacefoldButton
                  type="submit"
                  variant="secondary"
                  size="xs"
                  disabled={!onUpdateSlackSettings || savingFilterPrefs || !mutedBotInput.trim()}
                >
                  添加
                </SpacefoldButton>
              </form>
              {slackMutedBotIds.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {slackMutedBotIds.map((botId) => (
                    <span
                      key={botId}
                      className="inline-flex items-center gap-1 rounded-full border border-[var(--sf-border)] bg-sf-surface px-2 py-0.5 font-mono text-[10.5px] text-sf-text"
                    >
                      <span>{botId}</span>
                      <button
                        type="button"
                        disabled={!onUpdateSlackSettings || savingFilterPrefs}
                        aria-label={`移除屏蔽 Bot ${botId}`}
                        onClick={() => handleRemoveMutedBot(botId)}
                        className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-sf-muted transition hover:text-sf-crimson disabled:opacity-40"
                      >
                        <CosmicIcon glyph="closeX" size={10} />
                      </button>
                    </span>
                  ))}
                </div>
              ) : (
                <p className="mt-1.5 text-[10.5px] text-sf-muted">未屏蔽任何 Bot。</p>
              )}
            </GlassCard>

            <GlassCard variant="recessed" padding="sm">
              <label htmlFor="sf-allowed-bot-input" className="text-xs font-medium text-sf-text">
                允许的 Bot IDs（白名单）
              </label>
              <form onSubmit={(e) => void handleAddAllowedBot(e)} className="mt-2 flex items-center gap-1.5">
                <input
                  id="sf-allowed-bot-input"
                  type="text"
                  value={allowedBotInput}
                  disabled={!onUpdateSlackSettings || savingFilterPrefs}
                  onChange={(e) => setAllowedBotInput(e.target.value)}
                  placeholder="如 B0999DEPLOY"
                  spellCheck={false}
                  className="h-7 min-w-0 flex-1 rounded-lg border border-[var(--sf-border)] bg-sf-surface px-2.5 font-mono text-[11px] text-sf-text placeholder:text-sf-muted/65 focus:border-[var(--sf-border-strong)] focus:outline-none disabled:opacity-50"
                />
                <SpacefoldButton
                  type="submit"
                  variant="secondary"
                  size="xs"
                  disabled={!onUpdateSlackSettings || savingFilterPrefs || !allowedBotInput.trim()}
                >
                  添加
                </SpacefoldButton>
              </form>
              {slackAllowedBotIds.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {slackAllowedBotIds.map((botId) => (
                    <span
                      key={botId}
                      className="inline-flex items-center gap-1 rounded-full border border-[var(--sf-border)] bg-sf-surface px-2 py-0.5 font-mono text-[10.5px] text-sf-text"
                    >
                      <span>{botId}</span>
                      <button
                        type="button"
                        disabled={!onUpdateSlackSettings || savingFilterPrefs}
                        aria-label={`移除允许 Bot ${botId}`}
                        onClick={() => handleRemoveAllowedBot(botId)}
                        className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-sf-muted transition hover:text-sf-crimson disabled:opacity-40"
                      >
                        <CosmicIcon glyph="closeX" size={10} />
                      </button>
                    </span>
                  ))}
                </div>
              ) : (
                <p className="mt-1.5 text-[10.5px] text-sf-muted">
                  默认仅放行 .env 白名单；在此可追加允许的 Bot。
                </p>
              )}
            </GlassCard>
          </div>

          {/* Notification Preferences & DND Window */}
          <GlassCard variant="recessed" padding="sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="inline-flex items-center gap-2 text-xs font-medium text-sf-text cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={slackNotifyDmOnly}
                  disabled={!onUpdateSlackSettings || savingFilterPrefs}
                  onChange={(e) =>
                    void applySlackPatch({ slackNotifyDmOnly: e.target.checked })
                  }
                  className="h-3.5 w-3.5 rounded border-sf-border accent-[var(--sf-accent)]"
                />
                <span>仅私信触发桌面通知</span>
              </label>

              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] text-sf-muted">免打扰时段</span>
                <input
                  type="time"
                  aria-label="免打扰开始时间"
                  value={dndStartDraft}
                  disabled={!onUpdateSlackSettings}
                  onChange={(e) => setDndStartDraft(e.target.value)}
                  onBlur={(e) => void handleCommitDndTime('slackDndStart', e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.currentTarget.blur();
                    }
                  }}
                  className="h-7 rounded-lg border border-[var(--sf-border)] bg-sf-surface px-2 font-mono text-[11px] text-sf-text focus:border-[var(--sf-border-strong)] focus:outline-none disabled:opacity-50"
                />
                <span className="text-[11px] text-sf-muted">至</span>
                <input
                  type="time"
                  aria-label="免打扰结束时间"
                  value={dndEndDraft}
                  disabled={!onUpdateSlackSettings}
                  onChange={(e) => setDndEndDraft(e.target.value)}
                  onBlur={(e) => void handleCommitDndTime('slackDndEnd', e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.currentTarget.blur();
                    }
                  }}
                  className="h-7 rounded-lg border border-[var(--sf-border)] bg-sf-surface px-2 font-mono text-[11px] text-sf-text focus:border-[var(--sf-border-strong)] focus:outline-none disabled:opacity-50"
                />
                {dndStartDraft || dndEndDraft || slackDndStart || slackDndEnd ? (
                  <SpacefoldButton
                    variant="ghost"
                    size="xs"
                    disabled={!onUpdateSlackSettings || savingFilterPrefs}
                    onClick={() => void handleClearDndWindow()}
                  >
                    清空免打扰
                  </SpacefoldButton>
                ) : null}
              </div>
            </div>
            <p className="mt-1.5 text-[11px] text-sf-muted">
              免打扰支持跨午夜时段（例如 22:00 至 08:30），编辑完成后移开焦点即自动保存；时段内仅静默系统弹窗，仍正常入库待办。
            </p>
            {filterPrefsError ? (
              <p role="alert" className="mt-2 text-[11px] text-sf-crimson">
                {filterPrefsError}
              </p>
            ) : null}
          </GlassCard>
        </div>
      </GlassCard>

      {/* Slack Inbox Config & Doctor Self-Check Card */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="slackInbox" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">Slack 凭据、同步与诊断</h2>
            </div>
            <div className="flex items-center gap-2">
              {renderSlackHeaderBadge(slackListenerState)}
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="pulsarOps"
                loading={doctorState.status === 'loading'}
                onClick={() => void handleRunDoctor()}
              >
                运行自检
              </SpacefoldButton>
            </div>
          </div>
        }
      >
        <div className="space-y-4">
          <GlassCard variant="recessed" padding="sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="sf-slack-env-path"
                className="text-xs font-medium text-sf-text"
              >
                凭据配置文件路径 (.env)
              </label>
              <StatusPill tone={isCustomSlackPathSaved ? 'amber' : 'neutral'} indicator="none">
                {isCustomSlackPathSaved ? '自定义路径' : '默认路径'}
              </StatusPill>
            </div>

            <form
              onSubmit={handleSubmitSlackEnvPath}
              className="mt-2.5 flex flex-wrap items-center gap-2"
            >
              <input
                id="sf-slack-env-path"
                type="text"
                value={slackEnvDraft}
                onChange={(event) => setSlackEnvDraft(event.target.value)}
                placeholder={DEFAULT_SLACK_ENV_DISPLAY_PATH}
                disabled={savingSlackEnv || pickingSlackEnv}
                spellCheck={false}
                autoComplete="off"
                className="min-w-[240px] flex-1 rounded-xl border border-[var(--sf-border)] bg-sf-surface px-3 py-1.5 font-mono text-xs text-sf-text placeholder:text-sf-muted/65 transition focus:border-[var(--sf-border-strong)] disabled:opacity-50"
              />
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="stellarVault"
                loading={pickingSlackEnv}
                disabled={savingSlackEnv}
                onClick={() => void handlePickSlackEnvFile()}
              >
                浏览…
              </SpacefoldButton>
              <SpacefoldButton
                type="submit"
                variant="primary"
                size="sm"
                icon="checkMark"
                loading={savingSlackEnv}
                disabled={!isSlackDraftDirty || pickingSlackEnv}
              >
                保存并重连
              </SpacefoldButton>
              {isCustomSlackPathSaved ? (
                <SpacefoldButton
                  variant="ghost"
                  size="sm"
                  icon="orbitalSync"
                  disabled={savingSlackEnv || pickingSlackEnv}
                  onClick={() => {
                    setSlackEnvDraft(DEFAULT_SLACK_ENV_DISPLAY_PATH);
                    void applySlackEnvPath('');
                  }}
                >
                  恢复默认
                </SpacefoldButton>
              ) : null}
            </form>

            <p className="mt-2 text-[11px] leading-relaxed text-sf-muted">
              默认读取{' '}
              <code className="font-mono text-sf-text">{DEFAULT_SLACK_ENV_DISPLAY_PATH}</code>，支持{' '}
              <code className="font-mono text-sf-text">~</code> 展开；保存后自动清空旧凭据缓存并重连 Socket Mode（不展示任何 Token）。
            </p>
          </GlassCard>

          {onChangeSlackSyncHours ? (
            <GlassCard variant="recessed" padding="sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-medium text-sf-text">默认补拉时长</p>
                  <p className="mt-0.5 text-[11px] text-sf-muted">
                    重连与手动同步时默认回溯的时间范围（自动跳过已回复会话）。
                  </p>
                </div>
                <SlackSyncHoursControl
                  value={slackSyncHours}
                  onChange={onChangeSlackSyncHours}
                  ariaLabel="默认补拉时长"
                  surface="surface"
                  size="md"
                />
              </div>
            </GlassCard>
          ) : null}

          <SlackDoctorPanel
            state={doctorState}
            checkedAt={doctorCheckedAt}
            onRunDoctor={handleRunDoctor}
          />
        </div>
      </GlassCard>

      {/* Lightweight pointer to dedicated Mobile Companion settings section */}
      {onOpenMobileSettings ? (
        <GlassCard variant="surface" padding="sm">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex min-w-0 items-center gap-2 text-xs text-sf-muted">
              <CosmicIcon glyph="deviceMobile" size={15} className="shrink-0 text-sf-muted" />
              <span className="truncate">
                移动端伴侣配对与已授权手机管理已移至独立的「手机联机」设置页。
              </span>
            </div>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="deviceMobile"
              onClick={onOpenMobileSettings}
            >
              去手机联机管理设备
            </SpacefoldButton>
          </div>
        </GlassCard>
      ) : null}
    </div>
  );
}
