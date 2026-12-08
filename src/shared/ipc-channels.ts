export const IPC_CHANNELS = {
  // Tailscale
  TAILSCALE_GET_STATUS: 'spacefold:tailscale:get-status',
  TAILSCALE_GET_DAEMON_INFO: 'spacefold:tailscale:get-daemon-info',
  TAILSCALE_PING_PEER: 'spacefold:tailscale:ping-peer',
  TAILSCALE_INSTALL_DAEMON: 'spacefold:tailscale:install-daemon',
  TAILSCALE_UNINSTALL_DAEMON: 'spacefold:tailscale:uninstall-daemon',
  TAILSCALE_START_LOGIN: 'spacefold:tailscale:start-login',
  TAILSCALE_SET_CONNECTED: 'spacefold:tailscale:set-connected',

  // RustDesk & OS helpers
  RUSTDESK_GET_STATUS: 'spacefold:rustdesk:get-status',
  RUSTDESK_LAUNCH: 'spacefold:rustdesk:launch',
  RUSTDESK_INSTALL_HOST: 'spacefold:rustdesk:install-host',
  RUSTDESK_UNINSTALL_HOST: 'spacefold:rustdesk:uninstall-host',
  RUSTDESK_RESTART_HOST: 'spacefold:rustdesk:restart-host',
  RUSTDESK_OPEN_PRIVACY_SETTINGS: 'spacefold:rustdesk:open-privacy-settings',
  RUSTDESK_REVEAL_HOST_APP: 'spacefold:rustdesk:reveal-host-app',
  OPEN_EXTERNAL_URL: 'spacefold:os:open-external-url',
  COPY_TO_CLIPBOARD: 'spacefold:os:copy-to-clipboard',

  // Port forwards & tunnels
  TUNNELS_LIST: 'spacefold:tunnels:list',
  TUNNELS_OPEN: 'spacefold:tunnels:open',
  TUNNELS_CLOSE: 'spacefold:tunnels:close',

  // Embedded SSH PTY
  SSH_START: 'spacefold:ssh:start',
  SSH_WRITE: 'spacefold:ssh:write',
  SSH_RESIZE: 'spacefold:ssh:resize',
  SSH_CLOSE: 'spacefold:ssh:close',
  SSH_EVENT: 'spacefold:ssh:event',

  // Slack Todo Inbox
  SLACK_GET_LISTENER_STATE: 'spacefold:slack:get-listener-state',
  SLACK_RESTART_LISTENER: 'spacefold:slack:restart-listener',
  SLACK_LIST_TODOS: 'spacefold:slack:list-todos',
  SLACK_GET_CONTEXT: 'spacefold:slack:get-context',
  SLACK_FETCH_FILE_PREVIEW: 'spacefold:slack:fetch-file-preview',
  SLACK_UPDATE_STATUS: 'spacefold:slack:update-status',
  SLACK_BATCH_UPDATE_STATUS: 'spacefold:slack:batch-update-status',
  SLACK_LIST_DRAFTS: 'spacefold:slack:list-drafts',
  SLACK_SAVE_DRAFT: 'spacefold:slack:save-draft',
  SLACK_SYNC: 'spacefold:slack:sync',
  SLACK_REPLY: 'spacefold:slack:reply',
  SLACK_REACT: 'spacefold:slack:react',
  SLACK_GET_FREQUENT_REACTIONS: 'spacefold:slack:get-frequent-reactions',
  SLACK_LIST_MENTION_TARGETS: 'spacefold:slack:list-mention-targets',
  SLACK_ASSIST_REPLY: 'spacefold:slack:assist-reply',
  SLACK_CANCEL_ASSIST: 'spacefold:slack:cancel-assist',
  SLACK_DOCTOR: 'spacefold:slack:doctor',
  SLACK_PICK_ENV_FILE: 'spacefold:slack:pick-env-file',
  SLACK_EVENT: 'spacefold:slack:event',

  // Mobile Companion (Tailnet-only bridge for Spacefold Mobile)
  MOBILE_COMPANION_GET_STATUS: 'spacefold:mobile-companion:get-status',
  MOBILE_COMPANION_SET_ENABLED: 'spacefold:mobile-companion:set-enabled',
  MOBILE_COMPANION_CREATE_PAIRING: 'spacefold:mobile-companion:create-pairing',
  MOBILE_COMPANION_REVOKE_DEVICE: 'spacefold:mobile-companion:revoke-device',
  MOBILE_COMPANION_REVOKE_ALL: 'spacefold:mobile-companion:revoke-all',

  // Mobile Bridge (Clipboard, Windows, Bidirectional Drop)
  MOBILE_BRIDGE_LIST_DROPS: 'spacefold:mobile-bridge:list-drops',
  MOBILE_BRIDGE_SEND_TEXT: 'spacefold:mobile-bridge:send-text',
  MOBILE_BRIDGE_SEND_CLIPBOARD: 'spacefold:mobile-bridge:send-clipboard',
  MOBILE_BRIDGE_SEND_FILES: 'spacefold:mobile-bridge:send-files',
  MOBILE_BRIDGE_PICK_AND_SEND_FILES: 'spacefold:mobile-bridge:pick-and-send-files',
  MOBILE_BRIDGE_DELETE_DROP: 'spacefold:mobile-bridge:delete-drop',
  MOBILE_BRIDGE_REVEAL_DROP_FILE: 'spacefold:mobile-bridge:reveal-drop-file',
  MOBILE_BRIDGE_GET_SYSTEM_STATUS: 'spacefold:mobile-bridge:get-system-status',
  MOBILE_BRIDGE_SET_KEEP_AWAKE: 'spacefold:mobile-bridge:set-keep-awake',
  MOBILE_BRIDGE_WAKE_DISPLAY: 'spacefold:mobile-bridge:wake-display',
  MOBILE_BRIDGE_EVENT: 'spacefold:mobile-bridge:event',

  // Antigravity Remote (Desktop monitoring & permission approval)
  AGY_GET_STATUS: 'spacefold:agy:get-status',
  AGY_LIST_SESSIONS: 'spacefold:agy:list-sessions',
  AGY_CANCEL_SESSION: 'spacefold:agy:cancel-session',
  AGY_RESPOND_PERMISSION: 'spacefold:agy:respond-permission',
  AGY_EVENT: 'spacefold:agy:event',

  // Desktop Self-Updater (GitHub Releases / custom feed)
  DESKTOP_UPDATE_GET_STATUS: 'spacefold:desktop-update:get-status',
  DESKTOP_UPDATE_CHECK: 'spacefold:desktop-update:check',
  DESKTOP_UPDATE_INSTALL: 'spacefold:desktop-update:install',
  DESKTOP_UPDATE_CANCEL: 'spacefold:desktop-update:cancel',
  DESKTOP_UPDATE_SET_FEED_URL: 'spacefold:desktop-update:set-feed-url',
  DESKTOP_UPDATE_EVENT: 'spacefold:desktop-update:event',

  // Preferences
  PREFS_GET: 'spacefold:prefs:get',
  PREFS_SET_THEME: 'spacefold:prefs:set-theme',
  PREFS_SET_SSH_FONT_SIZE: 'spacefold:prefs:set-ssh-font-size',
  PREFS_SET_SLACK_ENV_PATH: 'spacefold:prefs:set-slack-env-path',
  PREFS_SET_SLACK_SYNC_HOURS: 'spacefold:prefs:set-slack-sync-hours',
  PREFS_SET_SLACK_AGY_CONFIG: 'spacefold:prefs:set-slack-agy-config',
  PREFS_UPDATE_SLACK_SETTINGS: 'spacefold:prefs:update-slack-settings',
  PREFS_SAVE_PEER_CONFIG: 'spacefold:prefs:save-peer-config',
  PREFS_UPSERT_PORT_PRESET: 'spacefold:prefs:upsert-port-preset',
  PREFS_DELETE_PORT_PRESET: 'spacefold:prefs:delete-port-preset',
} as const;
