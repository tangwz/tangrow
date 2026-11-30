import assert from 'node:assert/strict';
import test from 'node:test';
import { stampHeadingDate } from '../src/note-tools';

test('heading dates preserve frontmatter, body text and existing closing markers', () => {
  const note = '---\ntitle: Keep this property\n---\n\n# A heading ###\n\nSelected body text.\n';
  assert.equal(stampHeadingDate(note, 'Unused title', '2026-11-08'), '---\ntitle: Keep this property\n---\n\n# A heading · 2026-11-08 ###\n\nSelected body text.\n');
});

test('fenced examples are skipped and repeated dates are idempotent', () => {
  const note = '```md\n# An example\n```\n\n# Actual heading\nBody';
  const dated = stampHeadingDate(note, 'Fallback', '2026-11-08');
  assert.equal(dated, '```md\n# An example\n```\n\n# Actual heading · 2026-11-08\nBody');
  assert.equal(stampHeadingDate(dated, 'Fallback', '2026-11-08'), dated);
});

test('setext headings and CRLF documents retain their format', () => {
  const note = 'A heading\r\n=========\r\n\r\nBody\r\n';
  assert.equal(stampHeadingDate(note, 'Unused', '2026-11-08'), 'A heading · 2026-11-08\r\n=========\r\n\r\nBody\r\n');
});

test('notes without headings receive a body title without changing file identity', () => {
  assert.equal(stampHeadingDate('Body text', 'Existing filename', '2026-11-08'), '# Existing filename · 2026-11-08\n\nBody text');
  assert.throws(() => stampHeadingDate('---\nunclosed: true', 'Title', '2026-11-08'), /frontmatter/);
  assert.throws(() => stampHeadingDate('Body', 'Title', '../escape'), /ISO/);
});

test('hidden ATX and setext headings are skipped across mixed Obsidian comments, HTML comments and code', () => {
  for (const [open, close, other] of [['%%', '%%', '<!--'], ['<!--', '-->', '%%']] as const) {
    const prefix = [`Literal \`${open}\` and \\${open}`, '    ' + open, '```markdown', open, '```', 'text ' + open,
      '# Hidden', 'Hidden setext', '=====', other, '```', close, ''].join('\n');
    const note = prefix + '# Visible\nBody';
    assert.equal(stampHeadingDate(note, 'Fallback', '2026-11-08'), prefix + '# Visible · 2026-11-08\nBody');
    const onlyHidden = open + '\n# Hidden\nHidden\n====\n';
    assert.equal(stampHeadingDate(onlyHidden, 'Fallback', '2026-11-08'), '# Fallback · 2026-11-08\n\n' + onlyHidden);
  }
});

test('stamps visible text outside trailing comments and leaves a date inside a comment alone', () => {
  for (const note of ['# Title <!-- 2026-11-08 -->', '# Title %% hidden', 'Title %% hidden %%\r\n=====']) {
    const dated = note.replace('Title', 'Title · 2026-11-08');
    assert.equal(stampHeadingDate(note, 'Fallback', '2026-11-08'), dated);
    assert.equal(stampHeadingDate(dated, 'Fallback', '2026-11-08'), dated);
  }
  assert.equal(stampHeadingDate('====\n# Real', 'Fallback', '2026-11-08'), '====\n# Real · 2026-11-08');
});

test('comment delimiters in quoted code fences and multiline code spans stay literal', () => {
  const prefix = 'Look at `this\n%%\ncode` and continue.\n\n> ```md\n> <!--\n> ```\n';
  const note = prefix + '# Visible';
  assert.equal(stampHeadingDate(note, 'Fallback', '2026-11-08'), prefix + '# Visible · 2026-11-08');
});

test('only a closing fence in the same blockquote can end a fenced example', () => {
  const examples = [
    // A quoted backtick or tilde fence is literal inside an unquoted code block.
    '~~~markdown\n> ~~~\n# Example\n~~~',
    '````md\n > > ````\n# Example\n````',
    // After a deeper marker inside code, the shallower quote still owns the fence.
    '> ~~~\n> > ~~~\n> %%\n  >   ~~~',
    // The inner quote ends. Read its parent’s fence as a new block on this same line.
    '> > ~~~\n> ~~~md\n> %%\n> ~~~',
    // Reaching ordinary text implicitly ends both quoted containers.
    '> > ~~~\n> > # Example',
    // Four columns of indentation are literal code and cannot close the fence.
    '~~~\n    ~~~\n# Example\n~~~',
    '~~~\n\t~~~\n# Example\n~~~',
    '> ~~~\n>     ~~~\n> %%\n  >   ~~~',
    // A tab advances to the next four-column stop, including after a quote prefix.
    '> ~~~\n>\t\t~~~\n> %%\n>\t~~~'
  ];
  for (const example of examples) {
    const note = example + '\n# Real heading\n';
    assert.equal(stampHeadingDate(note, 'Filename', '2026-11-08'), example + '\n# Real heading · 2026-11-08\n', example);
  }
});
