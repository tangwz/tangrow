import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('sidebar status bar clearance outranks Obsidian workspace padding', () => {
  const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const rule = styles.match(/\.workspace-leaf-content \.view-content\.tangrow-sidebar\s*\{([^}]+)\}/);
  assert.match(rule?.[1] ?? '', /padding-bottom:\s*max\(\s*var\(--safe-area-inset-bottom, 0px\),/);
  assert.match(rule?.[1] ?? '', /calc\(16px \+ var\(--status-bar-scroll-padding, var\(--tangrow-status-bar-height, 0px\)\)\)/);
});

test('AI sidebar usage uses the status bar font and moves to its own line in a narrow sidebar', () => {
  const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const status = styles.match(/\.tangrow-ai-status\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.match(status, /font-family:\s*var\(--font-monospace\)/u);
  const usageRules = [...styles.matchAll(/\.tangrow-ai-status > \.tangrow-ai-usage\s*\{([^}]+)\}/gu)];
  assert.equal(usageRules.filter(([, declarations]) => /display:\s*none/u.test(declarations!)).length, 0, 'usage is never hidden');
  const narrow = [...styles.matchAll(/@container\s*\(max-width:\s*260px\)\s*\{([\s\S]*?)\n\}/gu)]
    .map((match) => match[1]!).find((block) => block.includes('.tangrow-ai-status')) ?? '';
  assert.match(narrow, /\.tangrow-ai-status > \.tangrow-ai-usage\s*\{[^}]*flex:\s*1 0 100%/u);
  // Icon-only buttons in a narrow sidebar hide their label, never their icon (also a span).
  assert.doesNotMatch(narrow, /> span\s*\{\s*display:\s*none/u);
});
