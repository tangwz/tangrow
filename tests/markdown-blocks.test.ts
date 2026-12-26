import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { headingAt, locateQuoteIn } from '../src/engine/chat';
import { parseSafeMarkdown } from '../src/engine/chat-markdown';
import { sectionText } from '../src/engine/context';
import { taskLines } from '../src/engine/context-rules';
import { appendLine, appendToSection, sectionTitles } from '../src/engine/markdown-edit';
import { visibleMarkdown } from '../src/engine/tasks/connect-card';
import { planTaskText } from '../src/engine/tasks/project-plan';

const hidden: Record<string, string> = {
  'a shorter fence inside a longer one': '````md\n```\n## Fake\n```\n````',
  'a different fence inside a tilde fence': '~~~~\n```\n## Fake\n~~~~',
  'a fence line with trailing text': '```\n``` js\n## Fake\n```',
  'an HTML comment over several lines': '<!--\n## Fake\n-->',
  'an Obsidian comment over several lines': '%%\n## Fake\n%%',
  'an HTML block': '<div>\n## Fake\n</div>'
};

for (const [name, block] of Object.entries(hidden)) {
  test(`reading and writing agree on headings around ${name}`, () => {
    const body = `# Title\n\n${block}\n\n## Real\n\nPassage.`;
    assert.deepEqual(sectionTitles(body), ['Title', 'Real']);
    assert.equal(sectionText(body, 'Fake'), null);
    assert.equal(sectionText(body, 'Real'), '## Real\n\nPassage.');
    assert.equal(sectionText(body, 'Title'), body);
    assert.equal(headingAt(body, body.indexOf('Fake')), 'Title');
    assert.equal(headingAt(body, body.indexOf('Passage')), 'Real');
  });
}

test('backticks after an opening run make inline code, not a fence', () => {
  const body = '# Title\n\n``` is `not a fence\n\n## Real\n\n- [ ] Task [[Note]]';
  assert.deepEqual(sectionTitles(body), ['Title', 'Real']);
  assert.equal(headingAt(body, body.length), 'Real');
  assert.deepEqual(taskLines(body).map(({ text }) => text), ['Task [[Note]]']);
  assert.ok(visibleMarkdown(body).includes('[[Note]]'));
});

test('tasks and links agree on what is code or a comment', () => {
  for (const body of [
    '~~~\n~~~ js\n- [ ] Fake [[Note]]\n~~~',
    '> ```\n> - [ ] Fake [[Note]]\n> ```',
    '```\n> ```\n- [ ] Fake [[Note]]\n```',
    '- ```\n  - [ ] Fake [[Note]]\n  ```',
    'Text\n\n    - [ ] Fake [[Note]]',
    '%%\n- [ ] Fake [[Note]]\n%%'
  ]) {
    assert.deepEqual(taskLines(body), [], body);
    assert.ok(!visibleMarkdown(body).includes('[[Note]]'), body);
  }
});

test('a quoted fence ends with its quote', () => {
  const body = '> ```\n> code\n\n- [ ] Real [[Note]]';
  assert.deepEqual(taskLines(body).map(({ text }) => text), ['Real [[Note]]']);
  assert.ok(visibleMarkdown(body).includes('[[Note]]'));
});

test('an unmatched backtick does not hide links in later paragraphs', () => {
  assert.ok(visibleMarkdown('A stray ` here\n\n[[Note]]\n\nAnother ` there').includes('[[Note]]'));
});

test('text after a closed comment keeps its links but is not a task', () => {
  const body = '<!-- note\n--> - [ ] Fake [[Note]]';
  assert.deepEqual(taskLines(body), []);
  assert.ok(visibleMarkdown(body).includes('[[Note]]'));
});

test('comment signs inside inline code stay in headings and planned tasks', () => {
  const body = '## The `<!--` sign\n\nText.\n\n## Next';
  assert.deepEqual(sectionTitles(body), ['The `<!--` sign', 'Next']);
  assert.equal(sectionText(body, 'The `<!--` sign'), '## The `<!--` sign\n\nText.');
  assert.equal(appendToSection(body, 'The `<!--` sign', '- x').body, '## The `<!--` sign\n\nText.\n- x\n\n## Next');
  assert.equal(planTaskText('Document the `<!--` and `%%` signs today'), 'Document the `<!--` and `%%` signs today');
});

test('a planned task never opens a comment', () => {
  assert.equal(planTaskText('Escaped \\`<!--` text'), 'Escaped \\`');
  assert.equal(planTaskText('One <!-- two\nthree --> four'), 'One four');
  for (let length = 0; length < 600; length++) {
    const text = planTaskText(`${'x'.repeat(length)} \`<!-- code\` and \`%% more\` end`);
    const outside = text.replace(/`[^`]*`/gu, '');
    assert.ok(!/<!--|%%/u.test(outside), `${length}: ${text.slice(-40)}`);
  }
});

test('a heading comment does not stop its section from being found', () => {
  const body = '## Real %%draft%%\n\nPassage.';
  assert.equal(sectionText(body, 'Real'), body);
  assert.equal(sectionText(body, 'Real %%draft%%'), body);
});

test('a repeated quote is found under its real section', () => {
  const body = '~~~~\n```\n~~~~\n\n## One\n\nSame.\n\n## Two\n\nSame.';
  assert.equal(locateQuoteIn(body, 'Same.', 'Two')?.start, body.lastIndexOf('Same.'));
});

test('a code block in an answer ends only at its own closing fence', () => {
  assert.deepEqual(parseSafeMarkdown('```\na\n``` b\nc\n```\nafter', () => null), [
    { kind: 'code', text: 'a\n``` b\nc' },
    { kind: 'paragraph', inlines: [{ kind: 'text', text: 'after' }] }
  ]);
});

test('an indented fence under a list item closes at its own indentation', () => {
  const body = '- item\n\n    ```\n    - [ ] Fake\n    ```\n\n- [ ] Real [[Note]]';
  assert.deepEqual(taskLines(body).map(({ text }) => text), ['Real [[Note]]']);
  assert.ok(visibleMarkdown(body).includes('[[Note]]'));
});

test('a fence closes up to three spaces past where its block starts', () => {
  const nested = '- Item\n  ```\n  ## Fake\n    ```\n\n## Real\n\nPassage [[Note]]';
  assert.deepEqual(sectionTitles(nested), ['Real']);
  assert.equal(sectionText(nested, 'Real'), '## Real\n\nPassage [[Note]]');
  assert.equal(headingAt(nested, nested.length), 'Real');
  assert.ok(visibleMarkdown(nested).includes('[[Note]]'));
  const top = '```\n    ```\n- [ ] Fake [[Example]]\n```\n\n- [ ] Real [[Note]]';
  assert.deepEqual(taskLines(top).map(({ text }) => text), ['Real [[Note]]']);
  assert.ok(!visibleMarkdown(top).includes('[[Example]]'));
  assert.ok(visibleMarkdown(top).includes('[[Note]]'));
});

test('a fence after a quote or list ends only at its own closing line', () => {
  for (const before of ['> Quote', '- Item\n\nText']) {
    const body = `${before}\n\n  \`\`\`\n    \`\`\`\n## Fake\n  \`\`\`\n\n## Real\n\nText.`;
    assert.deepEqual(sectionTitles(body), ['Real'], before);
    assert.equal(appendToSection(body, 'Fake', '- new').body, `${body}\n\n## Fake\n\n- new\n`, before);
  }
});

test('a fence indented under a list item hides its headings and comment signs', () => {
  for (const body of [
    '## Top\n\n- Item\n\n    ```\n  ## Fake\n    %% Fake\n    ```\n\n## Real\n\nPassage.',
    '## Top\n\n- Item\n\n\t```mermaid\n\t%% Fake\n\t```\n\n## Real\n\nPassage.',
    '## Top\n\n- ```\n  ## Fake\n  ```\n\n## Real\n\nPassage.',
    '## Top\n\n1. One\n   - Two\n     ```\n     %% Fake\n     ```\n\n## Real\n\nPassage.'
  ]) {
    assert.deepEqual(sectionTitles(body), ['Top', 'Real'], body);
    assert.equal(sectionText(body, 'Real'), '## Real\n\nPassage.', body);
    assert.equal(headingAt(body, body.length), 'Real', body);
  }
});

test('an unclosed fence in a list item ends with the item', () => {
  const body = '- ```text\n  sample\n- [ ] Review [[Note]]\n\n## Real';
  assert.deepEqual(taskLines(body).map(({ text }) => text), ['Review [[Note]]']);
  assert.ok(visibleMarkdown(body).includes('[[Note]]'));
  assert.deepEqual(sectionTitles(body), ['Real']);
});

test('a task added after an unclosed list fence stays out of its list item', () => {
  for (const body of ['- Example\n\n    ```\n    code', '- Example\n  ```\n  code']) {
    assert.equal(appendLine(body, '- [ ] New').body, `${body}\n- [ ] New\n`);
  }
  assert.equal(appendLine('```\ncode', '- [ ] New').body, '- [ ] New\n```\ncode');
});

test('a heading inside a list item does not end the section around it', () => {
  const body = '## Plan\n\n- Step\n  ## Details\n\nMore.\n\n## Next';
  assert.deepEqual(sectionTitles(body), ['Plan', 'Next']);
  assert.equal(sectionText(body, 'Plan'), '## Plan\n\n- Step\n  ## Details\n\nMore.');
  assert.equal(appendToSection(body, 'Plan', '- new').body, '## Plan\n\n- Step\n  ## Details\n\nMore.\n- new\n\n## Next');
});

test('comment signs in quoted code or in inline code over two lines hide no headings', () => {
  for (const before of ['> ```mermaid\n> %% Fake\n> ```', '> [!note]\n> ```\n> <!-- Fake', '> - ```mermaid\n>   %% Fake\n>   ```', 'Write `one\ntwo %% three` here']) {
    const body = `## Top\n\n${before}\n\n## Real\n\nPassage.`;
    assert.deepEqual(sectionTitles(body), ['Top', 'Real'], before);
    assert.equal(sectionText(body, 'Real'), '## Real\n\nPassage.', before);
    assert.equal(headingAt(body, body.length), 'Real', before);
  }
});

test('list fences after a tab or with extra indentation hide example tasks', () => {
  for (const body of [
    '-\t```text\n\t- [ ] Fake\n\t```\n- [ ] Review',
    '-     ```text\n      - [ ] Fake\n      ```\n  - [ ] Review',
    '- Example\n\n      ```\n      - [ ] Fake\n      ```\n\n- [ ] Review'
  ]) assert.deepEqual(taskLines(body).map(({ text }) => text), ['Review'], body);
});

test('an underlined heading right after a list or quote fence is found', () => {
  for (const before of ['- Example\n  ```\n  sample\n  ```', '> ```\n> sample\n> ```']) {
    const body = `${before}\nNext steps\n---\nWork.`;
    assert.deepEqual(sectionTitles(body), ['Next steps'], before);
    assert.equal(headingAt(body, body.length), 'Next steps', before);
  }
});

test('a divider made of list signs does not start a list', () => {
  for (const divider of ['* * *', '- - -']) {
    const body = `## Plan\n\n${divider}\n  ## Archive\n\nOld.`;
    assert.deepEqual(sectionTitles(body), ['Plan', 'Archive'], divider);
    assert.equal(appendToSection(body, 'Plan', '- new').body, `## Plan\n\n${divider}\n- new\n  ## Archive\n\nOld.`, divider);
  }
});

test('a stray backtick in a heading does not reach the next paragraph', () => {
  assert.deepEqual(taskLines('## Title `\nText %% one ` two\n- [ ] Fake\n%%'), []);
  assert.deepEqual(taskLines('Title `\n---\nText %% one ` two\n- [ ] Fake\n%%'), []);
});

test('a list fence closed at the margin still closes', () => {
  const body = '1. Step\n   ```\n   code\n```\n\n## Real\n\n- [ ] Review';
  assert.deepEqual(sectionTitles(body), ['Real']);
  assert.deepEqual(taskLines(body).map(({ text }) => text), ['Review']);
});

test('a stray backtick does not reach into a quote on the next line', () => {
  assert.deepEqual(taskLines('Intro ` here\n> Notes %% one ` two\n> - [ ] Fake\n> %%'), []);
});

test('a stray backtick does not reach into a comment on the next line', () => {
  assert.deepEqual(taskLines('A stray ` here\n<!-- one ` two\n- [ ] Fake\n-->'), []);
  assert.deepEqual(taskLines('A stray ` here\n%% one ` two\n- [ ] Fake\n%%'), []);
});

test('comment signs in inline code that spans lines hide nothing', () => {
  const body = 'Write `one\ntwo %% three` here\n\n- [ ] Real [[Note]]';
  assert.deepEqual(taskLines(body).map(({ text }) => text), ['Real [[Note]]']);
  assert.ok(visibleMarkdown(body).includes('[[Note]]'));
});

test('inline code does not span list items', () => {
  assert.deepEqual(taskLines('- [ ] One ` tick\n- [ ] Two %%hidden%% ` tick').map(({ text }) => text), ['One ` tick', 'Two ` tick']);
});

test('underlined headings are found in notes with Windows line endings', () => {
  const body = 'One\r\n---\r\n\r\nSame.\r\n\r\nTwo\r\n---\r\n\r\nSame.';
  assert.equal(headingAt(body, body.length), 'Two');
  assert.equal(locateQuoteIn(body, 'Same.', 'Two')?.start, body.lastIndexOf('Same.'));
  assert.deepEqual(sectionTitles(body), ['One', 'Two']);
});

test('an emoji in inline code does not shift what a comment removes', () => {
  assert.deepEqual(sectionTitles('## Use `😀`%%draft%%'), ['Use `😀`']);
});

test('code fences are recognized in one place', () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  const sanitizers = new Map([['engine/tasks/shared.ts', 1], ['engine/run-report.ts', 1], ['note-tools.ts', 1]]);
  const pattern = /`\{3(?:,\d*)?\}|\(\?:```\|~~~\)/u;
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).map((name) => name.split(path.sep).join('/'))) {
    if (!file.endsWith('.ts') || file === 'markdown-blocks.ts') continue;
    const found = readFileSync(path.join(root, file), 'utf8').split('\n').filter((line) => pattern.test(line)).length;
    assert.ok(found <= (sanitizers.get(file) ?? 0), `src/${file} matches code fences itself. Use openingFence, closesFence, scanBlocks or visibleLines from src/markdown-blocks.ts.`);
  }
});
