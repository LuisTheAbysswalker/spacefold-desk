import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  access,
  chmod,
  mkdir,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildEnrichedEnv, GH_CLI_AUTH_ENV_KEYS } from './env-utils';
import {
  VAULT_MAX_SYNC_BODY_BYTES,
  VaultEnvelopeSchema,
  VaultGitSyncConfigSchema,
  VaultGitSyncModeSchema,
  VaultTestGitRemoteInputSchema,
  VaultUpdateGitSyncConfigInputSchema,
  areRecoverySlotsEqual,
  createDefaultVaultGitSyncConfig,
  validateVaultGitBranch,
  validateVaultGitFileName,
  validateVaultGitRemoteUrl,
  type VaultConflictKind,
  type VaultEncryptedEntry,
  type VaultEnvelope,
  type VaultGitSyncConfig,
  type VaultGitSyncMode,
  type VaultGitSyncResult,
  type VaultSyncResult,
  type VaultTestGitRemoteInput,
  type VaultTestGitRemoteResult,
  type VaultUpdateGitSyncConfigInput,
} from '../../shared/vault-types';

export const VAULT_GIT_SYNC_CONFIG_FILENAME = 'password-vault-git-sync.json';
export const VAULT_GIT_SYNC_REPO_DIRNAME = 'vault-git-sync-repo';

const DEFAULT_DEBOUNCE_MS = 5_000;
const DEFAULT_STARTUP_DELAY_MS = 3_000;
const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_TEST_REMOTE_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const GIT_COMMIT_AUTHOR_NAME = 'Spacefold Vault';
const GIT_COMMIT_AUTHOR_EMAIL = 'vault@spacefold.local';

export interface VaultGitSyncPasswordVaultLike {
  getEnvelope(): VaultEnvelope | null;
  syncEnvelope(
    incoming: VaultEnvelope | null,
    options?: { readonly replace?: boolean },
  ): Promise<VaultSyncResult>;
}

export interface VaultGitSyncServiceOptions {
  readonly userDataPath: string;
  readonly passwordVault: VaultGitSyncPasswordVaultLike;
  readonly onStatusChanged?: (gitSync: VaultGitSyncConfig) => void;
  readonly debounceMs?: number;
  readonly startupDelayMs?: number;
  readonly gitTimeoutMs?: number;
  readonly now?: () => number;
  readonly allowLocalRemoteForTest?: boolean;
}

class GitExecError extends Error {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly killed: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly errnoCode: string | null;

  constructor(params: {
    readonly message: string;
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly killed: boolean;
    readonly stdout: string;
    readonly stderr: string;
    readonly errnoCode: string | null;
  }) {
    super(params.message);
    this.name = 'GitExecError';
    this.exitCode = params.exitCode;
    this.signal = params.signal;
    this.killed = params.killed;
    this.stdout = params.stdout;
    this.stderr = params.stderr;
    this.errnoCode = params.errnoCode;
  }
}

interface GitExecResult {
  readonly stdout: string;
  readonly stderr: string;
}

function buildGitEnv(): NodeJS.ProcessEnv {
  const existingSsh = process.env.GIT_SSH_COMMAND;
  return buildEnrichedEnv(homedir(), {
    stripSecrets: true,
    preserveKeys: GH_CLI_AUTH_ENV_KEYS,
    extra: {
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GIT_SSH_COMMAND:
        existingSsh && existingSsh.trim().length > 0
          ? existingSsh
          : 'ssh -o BatchMode=yes -o ConnectTimeout=10',
    },
  });
}

function execGit(
  args: readonly string[],
  options: { readonly cwd?: string; readonly timeoutMs: number },
): Promise<GitExecResult> {
  return new Promise<GitExecResult>((resolve, reject) => {
    execFile(
      'git',
      [...args],
      {
        cwd: options.cwd,
        env: buildGitEnv(),
        timeout: options.timeoutMs,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        windowsHide: true,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (!err) {
          resolve({ stdout: outStr, stderr: errStr });
          return;
        }
        const exitCode = typeof err.code === 'number' ? err.code : null;
        const errnoCode = typeof err.code === 'string' ? err.code : null;
        reject(
          new GitExecError({
            message: err.message,
            exitCode,
            signal: err.signal ?? null,
            killed: Boolean(err.killed),
            stdout: outStr,
            stderr: errStr,
            errnoCode,
          }),
        );
      },
    );
  });
}

function sanitizeErrorSnippet(raw: string): string {
  const collapsed = raw
    .replace(/[\0-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (collapsed.length <= 220) {
    return collapsed;
  }
  return `${collapsed.slice(0, 220)}…`;
}

function classifyGitError(err: unknown): {
  readonly state: 'offline' | 'error';
  readonly message: string;
} {
  if (err instanceof GitExecError) {
    if (err.errnoCode === 'ENOENT') {
      return {
        state: 'error',
        message: '未检测到本机 git 命令行工具，请先安装 Xcode Command Line Tools 或 Git',
      };
    }
    const combined = `${err.stderr}\n${err.message}`;
    if (
      err.killed ||
      err.signal === 'SIGTERM' ||
      /could not resolve host|temporary failure in name resolution|connection refused|connection timed out|operation timed out|network is unreachable|no route to host|failed to connect|can't assign requested address|connection reset by peer|broken pipe|timed out|ssl_connect/i.test(
        combined,
      )
    ) {
      return {
        state: 'offline',
        message: '无法连接远端 Git 仓库（当前可能离线或网络超时），稍后会自动重试',
      };
    }
    if (
      /permission denied \(publickey|host key verification failed|publickey|identity file/i.test(
        combined,
      )
    ) {
      return {
        state: 'error',
        message:
          'Git SSH 鉴权失败：请确认本机 SSH 密钥已添加到 Git 服务商且已完成 known_hosts 信任',
      };
    }
    if (
      /terminal prompts disabled|could not read username|could not read password|authentication failed|invalid username or token|access denied|http basic: access denied|returned error: 401|returned error: 403/i.test(
        combined,
      )
    ) {
      return {
        state: 'error',
        message:
          'Git 仓库鉴权失败：请改用 SSH 密钥或在系统钥匙串中配置 Git 凭据助手（Spacefold 不会弹窗索要密码）',
      };
    }
    if (
      /repository not found|does not appear to be a git repository|could not read from remote repository/i.test(
        combined,
      )
    ) {
      return {
        state: 'error',
        message: '无法访问远端 Git 仓库：请检查仓库地址是否正确以及 SSH 密钥/私有仓库读写权限',
      };
    }
    const snippet = sanitizeErrorSnippet(err.stderr || err.message);
    return {
      state: 'error',
      message: snippet.length > 0 ? `Git 同步失败：${snippet}` : 'Git 同步失败',
    };
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return {
      state: 'error',
      message: sanitizeErrorSnippet(err.message),
    };
  }
  return {
    state: 'error',
    message: 'Git 同步过程中发生未知错误',
  };
}

function isMissingRemoteRefError(err: unknown): boolean {
  if (!(err instanceof GitExecError)) {
    return false;
  }
  return /couldn't find remote ref|no matching remote head/i.test(err.stderr);
}

function isNonFastForwardPushError(err: unknown): boolean {
  if (!(err instanceof GitExecError)) {
    return false;
  }
  return /non-fast-forward|fetch first|\[rejected\]|failed to push some refs/i.test(err.stderr);
}

function buildStrictGitignore(fileName: string): string {
  return `*\n!.gitignore\n!${fileName}\n`;
}

function serializeEnvelopeCanonical(envelope: VaultEnvelope): string {
  return `${JSON.stringify(envelope, null, 2)}\n`;
}

function areEncryptedEntriesEqual(a: VaultEncryptedEntry, b: VaultEncryptedEntry): boolean {
  return (
    a.id === b.id &&
    a.updatedAt === b.updatedAt &&
    a.deletedAt === b.deletedAt &&
    a.iv === b.iv &&
    a.ciphertext === b.ciphertext
  );
}

/**
 * Compares the semantic E2EE vault state (crypto envelope headers + all encrypted entries / tombstones).
 * Ignores pure local metadata bumps (`revision` / `updatedAt`) when entries and key material are
 * identical, preventing ping-pong pushes across devices after pure LWW pulls.
 */
function envelopesHaveSameContent(a: VaultEnvelope, b: VaultEnvelope): boolean {
  if (
    a.schemaVersion !== b.schemaVersion ||
    a.vaultId !== b.vaultId ||
    a.keyEpoch !== b.keyEpoch ||
    a.kdf.alg !== b.kdf.alg ||
    a.kdf.iterations !== b.kdf.iterations ||
    a.kdf.salt !== b.kdf.salt ||
    a.keyCheck.iv !== b.keyCheck.iv ||
    a.keyCheck.ciphertext !== b.keyCheck.ciphertext ||
    !areRecoverySlotsEqual(a.recoverySlot, b.recoverySlot) ||
    a.entries.length !== b.entries.length
  ) {
    return false;
  }
  const mapA = new Map<string, VaultEncryptedEntry>();
  for (const entry of a.entries) {
    mapA.set(entry.id, entry);
  }
  if (mapA.size !== b.entries.length) {
    return false;
  }
  for (const entryB of b.entries) {
    const entryA = mapA.get(entryB.id);
    if (!entryA || !areEncryptedEntriesEqual(entryA, entryB)) {
      return false;
    }
  }
  return true;
}

async function writeFileAtomic0600(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, targetPath);
  } catch (err: unknown) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

interface RemoteBranchSnapshot {
  readonly remoteExists: boolean;
  readonly remoteHeadSha: string | null;
  readonly remoteEnvelope: VaultEnvelope | null;
}

export class VaultGitSyncService {
  private readonly configPath: string;
  private readonly repoDir: string;
  private readonly passwordVault: VaultGitSyncPasswordVaultLike;
  private readonly onStatusChanged?: (gitSync: VaultGitSyncConfig) => void;
  private readonly debounceMs: number;
  private readonly startupDelayMs: number;
  private readonly gitTimeoutMs: number;
  private readonly now: () => number;
  private readonly allowLocalRemoteForTest: boolean;

  private config: VaultGitSyncConfig = createDefaultVaultGitSyncConfig();
  private opQueue: Promise<void> = Promise.resolve();
  private suppressLocalChangeDepth = 0;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private disposed = false;

  constructor(options: VaultGitSyncServiceOptions) {
    this.configPath = join(options.userDataPath, VAULT_GIT_SYNC_CONFIG_FILENAME);
    this.repoDir = join(options.userDataPath, VAULT_GIT_SYNC_REPO_DIRNAME);
    this.passwordVault = options.passwordVault;
    this.onStatusChanged = options.onStatusChanged;
    this.debounceMs = Math.max(0, Math.floor(options.debounceMs ?? DEFAULT_DEBOUNCE_MS));
    this.startupDelayMs = Math.max(0, Math.floor(options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS));
    this.gitTimeoutMs = Math.max(1_000, Math.floor(options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS));
    this.now = options.now ?? (() => Date.now());
    this.allowLocalRemoteForTest = options.allowLocalRemoteForTest === true;

    this.loadConfigSync();
  }

  get configFilePath(): string {
    return this.configPath;
  }

  get localRepoDir(): string {
    return this.repoDir;
  }

  getStatus(): VaultGitSyncConfig {
    return { ...this.config };
  }

  start(): void {
    if (this.disposed) {
      return;
    }
    this.started = true;
    this.scheduleStartupPull();
    this.armPollTimer();
  }

  handleSystemResume(): void {
    if (this.disposed || !this.started) {
      return;
    }
    if (
      this.config.enabled &&
      this.config.remoteUrl !== null &&
      this.config.lastSyncState !== 'conflict'
    ) {
      this.scheduleStartupPull();
    }
  }

  notifyLocalVaultChanged(): void {
    if (this.disposed || this.suppressLocalChangeDepth > 0) {
      return;
    }
    if (
      !this.config.enabled ||
      !this.config.autoSync ||
      this.config.remoteUrl === null ||
      this.config.lastSyncState === 'conflict'
    ) {
      return;
    }
    this.clearDebounceTimer();
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.disposed) {
        return;
      }
      void this.syncNow('sync', 'auto').catch(() => undefined);
    }, this.debounceMs);
    this.debounceTimer.unref();
  }

  async updateConfig(rawInput: VaultUpdateGitSyncConfigInput): Promise<VaultGitSyncConfig> {
    const parsed = VaultUpdateGitSyncConfigInputSchema.parse(rawInput);

    let validatedRemoteUrl: string | null | undefined = undefined;
    if (parsed.remoteUrl !== undefined) {
      if (parsed.remoteUrl === null || parsed.remoteUrl.trim().length === 0) {
        validatedRemoteUrl = null;
      } else {
        const res = validateVaultGitRemoteUrl(parsed.remoteUrl, {
          allowLocalForTest: this.allowLocalRemoteForTest,
        });
        if (!res.ok) {
          throw new Error(res.message);
        }
        validatedRemoteUrl = res.url;
      }
    }

    let validatedBranch: string | undefined = undefined;
    if (parsed.branch !== undefined) {
      const res = validateVaultGitBranch(parsed.branch);
      if (!res.ok) {
        throw new Error(res.message);
      }
      validatedBranch = res.branch;
    }

    let validatedFileName: string | undefined = undefined;
    if (parsed.fileName !== undefined) {
      const res = validateVaultGitFileName(parsed.fileName);
      if (!res.ok) {
        throw new Error(res.message);
      }
      validatedFileName = res.fileName;
    }

    return this.enqueueOp(async () => {
      if (this.disposed) {
        throw new Error('Git 同步服务已关闭');
      }

      const nextRemoteUrl =
        validatedRemoteUrl !== undefined ? validatedRemoteUrl : this.config.remoteUrl;
      const nextBranch = validatedBranch ?? this.config.branch;
      const nextFileName = validatedFileName ?? this.config.fileName;
      const nextAutoSync = parsed.autoSync ?? this.config.autoSync;
      const nextPollMinutes = parsed.pollIntervalMinutes ?? this.config.pollIntervalMinutes;

      let nextEnabled = parsed.enabled !== undefined ? parsed.enabled : this.config.enabled;
      if (nextRemoteUrl === null && parsed.enabled === undefined) {
        nextEnabled = false;
      }
      if (nextEnabled && nextRemoteUrl === null) {
        throw new Error('请先填写有效的私有 Git 仓库地址后再启用同步');
      }

      const targetChanged =
        nextRemoteUrl !== this.config.remoteUrl ||
        nextBranch !== this.config.branch ||
        nextFileName !== this.config.fileName;

      const nextConfig: VaultGitSyncConfig = VaultGitSyncConfigSchema.parse({
        enabled: nextEnabled,
        remoteUrl: nextRemoteUrl,
        branch: nextBranch,
        fileName: nextFileName,
        autoSync: nextAutoSync,
        pollIntervalMinutes: nextPollMinutes,
        lastSyncAt: targetChanged ? null : this.config.lastSyncAt,
        lastPushCommit: targetChanged ? null : this.config.lastPushCommit,
        lastSyncState: targetChanged || !nextEnabled ? 'idle' : this.config.lastSyncState,
        lastSyncError: targetChanged || !nextEnabled ? null : this.config.lastSyncError,
        conflictKind: targetChanged ? null : this.config.conflictKind,
        conflictRemoteVaultId: targetChanged ? null : this.config.conflictRemoteVaultId,
        conflictRemoteKeyEpoch: targetChanged ? null : this.config.conflictRemoteKeyEpoch,
      });

      await this.persistConfigAtomic(nextConfig);
      this.config = nextConfig;
      if (!nextEnabled || nextRemoteUrl === null) {
        this.clearDebounceTimer();
      }
      this.armPollTimer();
      this.emitStatusChanged();
      return this.getStatus();
    });
  }

  async testRemote(rawInput: VaultTestGitRemoteInput): Promise<VaultTestGitRemoteResult> {
    const parsed = VaultTestGitRemoteInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        remoteReachable: false,
        branchExists: false,
        headSha: null,
        message: parsed.error.issues[0]?.message ?? '远端仓库测试参数无效',
      };
    }

    const urlCheck = validateVaultGitRemoteUrl(parsed.data.remoteUrl, {
      allowLocalForTest: this.allowLocalRemoteForTest,
    });
    if (!urlCheck.ok) {
      return {
        ok: false,
        remoteReachable: false,
        branchExists: false,
        headSha: null,
        message: urlCheck.message,
      };
    }

    const branchCheck = validateVaultGitBranch(parsed.data.branch);
    if (!branchCheck.ok) {
      return {
        ok: false,
        remoteReachable: false,
        branchExists: false,
        headSha: null,
        message: branchCheck.message,
      };
    }

    try {
      const refName = `refs/heads/${branchCheck.branch}`;
      const { stdout } = await execGit(['ls-remote', '--heads', '--', urlCheck.url, refName], {
        timeoutMs: Math.min(this.gitTimeoutMs, DEFAULT_TEST_REMOTE_TIMEOUT_MS),
      });
      const lines = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      let headSha: string | null = null;
      for (const line of lines) {
        const parts = line.split(/\s+/);
        const sha = parts[0] ?? '';
        const ref = parts[1] ?? '';
        if (ref === refName && /^[0-9a-f]{40,64}$/i.test(sha)) {
          headSha = sha;
          break;
        }
      }
      if (headSha) {
        return {
          ok: true,
          remoteReachable: true,
          branchExists: true,
          headSha,
          message: `连接成功，已检测到远端分支 ${branchCheck.branch}（${headSha.slice(0, 7)}）`,
        };
      }
      return {
        ok: true,
        remoteReachable: true,
        branchExists: false,
        headSha: null,
        message: `连接成功，远端分支 ${branchCheck.branch} 尚未创建（首次同步时将自动初始化）`,
      };
    } catch (err: unknown) {
      const classified = classifyGitError(err);
      return {
        ok: false,
        remoteReachable: false,
        branchExists: false,
        headSha: null,
        message: classified.message,
      };
    }
  }

  async syncNow(
    rawMode: VaultGitSyncMode = 'sync',
    trigger: 'manual' | 'auto' = 'manual',
  ): Promise<VaultGitSyncResult> {
    const mode = VaultGitSyncModeSchema.parse(rawMode);
    return this.enqueueOp(async () => {
      if (this.disposed) {
        return {
          ok: false,
          state: 'error',
          gitSync: this.getStatus(),
          message: 'Git 同步服务已关闭',
        };
      }

      if (trigger === 'auto') {
        if (
          !this.config.enabled ||
          this.config.remoteUrl === null ||
          this.config.lastSyncState === 'conflict'
        ) {
          return {
            ok: false,
            state: this.config.lastSyncState === 'conflict' ? 'conflict' : 'error',
            gitSync: this.getStatus(),
            message:
              this.config.lastSyncState === 'conflict'
                ? this.config.lastSyncError ?? '存在未解决的同步冲突，已暂停自动同步'
                : 'Git 自动同步未启用或尚未配置仓库地址',
          };
        }
      }

      const rawRemoteUrl = this.config.remoteUrl;
      if (!rawRemoteUrl) {
        return {
          ok: false,
          state: 'error',
          gitSync: this.getStatus(),
          message: '尚未配置私有 Git 仓库地址',
        };
      }

      const urlCheck = validateVaultGitRemoteUrl(rawRemoteUrl, {
        allowLocalForTest: this.allowLocalRemoteForTest,
      });
      if (!urlCheck.ok) {
        return this.failAndPersist('error', urlCheck.message);
      }

      const branchCheck = validateVaultGitBranch(this.config.branch);
      if (!branchCheck.ok) {
        return this.failAndPersist('error', branchCheck.message);
      }

      const fileCheck = validateVaultGitFileName(this.config.fileName);
      if (!fileCheck.ok) {
        return this.failAndPersist('error', fileCheck.message);
      }

      this.clearDebounceTimer();
      this.setTransientSyncingState();

      try {
        return await this.executeSyncCycle({
          mode,
          remoteUrl: urlCheck.url,
          branch: branchCheck.branch,
          fileName: fileCheck.fileName,
        });
      } catch (err: unknown) {
        const classified = classifyGitError(err);
        return this.failAndPersist(classified.state, classified.message);
      }
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.started = false;
    this.clearStartupTimer();
    this.clearDebounceTimer();
    this.clearPollTimer();
    while (true) {
      const current = this.opQueue;
      await current.catch(() => undefined);
      if (this.opQueue === current) {
        break;
      }
    }
  }

  private async executeSyncCycle(params: {
    readonly mode: VaultGitSyncMode;
    readonly remoteUrl: string;
    readonly branch: string;
    readonly fileName: string;
  }): Promise<VaultGitSyncResult> {
    const { mode, remoteUrl, branch, fileName } = params;
    await this.ensureLocalMirrorRepo(remoteUrl);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const remoteSnap = await this.fetchRemoteState({
        branch,
        fileName,
        parseRemoteEnvelope: mode !== 'replace_remote',
      });

      const localBefore = this.passwordVault.getEnvelope();
      let mergedEnvelope: VaultEnvelope | null = null;
      let pulled = false;
      let replaced = false;

      if (mode === 'replace_remote') {
        if (!localBefore) {
          return this.failAndPersist('error', '本机密码库尚未初始化，无法覆盖云端仓库');
        }
        mergedEnvelope = localBefore;
        pulled = false;
        replaced = true;
      } else if (mode === 'adopt_remote') {
        if (!remoteSnap.remoteEnvelope) {
          return this.failAndPersist(
            'error',
            `远端分支 ${branch} 中未找到有效密文文件 ${fileName}，无法采用云端库`,
          );
        }
        const adoptRes = await this.syncLocalVaultSuppressed(remoteSnap.remoteEnvelope, {
          replace: true,
        });
        if (!adoptRes.ok) {
          return this.failAndPersist('error', adoptRes.message);
        }
        mergedEnvelope = adoptRes.envelope;
        pulled = true;
        replaced = true;
      } else {
        // Standard two-way E2EE LWW sync
        const syncRes = await this.syncLocalVaultSuppressed(remoteSnap.remoteEnvelope, {
          replace: false,
        });
        if (syncRes.ok) {
          mergedEnvelope = syncRes.envelope;
          pulled = syncRes.merged;
          replaced = syncRes.replaced;
        } else if ('conflict' in syncRes) {
          if (syncRes.conflict === 'vault_id_mismatch') {
            return this.failConflictAndPersist({
              kind: 'vault_id_mismatch',
              remoteVaultId: remoteSnap.remoteEnvelope?.vaultId ?? null,
              remoteKeyEpoch: remoteSnap.remoteEnvelope?.keyEpoch ?? null,
              message:
                '检测到远端与本机密码库标识不一致（vaultId 不匹配），已停止同步以避免覆盖。请选择采用云端库或推送本机库覆盖。',
            });
          }

          // vault_key_epoch_stale: allow clean local key rotation push ONLY when remote HEAD is
          // byte-for-byte the exact commit we already synced before rotating master password.
          const isCleanLocalKeyRotation =
            remoteSnap.remoteExists &&
            remoteSnap.remoteHeadSha !== null &&
            this.config.lastPushCommit !== null &&
            remoteSnap.remoteHeadSha === this.config.lastPushCommit &&
            remoteSnap.remoteEnvelope !== null &&
            localBefore !== null &&
            remoteSnap.remoteEnvelope.vaultId === localBefore.vaultId &&
            remoteSnap.remoteEnvelope.keyEpoch < localBefore.keyEpoch;

          if (isCleanLocalKeyRotation) {
            mergedEnvelope = localBefore;
            pulled = false;
            replaced = false;
          } else {
            return this.failConflictAndPersist({
              kind: 'vault_key_epoch_stale',
              remoteVaultId: remoteSnap.remoteEnvelope?.vaultId ?? null,
              remoteKeyEpoch: remoteSnap.remoteEnvelope?.keyEpoch ?? null,
              message:
                '检测到远端仓库包含旧密钥纪元的未合并变更，为防止丢失数据已中止自动推送。请手动确认采用云端库或以本机库覆盖云端。',
            });
          }
        } else {
          return this.failAndPersist('error', syncRes.message);
        }
      }

      if (mergedEnvelope === null) {
        return this.succeedAndPersist({
          pulled: false,
          pushed: false,
          merged: false,
          replaced: false,
          commitSha: remoteSnap.remoteHeadSha,
          message: '远端仓库当前为空，本机密码库尚未初始化',
        });
      }

      const needsPush =
        !remoteSnap.remoteExists ||
        remoteSnap.remoteEnvelope === null ||
        mode === 'replace_remote' ||
        !envelopesHaveSameContent(mergedEnvelope, remoteSnap.remoteEnvelope);

      if (!needsPush) {
        return this.succeedAndPersist({
          pulled,
          pushed: false,
          merged: pulled,
          replaced,
          commitSha: remoteSnap.remoteHeadSha,
          message: replaced
            ? '已采用云端加密密码库并覆盖本机，请使用对应主密码解锁'
            : pulled
              ? '已从私有 Git 仓库拉取并合并最新加密凭据'
              : '本机与私有 Git 仓库已保持一致',
        });
      }

      const committed = await this.stageAndCommitEnvelope({
        branch,
        fileName,
        envelope: mergedEnvelope,
        remoteExists: remoteSnap.remoteExists,
      });

      if (!committed && remoteSnap.remoteExists) {
        return this.succeedAndPersist({
          pulled,
          pushed: false,
          merged: pulled,
          replaced,
          commitSha: remoteSnap.remoteHeadSha,
          message: '远端密文文件内容与本机完全一致，无需推送新提交',
        });
      }

      try {
        await execGit(['push', 'origin', `HEAD:refs/heads/${branch}`], {
          cwd: this.repoDir,
          timeoutMs: this.gitTimeoutMs,
        });
      } catch (pushErr: unknown) {
        if (attempt === 0 && isNonFastForwardPushError(pushErr)) {
          // Concurrent push race: loop once to re-fetch, re-merge via E2EE LWW, and push again
          continue;
        }
        throw pushErr;
      }

      const headRes = await execGit(['rev-parse', '--verify', 'HEAD'], {
        cwd: this.repoDir,
        timeoutMs: this.gitTimeoutMs,
      });
      const commitSha = headRes.stdout.trim() || null;

      return this.succeedAndPersist({
        pulled,
        pushed: true,
        merged: pulled,
        replaced,
        commitSha,
        message:
          mode === 'replace_remote'
            ? '已将本机加密密码库推送并覆盖云端'
            : pulled
              ? '已完成双向合并并将最新密文推送至私有 Git 仓库'
              : '已将加密密码库推送至私有 Git 仓库',
      });
    }

    return this.failAndPersist('error', '远端分支并发更新频繁，重试推送失败，请稍后重试');
  }

  private async ensureLocalMirrorRepo(remoteUrl: string): Promise<void> {
    await mkdir(this.repoDir, { recursive: true, mode: 0o700 });
    await chmod(this.repoDir, 0o700);

    const gitDirPath = join(this.repoDir, '.git');
    if (!(await pathExists(gitDirPath))) {
      await execGit(['-c', 'init.templateDir=', 'init'], {
        cwd: this.repoDir,
        timeoutMs: this.gitTimeoutMs,
      });
    }

    let currentOrigin: string | null = null;
    try {
      const res = await execGit(['remote', 'get-url', 'origin'], {
        cwd: this.repoDir,
        timeoutMs: this.gitTimeoutMs,
      });
      currentOrigin = res.stdout.trim();
    } catch {
      currentOrigin = null;
    }

    if (currentOrigin === null) {
      await execGit(['remote', 'add', '--', 'origin', remoteUrl], {
        cwd: this.repoDir,
        timeoutMs: this.gitTimeoutMs,
      });
    } else if (currentOrigin !== remoteUrl) {
      await execGit(['remote', 'set-url', '--', 'origin', remoteUrl], {
        cwd: this.repoDir,
        timeoutMs: this.gitTimeoutMs,
      });
    }

    await execGit(['config', '--local', 'user.name', GIT_COMMIT_AUTHOR_NAME], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    });
    await execGit(['config', '--local', 'user.email', GIT_COMMIT_AUTHOR_EMAIL], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    });
    await execGit(['config', '--local', 'commit.gpgsign', 'false'], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    });
    await execGit(['config', '--local', 'tag.gpgsign', 'false'], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    });
    await execGit(['config', '--local', 'core.autocrlf', 'false'], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    });
    await execGit(['config', '--local', 'core.quotepath', 'false'], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    });
  }

  private async fetchRemoteState(params: {
    readonly branch: string;
    readonly fileName: string;
    readonly parseRemoteEnvelope: boolean;
  }): Promise<RemoteBranchSnapshot> {
    const { branch, fileName, parseRemoteEnvelope } = params;
    const remoteTrackingRef = `refs/remotes/origin/${branch}`;

    let remoteExists = false;
    try {
      await execGit(
        ['fetch', '--prune', 'origin', '--', `+refs/heads/${branch}:${remoteTrackingRef}`],
        {
          cwd: this.repoDir,
          timeoutMs: this.gitTimeoutMs,
        },
      );
      remoteExists = true;
    } catch (err: unknown) {
      if (isMissingRemoteRefError(err)) {
        await execGit(['update-ref', '-d', remoteTrackingRef], {
          cwd: this.repoDir,
          timeoutMs: this.gitTimeoutMs,
        }).catch(() => undefined);
        return {
          remoteExists: false,
          remoteHeadSha: null,
          remoteEnvelope: null,
        };
      }
      throw err;
    }

    const shaRes = await execGit(['rev-parse', '--verify', remoteTrackingRef], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    });
    const remoteHeadSha = shaRes.stdout.trim() || null;

    if (!parseRemoteEnvelope) {
      return {
        remoteExists,
        remoteHeadSha,
        remoteEnvelope: null,
      };
    }

    const lsTree = await execGit(['ls-tree', '--name-only', remoteTrackingRef, '--', fileName], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    });
    const listedFiles = lsTree.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (!listedFiles.includes(fileName)) {
      return {
        remoteExists,
        remoteHeadSha,
        remoteEnvelope: null,
      };
    }

    const showRes = await execGit(['show', `${remoteTrackingRef}:${fileName}`], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    });
    const rawContent = showRes.stdout;
    if (Buffer.byteLength(rawContent, 'utf8') > VAULT_MAX_SYNC_BODY_BYTES) {
      throw new Error(`远端密文文件 ${fileName} 超过 2 MB 安全上限`);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawContent);
    } catch {
      throw new Error(`远端密文文件 ${fileName} JSON 格式损坏，已中止同步`);
    }

    const parsedEnvelope = VaultEnvelopeSchema.safeParse(parsedJson);
    if (!parsedEnvelope.success) {
      const detail = parsedEnvelope.error.issues[0]?.message ?? '结构校验失败';
      throw new Error(`远端密文文件 ${fileName} 不符合加密信封规范：${detail}`);
    }

    return {
      remoteExists,
      remoteHeadSha,
      remoteEnvelope: parsedEnvelope.data,
    };
  }

  private async stageAndCommitEnvelope(params: {
    readonly branch: string;
    readonly fileName: string;
    readonly envelope: VaultEnvelope;
    readonly remoteExists: boolean;
  }): Promise<boolean> {
    const { branch, fileName, envelope, remoteExists } = params;
    const remoteTrackingRef = `refs/remotes/origin/${branch}`;

    if (remoteExists) {
      await execGit(['checkout', '--force', '-B', branch, remoteTrackingRef], {
        cwd: this.repoDir,
        timeoutMs: this.gitTimeoutMs,
      });
    } else {
      await this.prepareCleanUnbornBranch(branch);
    }

    const gitignorePath = join(this.repoDir, '.gitignore');
    const envelopePath = join(this.repoDir, fileName);
    await writeFileAtomic0600(gitignorePath, buildStrictGitignore(fileName));
    await writeFileAtomic0600(envelopePath, serializeEnvelopeCanonical(envelope));

    await execGit(['add', '--', '.gitignore', fileName], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    });

    const statusRes = await execGit(
      ['status', '--porcelain', '--', '.gitignore', fileName],
      {
        cwd: this.repoDir,
        timeoutMs: this.gitTimeoutMs,
      },
    );
    if (statusRes.stdout.trim().length === 0) {
      return false;
    }

    const commitMessage = `vault: sync rev ${envelope.revision}`;
    await execGit(['-c', 'commit.gpgsign=false', 'commit', '-m', commitMessage], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    });
    return true;
  }

  private async prepareCleanUnbornBranch(branch: string): Promise<void> {
    const hasHead = await execGit(['rev-parse', '--verify', 'HEAD'], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    })
      .then(() => true)
      .catch(() => false);

    if (hasHead) {
      await execGit(['read-tree', '--empty'], {
        cwd: this.repoDir,
        timeoutMs: this.gitTimeoutMs,
      });
    }

    const entries = await readdir(this.repoDir);
    for (const entryName of entries) {
      if (entryName === '.git') {
        continue;
      }
      await rm(join(this.repoDir, entryName), { recursive: true, force: true });
    }

    await execGit(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    });
    await execGit(['update-ref', '-d', `refs/heads/${branch}`], {
      cwd: this.repoDir,
      timeoutMs: this.gitTimeoutMs,
    }).catch(() => undefined);
  }

  private async syncLocalVaultSuppressed(
    incoming: VaultEnvelope | null,
    options?: { readonly replace?: boolean },
  ): Promise<VaultSyncResult> {
    this.suppressLocalChangeDepth += 1;
    try {
      return await this.passwordVault.syncEnvelope(incoming, options);
    } finally {
      this.suppressLocalChangeDepth = Math.max(0, this.suppressLocalChangeDepth - 1);
    }
  }

  private setTransientSyncingState(): void {
    this.config = {
      ...this.config,
      lastSyncState: 'syncing',
      lastSyncError: null,
    };
    this.emitStatusChanged();
  }

  private async succeedAndPersist(params: {
    readonly pulled: boolean;
    readonly pushed: boolean;
    readonly merged: boolean;
    readonly replaced: boolean;
    readonly commitSha: string | null;
    readonly message: string;
  }): Promise<VaultGitSyncResult> {
    const nextConfig: VaultGitSyncConfig = {
      ...this.config,
      lastSyncAt: this.now(),
      lastPushCommit: params.commitSha ?? this.config.lastPushCommit,
      lastSyncState: 'synced',
      lastSyncError: null,
      conflictKind: null,
      conflictRemoteVaultId: null,
      conflictRemoteKeyEpoch: null,
    };
    this.config = nextConfig;
    await this.persistConfigAtomic(nextConfig).catch(() => undefined);
    this.emitStatusChanged();
    return {
      ok: true,
      pulled: params.pulled,
      pushed: params.pushed,
      merged: params.merged,
      replaced: params.replaced,
      commitSha: params.commitSha,
      gitSync: this.getStatus(),
      message: params.message,
    };
  }

  private async failAndPersist(
    state: 'offline' | 'error',
    message: string,
  ): Promise<VaultGitSyncResult> {
    const nextConfig: VaultGitSyncConfig = {
      ...this.config,
      lastSyncState: state,
      lastSyncError: message,
      conflictKind: null,
      conflictRemoteVaultId: null,
      conflictRemoteKeyEpoch: null,
    };
    this.config = nextConfig;
    await this.persistConfigAtomic(nextConfig).catch(() => undefined);
    this.emitStatusChanged();
    return {
      ok: false,
      state,
      gitSync: this.getStatus(),
      message,
    };
  }

  private async failConflictAndPersist(params: {
    readonly kind: VaultConflictKind;
    readonly remoteVaultId: string | null;
    readonly remoteKeyEpoch: number | null;
    readonly message: string;
  }): Promise<VaultGitSyncResult> {
    const nextConfig: VaultGitSyncConfig = {
      ...this.config,
      lastSyncState: 'conflict',
      lastSyncError: params.message,
      conflictKind: params.kind,
      conflictRemoteVaultId: params.remoteVaultId,
      conflictRemoteKeyEpoch: params.remoteKeyEpoch,
    };
    this.config = nextConfig;
    await this.persistConfigAtomic(nextConfig).catch(() => undefined);
    this.emitStatusChanged();
    return {
      ok: false,
      state: 'conflict',
      conflict: params.kind,
      remoteVaultId: params.remoteVaultId ?? undefined,
      remoteKeyEpoch: params.remoteKeyEpoch ?? undefined,
      gitSync: this.getStatus(),
      message: params.message,
    };
  }

  private loadConfigSync(): void {
    let raw: string;
    try {
      raw = readFileSync(this.configPath, 'utf8');
    } catch {
      this.config = createDefaultVaultGitSyncConfig();
      return;
    }
    try {
      const parsedJson: unknown = JSON.parse(raw);
      const parsed = VaultGitSyncConfigSchema.safeParse(parsedJson);
      if (!parsed.success) {
        this.config = createDefaultVaultGitSyncConfig();
        return;
      }
      const data = parsed.data;
      const validUrl =
        data.remoteUrl !== null
          ? validateVaultGitRemoteUrl(data.remoteUrl, {
              allowLocalForTest: this.allowLocalRemoteForTest,
            })
          : null;
      const safeRemoteUrl = validUrl && validUrl.ok ? validUrl.url : null;
      const validBranch = validateVaultGitBranch(data.branch);
      const validFileName = validateVaultGitFileName(data.fileName);
      this.config = {
        ...data,
        enabled: safeRemoteUrl !== null ? data.enabled : false,
        remoteUrl: safeRemoteUrl,
        branch: validBranch.ok ? validBranch.branch : createDefaultVaultGitSyncConfig().branch,
        fileName: validFileName.ok
          ? validFileName.fileName
          : createDefaultVaultGitSyncConfig().fileName,
        lastSyncState: data.lastSyncState === 'syncing' ? 'idle' : data.lastSyncState,
      };
    } catch {
      this.config = createDefaultVaultGitSyncConfig();
    }
  }

  private async persistConfigAtomic(config: VaultGitSyncConfig): Promise<void> {
    const payload = `${JSON.stringify(config, null, 2)}\n`;
    await writeFileAtomic0600(this.configPath, payload);
  }

  private emitStatusChanged(): void {
    if (this.disposed) {
      return;
    }
    try {
      this.onStatusChanged?.(this.getStatus());
    } catch {
      // Isolate status listener errors
    }
  }

  private scheduleStartupPull(): void {
    this.clearStartupTimer();
    if (
      this.disposed ||
      !this.started ||
      !this.config.enabled ||
      this.config.remoteUrl === null ||
      this.config.lastSyncState === 'conflict'
    ) {
      return;
    }
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (this.disposed) {
        return;
      }
      void this.syncNow('sync', 'auto').catch(() => undefined);
    }, this.startupDelayMs);
    this.startupTimer.unref();
  }

  private armPollTimer(): void {
    this.clearPollTimer();
    if (
      this.disposed ||
      !this.started ||
      !this.config.enabled ||
      this.config.remoteUrl === null ||
      this.config.pollIntervalMinutes <= 0
    ) {
      return;
    }
    const intervalMs = this.config.pollIntervalMinutes * 60_000;
    this.pollTimer = setInterval(() => {
      if (this.disposed) {
        return;
      }
      void this.syncNow('sync', 'auto').catch(() => undefined);
    }, intervalMs);
    this.pollTimer.unref();
  }

  private clearStartupTimer(): void {
    if (this.startupTimer !== null) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
  }

  private clearDebounceTimer(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private enqueueOp<T>(task: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(task, task);
    this.opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
