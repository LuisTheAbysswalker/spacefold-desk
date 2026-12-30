import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const RENDERER_ROOT = resolve(__dirname, '..');

function collectFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectFiles(full));
    } else if (/\.(ts|tsx|css)$/.test(entry) && !full.endsWith('theme-guard.test.ts')) {
      results.push(full);
    }
  }
  return results;
}

describe('Spacefold Zero-Purple, Soft Obsidian Glass & Unified Orb Guard', () => {
  it('contains zero purple hex codes, zero Tailwind purple/violet/indigo/fuchsia classes, and zero harsh #2B2B36 borders', () => {
    const bannedPatterns: readonly RegExp[] = [
      /#6d4aff/i,
      /#7c5cfc/i,
      /#8b6cf6/i,
      /#c4b5fd/i,
      /#2b2b36/i,
      /rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*0\.18\s*\)/i,
      /\b(?:bg|text|border|ring|from|to|via)-(?:purple|violet|indigo|fuchsia)-\d+/i,
      /\banimate-spin\b/,
      /\banimate-pulse\b/,
    ];

    const files = collectFiles(RENDERER_ROOT);
    expect(files.length).toBeGreaterThan(8);

    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const pattern of bannedPatterns) {
        if (pattern.test(content)) {
          violations.push(`${file} matched ${pattern.source}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('defines Catppuccin Macchiato Dark & Translucent Porcelain Light tokens in tokens.css', () => {
    const tokensPath = join(RENDERER_ROOT, 'styles', 'tokens.css');
    const css = readFileSync(tokensPath, 'utf8');

    // Catppuccin Macchiato Dark palette (Base #24273A, Mantle #1E2030, crisp white text #F0F4FF)
    expect(css).toContain('--sf-bg: #24273A;');
    expect(css).toContain('--sf-text: #F0F4FF;');
    expect(css).toContain('--sf-muted: #A5ADCB;');
    expect(css).toContain('rgba(34, 37, 56, 0.90)');
    expect(css).toContain('rgba(50, 54, 76, 0.92)');
    expect(css).toContain('rgba(26, 28, 43, 0.92)');
    expect(css).toContain('--sf-border: rgba(232, 238, 255, 0.11);');
    expect(css).toContain('--sf-border-subtle: rgba(232, 238, 255, 0.068);');
    expect(css).toContain('--sf-border-strong: rgba(232, 238, 255, 0.21);');
    expect(css).not.toContain('#060609');

    // V2 Light translucent porcelain glass palette
    expect(css).toContain('rgba(255, 255, 255, 0.72)');
    expect(css).toContain('rgba(255, 255, 255, 0.36)');
    expect(css).toContain('rgba(20, 20, 27, 0.075)');

    // Catppuccin Macchiato semantic accents
    expect(css).toContain('#A6DA95');
    expect(css).toContain('#F5A97F');
    expect(css).toContain('#ED8796');

    // Tailwind <alpha-value> RGB channel tokens for opacity modifiers
    expect(css).toContain('--sf-bg-rgb: 36 39 58;');
    expect(css).toContain('--sf-emerald-rgb: 166 218 149;');
    expect(css).toContain('--sf-amber-rgb: 245 169 127;');
    expect(css).toContain('--sf-crimson-rgb: 237 135 150;');

    // Reduced motion support
    expect(css).toContain('prefers-reduced-motion: reduce');
  });

  it('never applies Tailwind /opacity modifiers to pre-alpha sf-* surface tokens', () => {
    const preAlphaModifier = /\b(?:bg|border|text)-sf-(?:surface|elevated|recessed|accent-soft|border(?:-strong)?)\/\d+/;
    const files = collectFiles(RENDERER_ROOT);
    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      if (preAlphaModifier.test(content)) {
        violations.push(file);
      }
    }
    expect(violations).toEqual([]);
  });

  it('never renders unstyled OS-native <select>, type="color", or type="time" controls in renderer JSX', () => {
    const nativeControlPattern = /<select\b|type=["'](?:color|time)["']/;
    const files = collectFiles(RENDERER_ROOT).filter(
      (f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx'),
    );
    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      if (nativeControlPattern.test(content)) {
        violations.push(file);
      }
    }
    expect(violations).toEqual([]);
  });
});
