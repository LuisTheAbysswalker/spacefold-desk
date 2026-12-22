# Spacefold E2EE Password Vault — Phase 1 + Phase 2 扩展契约

## 1. 向后兼容条目模型（保持 `schemaVersion: 1`，零破坏旧库）
在 `VaultEntryPayload` / `VaultEntry` 密文内部扩展以下可选/默认值字段（未提供时向后兼容缺省值）：
- `category`: `'system_login' | 'sudo' | 'ssh' | 'web_app' | 'api_secret' | 'general'`
- `urls: string[]`（默认 `[]`，最多 32 个网站 URL/域名）
- `appPackages: string[]`（默认 `[]`，最多 32 个 Android 包名如 `com.github.android`）
- `totp: { secret: string, issuer?: string, account?: string, digits: 6 | 8, period: number, algorithm: 'SHA1' | 'SHA256' | 'SHA512' } | null`（默认 `null`，Base32 种子随条目一起 AES-256-GCM 加密，绝不明文落盘）
- `customFields: Array<{ label: string, value: string, hidden: boolean }>`（默认 `[]`，最多 20 项）
- `tags: string[]`（默认 `[]`，最多 16 项）
- `favorite: boolean`（默认 `false`，列表与 Quick Access 优先置顶）

## 2. RFC 6238 TOTP 2FA 与密码健康体检（三端零依赖互通）
- **TOTP**：支持 `otpauth://totp/...` URI 解析与原始 Base32 密钥输入；Node.js、Dart、Kotlin 三端均用 RFC 6238 Appendix B 向量验证（Base32 `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`，`T = 59`，`SHA1` → 8 位 `94287082` / 6 位 `287082`）。
- **远控 2FA 注入**：`RemoteVaultPickerSheet` 在条目含 `totp` 时实时展示 6/8 位动态码与倒计时，并提供 `输 2FA` 一键纯按键注入（绝不碰剪贴板）。
- **移动端扫码录入**：复用 `qr_code_scanner` 在凭证编辑页支持扫 `otpauth://totp/...` 二维码自动填充。
- **密码健康体检**：解锁后纯内存计算弱密码（<12 位或熵过低）、重复密码分组与总分，支持一键筛选待修复条目。

## 3. Mac 自动滚动密文灾备与全局 Quick Access 浮窗（`spacefold-desk`）
- **自动密文备份**：通过原生目录选择器绑定任意本地同步目录（如 iCloud Drive / 私有 Git），每次变更或同步后原子写入纯密文 `spacefold-vault-latest.sfvault`（`0600`）与滚动快照 `spacefold-vault-<YYYYMMDD-HHmmss>-r<rev>.sfvault`（保留最近 10 份，可手动触发「立即备份」），写入异常不阻塞主库保存并在 UI 明确告警。
- **全局 Quick Access（默认 `CommandOrControl+Shift+\`，设置中可改）**：
  - 独立无边框置顶轻量 `BrowserWindow`（`index.html#quick-vault`，居中于当前鼠标所在屏幕，按 `Esc` 或失焦自动隐藏，Touch ID 弹窗期间暂不因失焦隐藏）。
  - 锁定态支持 Touch ID / 主密码解锁；解锁态自动聚焦搜索框，支持 `↑/↓` 切换、`Enter` 复制密码（30s 自动清空 + 伴侣敏感屏蔽）并隐藏、`⌘Enter` 复制当前 TOTP 验证码并隐藏、`⌘U` 复制用户名并隐藏。

## 4. Android 原生系统自动填充（`AutofillService`，`remotedesk`）
- **共享原生核心 `VaultNativeCore.kt` + `VaultDomainMatcher.kt`**：统一承担 PBKDF2-SHA256、AES-256-GCM、AndroidKeyStore 封存、`filesDir/password_vault.enc.json` 原子读写、LWW 密文新增、RFC 6238 TOTP 与防钓鱼 `eTLD+1` 域名/包名严格匹配。
- **填充闭环（`SpacefoldAutofillService.kt` + `VaultAutofillAuthActivity.kt`，API 26+）**：
  - `onFillRequest` 永不解密，仅返回锁定态「使用 Spacefold 密码库自动填充」`Dataset` 并附 `SaveInfo`；忽略自身包名 `com.spacefold.mobile`。
  - 点击后拉起 `FLAG_SECURE` 原生 `VaultAutofillAuthActivity`（0ms Flutter 冷启动）→ `BiometricPrompt` / 主密码解锁 → 严格按包名与 `eTLD+1` 域名置顶匹配项（支持搜索全部）→ 1 点填充账号/密码（有 OTP 框直接填，无 OTP 框但条目含 TOTP 时以 `EXTRA_IS_SENSITIVE=true` 写入剪贴板并提示）→ 立即销毁并清零内存密钥。
- **保存闭环（`onSaveRequest` + `VaultAutofillSaveActivity.kt`）**：登录新 App/站点时响应系统保存提示，经生物识别/主密码验证后直接加密写入本地 `password_vault.enc.json`（自动绑定包名与域名并递增 `revision`，下次同步自动上推 Mac 伴侣）。
- **设置直达**：`VaultPage` 提供系统 Autofill 状态检测与一键跳转 `ACTION_REQUEST_SET_AUTOFILL_SERVICE`。
