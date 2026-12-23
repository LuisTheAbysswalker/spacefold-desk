import { dialog, shell } from 'electron';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { IPC_CHANNELS } from '../../shared/ipc-channels';
import {
  VAULT_DEFAULT_AUTO_LOCK_SECONDS,
  VAULT_MAX_SYNC_BODY_BYTES,
  VaultCancelUnlockHandoffInputSchema,
  VaultChangeMasterPasswordInputSchema,
  VaultConfirmRecoveryTotpInputSchema,
  VaultCopySecretInputSchema,
  VaultCreateInputSchema,
  VaultCreateUnlockHandoffInputSchema,
  VaultDisableRecoveryTotpInputSchema,
  VaultIdSchema,
  VaultImportFileInputSchema,
  VaultOpenMacPasswordsInputSchema,
  VaultResetWithRecoveryKeyInputSchema,
  VaultResetWithTouchIdInputSchema,
  VaultRunGitSyncInputSchema,
  VaultSetTouchIdEnabledInputSchema,
  VaultTestGitRemoteInputSchema,
  VaultUnlockWithPasswordInputSchema,
  VaultUpdateBackupConfigInputSchema,
  VaultUpdateGitSyncConfigInputSchema,
  VaultUpsertEntryInputSchema,
  createDefaultVaultAutoBackupConfig,
  createDefaultVaultGitSyncConfig,
  formatFirstZodIssue,
  type VaultBeginRecoveryTotpResult,
  type VaultChangeMasterPasswordResult,
  type VaultCopySecretResult,
  type VaultCreateUnlockHandoffResult,
  type VaultDeleteEntryResult,
  type VaultEntriesResult,
  type VaultEntryResult,
  type VaultExportFileResult,
  type VaultGenerateRecoveryKeyResult,
  type VaultGitSyncConfig,
  type VaultGitSyncConfigResult,
  type VaultGitSyncResult,
  type VaultImportFileResult,
  type VaultOpenMacPasswordsResult,
  type VaultPickBackupDirResult,
  type VaultResetWithTouchIdResult,
  type VaultRunBackupResult,
  type VaultStatusResult,
  type VaultStatusSnapshot,
  type VaultTestGitRemoteResult,
} from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import { VaultLockedError } from '../services/password-vault';
import { handleTrustedIpc } from './origin-guard';

function unavailableVaultStatus(): VaultStatusSnapshot {
  return {
    initialized: false,
    unlocked: false,
    vaultId: null,
    keyEpoch: 0,
    revision: 0,
    entryCount: 0,
    updatedAt: null,
    autoLockSeconds: VAULT_DEFAULT_AUTO_LOCK_SECONDS,
    lockAt: null,
    touchIdAvailable: false,
    touchIdEnabled: false,
    biometricSealed: false,
    hasRecoveryKey: false,
    recoveryKeyCreatedAt: null,
    recoveryTotpBound: false,
    autoBackup: createDefaultVaultAutoBackupConfig(),
  };
}

function formatVaultError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return fallback;
}

function defaultExportFileName(nowMs: number = Date.now()): string {
  const d = new Date(nowMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `spacefold-vault-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.sfvault`;
}

export function registerVaultIpc(container: MainServiceContainer): void {
  const getVault = () => container.passwordVault;
  const getGitSync = () => container.vaultGitSync;

  handleTrustedIpc(IPC_CHANNELS.VAULT_GET_STATUS, async (): Promise<VaultStatusSnapshot> => {
    const vault = getVault();
    return vault ? vault.getStatus() : unavailableVaultStatus();
  });

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_CREATE,
    async (_ev, rawInput: unknown): Promise<VaultStatusResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultCreateInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '初始化参数无效'),
          status: vault.getStatus(),
        };
      }
      try {
        const status = await vault.createVault(parsed.data);
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '创建密码库失败'),
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_UNLOCK_PASSWORD,
    async (_ev, rawInput: unknown): Promise<VaultStatusResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultUnlockWithPasswordInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '请输入主密码'),
          status: vault.getStatus(),
        };
      }
      try {
        const status = await vault.unlockWithPassword(parsed.data.masterPassword);
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '主密码解锁失败'),
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_UNLOCK_TOUCH_ID,
    async (): Promise<VaultStatusResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      try {
        const status = await vault.unlockWithTouchId();
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, 'Touch ID 解锁失败'),
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(IPC_CHANNELS.VAULT_LOCK, async (): Promise<VaultStatusSnapshot> => {
    const vault = getVault();
    return vault ? vault.lock() : unavailableVaultStatus();
  });

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_SET_TOUCH_ID_ENABLED,
    async (_ev, rawInput: unknown): Promise<VaultStatusResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultSetTouchIdEnabledInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, 'Touch ID 配置参数无效'),
          status: vault.getStatus(),
        };
      }
      try {
        const status = await vault.setTouchIdEnabled(parsed.data.enabled);
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '更新 Touch ID 快捷解锁失败'),
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(IPC_CHANNELS.VAULT_LIST_ENTRIES, async (): Promise<VaultEntriesResult> => {
    const vault = getVault();
    if (!vault) {
      return { ok: false, message: '密码库服务尚未初始化' };
    }
    try {
      const entries = vault.listEntries();
      return { ok: true, entries, status: vault.getStatus() };
    } catch (err: unknown) {
      return {
        ok: false,
        message: formatVaultError(err, '读取密码库条目失败'),
        locked: err instanceof VaultLockedError,
        status: vault.getStatus(),
      };
    }
  });

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_UPSERT_ENTRY,
    async (_ev, rawInput: unknown): Promise<VaultEntryResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultUpsertEntryInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '凭据条目参数无效'),
          status: vault.getStatus(),
        };
      }
      try {
        const entry = await vault.upsertEntry(parsed.data);
        return { ok: true, entry, status: vault.getStatus() };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '保存凭据条目失败'),
          locked: err instanceof VaultLockedError,
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_DELETE_ENTRY,
    async (_ev, rawEntryId: unknown): Promise<VaultDeleteEntryResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultIdSchema.safeParse(rawEntryId);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '凭据 ID 无效'),
          status: vault.getStatus(),
        };
      }
      try {
        await vault.deleteEntry(parsed.data);
        return { ok: true, id: parsed.data, status: vault.getStatus() };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '删除凭据条目失败'),
          locked: err instanceof VaultLockedError,
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_CHANGE_MASTER_PASSWORD,
    async (_ev, rawInput: unknown): Promise<VaultChangeMasterPasswordResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultChangeMasterPasswordInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '修改主密码参数无效'),
          status: vault.getStatus(),
        };
      }
      try {
        if (parsed.data.generateNewRecoveryKey) {
          const res = await vault.changeMasterPassword(
            parsed.data.currentPassword,
            parsed.data.newPassword,
            { generateNewRecoveryKey: true },
          );
          return {
            ok: true,
            status: res.status,
            recoveryKey: res.recoveryKey,
            qrUri: res.qrUri,
          };
        }
        const status = await vault.changeMasterPassword(
          parsed.data.currentPassword,
          parsed.data.newPassword,
        );
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '修改主密码失败'),
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_GENERATE_RECOVERY_KEY,
    async (): Promise<VaultGenerateRecoveryKeyResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      try {
        const res = await vault.generateRecoveryKey();
        return {
          ok: true,
          recoveryKey: res.recoveryKey,
          qrUri: res.qrUri,
          createdAt: res.createdAt,
          status: res.status,
        };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '生成应急恢复码失败'),
          locked: err instanceof VaultLockedError,
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_REVOKE_RECOVERY_KEY,
    async (): Promise<VaultStatusResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      try {
        const status = await vault.revokeRecoveryKey();
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '撤销应急恢复码失败'),
          locked: err instanceof VaultLockedError,
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_RESET_WITH_RECOVERY_KEY,
    async (_ev, rawInput: unknown): Promise<VaultStatusResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultResetWithRecoveryKeyInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '恢复码重设参数无效'),
          status: vault.getStatus(),
        };
      }
      try {
        const status = await vault.resetMasterPasswordWithRecoveryKey(
          parsed.data.recoveryKey,
          parsed.data.newPassword,
        );
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '应急恢复码重设主密码失败'),
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_BEGIN_RECOVERY_TOTP,
    async (): Promise<VaultBeginRecoveryTotpResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      try {
        const res = vault.beginRecoveryTotpSetup();
        return {
          ok: true,
          secret: res.secret,
          otpauthUri: res.otpauthUri,
          status: vault.getStatus(),
        };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '生成恢复动态码绑定信息失败'),
          locked: err instanceof VaultLockedError,
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_CONFIRM_RECOVERY_TOTP,
    async (_ev, rawInput: unknown): Promise<VaultStatusResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultConfirmRecoveryTotpInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '动态码参数无效'),
          status: vault.getStatus(),
        };
      }
      try {
        const status = await vault.confirmRecoveryTotpSetup(parsed.data.code);
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '绑定恢复动态码失败'),
          locked: err instanceof VaultLockedError,
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_DISABLE_RECOVERY_TOTP,
    async (_ev, rawInput?: unknown): Promise<VaultStatusResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultDisableRecoveryTotpInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '解绑动态码参数无效'),
          status: vault.getStatus(),
        };
      }
      try {
        const status = await vault.disableRecoveryTotp(parsed.data?.code);
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '解绑恢复动态码失败'),
          locked: err instanceof VaultLockedError,
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_RESET_WITH_TOUCH_ID,
    async (_ev, rawInput: unknown): Promise<VaultResetWithTouchIdResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultResetWithTouchIdInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, 'Touch ID 重设主密码参数无效'),
          status: vault.getStatus(),
        };
      }
      try {
        const res = await vault.resetMasterPasswordWithTouchId(parsed.data);
        return {
          ok: true,
          status: res.status,
          ...(res.recoveryKey && res.qrUri
            ? { recoveryKey: res.recoveryKey, qrUri: res.qrUri }
            : {}),
        };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, 'Touch ID 原地重设主密码失败'),
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_COPY_SECRET,
    async (_ev, rawInput: unknown): Promise<VaultCopySecretResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultCopySecretInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '复制参数无效'),
        };
      }
      try {
        const res = vault.copySecretWithAutoClear(parsed.data.text, parsed.data.ttlMs);
        return { ok: true, clearAfterMs: res.clearAfterMs };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '复制敏感内容失败'),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_EXPORT_ENCRYPTED_FILE,
    async (): Promise<VaultExportFileResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      let encryptedJson: string;
      try {
        encryptedJson = vault.exportEncryptedJson();
      } catch (err: unknown) {
        return { ok: false, message: formatVaultError(err, '导出加密备份失败') };
      }

      const saveOptions: Electron.SaveDialogOptions = {
        title: '导出 Spacefold 加密密码库备份',
        buttonLabel: '导出加密文件',
        defaultPath: defaultExportFileName(),
        filters: [{ name: 'Spacefold 加密密码库 (.sfvault)', extensions: ['sfvault'] }],
      };
      const mainWindow = container.windowTray.getMainWindow();
      const picked = mainWindow
        ? await dialog.showSaveDialog(mainWindow, saveOptions)
        : await dialog.showSaveDialog(saveOptions);

      if (picked.canceled || !picked.filePath || picked.filePath.trim().length === 0) {
        return { ok: false, canceled: true, message: '已取消导出' };
      }
      const targetPath = picked.filePath.trim();
      const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
      try {
        await mkdir(dirname(targetPath), { recursive: true });
        await writeFile(tmpPath, encryptedJson, { encoding: 'utf8', mode: 0o600 });
        await chmod(tmpPath, 0o600);
        await rename(tmpPath, targetPath);
        return {
          ok: true,
          filePath: targetPath,
          entryCount: vault.getStatus().entryCount,
        };
      } catch (err: unknown) {
        await unlink(tmpPath).catch(() => undefined);
        return {
          ok: false,
          message: formatVaultError(err, '写入加密备份文件失败'),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_IMPORT_ENCRYPTED_FILE,
    async (_ev, rawInput?: unknown): Promise<VaultImportFileResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultImportFileInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '导入参数无效'),
        };
      }

      const openOptions: Electron.OpenDialogOptions = {
        title: '导入 Spacefold 加密密码库 (.sfvault)',
        buttonLabel: '导入加密备份',
        properties: ['openFile'],
        filters: [{ name: 'Spacefold 加密密码库', extensions: ['sfvault', 'json'] }],
      };
      const mainWindow = container.windowTray.getMainWindow();
      const picked = mainWindow
        ? await dialog.showOpenDialog(mainWindow, openOptions)
        : await dialog.showOpenDialog(openOptions);

      if (picked.canceled || picked.filePaths.length === 0) {
        return { ok: false, canceled: true, message: '已取消导入' };
      }
      const filePath = picked.filePaths[0]?.trim() ?? '';
      if (filePath.length === 0) {
        return { ok: false, canceled: true, message: '已取消导入' };
      }

      const info = await stat(filePath).catch(() => null);
      if (!info || !info.isFile()) {
        return { ok: false, message: '所选备份文件不可读取或非常规文件' };
      }
      if (info.size > VAULT_MAX_SYNC_BODY_BYTES) {
        return { ok: false, message: '密码库备份文件超过 2 MB 安全上限' };
      }

      let rawJson: string;
      try {
        rawJson = await readFile(filePath, 'utf8');
      } catch {
        return { ok: false, message: '读取加密备份文件失败' };
      }

      const result = await vault.importEncryptedJson(rawJson, {
        replace: parsed.data?.replace === true,
      });

      if (result.ok) {
        return {
          ok: true,
          merged: result.merged,
          replaced: result.replaced,
          status: vault.getStatus(),
        };
      }
      if ('conflict' in result) {
        if (result.conflict === 'vault_id_mismatch') {
          return {
            ok: false,
            conflict: 'vault_id_mismatch',
            remoteVaultId: result.remoteVaultId,
            remoteKeyEpoch: result.remoteKeyEpoch,
            message: result.message,
          };
        }
        return {
          ok: false,
          conflict: 'vault_key_epoch_stale',
          message: result.message,
        };
      }
      return {
        ok: false,
        message: result.message,
      };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_PICK_BACKUP_DIR,
    async (): Promise<VaultPickBackupDirResult> => {
      const openOptions: Electron.OpenDialogOptions = {
        title: '选择密码库自动密文备份目录（如 iCloud Drive / 私有 Git 仓库）',
        buttonLabel: '选定备份目录',
        properties: ['openDirectory', 'createDirectory'],
      };
      const mainWindow = container.windowTray.getMainWindow();
      const picked = mainWindow
        ? await dialog.showOpenDialog(mainWindow, openOptions)
        : await dialog.showOpenDialog(openOptions);
      if (picked.canceled || picked.filePaths.length === 0) {
        return { canceled: true };
      }
      const dirPath = picked.filePaths[0]?.trim() ?? '';
      if (dirPath.length === 0) {
        return { canceled: true };
      }
      return { canceled: false, dirPath };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_UPDATE_BACKUP_CONFIG,
    async (_ev, rawInput: unknown): Promise<VaultStatusResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultUpdateBackupConfigInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '自动备份配置参数无效'),
          status: vault.getStatus(),
        };
      }
      try {
        const status = await vault.updateBackupConfig(parsed.data);
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '更新自动备份配置失败'),
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_RUN_BACKUP_NOW,
    async (): Promise<VaultRunBackupResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      try {
        const result = await vault.runBackupNow();
        return {
          ok: true,
          latestPath: result.latestPath,
          snapshotPath: result.snapshotPath,
          status: result.status,
        };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '执行自动加密备份失败'),
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_GET_GIT_SYNC_STATUS,
    async (): Promise<VaultGitSyncConfig> => {
      const gitSync = getGitSync();
      return gitSync ? gitSync.getStatus() : createDefaultVaultGitSyncConfig();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_UPDATE_GIT_SYNC_CONFIG,
    async (_ev, rawInput: unknown): Promise<VaultGitSyncConfigResult> => {
      const gitSync = getGitSync();
      if (!gitSync) {
        return { ok: false, message: 'Git 同步服务尚未初始化' };
      }
      const parsed = VaultUpdateGitSyncConfigInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, 'Git 同步配置参数无效'),
          gitSync: gitSync.getStatus(),
        };
      }
      try {
        const next = await gitSync.updateConfig(parsed.data);
        return { ok: true, gitSync: next };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '更新 Git 同步配置失败'),
          gitSync: gitSync.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_TEST_GIT_SYNC_REMOTE,
    async (_ev, rawInput: unknown): Promise<VaultTestGitRemoteResult> => {
      const gitSync = getGitSync();
      if (!gitSync) {
        return {
          ok: false,
          remoteReachable: false,
          branchExists: false,
          headSha: null,
          message: 'Git 同步服务尚未初始化',
        };
      }
      const parsed = VaultTestGitRemoteInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          remoteReachable: false,
          branchExists: false,
          headSha: null,
          message: formatFirstZodIssue(parsed.error, '远端仓库测试参数无效'),
        };
      }
      return gitSync.testRemote(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_RUN_GIT_SYNC_NOW,
    async (_ev, rawInput?: unknown): Promise<VaultGitSyncResult> => {
      const gitSync = getGitSync();
      const vault = getVault();
      if (!gitSync) {
        return {
          ok: false,
          state: 'error',
          gitSync: createDefaultVaultGitSyncConfig(),
          status: vault?.getStatus(),
          message: 'Git 同步服务尚未初始化',
        };
      }
      const parsed = VaultRunGitSyncInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          state: 'error',
          gitSync: gitSync.getStatus(),
          status: vault?.getStatus(),
          message: formatFirstZodIssue(parsed.error, '同步模式参数无效'),
        };
      }
      const mode = parsed.data?.mode ?? 'sync';
      const result = await gitSync.syncNow(mode, 'manual');
      return {
        ...result,
        status: vault?.getStatus(),
      };
    },
  );

  handleTrustedIpc(IPC_CHANNELS.VAULT_HIDE_QUICK_ACCESS, async (): Promise<void> => {
    container.windowTray.hideVaultQuickAccessWindow();
  });

  handleTrustedIpc(IPC_CHANNELS.VAULT_OPEN_MAIN_FROM_QUICK_ACCESS, async (): Promise<void> => {
    container.windowTray.openMainVaultFromQuickAccess();
  });

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_OPEN_MAC_PASSWORDS,
    async (_ev, rawInput?: unknown): Promise<VaultOpenMacPasswordsResult> => {
      const parsed = VaultOpenMacPasswordsInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '打开 Mac 密码参数无效'),
        };
      }
      const otpauthUri = parsed.data?.otpauthUri;
      if (otpauthUri) {
        try {
          await shell.openExternal(otpauthUri);
          return { ok: true, target: 'otpauth_url' };
        } catch (err: unknown) {
          return {
            ok: false,
            message: formatVaultError(err, '无法打开系统验证器应用'),
          };
        }
      }
      if (process.platform !== 'darwin') {
        return {
          ok: false,
          message: '当前非 macOS 系统，无法打开 Apple「密码」App（主密码已复制）',
        };
      }
      const passwordsAppPath = '/System/Applications/Passwords.app';
      try {
        if (existsSync(passwordsAppPath)) {
          const errText = await shell.openPath(passwordsAppPath);
          if (errText.trim().length > 0) {
            return { ok: false, message: `打开 Mac「密码」App 失败：${errText}` };
          }
          return { ok: true, target: 'passwords_app' };
        }
        await shell.openExternal(
          'x-apple.systempreferences:com.apple.Passwords-Settings.extension',
        );
        return { ok: true, target: 'system_settings' };
      } catch (err: unknown) {
        return {
          ok: false,
          message: formatVaultError(err, '无法打开 Mac「密码」App'),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_CREATE_UNLOCK_HANDOFF,
    async (_ev, rawInput?: unknown): Promise<VaultCreateUnlockHandoffResult> => {
      const vault = getVault();
      if (!vault) {
        return { ok: false, message: '密码库服务尚未初始化' };
      }
      const parsed = VaultCreateUnlockHandoffInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: formatFirstZodIssue(parsed.error, '手机授权二维码参数无效'),
          status: vault.getStatus(),
        };
      }
      try {
        const res = vault.createUnlockHandoff(parsed.data?.ttlMs);
        return { ok: true, ...res };
      } catch (err: unknown) {
        return {
          ok: false,
          locked: err instanceof VaultLockedError,
          message: formatVaultError(err, '生成手机授权二维码失败'),
          status: vault.getStatus(),
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.VAULT_CANCEL_UNLOCK_HANDOFF,
    async (_ev, rawInput?: unknown): Promise<void> => {
      const vault = getVault();
      if (!vault) return;
      const parsed = VaultCancelUnlockHandoffInputSchema.safeParse(rawInput);
      vault.cancelUnlockHandoff(parsed.success ? parsed.data?.sessionId : undefined);
    },
  );
}
