import { plainMemoryText } from '../memory-format';
import { localRecord } from './budget';
import type { BotHost } from './host';
import { briefIndex, type Review } from './setup';
import { firstFocusKey, type Authorization } from './store';

type Task = Review['tasks'][number];
type Source = { key: string; title: string };
type Focus = { version: 1; access: string; lines: { text: string; sources: Source[] }[] };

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

export function saveFocus(host: BotHost, access: Authorization, sources: Source[], input: string | undefined, current: () => boolean) {
  const key = firstFocusKey(access);
  const lines = input?.trim().split(/\r?\n/u).map(text => ({
    text, sources: sources.filter(source => text.includes(source.title))
  }));
  return localRecord<Focus>(host, key, () => !current() ? undefined : input?.trim() && lines
    ? { version: 1, access: key, lines } : null);
}

export async function loadFocus(host: BotHost, access: Authorization, tasks: Task[]) {
  if (!access.writing || access.writing.first) return;
  const key = firstFocusKey(access);
  const entry = await localRecord<Focus>(host, key);
  if (entry?.version !== 1 || entry.access !== key || !Array.isArray(entry.lines)) return;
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
