/**
 * Shared Slack emoji shortcode -> Unicode catalog & curated reaction presets.
 * Reused across both mrkdwn rendering and the Slack Inbox quick-reaction picker.
 */

export const SLACK_EMOJI_MAP: Readonly<Record<string, string>> = {
  '+1': '👍',
  thumbsup: '👍',
  '-1': '👎',
  thumbsdown: '👎',
  eyes: '👀',
  white_check_mark: '✅',
  heavy_check_mark: '✔️',
  check: '✅',
  x: '❌',
  no_entry_sign: '🚫',
  rocket: '🚀',
  fire: '🔥',
  tada: '🎉',
  party_popper: '🎉',
  partying_face: '🥳',
  warning: '⚠️',
  rotating_light: '🚨',
  pray: '🙏',
  heart: '❤️',
  orange_heart: '🧡',
  green_heart: '💚',
  blue_heart: '💙',
  sparkling_heart: '💖',
  100: '💯',
  bulb: '💡',
  memo: '📝',
  thinking_face: '🤔',
  wave: '👋',
  smile: '😄',
  grin: '😁',
  grinning: '😀',
  slightly_smiling_face: '🙂',
  blush: '😊',
  sweat_smile: '😅',
  joy: '😂',
  rofl: '🤣',
  sob: '😭',
  sob_happy: '🥹',
  sunglasses: '😎',
  wink: '😉',
  saluting_face: '🫡',
  melted_face: '🫠',
  ok_hand: '👌',
  clap: '👏',
  raised_hands: '🙌',
  handshake: '🤝',
  bow: '🙇',
  muscle: '💪',
  sparkles: '✨',
  bug: '🐛',
  wrench: '🔧',
  hammer_and_wrench: '🛠️',
  link: '🔗',
  lock: '🔒',
  bell: '🔔',
  hourglass_flowing_sand: '⏳',
  hourglass: '⌛',
  point_right: '👉',
  point_left: '👈',
  star: '⭐',
  star2: '🌟',
  zap: '⚡',
  ship: '🚢',
  construction: '🚧',
  mag: '🔍',
  speech_balloon: '💬',
  calendar: '📅',
  package: '📦',
  chart_with_upwards_trend: '📈',
  green_circle: '🟢',
  yellow_circle: '🟡',
  red_circle: '🔴',
  white_circle: '⚪',
  question: '❓',
  exclamation: '❗',
  pin: '📌',
  pushpin: '📌',
  coffee: '☕',
  tea: '🍵',
  beer: '🍺',
  clinking_glasses: '🥂',
  trophy: '🏆',
  medal: '🏅',
  checkered_flag: '🏁',
  heavy_plus_sign: '➕',
  arrow_up: '⬆️',
  white_sun_small_cloud: '🌤️',
  umbrella: '☔',
  clipboard: '📋',
  repeat: '🔁',
  point_up: '☝️',
  loudspeaker: '📢',
  mega: '📣',
  mag_right: '🔎',
  grey_question: '❔',
  grey_exclamation: '❕',
  bookmark: '🔖',
  paperclip: '📎',
  gear: '⚙️',
  unlock: '🔓',
  key: '🔑',
  shield: '🛡️',
  inbox_tray: '📥',
  outbox_tray: '📤',
  thought_balloon: '💭',
  white_small_square: '▫️',
  check_mark: '✔️',
  heavy_multiplication_x: '✖️',
  information_source: 'ℹ️',
  wastebasket: '🗑️',
};

export interface SlackPresetReaction {
  readonly emoji: string;
  readonly label: string;
}

export const CURATED_SLACK_REACTIONS: readonly SlackPresetReaction[] = [
  { emoji: 'eyes', label: '已看到 (👀)' },
  { emoji: '+1', label: '收到点赞 (👍)' },
  { emoji: 'white_check_mark', label: '已处理 (✅)' },
  { emoji: 'pray', label: '感谢辛苦 (🙏)' },
  { emoji: 'ok_hand', label: '没问题 (👌)' },
  { emoji: 'rocket', label: '出发发布 (🚀)' },
  { emoji: 'tada', label: '太棒了 (🎉)' },
  { emoji: 'fire', label: '很给力 (🔥)' },
  { emoji: '100', label: '完全赞同 (💯)' },
  { emoji: 'heart', label: '喜欢支持 (❤️)' },
  { emoji: 'saluting_face', label: '收到执行 (🫡)' },
  { emoji: 'clap', label: '点赞鼓掌 (👏)' },
  { emoji: 'raised_hands', label: '太赞了 (🙌)' },
  { emoji: 'thinking_face', label: '思考评估 (🤔)' },
  { emoji: 'tea', label: '喝茶休息 (🍵)' },
  { emoji: 'coffee', label: '来杯咖啡 (☕)' },
  { emoji: 'muscle', label: '加油推进 (💪)' },
  { emoji: 'sparkles', label: '亮眼细节 (✨)' },
];

const PRESET_LABEL_BY_CODE: ReadonlyMap<string, string> = new Map(
  CURATED_SLACK_REACTIONS.map((item) => [item.emoji, item.label]),
);

/**
 * Strips Slack skin-tone suffix (`::skin-tone-2`..`6`) and outer colons to get the base shortcode.
 */
export function stripEmojiSkinTone(shortcode: string): string {
  return shortcode
    .trim()
    .replace(/^:+|:+$/g, '')
    .replace(/::skin-tone-[2-6]$/i, '')
    .toLowerCase();
}

/**
 * Canonical deduplication key so equivalent aliases like `thumbsup` and `+1` don't repeat.
 */
export function canonicalReactionKey(shortcode: string): string {
  const base = stripEmojiSkinTone(shortcode);
  if (base === 'thumbsup') return '+1';
  if (base === 'thumbsdown') return '-1';
  if (base === 'party_popper') return 'tada';
  return base;
}

/**
 * Resolves a standard Slack shortcode (or its alias target) to a Unicode glyph, or null if custom.
 */
export function resolveSlackEmojiGlyph(shortcode: string, aliasOf?: string): string | null {
  const primary = SLACK_EMOJI_MAP[stripEmojiSkinTone(shortcode)];
  if (primary) {
    return primary;
  }
  if (aliasOf) {
    const aliased = SLACK_EMOJI_MAP[stripEmojiSkinTone(aliasOf)];
    if (aliased) {
      return aliased;
    }
  }
  return null;
}

/**
 * Human-readable accessible label for a Slack reaction button.
 */
export function formatReactionAccessibleLabel(shortcode: string, aliasOf?: string): string {
  const clean = shortcode.trim().replace(/^:+|:+$/g, '');
  const presetLabel = PRESET_LABEL_BY_CODE.get(canonicalReactionKey(clean));
  if (presetLabel) {
    return presetLabel;
  }
  const glyph = resolveSlackEmojiGlyph(clean, aliasOf);
  return glyph ? `:${clean}: (${glyph})` : `:${clean}:`;
}
