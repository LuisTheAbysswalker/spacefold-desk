import { DEFAULT_SEND_CLIPBOARD_SHORTCUT } from '../../shared/types';

const MODIFIER_SYMBOLS: Readonly<Record<string, string>> = {
  commandorcontrol: '⌘',
  cmdorctrl: '⌘',
  command: '⌘',
  cmd: '⌘',
  super: '⌘',
  meta: '⌘',
  control: '⌃',
  ctrl: '⌃',
  shift: '⇧',
  alt: '⌥',
  option: '⌥',
};

export function formatShortcutLabel(accelerator: string | undefined): string {
  const raw = (accelerator ?? '').trim() || DEFAULT_SEND_CLIPBOARD_SHORTCUT;
  const parts = raw
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return '⌘⇧D';
  }
  return parts
    .map((part) => {
      const symbol = MODIFIER_SYMBOLS[part.toLowerCase()];
      if (symbol) {
        return symbol;
      }
      return part.length === 1 ? part.toUpperCase() : part;
    })
    .join('');
}

export function isEditableKeyboardTarget(node: EventTarget | null): boolean {
  if (!(node instanceof HTMLElement)) {
    return false;
  }
  const tag = node.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (node.isContentEditable || node.getAttribute('contenteditable') === 'true') {
    return true;
  }
  return node.closest('[contenteditable="true"]') !== null;
}
