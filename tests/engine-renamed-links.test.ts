import assert from 'node:assert/strict';
import test from 'node:test';
import { readChangeSetRecord } from '../src/engine/record';
import { carriedIndex, onlyRenamedLinksDiffer, renamedInsertion } from '../src/engine/renamed-links';
import { revisionOf } from '../src/engine/revision';
import type { IndexedLinks, LinkFormat } from '../src/engine/types';
import { linkIndex } from './link-index';
import { getFrontMatterInfo, parseYaml, stringifyYaml } from './obsidian-mock';

const host = {
  split(content: string) {
    const info = getFrontMatterInfo(content);
    return info.exists ? { fields: parseYaml(info.frontmatter), body: content.slice(info.contentStart) } : { fields: null, body: content };
  }
};

type Resolve = (link: string) => string | null;

/** A host that indexes `current` as Obsidian does (or as `index` says), and resolves links with `resolveLink`. */
function hostFor(current: string, resolveLink?: Resolve, index: IndexedLinks | null = linkIndex(host, current)) {
  return { ...host, indexedLinks: () => index, ...(resolveLink ? { resolveLink } : {}) };
}

/** Whether undo would take `current` for the untouched `written` text of the note now at `notePath`. */
function untouched(
  written: string, current: string, notePath: string, renamedFrom: Record<string, string>, resolveLink?: Resolve, index?: IndexedLinks | null
): boolean {
  return onlyRenamedLinksDiffer(hostFor(current, resolveLink, index), current, notePath, renamedFrom, revisionOf(host, written)!);
}

const PLAN = 'Cards/Backoff plan.md';
const RULES = 'Cards/Backoff rules.md';

test('links Obsidian rewrites after a rename are read back in every link shape it writes', () => {
  const renamed = { [RULES]: PLAN };
  // Shortest path: Markdown link text and destination (with an encoded space and a heading), an embed, a table cell.
  const written = [
    'See [Backoff plan](Cards/Backoff%20plan.md#Why) and ![[Cards/Backoff plan#Why]].',
    '| Topic | Link |', '| --- | --- |', '| x | [[Cards/Backoff plan\\|Backoff plan]] |',
    'Again [[Backoff plan]] and [[Backoff plan]].', ''
  ].join('\n');
  const shortest = [
    'See [Backoff rules](Backoff%20rules.md#Why) and ![[Backoff rules#Why]].',
    '| Topic | Link |', '| --- | --- |', '| x | [[Backoff rules\\|Backoff plan]] |',
    'Again [[Backoff rules]] and [[Backoff rules]].', ''
  ].join('\n');
  assert.ok(untouched(written, shortest, 'Cards/Retry.md', renamed));
  // Absolute paths, and a link in angle brackets.
  assert.ok(untouched('[[Backoff plan|plan]] [x](<Cards/Backoff plan.md>)\n', '[[Cards/Backoff rules|plan]] [x](<Cards/Backoff rules.md>)\n', 'Cards/Retry.md', renamed));
  // Relative paths, from a note that was itself renamed since.
  assert.ok(untouched('[B](../B.md) and [[../B]]\n', '[B2](../B2.md) and [[../B2]]\n', 'Cards/Deep/A2.md', { 'Cards/B2.md': 'Cards/B.md', 'Cards/Deep/A2.md': 'Cards/Deep/A.md' }));
  // A renamed folder: the full-path link loses its folder, and the alias that repeated the name stays the name.
  assert.ok(untouched('[[Resources/Topics/退避|退避]] [[重试策略]]\n', '[[退避|退避]] [[重试策略]]\n', 'Archive/Topics/重试策略.md', {
    'Archive/Topics/退避.md': 'Resources/Topics/退避.md', 'Archive/Topics/重试策略.md': 'Resources/Topics/重试策略.md'
  }));
  // A folder with parentheses, which Obsidian leaves unencoded.
  assert.ok(untouched('[details](Cards%20(Work)/Old.md)\n', '[details](Cards%20(Work)/New.md)\n', 'Cards (Work)/Retry.md', { 'Cards (Work)/New.md': 'Cards (Work)/Old.md' }));
  // A destination written with each folder and name encoded on its own.
  assert.ok(untouched('[notes](Sources/R%26D.md)\n', '[notes](Roadmap.md)\n', 'Sources/Retry.md', { 'Sources/Roadmap.md': 'Sources/R&D.md' }));
  // An explicit same-folder link.
  assert.ok(untouched('[details](./Backoff%20plan.md)\n', '[details](Backoff%20rules.md)\n', 'Cards/Retry.md', renamed));
  // A note renamed and renamed back: the full-path link now reads as its name.
  assert.ok(untouched('See [[Cards/Backoff plan]].\n', 'See [[Backoff plan]].\n', 'Cards/Retry.md', { [PLAN]: PLAN }));
});

test('the same written shape for every link is tried first, so many rewritten links are still recognized', () => {
  const names = ['甲', '乙', '丙', '丁', '戊', '己'];
  const renamedFrom = Object.fromEntries(names.map((name) => [`Archive/Topics/${name}.md`, `Resources/Topics/${name}.md`]));
  // Under the absolute-path setting a folder move rewrites every bare title to a full path.
  const written = `${names.map((name) => `- [[${name}]]`).join('\n')}\n`;
  const current = `${names.map((name) => `- [[Archive/Topics/${name}]]`).join('\n')}\n`;
  assert.ok(untouched(written, current, 'Archive/Topics/甲.md', renamedFrom));
  // Written half by full path and half by title: every rewritten link must have changed, which keeps the search short.
  const mixed = `${names.map((name, index) => `- [[${index % 2 ? name : `Resources/Topics/${name}`}]]`).join('\n')}\n`;
  assert.ok(untouched(mixed, current, 'Archive/Topics/甲.md', renamedFrom));
});

test('one current link written two ways is read back link by link', () => {
  // Both spellings of the same note become one shortest link.
  assert.ok(untouched('[[Cards/Backoff plan]] and [[Backoff plan]]\n', '[[Backoff rules]] and [[Backoff rules]]\n', 'Cards/Retry.md', { [RULES]: PLAN }));
});

test('a link in a property rewritten by a rename, with the properties written out again, is not an edit', () => {
  const fields = { tangrow_kind: 'wiki', tangrow_sources: ['[[Resources/固定间隔压测|固定间隔压测]]'], created: '2026-12-09' };
  const written = `---\n${stringifyYaml(fields)}---\n# 重试策略\n\n- 结论 — [[Resources/固定间隔压测|固定间隔压测]]\n`;
  const rewritten = { created: '2026-12-09', tangrow_kind: 'wiki', tangrow_sources: ['[[固定间隔|固定间隔]]'] };
  const current = `---\n${stringifyYaml(rewritten)}---\n# 重试策略\n\n- 结论 — [[固定间隔|固定间隔]]\n`;
  assert.ok(untouched(written, current, 'Resources/Topics/重试策略.md', { 'Resources/固定间隔.md': 'Resources/固定间隔压测.md' }));
});

test('anything besides links rewritten by a rename is still an edit', () => {
  const renamed = { [RULES]: PLAN };
  const written = 'See [[Cards/Backoff plan|Backoff plan]].\n';
  assert.ok(untouched(written, 'See [[Backoff rules|Backoff rules]].\n', 'Cards/Retry.md', renamed));
  assert.equal(untouched(written, 'See [[Backoff rules|Backoff rules]]. Mine.\n', 'Cards/Retry.md', renamed), false, 'added text');
  assert.equal(untouched(written, 'See [[Backoff rules|my name]].\n', 'Cards/Retry.md', renamed), false, 'a changed alias');
  assert.equal(untouched(written, 'See [[Backoff rules#Why|Backoff rules]].\n', 'Cards/Retry.md', renamed), false, 'a heading added');
  assert.equal(untouched(written, 'See [[Other|Backoff rules]].\n', 'Cards/Retry.md', renamed), false, 'a link to another note');
  assert.equal(untouched('See [[Other]].\n', 'See [[Backoff rules]].\n', 'Cards/Retry.md', renamed), false, 'a link the user pointed at the renamed note');
  assert.equal(untouched(written, 'See [[Backoff rules|Backoff rules]].\n', 'Cards/Retry.md', {}), false, 'no rename was recorded');
  assert.equal(untouched(written, 'See [[Backoff rules|Backoff rules]].\n', 'Cards/Retry.md', { 'Cards/Other.md': 'Cards/Older.md' }), false, 'a different note was renamed');
  // Obsidian turned the alias into the new name; the user set it back to the old one by hand.
  assert.equal(untouched(written, 'See [[Backoff rules|Backoff plan]].\n', 'Cards/Retry.md', renamed), false, 'an alias set back by hand');
  assert.equal(untouched('[Backoff plan](Cards/Backoff%20plan.md)\n', '[Backoff plan](Backoff%20rules.md)\n', 'Cards/Retry.md', renamed), false, 'link text set back by hand');
});

test('a link that leads to another note now is the user\'s, even when it reads like the renamed one', () => {
  const renamed = { [RULES]: PLAN };
  // Absolute links: Obsidian wrote [[Cards/Backoff rules]]; the user pointed it at a note of the same name elsewhere.
  const elsewhere = (link: string) => (link === 'Backoff rules' ? 'Journal/Backoff rules.md' : link === 'Cards/Backoff rules' ? RULES : null);
  assert.equal(untouched('See [[Cards/Backoff plan]].\n', 'See [[Backoff rules]].\n', 'Cards/Retry.md', renamed, elsewhere), false);
  assert.ok(untouched('See [[Cards/Backoff plan]].\n', 'See [[Cards/Backoff rules]].\n', 'Cards/Retry.md', renamed, elsewhere));
  // A link that leads nowhere is not one Obsidian wrote for the renamed note (undo looks links up before it
  // trashes anything, so a note it trashes still counts).
  assert.equal(untouched('See [[Cards/Backoff plan]].\n', 'See [[Backoff rules]].\n', 'Cards/Retry.md', renamed, () => null), false);
  // The written title led to a note of that name next to this one, so the rename left it alone: pointing it at the
  // renamed note is the user's edit.
  const nearby = (link: string) => (link === 'Backoff plan' ? 'Notes/Backoff plan.md' : null);
  assert.equal(untouched('See [[Backoff plan]].\n', 'See [[Backoff rules]].\n', 'Notes/Retry.md', renamed, nearby), false);
  // Obsidian writes a destination with only spaces encoded; spelled any other way, it was typed.
  assert.equal(untouched('[details](Cards/Backoff%20plan.md)\n', '[details](Backoff%20%72ules.md)\n', 'Cards/Retry.md', renamed), false);
  // A note whose name would not read back as a link to it was never linked that way: `)` ends a Markdown link,
  // `]` and `|` end a wikilink's target, `#` starts a heading.
  assert.equal(untouched('[details](Cards/Plan).md)\n', '[details](Cards/Final.md)\n', 'Cards/Retry.md', { 'Cards/Final.md': 'Cards/Plan).md' }), false);
  assert.equal(untouched('[[Cards/Plan#1]]\n', '[[Cards/Final]]\n', 'Cards/Retry.md', { 'Cards/Final.md': 'Cards/Plan#1.md' }), false);
  assert.equal(untouched('[[Cards/A|B]]\n', '[[Cards/Final]]\n', 'Cards/Retry.md', { 'Cards/Final.md': 'Cards/A|B.md' }), false);
  // Nor does it put spaces around a wikilink.
  assert.equal(untouched('See [[Cards/Backoff plan]].\n', 'See [[ Backoff rules ]].\n', 'Cards/Retry.md', renamed), false);
});

test('only links a rename could have changed are read back, all written the same way', () => {
  // A folder move under the absolute-path setting: the full-path link no longer leads anywhere and is rewritten,
  // the bare title still leads to the note and is left alone.
  const moved = { 'Archive/Plan.md': 'Cards/Plan.md' };
  const leads = (link: string) => (['Plan', 'Archive/Plan'].includes(link) ? 'Archive/Plan.md' : null);
  assert.ok(untouched('[[Plan]] and [[Cards/Plan]]\n', '[[Plan]] and [[Archive/Plan]]\n', 'Cards/Retry.md', moved, leads));
  // So a bare title the user turned into a full path is their edit.
  assert.equal(untouched('See [[Plan]].\n', 'See [[Archive/Plan]].\n', 'Cards/Retry.md', moved, leads), false);
  // Unless the note came back where it was: the link may have been rewritten on the way.
  const back = (link: string) => (['Plan', 'Cards/Plan'].includes(link) ? 'Cards/Plan.md' : null);
  assert.ok(untouched('See [[Cards/Plan]].\n', 'See [[Plan]].\n', 'Cards/Retry.md', { 'Cards/Plan.md': 'Cards/Plan.md' }, back));
  // A bare name kept leading to it if the note only moved away and back, so a full path there was typed.
  assert.equal(untouched('See [[Plan]].\n', 'See [[Cards/Plan]].\n', 'Notes/Retry.md', { 'Cards/Plan.md': 'Cards/Plan.md' }, back), false);
  // One rename writes both copies of a link the same way: one of them spelled differently was changed by hand.
  const renamed = { [RULES]: PLAN };
  assert.ok(untouched('[[Backoff plan]] [[Backoff plan]]\n', '[[Backoff rules]] [[Backoff rules]]\n', 'Cards/Retry.md', renamed));
  assert.equal(untouched('[[Backoff plan]] [[Backoff plan]]\n', '[[Backoff rules]] [[Cards/Backoff rules]]\n', 'Cards/Retry.md', renamed), false);
  // Wikilinks and Markdown links alike, but for the `.md` a Markdown link keeps.
  const both = '[[Backoff plan]] and [details](Backoff%20plan.md)\n';
  assert.ok(untouched(both, '[[Backoff rules]] and [details](Backoff%20rules.md)\n', 'Cards/Retry.md', renamed));
  assert.equal(untouched(both, '[[Backoff rules]] and [details](Cards/Backoff%20rules.md)\n', 'Cards/Retry.md', renamed), false);
  // And links to different notes in the same format: under the shortest format, a note whose name is its own
  // gets its name, so one spelled out in full beside one shortened was changed by hand.
  const folder = { 'Archive/A.md': 'Cards/A.md', 'Archive/B.md': 'Cards/B.md' };
  const own = (link: string) => ({ A: 'Archive/A.md', B: 'Archive/B.md', 'Archive/A': 'Archive/A.md', 'Archive/B': 'Archive/B.md' })[link] ?? null;
  assert.ok(untouched('[[Cards/A]] [[Cards/B]]\n', '[[A]] [[B]]\n', 'Notes/Retry.md', folder, own));
  assert.ok(untouched('[[Cards/A]] [[Cards/B]]\n', '[[Archive/A]] [[Archive/B]]\n', 'Notes/Retry.md', folder, own));
  assert.equal(untouched('[[Cards/A]] [[Cards/B]]\n', '[[Archive/A]] [[B]]\n', 'Notes/Retry.md', folder, own), false);
  // A name another note shares is written in full under the shortest format too.
  const shared = (link: string) => (link === 'A' ? 'Other/A.md' : own(link));
  assert.ok(untouched('[[Cards/A]] [[Cards/B]]\n', '[[Archive/A]] [[B]]\n', 'Notes/Retry.md', folder, shared));
  // The format the vault was set to at the rename decides: under the shortest, a note whose name is its own gets
  // its name, so one spelled out in full was changed by hand.
  const unique = (link: string) => (link === 'Backoff rules' || link === 'Cards/Backoff rules' ? RULES : null);
  const check = (current: string, formats?: LinkFormat[]) => onlyRenamedLinksDiffer(
    hostFor(current, unique), current, 'Notes/Retry.md', renamed, revisionOf(host, 'See [[Cards/Backoff plan]].\n')!, formats
  );
  assert.ok(check('See [[Backoff rules]].\n', ['shortest']));
  assert.equal(check('See [[Cards/Backoff rules]].\n', ['shortest']), false);
  assert.ok(check('See [[Cards/Backoff rules]].\n', ['absolute']));
  assert.ok(check('See [[Cards/Backoff rules]].\n', ['shortest', 'absolute']));
  assert.ok(check('See [[Cards/Backoff rules]].\n'));
  // The name asked about is the one Obsidian would write: with `.md` in a Markdown link. It leads to this note, so
  // Obsidian wrote the name, and the full path was typed.
  const markdownName = (link: string) => ({ 'Backoff rules.md': RULES, 'Cards/Backoff rules.md': RULES, 'Backoff rules': 'Notes/Backoff rules.md' })[link] ?? null;
  const expanded = '[d](Cards/Backoff%20rules.md)\n';
  assert.equal(onlyRenamedLinksDiffer(
    hostFor(expanded, markdownName), expanded, 'Notes/Retry.md', renamed, revisionOf(host, '[d](Cards/Backoff%20plan.md)\n')!, ['shortest']
  ), false);
  // A name that leads nowhere is not its own either: Obsidian wrote the full path.
  const nameNowhere = (link: string) => (link === 'Cards/Backoff rules' ? RULES : null);
  assert.ok(onlyRenamedLinksDiffer(
    hostFor('See [[Cards/Backoff rules]].\n', nameNowhere), 'See [[Cards/Backoff rules]].\n', 'Notes/Retry.md', renamed,
    revisionOf(host, 'See [[Cards/Backoff plan]].\n')!, ['shortest']
  ));
  // Renames made with different formats each wrote the links to their own note in theirs.
  const two = { 'Cards/A2.md': 'Cards/A.md', 'Cards/B2.md': 'Cards/B.md' };
  const own2 = (link: string) => ({ A2: 'Cards/A2.md', B2: 'Cards/B2.md', 'Cards/A2': 'Cards/A2.md', '../Cards/B2': 'Cards/B2.md' })[link] ?? null;
  const mixed = (formats: LinkFormat[]) => onlyRenamedLinksDiffer(
    hostFor('[[Cards/A2]] [[../Cards/B2]]\n', own2), '[[Cards/A2]] [[../Cards/B2]]\n', 'Notes/Retry.md', two, revisionOf(host, '[[Cards/A]] [[Cards/B]]\n')!, formats
  );
  assert.ok(mixed(['absolute', 'relative']));
  assert.equal(mixed(['absolute']), false);
  // But one rename wrote both links to its note one way.
  const same = (link: string) => (['A2', 'Cards/A2', '../Cards/A2'].includes(link) ? 'Cards/A2.md' : null);
  assert.equal(onlyRenamedLinksDiffer(
    hostFor('[[Cards/A2]] [[../Cards/A2]]\n', same), '[[Cards/A2]] [[../Cards/A2]]\n', 'Notes/Retry.md', two, revisionOf(host, '[[Cards/A]] [[Cards/A]]\n')!, ['absolute', 'relative']
  ), false);
  // Obsidian leaves `.md` out of a wikilink and keeps it in a Markdown link.
  assert.equal(untouched('See [[Backoff plan]].\n', 'See [[Backoff rules.md]].\n', 'Cards/Retry.md', renamed), false);
  assert.equal(untouched('[details](Backoff%20plan.md)\n', '[details](Backoff%20rules)\n', 'Cards/Retry.md', renamed), false);
});

test('links to a note renamed more than once are read back only without an alias or link text', () => {
  const renamed = { [RULES]: PLAN };
  const read = (written: string, current: string, again: string[]) => onlyRenamedLinksDiffer(
    hostFor(current), current, 'Notes/Retry.md', renamed, revisionOf(host, written)!, ['absolute'], again
  );
  // Renamed once, each is read back.
  assert.ok(read('See [[Cards/Backoff plan]].\n', 'See [[Cards/Backoff rules]].\n', []));
  assert.ok(read('See [[Cards/Backoff plan|Backoff plan]].\n', 'See [[Cards/Backoff rules|Backoff rules]].\n', []));
  assert.ok(read('See [Backoff plan](Cards/Backoff%20plan.md).\n', 'See [Backoff rules](Cards/Backoff%20rules.md).\n', []));
  // Renamed again, the alias or text may have been carried along differently in between: only the plain link is.
  assert.ok(read('See [[Cards/Backoff plan]].\n', 'See [[Cards/Backoff rules]].\n', [RULES]));
  assert.equal(read('See [[Cards/Backoff plan|Backoff plan]].\n', 'See [[Cards/Backoff rules|Backoff rules]].\n', [RULES]), false);
  assert.equal(read('See [[Cards/Backoff plan|notes]].\n', 'See [[Cards/Backoff rules|notes]].\n', [RULES]), false);
  assert.equal(read('See [Backoff plan](Cards/Backoff%20plan.md).\n', 'See [Backoff rules](Cards/Backoff%20rules.md).\n', [RULES]), false);
  assert.equal(read('See [notes](Cards/Backoff%20plan.md).\n', 'See [notes](Cards/Backoff%20rules.md).\n', [RULES]), false);
  // Another note renamed twice changes nothing for this one.
  assert.ok(read('See [Backoff plan](Cards/Backoff%20plan.md).\n', 'See [Backoff rules](Cards/Backoff%20rules.md).\n', ['Cards/Other.md']));
});

test('only links Obsidian indexed are read back, and only from an index of this very text', () => {
  const renamed = { [RULES]: PLAN };
  // The user updated an example in code by hand: Obsidian indexes no link there, so it never rewrote one.
  const written = 'Rewritten [[Backoff plan]].\n```md\n[[Backoff plan]]\n```\n';
  const current = 'Rewritten [[Backoff rules]].\n```md\n[[Backoff rules]]\n```\n';
  const inCode = (_link: string, start: number) => start > current.indexOf('```');
  assert.equal(untouched(written, current, 'Cards/Retry.md', renamed, undefined, linkIndex(host, current, inCode)), false);
  // Which links count is Obsidian's to say, not a guess at Markdown: had it indexed that one, it would have
  // rewritten it too.
  assert.ok(untouched(written, current, 'Cards/Retry.md', renamed));
  // Next to an untouched example, the rewritten link outside it is still recognized.
  const example = 'Rewritten [[Backoff rules]].\n```md\n[[Backoff plan]]\n```\n';
  assert.ok(untouched(written, example, 'Cards/Retry.md', renamed, undefined, linkIndex(host, example, inCode)));
  // Without Obsidian's index, or with an index of other text (Obsidian has not caught up with a change yet),
  // nothing is read back.
  const simple = ['See [[Backoff plan]].\n', 'See [[Backoff rules]].\n'] as const;
  assert.equal(untouched(...simple, 'Cards/Retry.md', renamed, undefined, null), false);
  // The user changed the link Obsidian rewrote; its index still has the rewrite.
  assert.equal(untouched(simple[0], 'See [[Backoff rulez]].\n', 'Cards/Retry.md', renamed, undefined, linkIndex(host, simple[1])), false);
  // Properties count when Obsidian indexed their value as one link, and only with the value it indexed.
  const property = (value: string) => `---\n${stringifyYaml({ note: value })}---\nBody\n`;
  assert.equal(untouched(property('see [[Backoff plan]]'), property('see [[Backoff rules]]'), 'Cards/Retry.md', renamed), false, 'text around a link in a property');
  assert.ok(untouched(property('[[Backoff plan]]'), property('[[Backoff rules]]'), 'Cards/Retry.md', renamed));
  assert.equal(untouched(property('[[Backoff plan]]'), property('see [[Backoff rules]]'), 'Cards/Retry.md', renamed, undefined, {
    body: [], properties: [{ key: 'note', original: '[[Backoff rules]]' }]
  }), false, 'an index from before the user added text to the property');
});

const MARK = '<!-- tangrow:change:set-1.see-also -->';

/** The text undo would remove for `inserted` from `current`, the note now at `notePath`, or null. */
function insertedNow(
  inserted: string, current: string, notePath: string, renamedFrom: Record<string, string>,
  { resolveLink, index, formats }: { resolveLink?: Resolve; index?: IndexedLinks | null; formats?: LinkFormat[] } = {}
): string | null {
  return renamedInsertion(hostFor(current, resolveLink, index), current, notePath, renamedFrom, inserted, MARK, formats);
}

test('inserted text is read back from its marker, link by link, and nothing around it is', () => {
  const renamed = { [RULES]: PLAN };
  const inserted = `\n## See also\n\nSee [[Cards/Backoff plan|Backoff plan]] and [why](Cards/Backoff%20plan.md#Why).\n${MARK}\n`;
  const rewritten = `\n## See also\n\nSee [[Backoff rules|Backoff rules]] and [why](Backoff%20rules.md#Why).\n${MARK}\n`;
  // The user's own links to the renamed note, before and after it, were rewritten too: they stay.
  const current = `# Retry\n\nMine: [[Backoff rules]].\n${rewritten}\nLater: [[Backoff rules]].\n`;
  assert.equal(insertedNow(inserted, current, 'Cards/Retry.md', renamed), rewritten);
  // Right after the properties, with nothing before it in the body.
  const line = `- [ ] Read [[Cards/Backoff plan]] ${MARK}\n`;
  const withProperties = `---\n${stringifyYaml({ related: '[[Backoff rules]]' })}---\n- [ ] Read [[Backoff rules]] ${MARK}\n`;
  assert.equal(insertedNow(line, withProperties, 'Cards/Retry.md', renamed), `- [ ] Read [[Backoff rules]] ${MARK}\n`);
  // A link that still leads where it did, and one to another note, are matched as they read.
  const moved = { 'Archive/Plan.md': 'Cards/Plan.md' };
  const leads = (link: string) => (['Plan', 'Archive/Plan'].includes(link) ? 'Archive/Plan.md' : link === 'Other' ? 'Notes/Other.md' : null);
  const three = `- [[Plan]], [[Cards/Plan]] and [[Other]] ${MARK}\n`;
  const threeNow = `- [[Plan]], [[Archive/Plan]] and [[Other]] ${MARK}\n`;
  assert.equal(insertedNow(three, `# Retry\n${threeNow}`, 'Cards/Retry.md', moved, { resolveLink: leads }), threeNow);
  // An inserted example in code was not indexed, so Obsidian left it as written.
  const example = `\n\`\`\`md\n[[Backoff plan]]\n\`\`\`\nSee [[Backoff plan]].\n${MARK}\n`;
  const exampleNow = `\n\`\`\`md\n[[Backoff plan]]\n\`\`\`\nSee [[Backoff rules]].\n${MARK}\n`;
  const inCode = (_link: string, start: number) => start < exampleNow.indexOf('See');
  assert.equal(insertedNow(example, exampleNow, 'Cards/Retry.md', renamed, { index: linkIndex(host, exampleNow, inCode) }), exampleNow);
  // Inserted text that reads as inserted is found too.
  assert.equal(insertedNow(line, `x\n${line}`, 'Cards/Retry.md', renamed), line);
  // Text that ended a line when inserted (it ends with the marker) still does, and may close the note.
  const connection = `\n- [[Cards/Backoff plan]] — related ${MARK}`;
  const connectionNow = `\n- [[Backoff rules]] — related ${MARK}`;
  assert.equal(insertedNow(connection, `# Retry${connectionNow}\nMore.\n`, 'Cards/Retry.md', renamed), connectionNow);
  assert.equal(insertedNow(connection, `# Retry${connectionNow}`, 'Cards/Retry.md', renamed), connectionNow);
});

test('inserted text that differs in anything but links a rename rewrote is not read back', () => {
  const renamed = { [RULES]: PLAN };
  const inserted = `\n- [[Cards/Backoff plan|Backoff plan]] — related: same topic ${MARK}\n`;
  const rewritten = `\n- [[Backoff rules|Backoff rules]] — related: same topic ${MARK}\n`;
  const none = (current: string, options?: Parameters<typeof insertedNow>[4], renamedFrom: Record<string, string> = renamed) =>
    assert.equal(insertedNow(inserted, `# Retry\n${current}`, 'Cards/Retry.md', renamedFrom, options), null);
  assert.equal(insertedNow(inserted, `# Retry\n${rewritten}`, 'Cards/Retry.md', renamed), rewritten);
  none(rewritten.replace('same topic', 'same idea'));
  none(rewritten.replace('|Backoff rules]]', '|my name]]'));
  none(rewritten.replace('[[Backoff rules|', '[[Other|'));
  none(rewritten.replace('- [[', '- see [['));
  none(`${rewritten}${rewritten}`, undefined);
  none(rewritten.replace(MARK, ''));
  none(rewritten.replace(`${MARK}\n`, `${MARK} mine\n`));
  none(rewritten, undefined, {});
  none(rewritten, { index: null });
  none(rewritten, { index: linkIndex(host, `# Retry\n${inserted}`) });
  // The link must lead to the renamed note, and be one the recorded link format writes.
  none(rewritten, { resolveLink: (link) => (link === 'Backoff rules' ? 'Journal/Backoff rules.md' : null) });
  none(rewritten, { formats: ['absolute'] });
  // Joined to the user's own text: a task inserted at the start of a line, now indented to nest it under another;
  // a connection that ended its line, now with text after it.
  const task = `- [ ] Read [[Cards/Backoff plan]] ${MARK}\n`;
  assert.equal(insertedNow(task, `- Plan\n  - [ ] Read [[Backoff rules]] ${MARK}\nNext\n`, 'Cards/Retry.md', renamed), null);
  assert.equal(insertedNow(task, `- Plan\n- [ ] Read [[Backoff rules]] ${MARK}\nNext\n`, 'Cards/Retry.md', renamed), `- [ ] Read [[Backoff rules]] ${MARK}\n`);
  const connection = `\n- [[Cards/Backoff plan]] — related ${MARK}`;
  assert.equal(insertedNow(connection, `# Retry\n- [[Backoff rules]] — related ${MARK} and mine\n`, 'Cards/Retry.md', renamed), null);
  assert.equal(insertedNow(inserted, `# Retry\n${rewritten}`, 'Cards/Retry.md', renamed, { formats: ['shortest'] }), rewritten);
});

test('an index carried over a write keeps the links around the change, moved, and leaves out the changed ones', () => {
  const note = (status: string, middle: string) => `---\n${stringifyYaml({ status, related: '[[B]]' })}---\nBefore [[A]].\n${middle}After [[C]].\n`;
  // A property restored, then text cut out: each time what Obsidian indexes once it catches up.
  const before = note('read and linked', 'Cut [[B]] here.\n');
  const restored = note('read', 'Cut [[B]] here.\n');
  const cut = note('read', '');
  const once = carriedIndex(host, linkIndex(host, before), before, restored);
  assert.deepEqual(once, linkIndex(host, restored));
  assert.deepEqual(carriedIndex(host, once, restored, cut), linkIndex(host, cut));
  // A property whose value changed is left out; Obsidian indexes it again only later.
  const relinked = restored.replace('related: "[[B]]"', 'related: "[[D]]"');
  assert.deepEqual(carriedIndex(host, linkIndex(host, restored), restored, relinked)?.properties, []);
  assert.equal(carriedIndex(host, null, before, restored), null);
});

test('where renamed notes were is kept with the change set record and read back strictly', () => {
  const record = {
    version: 1, id: 'set-1', taskId: 'distill-cards', taskVersion: 1, appliedAt: '2026-12-09T10:00:00.000Z', state: 'applied',
    changes: [{ id: 'c1', kind: 'create-note', target: RULES, reason: 'r', sources: [], confidence: 'high', objectId: 'card', fields: {}, body: '' }],
    items: { c1: { status: 'done', after: 'p:0' } }, chain: { [RULES]: 'p:0' }, broken: [], sources: {}
  };
  assert.deepEqual(readChangeSetRecord({ ...record, renamedFrom: { [RULES]: PLAN } })?.renamedFrom, { [RULES]: PLAN });
  assert.equal(readChangeSetRecord(record)?.renamedFrom, undefined);
  assert.equal(readChangeSetRecord({ ...record, renamedFrom: { [RULES]: 1 } }), null);
  assert.equal(readChangeSetRecord({ ...record, renamedFrom: [PLAN] }), null);
  assert.deepEqual(readChangeSetRecord({ ...record, renameLinkFormats: ['shortest', 'absolute'] })?.renameLinkFormats, ['shortest', 'absolute']);
  assert.equal(readChangeSetRecord(record)?.renameLinkFormats, undefined);
  assert.equal(readChangeSetRecord({ ...record, renameLinkFormats: ['wikilink'] }), null);
  assert.equal(readChangeSetRecord({ ...record, renameLinkFormats: 'shortest' }), null);
  assert.deepEqual(readChangeSetRecord({ ...record, renamedAgain: [RULES, RULES] })?.renamedAgain, [RULES]);
  assert.equal(readChangeSetRecord(record)?.renamedAgain, undefined);
  assert.equal(readChangeSetRecord({ ...record, renamedAgain: [1] }), null);
  assert.equal(readChangeSetRecord({ ...record, renamedAgain: RULES }), null);
  const undoLinks = { [`${RULES}\nPlan`]: RULES, [`${RULES}\nGone`]: null };
  assert.deepEqual(readChangeSetRecord({ ...record, undoLinks })?.undoLinks, undoLinks);
  assert.equal(readChangeSetRecord(record)?.undoLinks, undefined);
  assert.equal(readChangeSetRecord({ ...record, undoLinks: { [RULES]: 1 } }), null);
  assert.equal(readChangeSetRecord({ ...record, undoLinks: [RULES] }), null);
});
