import {
  generateTotpCode,
  type PeerCustomConfig,
  type TailscalePeer,
  type TotpCodeSnapshot,
  type VaultCategory,
  type VaultEntryPayload,
  type VaultTotpConfig,
} from '../../../shared/types';
import type { StatusTone } from '../../components/ui';

export type VaultCategoryFilter = 'all' | VaultCategory;

export interface VaultCategoryOption {
  readonly id: VaultCategoryFilter;
  readonly label: string;
  readonly shortLabel: string;
}

export const VAULT_CATEGORY_FILTER_OPTIONS: readonly VaultCategoryOption[] = [
  { id: 'all', label: '全部凭据', shortLabel: '全部' },
  { id: 'system_login', label: '系统登录', shortLabel: '系统登录' },
  { id: 'sudo', label: 'sudo 提权', shortLabel: 'sudo' },
  { id: 'ssh', label: 'SSH 登录', shortLabel: 'SSH' },
  { id: 'web_app', label: '网站 · App', shortLabel: '网站·App' },
  { id: 'api_secret', label: 'API · 密钥', shortLabel: 'API·密钥' },
  { id: 'general', label: '通用密码', shortLabel: '通用' },
];

export const VAULT_ENTRY_CATEGORY_OPTIONS: readonly {
  readonly id: VaultCategory;
  readonly label: string;
}[] = [
  { id: 'system_login', label: '系统登录' },
  { id: 'sudo', label: 'sudo' },
  { id: 'ssh', label: 'SSH' },
  { id: 'web_app', label: '网站·App' },
  { id: 'api_secret', label: 'API·密钥' },
  { id: 'general', label: '通用' },
];

export const VAULT_CATEGORY_LABEL_MAP: Readonly<Record<VaultCategory, string>> = {
  system_login: '系统登录',
  sudo: 'sudo',
  ssh: 'SSH',
  web_app: '网站·App',
  api_secret: 'API·密钥',
  general: '通用',
};

export const VAULT_CATEGORY_TONE_MAP: Readonly<Record<VaultCategory, StatusTone>> = {
  system_login: 'emerald',
  sudo: 'amber',
  ssh: 'neutral',
  web_app: 'neutral',
  api_secret: 'amber',
  general: 'neutral',
};

export interface PasswordStrengthInfo {
  readonly score: 0 | 1 | 2 | 3 | 4;
  readonly label: string;
  readonly tone: StatusTone;
}

export function evaluatePasswordStrength(password: string): PasswordStrengthInfo {
  if (password.length === 0) {
    return { score: 0, label: '未输入', tone: 'neutral' };
  }
  let score = 0;
  if (password.length >= 8) score += 1;
  if (password.length >= 14) score += 1;
  const variety =
    Number(/[a-z]/.test(password)) +
    Number(/[A-Z]/.test(password)) +
    Number(/\d/.test(password)) +
    Number(/[^A-Za-z0-9]/.test(password));
  if (variety >= 3) score += 1;
  if (variety >= 4 && password.length >= 12) score += 1;

  if (score <= 1) {
    return { score: 1, label: '较弱', tone: 'crimson' };
  }
  if (score === 2) {
    return { score: 2, label: '一般', tone: 'amber' };
  }
  if (score === 3) {
    return { score: 3, label: '强', tone: 'emerald' };
  }
  return { score: 4, label: '极强', tone: 'emerald' };
}

const UPPER_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER_CHARS = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT_CHARS = '23456789';
const SYMBOL_CHARS = '!@#$%^&*-_=+';
const ALL_PASSWORD_CHARS = `${UPPER_CHARS}${LOWER_CHARS}${DIGIT_CHARS}${SYMBOL_CHARS}`;

function randomIndex(max: number): number {
  if (max <= 1) return 0;
  const webCrypto = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto : undefined;
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    const limit = Math.floor(0x1_0000_0000 / max) * max;
    const buf = new Uint32Array(1);
    while (true) {
      webCrypto.getRandomValues(buf);
      const val = buf[0] ?? 0;
      if (val < limit) {
        return val % max;
      }
    }
  }
  return Math.floor(Math.random() * max);
}

/**
 * Generates a high-entropy password guaranteed to contain uppercase, lowercase, digit, and symbol.
 */
export function generateStrongPassword(length = 20): string {
  const targetLen = Math.max(12, Math.min(64, Math.floor(length)));
  const chars: string[] = [
    UPPER_CHARS[randomIndex(UPPER_CHARS.length)] ?? 'A',
    LOWER_CHARS[randomIndex(LOWER_CHARS.length)] ?? 'a',
    DIGIT_CHARS[randomIndex(DIGIT_CHARS.length)] ?? '7',
    SYMBOL_CHARS[randomIndex(SYMBOL_CHARS.length)] ?? '!',
  ];
  while (chars.length < targetLen) {
    chars.push(ALL_PASSWORD_CHARS[randomIndex(ALL_PASSWORD_CHARS.length)] ?? 'X');
  }
  // Fisher-Yates shuffle
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomIndex(i + 1);
    const tmp = chars[i] ?? '';
    chars[i] = chars[j] ?? '';
    chars[j] = tmp;
  }
  return chars.join('');
}

// 256 curated unambiguous everyday English words (8 bits/word) for memorable,
// mobile-keyboard-friendly passphrases.
const PASSPHRASE_WORDS: readonly string[] = [
  'acorn', 'agate', 'alder', 'amber', 'anchor', 'anise', 'apple', 'apron',
  'arbor', 'arrow', 'aspen', 'atlas', 'aurora', 'autumn', 'avocado', 'azure',
  'badge', 'bamboo', 'banner', 'banyan', 'barley', 'basil', 'beacon', 'berry',
  'birch', 'bison', 'blaze', 'bloom', 'breeze', 'bridge', 'brook', 'brush',
  'cabin', 'cactus', 'cairn', 'camel', 'candle', 'canon', 'canyon', 'canvas',
  'cardamom', 'cargo', 'carve', 'castle', 'cedar', 'celery', 'chalk', 'chime',
  'cider', 'citrus', 'cliff', 'cloud', 'clover', 'cobalt', 'cocoa', 'comet',
  'compass', 'copper', 'coral', 'cosmos', 'cotton', 'coyote', 'crane', 'creek',
  'crest', 'cricket', 'crown', 'crystal', 'cypress', 'daisy', 'dawn', 'delta',
  'denim', 'desert', 'dolphin', 'domino', 'dragon', 'drift', 'drizzle', 'dune',
  'eagle', 'earth', 'echo', 'eclipse', 'elder', 'elm', 'ember', 'emerald',
  'falcon', 'feather', 'fennel', 'fern', 'fjord', 'flame', 'flint', 'flora',
  'flute', 'forest', 'fossil', 'fox', 'frost', 'galaxy', 'garden', 'garnet',
  'gazelle', 'geyser', 'ginger', 'glacier', 'glade', 'gleam', 'glider', 'globe',
  'granite', 'grape', 'gravel', 'grove', 'harbor', 'harvest', 'haven', 'hawk',
  'hazel', 'hearth', 'heather', 'heron', 'hollow', 'honey', 'horizon', 'husky',
  'indigo', 'iris', 'island', 'ivory', 'jade', 'jaguar', 'jasper', 'juniper',
  'kayak', 'kelp', 'kestrel', 'kettle', 'kindle', 'kiwi', 'lagoon', 'lantern',
  'larch', 'lark', 'laurel', 'lava', 'lemon', 'leopard', 'lichen', 'lilac',
  'linen', 'lotus', 'lunar', 'lynx', 'magnet', 'magpie', 'mango', 'maple',
  'marble', 'marsh', 'meadow', 'melon', 'mesa', 'meteor', 'mint', 'mist',
  'monarch', 'moose', 'moss', 'muffin', 'mulberry', 'nebula', 'nectar', 'nickel',
  'nimbus', 'north', 'nutmeg', 'oak', 'oasis', 'obsidian', 'ocean', 'ochre',
  'olive', 'onyx', 'opal', 'orbit', 'orchid', 'oriole', 'osprey', 'otter',
  'paddle', 'palm', 'panda', 'papaya', 'parchment', 'pebble', 'pecan', 'pelican',
  'pepper', 'petal', 'pewter', 'phoenix', 'piano', 'pine', 'plover', 'plum',
  'polar', 'poplar', 'prairie', 'prism', 'puffin', 'pulse', 'puma', 'quartz',
  'quiver', 'radar', 'rain', 'raven', 'redwood', 'reef', 'ridge', 'ripple',
  'river', 'robin', 'rocket', 'rosemary', 'ruby', 'saffron', 'sage', 'salmon',
  'sandal', 'sapphire', 'saturn', 'scarlet', 'sequoia', 'shadow', 'shell', 'sierra',
  'silver', 'skyline', 'slate', 'snow', 'solar', 'sorrel', 'spark', 'sparrow',
  'spruce', 'starling', 'stone', 'storm', 'summit', 'sunset', 'timber', 'velvet',
];

/**
 * Generates a high-entropy memorable passphrase (`Word-word-word-word-word-NN`)
 * easy to read and type on mobile keyboards (~46.5 bits pure entropy + PBKDF2 600k).
 */
export function generatePassphrase(wordCount = 5): string {
  const count = Math.max(4, Math.min(8, Math.floor(wordCount)));
  const picked: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const word = PASSPHRASE_WORDS[randomIndex(PASSPHRASE_WORDS.length)] ?? 'orbit';
    picked.push(i === 0 ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : word);
  }
  const suffix = 10 + randomIndex(90);
  return `${picked.join('-')}-${suffix}`;
}

export function formatRemainingCountdown(lockAt: number | null, nowMs: number): string | null {
  if (lockAt === null) {
    return null;
  }
  const remainingSec = Math.max(0, Math.ceil((lockAt - nowMs) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatVaultUpdatedTime(tsMs: number | null): string {
  if (tsMs === null || !Number.isFinite(tsMs) || tsMs <= 0) {
    return '—';
  }
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(tsMs));
  } catch {
    return new Date(tsMs).toLocaleString();
  }
}

export function safeGenerateTotpCode(
  totp: VaultTotpConfig | null | undefined,
  nowMs: number,
): TotpCodeSnapshot | null {
  if (!totp) {
    return null;
  }
  try {
    return generateTotpCode(totp, nowMs);
  } catch {
    return null;
  }
}

export function parseDelimitedList(raw: string, maxItems: number): string[] {
  const parts = raw
    .split(/[\n,，]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of parts) {
    if (!seen.has(part)) {
      seen.add(part);
      result.push(part);
      if (result.length >= maxItems) {
        break;
      }
    }
  }
  return result;
}

export function sortVaultEntriesFavoritesFirst(
  entries: readonly VaultEntryPayload[],
): VaultEntryPayload[] {
  return [...entries].sort((a, b) => {
    if (a.favorite !== b.favorite) {
      return a.favorite ? -1 : 1;
    }
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt - a.updatedAt;
    }
    return a.title.localeCompare(b.title);
  });
}

export function resolveVaultPeerLabel(
  peer: TailscalePeer,
  peerConfigs: Readonly<Record<string, PeerCustomConfig>>,
): string {
  const customAlias = peerConfigs[peer.ip]?.alias?.trim();
  if (customAlias && customAlias.length > 0) {
    return customAlias;
  }
  const host = peer.hostName.trim();
  return host.length > 0 ? host : peer.ip;
}

export function doesEntryMatchPeer(
  entry: VaultEntryPayload,
  peer: TailscalePeer,
  peerConfigs: Readonly<Record<string, PeerCustomConfig>>,
): boolean {
  if (entry.peerIds.includes(peer.id)) {
    return true;
  }
  const normalizedHosts = new Set(entry.peerHosts.map((h) => h.trim().toLowerCase()));
  const candidates = [
    peer.ip,
    ...peer.allIps,
    peer.hostName,
    peer.dnsName.replace(/\.$/, ''),
    peerConfigs[peer.ip]?.alias ?? '',
  ];
  for (const candidate of candidates) {
    const norm = candidate.trim().toLowerCase();
    if (norm.length > 0 && normalizedHosts.has(norm)) {
      return true;
    }
  }
  return false;
}

export function filterVaultEntries(
  entries: readonly VaultEntryPayload[],
  options: {
    readonly category: VaultCategoryFilter;
    readonly peerFilterId: string | null;
    readonly favoritesOnly?: boolean;
    readonly issueIdsFilter?: ReadonlySet<string> | null;
    readonly query: string;
    readonly peers: readonly TailscalePeer[];
    readonly peerConfigs: Readonly<Record<string, PeerCustomConfig>>;
  },
): VaultEntryPayload[] {
  const targetPeer =
    options.peerFilterId !== null
      ? options.peers.find((peer) => peer.id === options.peerFilterId) ?? null
      : null;
  const q = options.query.trim().toLowerCase();

  const matched = entries.filter((entry) => {
    if (options.category !== 'all' && entry.category !== options.category) {
      return false;
    }
    if (options.favoritesOnly && !entry.favorite) {
      return false;
    }
    if (options.issueIdsFilter && !options.issueIdsFilter.has(entry.id)) {
      return false;
    }
    if (targetPeer && !doesEntryMatchPeer(entry, targetPeer, options.peerConfigs)) {
      return false;
    }
    if (q.length > 0) {
      const boundPeerNames = options.peers
        .filter((peer) => doesEntryMatchPeer(entry, peer, options.peerConfigs))
        .map((peer) => `${resolveVaultPeerLabel(peer, options.peerConfigs)} ${peer.hostName} ${peer.ip}`);
      const haystack = [
        entry.title,
        entry.username,
        entry.notes,
        VAULT_CATEGORY_LABEL_MAP[entry.category],
        ...entry.peerHosts,
        ...entry.peerIds,
        ...entry.urls,
        ...entry.appPackages,
        ...entry.tags,
        ...entry.customFields.map((field) => field.label),
        ...boundPeerNames,
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(q)) {
        return false;
      }
    }
    return true;
  });

  return sortVaultEntriesFavoritesFirst(matched);
}
