import { plainMemoryText } from '../memory-format';
import { localRecord } from './budget';
import type { BotHost } from './host';
import { briefIndex, type Review } from './setup';
import { firstFocusKey, type Authorization } from './store';

type Task = Review['tasks'][number];
type Source = { key: string; title: string };
type Focus = { version: 3; access: string; lines: { text: string; sources: Source[] }[] };

const titleOf = (task: Task) => task.title.replace(/\s+\^[\w-]+$/u, '').trim();

export function calibration(host: BotHost, access: Authorization) {
  const { projects, tasks } = briefIndex(host.index(), host.today());
  const sources = tasks.filter(item => item.indexed && plainMemoryText(item.title)).slice(0, 3)
    .map(item => ({ key: item.key, title: titleOf(item) }));
  return {
    vault: host.vaultId(), access: firstFocusKey(access),
    projects: projects.filter(p => plainMemoryText(p.name)).slice(0, 2).map(p => p.name),
    tasks: sources.map(item => item.title), sources,
    draft: {} as { about?: string; focus?: string }
  };
}

function bindPriorities(text: string, sources: Source[]) {
  const key = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const available = sources.map(source => ({
    source, title: key(source.title), words: source.title.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  }));
  const located = new Set<Source>();
  const lines = text.trim().split(/\r?\n/u).map(text => {
    const normalized = key(text);
    const full = available.filter(item => item.title && normalized.includes(item.title));
    let remainder = normalized;
    for (const item of full) {
      located.add(item.source);
      remainder = remainder.replaceAll(item.title, ' ');
    }
    const matches = available.filter(item => {
      if (full.includes(item)) return true;
      const { source, title, words } = item;
      if (!title || !remainder.trim()) return false;
      const size = /[\p{Script=Han}]/u.test(title) ? 2 : 4;
      if (words.some(word => word.length >= 2 && remainder.includes(word))) {
        located.add(source);
        return true;
      }
      for (let i = 0; i + size <= title.length; i++) {
        if (remainder.includes(title.slice(i, i + size))) {
          located.add(source);
          return true;
        }
      }
      return title.includes(remainder.trim());
    });
    return { text, sources: matches.map(item => item.source) };
  });
  const unresolved = sources.filter(source => !located.has(source));
  const separate = /^(?:另加|单独新增|独立(?:事项|重点|目标)|(?:independent|separate|unrelated)\b)/iu;
  for (const line of lines) {
    if (!line.sources.length && !separate.test(line.text.trim())) line.sources = unresolved;
  }
  return lines;
}

export function saveFocus(host: BotHost, access: Authorization, sources: Source[], input: string | undefined, current: () => boolean) {
  const key = firstFocusKey(access);
  const lines = input && bindPriorities(input, sources);
  return localRecord<Focus>(host, key, () => !current() ? undefined : input?.trim() && lines
    ? { version: 3, access: key, lines } : null);
}

export async function loadFocus(host: BotHost, access: Authorization, tasks: Task[]) {
  if (!access.writing || access.writing.first) return;
  const key = firstFocusKey(access);
  const entry = await localRecord<Focus>(host, key);
  if (entry?.version !== 3 || entry.access !== key || !Array.isArray(entry.lines)) return;
  const available = new Map(tasks.map(task => [task.key, titleOf(task)]));
  const lines: string[] = [];
  for (const line of entry.lines) {
    if (!line || typeof line.text !== 'string' || !Array.isArray(line.sources)) return;
    if (line.sources.every(source => source && typeof source.title === 'string' && available.get(source.key) === source.title)) {
      lines.push(line.text);
    }
  }
  const text = lines.join('\n').trim();
  return {
    text, consume: (current: () => boolean) => localRecord<Focus>(host, key, value =>
      current() && JSON.stringify(value) === JSON.stringify(entry) ? null : undefined)
  };
}
