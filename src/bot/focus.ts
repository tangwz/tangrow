import { plainMemoryText } from '../memory-format';
import { localRecord } from './budget';
import type { BotHost } from './host';
import { briefIndex, type Review } from './setup';
import { firstFocusKey, type Authorization } from './store';

type Task = Review['tasks'][number];
type Source = { key: string; title: string };
const focusVersion = 6;
type Focus = { version: typeof focusVersion; access: string; lines: { text: string; sources: Source[] }[] };

const titleOf = (task: Task) => task.title.replace(/\s+\^[\w-]+$/u, '').trim();

export function calibration(host: BotHost, access: Authorization) {
  const { projects, tasks } = briefIndex(host.index(), host.today());
  const sources = tasks.filter(item => item.indexed && plainMemoryText(item.title)).slice(0, 3)
    .map(item => ({ key: item.key, title: titleOf(item) }));
  const draft: { about?: string; focus?: string; beforeAppend?: string } = {};
  return {
    vault: host.vaultId(), access: firstFocusKey(access),
    projects: projects.filter(p => plainMemoryText(p.name)).slice(0, 2).map(p => p.name),
    tasks: sources.map(item => item.title), sources,
    draft,
    editFocus(value: string) {
      const previous = draft.focus;
      if (draft.beforeAppend && !value.startsWith(draft.beforeAppend + '\n')) draft.beforeAppend = undefined;
      if (!draft.beforeAppend && previous?.trim() && value.startsWith(previous + '\n')) draft.beforeAppend = previous;
      draft.focus = value;
    }
  };
}

function tokens(text: string): string[] {
  return text.normalize('NFKC').match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}\p{M}])+|[^\s]/gu) ?? [];
}

type Term = { word: string; index: number; coveredUntil: number };

function sharesTerm(title: string[], line: Term[]) {
  for (let i = 0; i < title.length; i++) {
    for (let j = 0; j < line.length; j++) {
      const first = line[j]!;
      if (first.coveredUntil > line.at(-1)!.index) break;
      let left = title[i]!;
      let right = first.word;
      let a = i + 1;
      let b = j + 1;
      while (true) {
        if (left === right) {
          if (line[b - 1]!.index >= first.coveredUntil) return true;
          if (a === title.length || b === line.length) break;
          left = title[a++]!;
          right = line[b++]!.word;
        } else if (left.startsWith(right) && b < line.length) right += line[b++]!.word;
        else if (right.startsWith(left) && a < title.length) left += title[a++]!;
        else break;
      }
    }
  }
  return false;
}

function bindPriorities(input: string, sources: Source[], beforeAppend?: string) {
  const words = (text: string) => tokens(text).map(word => word.toLowerCase());
  const content = (word: string) => /[\p{L}\p{N}]/u.test(word);
  const available = sources.map(source => {
    const title = words(source.title);
    return { source, title, terms: title.filter(content) };
  });
  const located = new Set<Source>();
  const lines = input.split(/\r?\n/u).map(text => {
    const line = words(text);
    const spans = available.flatMap(({ source, title }) => line.flatMap((_, start) =>
      title.length && title.every((word, n) => line[start + n] === word)
        ? [{ source, start, end: start + title.length }] : []));
    const full = spans.filter(a => !spans.some(b =>
      b.start <= a.start && b.end >= a.end && (b.start !== a.start || b.end !== a.end)));
    const bound = new Set(full.map(span => span.source));
    for (const source of bound) located.add(source);
    const ordered = line.flatMap((word, index) => {
      if (!content(word)) return [];
      const coveredUntil = full.reduce((end, span) => span.start <= index ? Math.max(end, span.end) : end, index);
      return [{ word, index, coveredUntil }];
    });
    for (const { source, terms } of available) {
      if (!bound.has(source) && sharesTerm(terms, ordered)) bound.add(source);
    }
    const partial = !!full.length && ordered.some(term => term.index === term.coveredUntil);
    return { text, bound, resolved: full.length !== 0, partial };
  });
  for (const { source } of available) {
    if (located.has(source)) continue;
    const candidates = lines.filter(line => line.bound.has(source));
    const line = candidates[0];
    if (candidates.length !== 1 || !line || line.bound.size !== 1) continue;
    const original = tokens(source.title);
    const edited = tokens(line.text);
    const kept = original.filter((word, i) => edited[i] === word);
    const identifier = kept.some(word => /\p{L}/u.test(word) && /\p{N}/u.test(word));
    const name = kept.some(word => /^\p{Lu}\p{Ll}{2,}$/u.test(word) && word !== original[0])
      || kept.length >= 2 && kept.every(word => /^\p{Script=Han}$/u.test(word));
    if (kept.length === original.length - 1 && (identifier || name && original.length === edited.length)) {
      line.resolved = true;
      located.add(source);
    }
  }
  const unresolved = sources.filter(source => !located.has(source));
  const unplaced = unresolved.filter(source => !lines.some(line => !line.resolved && line.bound.has(source)));
  const previous = beforeAppend && input.startsWith(beforeAppend + '\n') ? beforeAppend.split('\n').length : lines.length;
  const separate = unresolved.length === 1 && lines.slice(0, previous).filter(line => !line.resolved && line.text.trim()).length === 1;
  return lines.map(({ text, bound, resolved, partial }, index) => {
    if (partial) for (const source of unplaced) bound.add(source);
    if (!resolved && !(separate && index >= previous)) {
      for (const source of unresolved) bound.add(source);
    }
    return { text, sources: [...bound] };
  });
}

export function saveFocus(host: BotHost, access: Authorization, initial: ReturnType<typeof calibration>,
  input: string | undefined, current: () => boolean) {
  const key = firstFocusKey(access);
  const { sources, draft } = initial;
  const lines = input && bindPriorities(input, sources, draft.focus === input ? draft.beforeAppend : undefined);
  return localRecord<Focus>(host, key, () => !current() ? undefined : input?.trim() && lines
    ? { version: focusVersion, access: key, lines } : null);
}

export async function loadFocus(host: BotHost, access: Authorization, tasks: Task[]) {
  if (!access.writing || access.writing.first) return;
  const key = firstFocusKey(access);
  const entry = await localRecord<Focus>(host, key);
  if (entry?.version !== focusVersion || entry.access !== key || !Array.isArray(entry.lines)) return;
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
