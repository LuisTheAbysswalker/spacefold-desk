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

  it('defines V2 Liquid Obsidian Dark & Translucent Porcelain Light tokens in tokens.css', () => {
    const tokensPath = join(RENDERER_ROOT, 'styles', 'tokens.css');
    const css = readFileSync(tokensPath, 'utf8');

    // V2 Dark liquid obsidian glass palette (soft borders, translucent frosted chrome)
    expect(css).toContain('--sf-bg: #060609;');
    expect(css).toContain('rgba(16, 16, 22, 0.56)');
    expect(css).toContain('rgba(26, 26, 35, 0.66)');
    expect(css).toContain('rgba(255, 255, 255, 0.028)');
    expect(css).toContain('rgba(10, 10, 16, 0.22)');
    expect(css).toContain('--sf-border: rgba(255, 255, 255, 0.062);');
    expect(css).toContain('--sf-border-subtle: rgba(255, 255, 255, 0.036);');
    expect(css).toContain('--sf-border-strong: rgba(255, 255, 255, 0.12);');

    // V2 Light translucent porcelain glass palette
    expect(css).toContain('rgba(255, 255, 255, 0.72)');
    expect(css).toContain('rgba(255, 255, 255, 0.36)');
    expect(css).toContain('rgba(20, 20, 27, 0.075)');

    // Semantic accents only
    expect(css).toContain('#34D399');
    expect(css).toContain('#F59E0B');
    expect(css).toContain('#F43F5E');

    // Tailwind <alpha-value> RGB channel tokens for opacity modifiers
    expect(css).toContain('--sf-emerald-rgb: 52 211 153;');
    expect(css).toContain('--sf-amber-rgb: 245 158 11;');
    expect(css).toContain('--sf-crimson-rgb: 244 63 94;');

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
});
