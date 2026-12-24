import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('sidebar status bar clearance outranks Obsidian workspace padding', () => {
  const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const rule = styles.match(/\.workspace-leaf-content \.view-content\.tangrow-sidebar\s*\{([^}]+)\}/);
  assert.match(rule?.[1] ?? '', /padding-bottom:\s*max\(\s*var\(--safe-area-inset-bottom, 0px\),/);
  assert.match(rule?.[1] ?? '', /calc\(16px \+ var\(--status-bar-scroll-padding, var\(--tangrow-status-bar-height, 0px\)\)\)/);
});

test('the AI top bar gives the title the room and keeps every icon in a narrow sidebar', () => {
  const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const title = styles.match(/\.tangrow-ai-top > \.tangrow-ai-title\s*\{([^}]+)\}/u)?.[1] ?? '';
  assert.match(title, /flex:\s*1 1 auto/u);
  assert.match(title, /min-width:\s*0/u);
  // Rows of the conversation list shorten their title and anchor instead of overflowing the sidebar.
  for (const cls of ['tangrow-ai-session-name', 'tangrow-ai-session-anchor']) {
    assert.match(styles.match(new RegExp(`\\.${cls}\\s*\\{([^}]+)\\}`, 'u'))?.[1] ?? '', /text-overflow:\s*ellipsis/u, cls);
  }
  const narrow = [...styles.matchAll(/@container\s*\(max-width:\s*260px\)\s*\{([\s\S]*?)\n\}/gu)].map((match) => match[1]!).join('\n');
  // Icon-only buttons in a narrow sidebar hide their label, never their icon (also a span).
  assert.doesNotMatch(narrow, /> span\s*\{\s*display:\s*none/u);
  assert.doesNotMatch(styles, /\.tangrow-ai-status|\.tangrow-ai-usage/u, 'the status bar is gone');
  // A long conversation scrolls under the top bar; its title, ＋ and ⋯ stay in reach.
  const top = styles.match(/\.tangrow-ai-top\s*\{([^}]+)\}/u)?.[1] ?? '';
  assert.match(top, /position:\s*sticky/u);
  assert.match(top, /background:\s*var\(--background-secondary\)/u);
});

test('the activation page draws its own outlined buttons, with or without the sidebar around it', () => {
  const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const line = styles.match(/([^{}]+)\{[^{}]*--tangrow-line:/u)?.[1] ?? '';
  assert.match(line, /\.tangrow-access-gate/u);
  assert.match(styles, /:is\([^)]*\.tangrow-access-gate[^)]*\) \.tangrow-button:where\(:not\(\.mod-cta\)\) \{ background: transparent;/u);
});
