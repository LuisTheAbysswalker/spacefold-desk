# Spacefold Unified E2EE Password Vault — 需求验收与双端协议契约

## 1. 目标与边界
- **目标**：为 `spacefold-desk`（macOS）与 `remotedesk`（Spacefold Mobile）提供统一的端到端加密（E2EE）运维密码库，重点解决远程桌面锁屏页（macOS/Windows/Linux）快速安全输密与 SSH 登录自动填充。
- **零明文红线**：磁盘、伴侣 HTTP/SSE 传输、日志、错误堆栈与远端/本地剪贴板均不得出现密码明文；移动端密码库与 `SecretVaultChannel`（`deviceToken`）物理隔离（独立 Keystore 别名与存储）。

## 2. 跨端 E2EE 协议契约（Node.js ↔ Android Kotlin / Dart 字节级互通）
- **KDF**：`PBKDF2-HMAC-SHA256`，32 字节随机 `salt`（base64），默认 `600_000` 次迭代（解析与验收下限 `>= 600_000`，仅单元测试可注入覆盖），派生 32 字节 `masterKey`。
- **对称加密**：`AES-256-GCM`，12 字节随机 `iv`（base64），16 字节 GCM auth tag 拼接在密文末尾（与 Java `AES/GCM/NoPadding` 输出一致，Node.js 写入 `Buffer.concat([ciphertext, authTag])`，解密取尾 16 字节为 tag）。
- **验证令牌 `keyCheck`**：`iv` + `ciphertext`（明文固定 UTF-8 `"spacefold-vault-verify-v1"`，AAD 为 `"spacefold-vault-check:v1:<vaultId>:<keyEpoch>"`）。
- **条目密文 `VaultEncryptedEntry`**：每条记录独立加密，`{ id, updatedAt, deletedAt, iv, ciphertext }`，AAD 为 `"spacefold-vault-entry:v1:<vaultId>:<keyEpoch>:<id>"`。
- **解密后条目 `VaultEntryPayload`**：`{ id, title, category: 'system_login' | 'sudo' | 'ssh' | 'general', username, password, peerIds: string[], peerHosts: string[], notes, autoSubmit: boolean, createdAt, updatedAt }`。
- **信封 `VaultEnvelope`**：`{ schemaVersion: 1, vaultId, keyEpoch, revision, updatedAt, kdf: { alg: 'pbkdf2-sha256', iterations, salt }, keyCheck: { iv, ciphertext }, entries: VaultEncryptedEntry[] }`。
- **同步合并（Tailnet Companion `:19488`）**：
  - `GET /api/v1/vault` → `{ ok: true, available: boolean, envelope: VaultEnvelope | null }`。
  - `POST /api/v1/vault/sync`（入参 `{ envelope: VaultEnvelope | null }`）→ 服务端不解密：若远端为空则采纳；若 `vaultId` 相同且 `keyEpoch` 更高则采纳新主密码纪元；同 `vaultId` + `keyEpoch` 按条目 `id` 做 LWW 合并（取 `updatedAt` 更大者，平局优先 `deletedAt !== null`），递增 `revision` 原子落盘 `password-vault.enc.json`（`0600`），经既有 `/api/v1/bridge/events` 广播 `event: vault_updated`（仅 `{ vaultId, keyEpoch, revision, updatedAt }`）。不同 `vaultId` 返回 `409 vault_id_mismatch`（可显式传 `replace: true` 覆盖）。

## 3. 解锁门禁与安全防护
- **移动端**：`PasswordVaultChannel.kt`（通道 `com.spacefold.mobile/password_vault`）提供原生 PBKDF2-SHA256、AES-256-GCM、独立 `AndroidKeyStore`（`spacefold_pwd_vault_mk_aes256_v1`）封存 `masterKey`、系统 `BiometricPrompt`/`KeyguardManager` 鉴权及引用计数 `FLAG_SECURE` 防截屏；60s 空闲自动上锁，App 切后台立即清零内存并上锁。
- **桌面端**：Electron `node:crypto` + `safeStorage` 可选封存 `masterKey` 并经 `systemPreferences.promptTouchID` 快捷解锁（不可用时自动降级主密码）；5 分钟空闲自动上锁，锁定时 `Buffer.fill(0)` 清零内存，桌面复制密码附 30s 自动清空剪贴板；支持 `.sfvault` 加密信封导出/导入与修改主密码（原子重加密 + `keyEpoch + 1`）。

## 4. 交互入口与四态要求
- **桌面端（`spacefold-desk`）**：侧栏新增 `⌘6 密码库`（`VaultView.tsx`，设置顺移 `⌘7`），复用 `GlassCard`/`SpacefoldButton`/`SpacefoldModal`/`EmptyErrorState`/`CosmicIcon`（新增 `keyVault` 图标）；覆盖未初始化 / 已锁定 / 已解锁（搜索、分类与设备筛选、绑定 Tailnet 设备、随机强密码生成、增删改、导入导出、改主密码）/ 空态与错态。
- **移动端（`remotedesk`）**：
  1. **远控 HUD**：新增「密码」按钮（竖屏 dock + 横屏侧轨），打开 `RemoteVaultPickerSheet`（启用 `FLAG_SECURE`）：锁定态内联指纹/主密码一键解锁；解锁后按当前 peer ID / Tailnet IP / 主机名 / 别名自动置顶匹配条目，提供 **「一键输密并回车」** / **「仅键入」** / **「输用户名」**，全部通过 `RemotePasswordTyper` 逐字纯键盘事件注入（14ms 节拍 + 可选 `VK_RETURN`，绝不碰剪贴板，断连或无输入权限立即中止）。
  2. **SSH 登录弹窗（`ssh_auth_dialog.dart`）**：密码库已初始化时提供「从密码库填充」按钮，解锁后一键回填用户名与密码。
  3. **统一管理页（`VaultPage`）**：首页顶栏钥匙图标直达，支持全量 CRUD、设备绑定、手动/自动伴侣 E2EE 同步状态、`.sfvault` 导入导出、修改主密码与手动上锁。
