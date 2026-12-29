import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Obsidian's default theme colors (light and dark) behind the variables Tangrow's small text uses.
const THEMES: Record<string, Record<string, string>> = {
  light: {
    'text-accent': '#8a5cf5', 'interactive-normal': '#ffffff',
    'text-normal': '#222222', 'text-muted': '#5c5c5c', 'text-faint': '#ababab', 'text-error': '#e93147', 'text-success': '#08b94e',
    'text-warning': '#ec7500', 'background-primary': '#ffffff', 'background-secondary': '#f6f6f6'
  },
  dark: {
    'text-accent': '#a68af9', 'interactive-normal': '#333333',
    'text-normal': '#dadada', 'text-muted': '#b3b3b3', 'text-faint': '#666666', 'text-error': '#fb464c', 'text-success': '#44cf6e',
    'text-warning': '#e9973f', 'background-primary': '#1c1c1c', 'background-secondary': '#282828'
  }
};

type Rgba = [number, number, number, number];

/** Resolves `var(--x)`, `transparent` and `color-mix(in srgb, A p%, B)` against a theme. */
function color(expression: string, theme: Record<string, string>): Rgba {
  const value = expression.trim();
  if (value === 'transparent') return [0, 0, 0, 0];
  const variable = /^var\(--([a-z-]+)\)$/u.exec(value);
  if (variable) {
    const hex = theme[variable[1]!];
    assert.ok(hex, `no default for --${variable[1]}`);
    return [0, 2, 4].map((index) => parseInt(hex.slice(1 + index, 3 + index), 16)).concat(1) as Rgba;
  }
  const mix = /^color-mix\(in srgb,\s*(.+?)\s+(\d+)%,\s*(.+)\)$/u.exec(value);
  assert.ok(mix, `unsupported color ${value}`);
  const [a, b, p] = [color(mix[1]!, theme), color(mix[3]!, theme), Number(mix[2]) / 100];
  const alpha = a[3] * p + b[3] * (1 - p);
  // color-mix interpolates premultiplied components.
  const channel = (index: number) => alpha ? (a[index]! * a[3] * p + b[index]! * b[3] * (1 - p)) / alpha : 0;
  return [channel(0), channel(1), channel(2), alpha];
}

function over(top: Rgba, bottom: Rgba): Rgba {
  return [0, 1, 2].map((index) => top[index]! * top[3] + bottom[index]! * (1 - top[3])).concat(1) as Rgba;
}

function contrast(foreground: Rgba, background: Rgba): number {
  const luminance = (rgb: Rgba) => {
    const [r, g, b] = rgb.slice(0, 3).map((value) => { const v = value / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [light, dark] = [luminance(foreground), luminance(background)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}

const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
function declaration(selector: string, property: string): string | undefined {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const rule = new RegExp(`(?:^|\\n|,\\s*)${escaped}(?:\\s*,[^{]*)?\\s*\\{([^}]+)\\}`, 'u').exec(styles)?.[1];
  assert.ok(rule, `no rule for ${selector}`);
  return new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+?)\\s*(?:;|$)`, 'u').exec(rule)?.[1];
}

test('small text in the AI review and the task view reads at 4.5:1 in the default light and dark themes (#116)', () => {
  // [selector, background under it (the element's own, else this)]
  const cases: Array<[string, string]> = [
    ['.tangrow-engine-diff-added', 'var(--background-secondary)'],
    ['.tangrow-engine-diff-context', 'var(--background-secondary)'],
    ['.tangrow-engine-badge.is-low', 'var(--background-primary)'],
    ['.tangrow-engine-badge.is-warning', 'var(--background-primary)'],
    ['.tangrow-tasks-keys', 'var(--background-primary)'],
    ['.tangrow-task-meta > .is-overdue', 'var(--background-primary)'],
    ['.tangrow-task-meta > .is-overdue', 'var(--background-secondary)'],
    ['.tangrow-tasks-group-title.is-overdue button', 'var(--background-primary)']
  ];
  for (const [name, theme] of Object.entries(THEMES)) {
    for (const [selector, base] of cases) {
      const text = declaration(selector, 'color');
      assert.ok(text, `${selector} sets a text color`);
      const own = declaration(selector, 'background');
      const background = own ? over(color(own, theme), color(base, theme)) : color(base, theme);
      const ratio = contrast(over(color(text, theme), background), background);
      assert.ok(ratio >= 4.5, `${selector} in ${name}: ${ratio.toFixed(2)}:1`);
    }
  }
});

for (const [name, theme] of Object.entries(THEMES)) {
  for (const [selector, background] of [
    ['.tangrow-bot-view button.tangrow-bot-action.is-danger', 'var(--background-secondary)'],
    ['.tangrow-ai-model-bar .tangrow-ai-model-button[data-state="off"]', 'var(--interactive-normal)']
  ] as const) {
    test(`Bot sidebar · ${selector} reads at 4.5:1 in ${name} mode (#223)`, () => {
      const ink = color(declaration(selector, 'color')!, theme);
      const base = color(background, theme);
      const ratio = contrast(over(ink, base), base);
      assert.ok(ratio >= 4.5, `Measured ${ratio.toFixed(2)}:1`);
    });
  }
}

test('the contrast check reproduces the measured failures it guards against (#116)', () => {
  const light = THEMES.light!;
  const ratio = (text: string, background: string) => contrast(color(text, light), color(background, light));
  // The values measured in real Obsidian before the fix.
  assert.equal(ratio('var(--text-success)', 'var(--background-secondary)').toFixed(2), '2.41');
  assert.equal(ratio('var(--text-faint)', 'var(--background-primary)').toFixed(2), '2.30');
  assert.equal(ratio('var(--text-error)', 'var(--background-primary)').toFixed(2), '4.20');
  assert.equal(contrast(color('var(--text-success)', light), over(color('color-mix(in srgb, var(--text-success) 12%, var(--background-primary))', light), color('var(--background-primary)', light))).toFixed(2), '2.31');
});
