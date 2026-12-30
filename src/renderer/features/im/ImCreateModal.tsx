import { memo, useCallback, useState, type FormEvent, type ReactElement } from 'react';
import type {
  LocalImBackend,
  LocalImCreateChatInput,
  LocalImCreateTopicInput,
  LocalImEffort,
  LocalImStatus,
} from '../../../shared/local-im-types';
import { SpacefoldButton, SpacefoldModal, SpacefoldSelect } from '../../components/ui';
import { IM_ILLUSTRATED_GLYPH_PRESETS, ImAvatar } from './ImAvatar';
import { IM_BACKEND_LABELS, IM_EFFORT_LABELS } from './im-ui-utils';

export type ImCreateModalMode =
  | { readonly kind: 'chat' }
  | { readonly kind: 'topic'; readonly chatId: string; readonly forumTitle: string };

export interface ImCreateModalProps {
  readonly mode: ImCreateModalMode;
  readonly status: LocalImStatus | null;
  readonly busy: boolean;
  readonly onCreateChat: (input: LocalImCreateChatInput) => Promise<boolean>;
  readonly onCreateTopic: (input: LocalImCreateTopicInput) => Promise<boolean>;
  readonly onClose: () => void;
}

const SYMBOL_GLYPH_PRESETS = ['✦', '⌘', '◈', '⚡'] as const;
const EFFORT_OPTIONS: readonly LocalImEffort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export const ImCreateModal = memo(function ImCreateModal({
  mode,
  status,
  busy,
  onCreateChat,
  onCreateTopic,
  onClose,
}: ImCreateModalProps): ReactElement {
  const [chatKind, setChatKind] = useState<'dm' | 'forum'>('dm');
  const [title, setTitle] = useState('');
  const [subtitle, setSubtitle] = useState('');
  const [glyph, setGlyph] = useState<string>(IM_ILLUSTRATED_GLYPH_PRESETS[0]?.value ?? 'mascot');
  const [backend, setBackend] = useState<LocalImBackend>(status?.defaultBackend ?? 'antigravity');
  const [model, setModel] = useState(status?.defaultModel ?? '');
  const [effort, setEffort] = useState<LocalImEffort>(status?.defaultEffort ?? 'medium');
  const [workspacePath, setWorkspacePath] = useState('');
  const [personaKey, setPersonaKey] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      const trimmedTitle = title.trim();
      if (!trimmedTitle) {
        setErrorMsg(mode.kind === 'topic' ? '请输入专题名称' : '请输入会话标题');
        return;
      }
      setErrorMsg(null);

      if (mode.kind === 'topic') {
        const ok = await onCreateTopic({
          chatId: mode.chatId,
          title: trimmedTitle,
          iconGlyph: glyph,
        });
        if (ok) {
          onClose();
        }
        return;
      }

      const input: LocalImCreateChatInput = {
        kind: chatKind,
        title: trimmedTitle,
        subtitle: subtitle.trim() || undefined,
        avatarGlyph: glyph,
        defaultBackend: backend,
        defaultModel: model.trim() || undefined,
        defaultEffort: effort,
        workspacePath: workspacePath.trim() || undefined,
        personaKey: personaKey.trim() || undefined,
      };
      const ok = await onCreateChat(input);
      if (ok) {
        onClose();
      }
    },
    [
      backend,
      chatKind,
      effort,
      glyph,
      mode,
      model,
      onClose,
      onCreateChat,
      onCreateTopic,
      personaKey,
      subtitle,
      title,
      workspacePath,
    ],
  );

  const modalTitle =
    mode.kind === 'topic' ? '新建 Forum 专题' : '新建 Agent 会话';
  const modalSubtitle =
    mode.kind === 'topic'
      ? `所属群组：${mode.forumTitle} · 独立会话上下文`
      : '创建独立助手私聊（DM）或支持多专题隔离的 Forum 群组';

  return (
    <SpacefoldModal
      title={modalTitle}
      subtitle={modalSubtitle}
      busy={busy}
      onClose={onClose}
      maxWidthClass="max-w-lg"
      footer={
        <>
          <SpacefoldButton variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            取消
          </SpacefoldButton>
          <SpacefoldButton
            variant="primary"
            size="sm"
            icon="plus"
            loading={busy}
            type="submit"
            form="im-create-form"
          >
            {mode.kind === 'topic' ? '创建专题' : chatKind === 'forum' ? '创建专题群组' : '创建助手对话'}
          </SpacefoldButton>
        </>
      }
    >
      <form id="im-create-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        {mode.kind === 'chat' ? (
          <div className="space-y-1.5">
            <label className="text-[11px] font-medium text-sf-muted">会话类型</label>
            <div role="radiogroup" aria-label="会话类型" className="grid grid-cols-2 gap-2">
              <button
                type="button"
                role="radio"
                aria-checked={chatKind === 'dm'}
                disabled={busy}
                onClick={() => setChatKind('dm')}
                className={`rounded-xl border px-3 py-2.5 text-left transition-colors duration-150 ${
                  chatKind === 'dm'
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                    : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                }`}
              >
                <p className="text-xs font-semibold">独立助手对话 (DM)</p>
                <p className="mt-0.5 text-[10.5px] text-sf-muted">单一持久化上下文，适合日常问答与专项助手</p>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={chatKind === 'forum'}
                disabled={busy}
                onClick={() => setChatKind('forum')}
                className={`rounded-xl border px-3 py-2.5 text-left transition-colors duration-150 ${
                  chatKind === 'forum'
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                    : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                }`}
              >
                <p className="text-xs font-semibold">多专题群组 (Forum)</p>
                <p className="mt-0.5 text-[10.5px] text-sf-muted">按项目分组，内部可创建多个隔离 Topic 线程</p>
              </button>
            </div>
          </div>
        ) : null}

        {/* Title & Glyph */}
        <div className="space-y-1.5">
          <label htmlFor="im-create-title" className="text-[11px] font-medium text-sf-muted">
            {mode.kind === 'topic' ? '专题名称' : '标题'} <span className="text-sf-crimson">*</span>
          </label>
          <input
            id="im-create-title"
            type="text"
            autoFocus
            value={title}
            maxLength={120}
            disabled={busy}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={
              mode.kind === 'topic'
                ? '例如：登录鉴权重构 / 性能排查'
                : chatKind === 'forum'
                  ? '例如：Spacefold 研发组'
                  : '例如：代码架构师 / 英文润色助手'
            }
            className="sf-input w-full rounded-xl px-3 py-2 text-xs"
          />
        </div>

        <div className="space-y-1.5">
          <span className="text-[11px] font-medium text-sf-muted">标识图标</span>
          <div className="flex flex-wrap gap-1.5">
            {IM_ILLUSTRATED_GLYPH_PRESETS.map((preset) => (
              <button
                key={preset.value}
                type="button"
                aria-label={preset.label}
                aria-pressed={glyph === preset.value}
                disabled={busy}
                title={preset.label}
                onClick={() => setGlyph(preset.value)}
                className={`flex h-9 w-9 items-center justify-center overflow-hidden rounded-xl border p-0.5 transition-all ${
                  glyph === preset.value
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft ring-2 ring-sf-accent/45'
                    : 'border-[var(--sf-border-subtle)] bg-sf-recessed opacity-85 hover:opacity-100'
                }`}
              >
                <ImAvatar
                  glyphOverride={preset.value}
                  size="sm"
                  className="pointer-events-none !h-full !w-full"
                />
              </button>
            ))}
            {SYMBOL_GLYPH_PRESETS.map((item) => (
              <button
                key={item}
                type="button"
                aria-pressed={glyph === item}
                disabled={busy}
                title={item}
                onClick={() => setGlyph(item)}
                className={`flex h-9 w-9 items-center justify-center overflow-hidden rounded-xl border text-sm transition-colors ${
                  glyph === item
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text ring-2 ring-sf-accent/45'
                    : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                }`}
              >
                {item}
              </button>
            ))}
          </div>
        </div>

        {mode.kind === 'chat' ? (
          <>
            <div className="space-y-1.5">
              <label htmlFor="im-create-subtitle" className="text-[11px] font-medium text-sf-muted">
                副标题 / 描述（可选）
              </label>
              <input
                id="im-create-subtitle"
                type="text"
                value={subtitle}
                maxLength={240}
                disabled={busy}
                onChange={(e) => setSubtitle(e.target.value)}
                placeholder="简短说明该助手或项目的职责"
                className="sf-input w-full rounded-xl px-3 py-2 text-xs"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label htmlFor="im-create-backend" className="text-[11px] font-medium text-sf-muted">
                  默认后端
                </label>
                <SpacefoldSelect
                  id="im-create-backend"
                  ariaLabel="默认后端"
                  value={backend}
                  disabled={busy}
                  variant="field"
                  align="left"
                  options={[
                    { value: 'antigravity', label: IM_BACKEND_LABELS.antigravity },
                    { value: 'codex', label: IM_BACKEND_LABELS.codex },
                  ]}
                  onChange={setBackend}
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="im-create-effort" className="text-[11px] font-medium text-sf-muted">
                  默认思考深度
                </label>
                <SpacefoldSelect
                  id="im-create-effort"
                  ariaLabel="默认思考深度"
                  value={effort}
                  disabled={busy}
                  variant="field"
                  align="right"
                  options={EFFORT_OPTIONS.map((opt) => ({
                    value: opt,
                    label: `${IM_EFFORT_LABELS[opt]} (${opt})`,
                  }))}
                  onChange={setEffort}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label htmlFor="im-create-model" className="text-[11px] font-medium text-sf-muted">
                  默认模型标识（可选）
                </label>
                <input
                  id="im-create-model"
                  type="text"
                  value={model}
                  disabled={busy}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="留空继承引擎默认"
                  className="sf-input w-full rounded-xl px-3 py-2 font-mono text-xs"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="im-create-persona" className="text-[11px] font-medium text-sf-muted">
                  Persona 人设（可选）
                </label>
                <input
                  id="im-create-persona"
                  type="text"
                  value={personaKey}
                  disabled={busy}
                  onChange={(e) => setPersonaKey(e.target.value)}
                  placeholder="例如：architect / reviewer"
                  className="sf-input w-full rounded-xl px-3 py-2 font-mono text-xs"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="im-create-workspace" className="text-[11px] font-medium text-sf-muted">
                工作区路径（可选）
              </label>
              <input
                id="im-create-workspace"
                type="text"
                value={workspacePath}
                disabled={busy}
                onChange={(e) => setWorkspacePath(e.target.value)}
                placeholder="例如：~/Github/my-project"
                className="sf-input w-full rounded-xl px-3 py-2 font-mono text-xs"
              />
            </div>
          </>
        ) : null}

        {errorMsg ? (
          <p role="alert" className="rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson">
            {errorMsg}
          </p>
        ) : null}
      </form>
    </SpacefoldModal>
  );
});
