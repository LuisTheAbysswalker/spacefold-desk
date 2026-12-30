// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ShortcutKeys, parseShortcutTokens } from './ShortcutKeys';

afterEach(() => {
  cleanup();
});

describe('ShortcutKeys unified vector modifier glyphs', () => {
  it('parses Electron accelerators and pre-formatted labels into glyph and key tokens', () => {
    expect(parseShortcutTokens('CommandOrControl+Shift+S')).toEqual([
      { type: 'glyph', kind: 'cmd', symbol: '⌘' },
      { type: 'glyph', kind: 'shift', symbol: '⇧' },
      { type: 'text', value: 'S' },
    ]);

    expect(parseShortcutTokens('Ctrl+Alt+Shift+\\')).toEqual([
      { type: 'glyph', kind: 'ctrl', symbol: '⌃' },
      { type: 'glyph', kind: 'alt', symbol: '⌥' },
      { type: 'glyph', kind: 'shift', symbol: '⇧' },
      { type: 'text', value: '\\' },
    ]);

    expect(parseShortcutTokens('⌘↵', { formatted: true })).toEqual([
      { type: 'glyph', kind: 'cmd', symbol: '⌘' },
      { type: 'glyph', kind: 'enter', symbol: '↵' },
    ]);
  });

  it('renders custom inline SVG glyphs for Command & Shift while keeping accessible Unicode textContent', () => {
    const { container } = render(
      <ShortcutKeys shortcut="CommandOrControl+Shift+S" testId="shortcut-sample" />,
    );

    const el = screen.getByTestId('shortcut-sample');
    expect(el).toHaveTextContent('⌘⇧S');
    expect(container.querySelector('svg[data-shortcut-glyph="cmd"]')).not.toBeNull();
    expect(container.querySelector('svg[data-shortcut-glyph="shift"]')).not.toBeNull();
  });
});
