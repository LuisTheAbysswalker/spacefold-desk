import type { Config } from 'tailwindcss';

const config: Config = {
  darkMode: 'class',
  content: ['./index.html', './src/renderer/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        sf: {
          bg: 'rgb(var(--sf-bg-rgb) / <alpha-value>)',
          surface: 'var(--sf-surface)',
          elevated: 'var(--sf-elevated)',
          recessed: 'var(--sf-recessed)',
          border: 'var(--sf-border)',
          'border-strong': 'var(--sf-border-strong)',
          accent: 'rgb(var(--sf-accent-rgb) / <alpha-value>)',
          'on-accent': 'rgb(var(--sf-on-accent-rgb) / <alpha-value>)',
          'accent-soft': 'var(--sf-accent-soft)',
          text: 'rgb(var(--sf-text-rgb) / <alpha-value>)',
          muted: 'rgb(var(--sf-muted-rgb) / <alpha-value>)',
          emerald: 'rgb(var(--sf-emerald-rgb) / <alpha-value>)',
          amber: 'rgb(var(--sf-amber-rgb) / <alpha-value>)',
          crimson: 'rgb(var(--sf-crimson-rgb) / <alpha-value>)',
        },
      },
      fontFamily: {
        sans: [
          'var(--sf-font-sans)',
          '-apple-system',
          'BlinkMacSystemFont',
          '"SF Pro Text"',
          '"Hiragino Sans GB"',
          '"PingFang SC"',
          'sans-serif',
        ],
        mono: [
          '"SF Mono"',
          'ui-monospace',
          'SFMono-Regular',
          'Menlo',
          'Monaco',
          'monospace',
        ],
      },
      boxShadow: {
        'sf-card': 'var(--sf-card-shadow)',
        'sf-glass': 'var(--sf-glass-shadow)',
      },
    },
  },
  plugins: [],
};

export default config;
