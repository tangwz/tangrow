import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { markdownBlocks } from '../src/bot/markdown';
import { sections } from '../src/engine/memory-patch';
import { headingAt, locateQuoteIn } from '../src/engine/chat';
import { parseSafeMarkdown } from '../src/engine/chat-markdown';
import { sectionText } from '../src/engine/context';
import { linksTo, taskLines } from '../src/engine/context-rules';
import { appendLine, appendToSection, leavesBlockOpen, removeInserted, sectionTitles } from '../src/engine/markdown-edit';
import { visibleMarkdown } from '../src/engine/tasks/connect-card';
import { planTaskText } from '../src/engine/tasks/project-plan';
import { maskCodeSpans } from '../src/markdown-blocks';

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

test('comment removal cannot re-pair backticks around literal or visible links', () => {
  const example = 'A lone `\n%% ` %% `[[Example]]`';
  assert.ok(!visibleMarkdown(example).includes('[[Example]]'));
  assert.equal(linksTo(example, 'Example.md'), false);
  for (const [open, close] of [['%%', '%%'], ['<!--', '-->']]) {
    for (const marker of ['`', '``']) {
      for (const gap of [' ', '\r\n']) {
        const comment = [open, marker, '[[Private]]', close].join(gap);
        const body = `A lone ${marker}\r\n${comment} ${marker}[[Example]]${marker} [[Real]] 😀 [go](Visible.md)`;
        const view = visibleMarkdown(body);
        assert.equal(view.length, body.length, body);
        assert.equal(view.indexOf('[[Real]]'), body.indexOf('[[Real]]'), body);
        assert.equal(view.indexOf('[go]'), body.indexOf('[go]'), body);
        assert.equal(view.indexOf('\r\n'), body.indexOf('\r\n'), body);
        for (const path of ['Private', 'Example']) {
          assert.ok(!view.includes(`[[${path}]]`), body);
          assert.equal(linksTo(body, `${path}.md`), false, body);
        }
        assert.ok(linksTo(body, 'Real.md'), body);
        assert.ok(linksTo(body, 'Visible.md'), body);
      }
    }
  }
});

test('ordered markers interrupt a running paragraph only when starting at one', () => {
  for (const marker of ['2.', '0)', '03.', '2048)']) {
    const section = `## Public\nIntro\n${marker} Example\n   ~~~md\nsample\n   ~~~`;
    const body = `${section}\n## Private\nsecret`;
    assert.equal(sectionText(body, 'Public'), section, body);
    assert.deepEqual(sectionTitles(body), ['Public', 'Private'], body);
    assert.equal(appendLine(body, 'New').body, `${body}\nNew\n`, body);
    assert.equal(appendToSection(body, 'Public', 'New').body, `${section}\nNew\n## Private\nsecret`, body);
    assert.equal(leavesBlockOpen(body), false, body);
  }
  for (const [before, prefix, starts] of [
    ['Intro', '', false], ['Intro\n', '', true], ['## Header', '', true], ['1. First', '', true],
    ['> Intro', '> ', false], ['Intro', '> ', true], ['> 1. First', '> ', true], ['> Intro\n>', '> ', true],
    ['- Parent', '  ', false], ['- Parent\n', '  ', true], ['- Parent\n  1. First', '  ', true],
    ['> - Parent', '>   ', false], ['> - Parent\n>', '>   ', true], ['- > Intro', '  > ', false],
    ['- Parent', '  > ', true], ['> Intro', '> > ', true], ['> > Intro', '> > ', false]
  ] as const) {
    for (const marker of ['1.', '01)', '2.', '0)']) {
      const item = starts || Number(marker.slice(0, -1)) === 1;
      const body = `${before}\n${prefix}${marker} [ ] Item [[Note]]`;
      assert.equal(taskLines(body).length, item ? 1 : 0, body);
      assert.ok(visibleMarkdown(body).includes('[[Note]]'), body);
      if (!before.endsWith('\n') && !before.endsWith('>')) {
        const span = `${before} \`\n${prefix}${marker} [[Note]]\``;
        assert.equal(visibleMarkdown(span).includes('[[Note]]'), item, span);
        assert.equal(linksTo(span, 'Note.md'), item, span);
      }
    }
  }
});

test('a new item or quote owns its own paragraph and its nested ordered list', () => {
  for (const [first, indent, outside] of [
    ['Intro\n- ', '     ', '  '], ['Intro\n> ', '>    ', '> '], ['> Intro\n> > ', '> >    ', '> > '],
    ['- Parent\n\n  ', '     ', '  '], ['1. First\n', '   ', ''], ['> 1. First\n> ', '>    ', '> '],
    ['- Parent\n  > ', '  >    ', '  > '], ['Intro\n> - ', '>      ', '>   ']
  ] as const) {
    const body = `${first}2. Child\n${indent}<!-- draft\n${outside}- [ ] Live [[Note]]`;
    assert.deepEqual(taskLines(body).map(task => task.text), ['Live [[Note]]'], body);
    assert.ok(visibleMarkdown(body).includes('[[Note]]'), body);
  }
  for (const block of ['<div>', '<!-- draft', '~~~']) {
    const section = `## Public\n- Parent\n  > Quote\ncontinued\n  ${block}`;
    assert.equal(sectionText(`${section}\n## Private\nSecret`, 'Public'), section, section);
  }
});

test('empty item padding is one column regardless of trailing whitespace', () => {
  for (const marker of ['-', '*', '+', '1.', '20)', '  -']) {
    for (const trailing of ['', ' ', '   ', '\t', '      ']) {
      const margin = ' '.repeat(marker.length);
      const head = `${marker}${trailing}\n${margin}`;
      const body = `${head}<!-- draft\n- [ ] Hidden [[Private]]\n-->\n- [ ] Visible [[Note]]`;
      assert.deepEqual(taskLines(body), [{ line: 5, status: ' ', text: 'Visible [[Note]]' }], body);
      assert.ok(!visibleMarkdown(body).includes('[[Private]]'), body);
      assert.ok(visibleMarkdown(body).includes('[[Note]]'), body);
      const section = `## Public\n${head} <!-- draft`;
      assert.equal(sectionText(`${section}\n## Private\nsecret`, 'Public'), section, section);
      assert.equal(leavesBlockOpen(section), false, section);
      if (margin.length < 3) {
        const title = `${margin} ## Private`;
        assert.deepEqual(sectionTitles(`${marker}${trailing}\n${title}`), [], marker);
        assert.deepEqual(sectionTitles(`${marker}${trailing}\n \t\n${title}`), ['Private'], marker);
      }
    }
  }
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

test('answer fences keep overindented markers and their example links literal', () => {
  for (const fence of ['~~~', '````']) {
    for (const indent of ['    ', '\t']) {
      const code = `${indent}${fence}\n[[Example]]`;
      const answer = `${fence}md\n${code}\n   ${fence}\nafter [[Real]]`;
      const resolved: string[] = [];
      const blocks = parseSafeMarkdown(answer.replaceAll('\n', '\r\n'), target => {
        resolved.push(target);
        return `${target}.md`;
      });
      assert.deepEqual(resolved, ['Real'], answer);
      assert.deepEqual(blocks, [
        { kind: 'code', text: code },
        { kind: 'paragraph', inlines: [{ kind: 'text', text: 'after ' }, { kind: 'note', text: 'Real', path: 'Real.md', subpath: null }] }
      ]);
    }
  }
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

test('a blank line ends a quote but leaves only the list items that still own the indentation', () => {
  for (const [lead, margin] of [
    ['> Status', 4], ['> > Status', 4], ['> - Status', 4], ['- Parent', 2], ['1. Parent', 3],
    ['- Parent\n  > Status', 2], ['1. Parent\n   > - Status', 3], ['- Parent\n> Status', 4]
  ] as const) {
    for (let width = 0; width <= 4; width++) {
      const indent = ' '.repeat(width);
      const plan = `## Plan\n\n${lead}`;
      const body = `${plan}\n\n${indent}Archive\n${indent}---\nOld`;
      const separate = width < margin;
      assert.equal(sectionText(body, 'Plan'), separate ? plan : body, body);
      assert.equal(headingAt(body, body.indexOf('Old')), separate ? 'Archive' : 'Plan', body);
      const edit = appendToSection(body, 'Plan', '- new');
      assert.equal(edit.body.indexOf('- new') < edit.body.indexOf('Archive'), separate, body);
      assert.equal(removeInserted(edit.body, edit.inserted), body);
    }
  }
});

test('a nested quote preserves its parent list without exporting its own lists', () => {
  for (const [prefix, visible] of [
    ['- Parent\n  > Details\n\n    ', true],
    ['1. Parent\n   > > Details\n\n    ', true],
    ['- Parent\n  > - Child\n\n    ', true],
    ['- Parent\n  > - Child\n\n      ', false],
    ['- Parent\n> Details\n\n    ', false],
    ['> - Parent\n>   > Details\n>\n>     ', true],
    ['> - Parent\n\n>     ', false],
    ['> - Parent\n\n    ', false]
  ] as const) {
    const body = `${prefix}- [ ] Review [[Note]]`.replaceAll('\n', '\r\n');
    assert.deepEqual(taskLines(body).map(({ text }) => text), visible ? ['Review [[Note]]'] : [], prefix);
    assert.equal(visibleMarkdown(body).includes('[[Note]]'), visible, prefix);
  }
});

test('quoted tabs use their original column before the prefix is removed', () => {
  for (const [tabs, spaces, visible] of [
    ['> \t', '>   ', true], ['>\t', '>   ', true], ['> >\t', '> > ', true],
    ['> \t  ', '>     ', false], ['> > \t', '> >     ', false], ['  > \t', '  >     ', false]
  ] as const) {
    for (const prefix of [tabs, spaces]) {
      const body = `${prefix}- [ ] Review [[Note]]`;
      assert.equal(taskLines(body).length, visible ? 1 : 0, prefix);
      assert.equal(visibleMarkdown(body).includes('[[Note]]'), visible, prefix);
    }
  }
});

test('links and comments respect the same inline code boundaries in task and paragraph text', () => {
  for (const [before, after, separate] of [
    ['- [ ] One', '- [ ] Two', true], ['- One', '  1. Two', true], ['> - One', '> - Two', true],
    ['## One', 'Two', true], ['One', '> Two', true], ['One', '_ _ _\r\nTwo', true],
    ['One', '---\r\nTwo', true], ['One', 'Two', false],
    ['> One', '> Two', false], ['- One', '  Two', false]
  ] as const) {
    const body = `${before} \` tick\r\n${after} [[Note]] \` tick`;
    const masked = maskCodeSpans(body);
    assert.equal(masked.length, body.length);
    assert.equal(masked.indexOf('\r\n'), body.indexOf('\r\n'));
    assert.equal(linksTo(body, 'Note.md'), separate, body);
    assert.equal(visibleMarkdown(body).includes('[[Note]]'), separate, body);
    const withComment = body.replace('[[Note]]', '%%') + '\n- [ ] Review';
    assert.equal(taskLines(withComment).some(({ text }) => text === 'Review'), !separate, body);
  }
});

test('a nested fence is scoped to its quote and the list that owns that quote', () => {
  for (const [open, continuation] of [
    ['- Parent\n  > ', '  > '], ['- > - ', '  >   '], ['> - Parent\n>   > ', '>   > '], ['> \t', '> \t']
  ] as const) {
    for (const close of ['', `\n${continuation}~~~`]) {
      const plan = `## Plan\n\n${open}~~~\n${continuation}- [ ] Hidden [[Secret]]\n${continuation}<!--${close}`;
      const body = `${plan}\nArchive\n---\n- [ ] Review`;
      assert.equal(sectionText(body, 'Plan'), plan, body);
      assert.equal(leavesBlockOpen(plan), false, body);
      assert.deepEqual(taskLines(body).map(({ text }) => text), ['Review'], body);
      assert.ok(!visibleMarkdown(body).includes('[[Secret]]'), body);
    }
  }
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

test('a lone marker inside indented list code cannot hide a following link in the same item', () => {
  for (const prefix of ['- Parent\n\n      ', '-     ', '1. Parent\n\n       ']) {
    for (const marker of ['```', '~~~']) {
      const indent = prefix.startsWith('1.') ? '   ' : '  ';
      const body = `${prefix}${marker}\n${indent}[[Note]]\n${indent}- [ ] Review`;
      assert.ok(visibleMarkdown(body).includes('[[Note]]'), body);
      assert.deepEqual(taskLines(body).map(({ text }) => text), ['Review'], body);
      assert.equal(leavesBlockOpen(body), false, body);
    }
  }
});

test('an overindented marker cannot open a fence in a running paragraph', () => {
  for (const marker of ['    ```', '\t~~~']) {
    const body = `Paragraph\n${marker}\n[[Note]]\n- [ ] Review`;
    assert.ok(visibleMarkdown(body).includes('[[Note]]'), marker);
    assert.deepEqual(taskLines(body).map(({ text }) => text), ['Review'], marker);
    assert.equal(leavesBlockOpen(body), false, marker);
  }
});

test('indented Markdown examples after prose end before the next live task', () => {
  for (const [lead, indent, outside] of [
    ['Example', '    ', ''], ['Example', '\t', ''], ['- Example', '      ', '  '], ['> Example', '>     ', '> ']
  ] as const) {
    for (const fence of ['```', '~~~']) {
      const body = [lead, `${indent}${fence}md`, `${indent}- [ ] Demo [[Note]]`, `${indent}${fence}`, `${outside}- [ ] Real [[Live]]`].join('\n');
      assert.deepEqual(taskLines(body), [{ line: 5, status: ' ', text: 'Real [[Live]]' }], body);
      assert.ok(!visibleMarkdown(body).includes('[[Note]]'), body);
      assert.ok(visibleMarkdown(body).includes('[[Live]]'), body);
      assert.equal(leavesBlockOpen(body), false, body);
    }
  }
});

test('HTML in a list or quote ends at the edge of its container', () => {
  for (const example of [
    '- Step\n  <div>Details</div>', '- Step\n  <pre>\n  ## Hidden', '- <div>\n  ## Hidden',
    '1. Step\n   - Child\n     <div>\n     ## Hidden', '> <pre>\n> ## Hidden', '- Step\n  > <div>\n  > ## Hidden'
  ]) {
    const section = `## Public\n${example}`;
    const body = `${section}\n## Private\n\nSecret`;
    assert.equal(sectionText(body, 'Public'), section, body);
    assert.deepEqual(sectionTitles(body), ['Public', 'Private'], body);
    assert.equal(headingAt(body, body.indexOf('Secret')), 'Private', body);
    assert.equal(leavesBlockOpen(section), false, body);
    const edit = appendToSection(body, 'Public', '- new');
    assert.equal(edit.body, `${section}\n- new\n## Private\n\nSecret`, body);
    assert.equal(removeInserted(edit.body, edit.inserted), body);
  }
});

test('lazy paragraph continuations preserve the owning list for subsequent blocks', () => {
  for (const example of [
    '- Item\ncontinued\n  <div>Details</div>',
    '- Item\ncontinued\n\n  <div>Details</div>',
    '1. Step\ncontinued\nmore\n   <pre>\n   - [ ] Hidden [[Example]]',
    '- Parent\n  - Child\ncontinued\n    <div>\n    ## Hidden',
    '- Item\ncontinued\n  ```js\n  ## Hidden\n  - [ ] Hidden [[Example]]',
    '- Item\ncontinued\n  <!-- comment\n  ## Hidden\n  - [ ] Hidden [[Example]]'
  ]) {
    const section = `## Public\n${example}`;
    const body = `${section}\n## Private\nSecret\n- [ ] Real [[Note]]`;
    assert.equal(sectionText(body, 'Public'), section, example);
    assert.deepEqual(sectionTitles(body), ['Public', 'Private'], example);
    assert.equal(headingAt(body, body.indexOf('Secret')), 'Private', example);
    assert.deepEqual(taskLines(body).map(({ text }) => text), ['Real [[Note]]'], example);
    assert.ok(!visibleMarkdown(body).includes('[[Example]]'), example);
    const edit = appendToSection(body, 'Public', '- new');
    assert.equal(edit.body, `${section}\n- new\n## Private\nSecret\n- [ ] Real [[Note]]`, example);
    assert.equal(removeInserted(edit.body, edit.inserted), body, example);
  }
  for (const boundary of ['\ncontinued', '## New', '***', '> Quote', '- Other\n\nOutside']) {
    const body = `# Title\n- Item\n${boundary}\n  \`\`\`md\n## Example\n- [ ] Fake\n  \`\`\`\n## Actual`;
    assert.equal(sectionText(body, 'Example'), null, boundary);
    assert.deepEqual(taskLines(body), [], boundary);
    assert.ok(sectionTitles(body).includes('Actual'), boundary);
  }
  const afterProse = '- Item\n  - Child\ncontinued\n\n    - [ ] Example [[Hidden]]\n- [ ] Review';
  assert.deepEqual(taskLines(afterProse).map(({ text }) => text), ['Review']);
  assert.ok(!visibleMarkdown(afterProse).includes('[[Hidden]]'));
  assert.deepEqual(taskLines('- Item\ncontinued\n    - [ ] Nested').map(({ text }) => text), ['Nested']);
});

test('a child after a lazy continuation and blank line retains the parent for later blocks', () => {
  for (const marker of ['- ', '1. ', ' - ', '10. ', '100. ']) {
    const indent = ' '.repeat(marker.length);
    for (const block of ['<div>Details</div>', '<!-- excerpt', '~~~md']) {
      const section = `## Public\n${marker}Parent\ncontinued\n\n${indent}- Child [[Child]]\n${indent}${block}`;
      const body = `${section}\n## Private\n\nSecret\n- [ ] Review [[Note]]`;
      assert.equal(sectionText(body, 'Public'), section, body);
      assert.deepEqual(sectionTitles(body), ['Public', 'Private'], body);
      assert.equal(headingAt(body, body.indexOf('Secret')), 'Private', body);
      assert.deepEqual(taskLines(body).map(({ text }) => text), ['Review [[Note]]'], body);
      assert.ok(visibleMarkdown(body).includes('[[Child]]'), body);
      assert.ok(visibleMarkdown(body).includes('[[Note]]'), body);
      const edit = appendToSection(body, 'Public', '- new');
      assert.equal(edit.body, `${section}\n- new\n## Private\n\nSecret\n- [ ] Review [[Note]]`, body);
      assert.equal(removeInserted(edit.body, edit.inserted), body);
    }
  }
  for (const gap of ['\n', '\n\n', '\n  1. First\n']) {
    const wide = `- Parent${gap}  10. Child\n  continued\n\n      - [ ] Live [[Note]]`;
    assert.deepEqual(taskLines(wide).map(({ text }) => text), gap === '\n' ? [] : ['Live [[Note]]'], wide);
  }
  for (const parent of ['- Parent', '- Parent\n  - Child']) {
    const section = `## Public\n${parent}\ncontinued\n\n    - [ ] Demo [[Example]]\n    [[More]]\n  <div>Details</div>`;
    const body = `${section}\n## Private\nSecret\n- [ ] Live [[Note]]`.replaceAll('\n', '\r\n');
    assert.equal(sectionText(body, 'Public'), section);
    assert.deepEqual(taskLines(body).map(({ text }) => text), ['Live [[Note]]']);
    assert.ok(!visibleMarkdown(body).includes('[[Example]]'));
    assert.ok(!visibleMarkdown(body).includes('[[More]]'));
    const edit = appendToSection(body, 'Public', '- new');
    assert.ok(edit.body.indexOf('- new') < edit.body.indexOf('## Private'));
    assert.equal(removeInserted(edit.body, edit.inserted), body);
  }
});

test('comment-only container lines end a paragraph before code but keep nested tasks', () => {
  for (const [first, indent] of [['> ', '> '], ['- ', '  '], ['1. ', '   '], ['> - ', '>   '], ['- > ', '  > ']] as const) {
    for (const comment of ['<!-- example -->', '%% example %%', '<!-- one --> <!-- two -->']) {
      const prefix = `${first}${comment}\n${indent}`;
      const body = `${prefix}    - [ ] Demo [[Example]]\n${indent}    <!-- literal\n## Private\n- [ ] Review [[Note]]`;
      assert.deepEqual(taskLines(body).map(({ text }) => text), ['Review [[Note]]'], body);
      assert.ok(!visibleMarkdown(body).includes('[[Example]]'), body);
      assert.ok(visibleMarkdown(body).includes('[[Note]]'), body);
      assert.deepEqual(sectionTitles(body), ['Private'], body);
      const nested = `${prefix}  - [ ] Live [[Note]]`;
      assert.deepEqual(taskLines(nested).map(({ text }) => text), ['Live [[Note]]'], nested);
      assert.ok(visibleMarkdown(nested).includes('[[Note]]'), nested);
    }
  }
});

test('a single hyphen under a paragraph cannot retain a list indent after the heading', () => {
  for (const underline of ['-', ' -', '  -  ', '   -\t', '--', '---']) {
    const section = `Public\n${underline}`;
    const body = `${section}\n\n ## Private\nSecret`;
    assert.equal(sectionText(body, 'Public'), section.trimEnd(), body);
    assert.deepEqual(sectionTitles(body), ['Public', 'Private'], body);
    assert.equal(headingAt(body, body.indexOf('Secret')), 'Private', body);
    assert.equal(appendToSection(body, 'Public', '- new').body, `${section}\n- new\n\n ## Private\nSecret`, body);
    assert.deepEqual(taskLines(`${section}\n\n    - [ ] Example`), [], body);
  }
  for (const prior of ['', '- Item', '> Quote']) {
    const section = `## Public\n${prior}\n-\n  ## Child\n  <div>Details</div>`;
    const body = `${section}\n## Private\nSecret`;
    assert.equal(sectionText(body, 'Public'), section, body);
    assert.deepEqual(sectionTitles(body), ['Public', 'Private'], body);
  }
  assert.deepEqual(sectionTitles('Intro\n<!-- note --> suffix\nPublic\n-'), ['Public']);
});

test('standalone HTML comments cannot outlive their enclosing quote or list', () => {
  for (const example of [
    '> <!-- excerpt\n', '> <!-- excerpt\n> ## Hidden\n> - [ ] Hidden [[Example]]',
    '- <!-- excerpt\n  ## Hidden\n  - [ ] Hidden [[Example]]',
    '1. Step\n   <!-- excerpt\n\n   - [ ] Hidden [[Example]]',
    '- Step\n  > <!-- excerpt\n  > ## Hidden', '> - <!-- excerpt\n>   - [ ] Hidden [[Example]]'
  ]) {
    const section = `## Public\n${example}`;
    const body = `${section}\n## Private\nSecret\n- [ ] Real [[Note]]`.replaceAll('\n', '\r\n');
    assert.equal(sectionText(body, 'Public'), section.trimEnd(), example);
    assert.deepEqual(sectionTitles(body), ['Public', 'Private'], example);
    assert.equal(leavesBlockOpen(section), false, example);
    assert.deepEqual(taskLines(body).map(({ text }) => text), ['Real [[Note]]'], example);
    assert.ok(!visibleMarkdown(body).includes('[[Example]]'), example);
    assert.ok(visibleMarkdown(body).includes('[[Note]]'), example);
    assert.equal(headingAt(body, body.indexOf('Secret')), 'Private', example);
  }
  const closed = '> <!-- excerpt\n> --> - [ ] Fake [[Note]]\n- [ ] Real';
  assert.deepEqual(taskLines(closed).map(({ text }) => text), ['Real']);
  assert.ok(visibleMarkdown(closed).includes('[[Note]]'));
  for (const start of ['<!--', '- [ ] First <!--', '> %%']) {
    const body = `## Public\n${start}\n\n## Hidden\n- [ ] Hidden`;
    assert.deepEqual(sectionTitles(body), ['Public'], start);
    assert.ok(!taskLines(body).some(({ text }) => text === 'Hidden'), start);
    assert.ok(leavesBlockOpen(body), start);
  }
});

test('backslash parity applies to comment openers before code spans and real comments', () => {
  for (const [opener, other] of [['<!--', '%%'], ['%%', '<!--']] as const) {
    for (let count = 0; count < 5; count++) {
      const literal = `Use ${'\\'.repeat(count)}${opener} to start a comment`;
      const section = `## Public\n${literal} and \`${other}\` in code`;
      const body = `${section}\n## Private\nSecret\n- [ ] Real [[Note]]`;
      const escaped = count % 2 === 1;
      assert.equal(sectionText(body, 'Public'), escaped ? section : body, literal);
      assert.deepEqual(sectionTitles(body), escaped ? ['Public', 'Private'] : ['Public'], literal);
      assert.equal(visibleMarkdown(body).includes('[[Note]]'), escaped, literal);
      assert.equal(taskLines(body).length, escaped ? 1 : 0, literal);
      assert.equal(leavesBlockOpen(body), !escaped, literal);
      if (escaped) {
        assert.equal(planTaskText(literal), literal);
        assert.deepEqual(sectionTitles(`## ${literal} <!-- draft -->`), [literal]);
      }
    }
  }
  const body = 'Use \\%%% hidden\n- [ ] Hidden\n%%\n- [ ] Visible';
  assert.deepEqual(taskLines(body).map(({ text }) => text), ['Visible']);
});

test('raw HTML examples hide their tasks and links until the block or its container ends', () => {
  for (const example of [
    '- Parent\n  <pre>\n  - [ ] Fake [[Example]]',
    '1. Parent\n   <div>\n   - [ ] Fake [[Example]]',
    '> <pre>\n> - [ ] Fake [[Example]]',
    '<pre>\n\n- [ ] Fake [[Example]]\n</pre>',
    '<div>\n- [ ] Fake [[Example]]\n</div>\n'
  ]) {
    const body = `${example}\n## Private\n- [ ] Real [[Note]]`;
    assert.deepEqual(sectionTitles(body), ['Private'], body);
    assert.deepEqual(taskLines(body).map(({ text }) => text), ['Real [[Note]]'], body);
    assert.ok(!visibleMarkdown(body).includes('[[Example]]'), body);
    assert.ok(visibleMarkdown(body).includes('[[Note]]'), body);
  }
});

test('inline HTML and Markdown after a blank line retain their visible links and tasks', () => {
  for (const line of ['Try <span>[[Note]]</span>', '<a href="url">[[Note]]</a>', '<span>[[Note]]</span>', '<details>\n\n[[Note]]']) {
    const body = `${line}\n- [ ] Check <em>[[Source]]</em>`;
    assert.ok(visibleMarkdown(body).includes('[[Note]]'), body);
    assert.ok(visibleMarkdown(body).includes('[[Source]]'), body);
    assert.deepEqual(taskLines(body).map(({ text }) => text), ['Check <em>[[Source]]</em>'], body);
  }
});

test('unnamed headings bound a section without becoming selectable titles', () => {
  for (const boundary of ['## <!-- internal -->', '# %% internal %%', '##', '##    ']) {
    const body = `## Public\nAllowed\n${boundary}\nPrivate`;
    assert.equal(sectionText(body, 'Public'), '## Public\nAllowed', boundary);
    assert.equal(sectionText(body, ''), null, boundary);
    assert.equal(sectionText(body, '<!-- internal -->'), null, boundary);
    assert.deepEqual(sectionTitles(body), ['Public'], boundary);
    assert.equal(headingAt(body, body.indexOf('Private')), null, boundary);
    const edit = appendToSection(body, 'Public', '- new');
    assert.equal(edit.body, `## Public\nAllowed\n- new\n${boundary}\nPrivate`, boundary);
    assert.equal(removeInserted(edit.body, edit.inserted), body);
  }
  const subheading = '## Public\nAllowed\n### <!-- internal -->\nDetails';
  assert.equal(sectionText(subheading, 'Public'), subheading);
});

test('backticks from skipped blocks cannot expose commented tasks or merge the next section', () => {
  for (const before of [
    '<!--\n` -->\n    `', '%%\nnote %%\n    `', '<!-- ` -->\n\t`', '* * *\n    `',
    '- ## Heading `', '1. > ### Heading `', '- ## Heading\n      `'
  ]) {
    const plan = `## Plan\n\n${before}\nDetails %% \`example\`\n- [ ] Hidden [[Secret]]\n%%`;
    const body = `${plan}\n## Private\n- [ ] Visible [[Note]]`.replaceAll('\n', '\r\n');
    assert.deepEqual(taskLines(body), [{ line: body.split('\n').length, status: ' ', text: 'Visible [[Note]]' }], before);
    assert.equal(sectionText(body, 'Plan'), plan, before);
    assert.deepEqual(sectionTitles(body), ['Plan', 'Private'], before);
    assert.equal(headingAt(body, body.indexOf('Visible')), 'Private', before);
    assert.ok(!visibleMarkdown(body).includes('[[Secret]]'), before);
    assert.ok(visibleMarkdown(body).includes('[[Note]]'), before);
    assert.equal(leavesBlockOpen(body), false, before);
  }
});

test('a real multiline span survives indentation and the end of a comment', () => {
  for (const before of ['Write', '<!--\n` --> Write', '- Write', '> Write']) {
    const indent = before.startsWith('>') ? '> ' : '    ';
    const body = `${before} \`one\n${indent}two %% [[Example]] three\n${indent}four\` [[Note]]\n- [ ] Review`;
    assert.deepEqual(taskLines(body).map(({ text }) => text), ['Review'], before);
    assert.ok(!visibleMarkdown(body).includes('[[Example]]'), before);
    assert.ok(visibleMarkdown(body).includes('[[Note]]'), before);
  }
});

test('a checkbox inside a multiline span is never a task, even when the closing line has a link', () => {
  for (const [lead, indent] of [['Example', '    '], ['- Example', '      '], ['> Example', '>     '], ['<!--\n` --> Example', '    ']] as const) {
    for (const marker of ['`', '```']) {
      const body = `${lead} ${marker}one\n${indent}- [ ] Fake [[Example]]\n${indent}${marker} [[Note]]\n- [ ] Real`;
      assert.deepEqual(taskLines(body).map(({ text }) => text), ['Real'], body);
      assert.ok(!visibleMarkdown(body).includes('[[Example]]'), body);
      assert.ok(visibleMarkdown(body).includes('[[Note]]'), body);
    }
  }
});

test('a backtick on a continuation line cannot cross a nested task boundary', () => {
  for (const gap of ['\n', '\n\n']) {
    const plan = `## Plan\n- Parent${gap}  Text \`\n    - [ ] Review [[Note]] %% \` end\n    - [ ] Hidden\n    %%`;
    const body = `${plan}\n## Private\nSecret`;
    assert.equal(sectionText(body, 'Plan'), plan);
    assert.deepEqual(taskLines(body).map(({ text }) => text), ['Review [[Note]]']);
    assert.ok(visibleMarkdown(body).includes('[[Note]]'));
    assert.ok(linksTo(body, 'Note.md'));
  }
});

test('an indented example closed at the margin cannot swallow the following section', () => {
  const plan = '## Plan\nExample\n    ```md\n    - [ ] Demo [[Note]]\n```';
  const body = `${plan}\n## Private\n- [ ] Real`;
  assert.equal(sectionText(body, 'Plan'), plan);
  assert.deepEqual(taskLines(body).map(({ text }) => text), ['Real']);
  assert.ok(!visibleMarkdown(body).includes('[[Note]]'));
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

test('indented comment examples cannot extend a section or hide later tasks', () => {
  for (const example of [
    '\n    <!--', '\n\t%%', '    %%', '- Item\n\n      <!--', '-     %%', '>     <!--', '\t> %%', '* * *\n    %%',
    '> -     <!--', '> - Example\n>     ```mermaid\n>   %%\n>     ```'
  ]) {
    const plan = `## Plan\n${example}`;
    const body = `${plan}\n\n## Private\n- [ ] Review`.replaceAll('\n', '\r\n');
    assert.equal(leavesBlockOpen(body), false, example);
    assert.equal(sectionText(body, 'Plan'), plan, example);
    assert.deepEqual(sectionTitles(body), ['Plan', 'Private'], example);
    assert.equal(headingAt(body, body.indexOf('Review')), 'Private', example);
    assert.deepEqual(taskLines(body), [{ line: body.split('\n').length, status: ' ', text: 'Review' }], example);
    const edit = appendToSection(body, 'Plan', '- new');
    assert.ok(edit.body.indexOf('- new') < edit.body.indexOf('## Private'), example);
    assert.equal(removeInserted(edit.body, edit.inserted), body, example);
  }
  for (const lead of ['Notes\n    ', '- Step\n      ']) {
    const continuation = `${lead}<!--\n## Hidden\n- [ ] Hidden\n-->`;
    assert.deepEqual(taskLines(continuation), []);
    assert.deepEqual(sectionTitles(continuation), []);
  }
  for (const prefix of ['    > ', '>     ', '- Item\n\n      > ', '<!-- draft -->\n    ']) {
    const body = `${prefix}- [ ] Example [[Hidden]]\n- [ ] Review`;
    assert.deepEqual(taskLines(body).map(({ text }) => text), ['Review'], prefix);
    assert.ok(!visibleMarkdown(body).includes('[[Hidden]]'), prefix);
  }
});

test('backticks in a closed comment cannot hide the next comment opener', () => {
  for (const [first, open, close] of [
    ['<!-- literal ` -->', '%%', '%%'],
    ['%% literal ` %%', '<!--', '-->'],
    ['<!--\n\nliteral ` -->', '%%', '%%'],
    ['Intro %% ` %% more <!-- ` -->', '%%', '%%']
  ]) {
    const body = [first, `Details ${open} \`example\``, '- [ ] Hidden [[Secret]]', '## Hidden', close, '## Private', '- [ ] Review [[Visible]]'].join('\r\n');
    assert.deepEqual(taskLines(body), [{ line: body.split('\n').length, status: ' ', text: 'Review [[Visible]]' }], first);
    assert.deepEqual(sectionTitles(body), ['Private'], first);
    assert.ok(!visibleMarkdown(body).includes('[[Secret]]'), first);
    assert.ok(visibleMarkdown(body).includes('[[Visible]]'), first);
  }
  const literal = '<!-- ` --> Write `one\ntwo %% three` here\n- [ ] Review';
  assert.deepEqual(taskLines(literal).map(({ text }) => text), ['Review']);
  assert.deepEqual(taskLines('Intro `\n_ _ _\nDetails %% `example`\n- [ ] Hidden\n%%'), []);
});

test('a thematic break ends a list before an underlined section or indented example', () => {
  for (const divider of ['* * *', '- - -', '_ _ _', '  *\t* *']) {
    for (const lead of ['', '- Item\n']) {
      const plan = `## Plan\n\n${lead}${divider}`;
      const body = `${plan}\nArchive\n---\nOld`;
      assert.equal(sectionText(body, 'Plan'), plan, divider);
      assert.equal(sectionText(body, 'Archive'), 'Archive\n---\nOld', divider);
      assert.equal(headingAt(body, body.indexOf('Old')), 'Archive', divider);
      assert.equal(appendToSection(body, 'Plan', '- new').body, `${plan}\n- new\n\nArchive\n---\nOld`, divider);
      assert.deepEqual(taskLines(`${plan}\n\n      - [ ] Example`), [], divider);
    }
  }
  assert.deepEqual(taskLines('- Item\n  * * *\n\n    - [ ] Nested').map(({ text }) => text), ['Nested']);
});

test('an uninterrupted log leaves the next multiline heading at its original offset', () => {
  const body = `## Plan\r\nWork\r\n## Log\r\n${'entry\r\n'.repeat(20_000)}\r\nNext\r\nsteps\r\n---\r\nWork`;
  assert.equal(sectionText(body, 'Plan'), '## Plan\nWork');
  assert.equal(locateQuoteIn(body, 'Work', 'Next steps')?.start, body.lastIndexOf('Work'));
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

test('Bot fences stay within their quote and keep the original marker and width', () => {
  const body = '> ~~~~md\r\n> ~~~\r\n> ```\r\n> ~~~~ info\r\n> ~~~~~\r\n> Visible\r\n\r\n> ```\r\nOutside';
  assert.deepEqual(markdownBlocks(body).lines.map(line => line.kind),
    ['code', 'code', 'code', 'code', 'code', 'text', 'blank', 'code', 'text']);
});

test('memory edits reject even ambiguous or deeply indented fence markers', () => {
  for (const line of ['\t~~~', '    ```js', '```bad`', ' ~~~~']) {
    assert.deepEqual(sections('## Your rules\r\n' + line + '\r\n- Secret'), []);
  }
  assert.equal(sections('## Your rules\n- Keep inline ``` examples').length, 1);
});

test('code fences are recognized in one place', () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  const sanitizers = new Map([['engine/tasks/shared.ts', 1], ['engine/run-report.ts', 1]]);
  const pattern = /`\{3(?:,\d*)?\}|\(\?:```\|~~~\)/u;
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).map((name) => name.split(path.sep).join('/'))) {
    if (!file.endsWith('.ts') || file === 'markdown-blocks.ts') continue;
    const found = readFileSync(path.join(root, file), 'utf8').split('\n').filter((line) => pattern.test(line)).length;
    assert.ok(found <= (sanitizers.get(file) ?? 0), `src/${file} matches code fences itself. Use openingFence, closesFence, scanBlocks or visibleLines from src/markdown-blocks.ts.`);
  }
});
