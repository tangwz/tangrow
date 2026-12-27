import { attribution, decisionFact, eventText, learnedText, memoryFile, memoryNames, memorySections, memorySize, observedActions, revisedDecision } from '../memory-format';
import { dayKey } from '../model';
import type { MemoryRow } from '../engine/types';
import type { Memory } from './memory';
import { decision } from './intent';
import { accessibleProject } from './access';
import type { BotHost } from './host';
import { specialPaths } from './setup';

type Proof = { path: string; line: string };
type Entry = { heading: string; text: string; proof: Proof; count: number; zh: boolean };

function plan(rows: { at: number; raw: string }[], entry: Entry, day: string, verified: Set<string>) {
  const { text, count, zh } = entry;
  const existing = rows.flatMap(row => {
    const source = attribution(row.raw);
    return source && verified.has(row.raw) ? [{ ...row, ...source }] : [];
  });
  if (existing.some(row => row.text === text && row.count === count && (!count || row.day === day))
    || rows.some(row => row.raw === '- ' + text)) return;
  const replacements = existing.flatMap(row => {
    const revised = count ? row.count && row.text === text ? text : undefined
      : !row.count ? revisedDecision(row.text, text, zh) : undefined;
    return revised ? [{ ...row, revised }] : [];
  });
  const old = replacements.length === 1 ? replacements[0] : undefined;
  if (old && !count && old.text === old.revised) return;
  const single = learnedText(old?.revised ?? text, day, zh, count);
  let after = single;
  const merged: string[] = [];
  const edits: MemoryRow[] = [{ at: old?.at ?? (rows.at(-1)?.at ?? -1) + 1, before: old?.raw ?? null, after }];
  const size = () => memorySize([after, ...rows.filter(row => !edits.some(edit => edit.before === row.raw)).map(row => row.raw)]);
  if (size() > 1000) {
    if (!old && !count) {
      const shared = /排在|约在|定在|例子用|案例用|scheduled for|example/iu.exec(text)?.[0];
      const related = existing.filter(row => !row.count && shared && row.text.includes(shared));
      for (const row of related) {
        if (size() <= 1000) break;
        after = learnedText([...related.slice(0, merged.length + 1).map(r => r.text), text].join(zh ? '，' : ', '), day, zh);
        if (!merged.length) edits[0] = { at: row.at, before: row.raw, after };
        else {
          edits[0]!.after = after;
          edits.push({ at: row.at, before: row.raw, after: null });
        }
        merged.push(row.raw);
      }
    }
    if (size() > 1000 && merged.length) {
      after = single;
      merged.length = 0;
      edits.splice(0, edits.length, { at: (rows.at(-1)?.at ?? -1) + 1, before: null, after });
    }
    const oldest = existing.filter(row => row.raw !== old?.raw).sort((a, b) => a.day.localeCompare(b.day));
    for (const row of oldest) {
      if (size() <= 1000) break;
      edits.push({ at: row.at, before: row.raw, after: null });
      if (!edits[0]!.before && row.at < edits[0]!.at) edits[0]!.at--;
    }
  }
  if (size() <= 1000) return { rows: edits, ...merged.length ? { merged } : {} };
}

export const renameEvent = (zh: boolean) => zh ? '项目记忆小节已改名' : 'Renamed project memory section';

function possibleRemoteTime(day: string, time: string, renamed: number, now: number) {
  const local = Date.parse(day + 'T' + time + 'Z');
  for (let offset = -12 * 60; offset <= 14 * 60; offset += 15) {
    const at = local - offset * 60000;
    if (at > renamed && at <= now) return true;
  }
  return false;
}

export class Learning {
  constructor(private host: BotHost, private memory: Memory) {}

  private async verified(path: string, heading: string, rows: { raw: string }[]) {
    const known = new Set<string>();
    let previous = heading;
    let renamedAt: number | undefined;
    for (const { record } of this.memory.receipts) {
      const change = record.changes[0];
      if (change?.kind !== 'update-bot-memory' || change.target !== path) continue;
      const item = record.items[change.id];
      if (item?.status !== 'done' || item.undo) continue;
      const { edit } = change;
      if (edit.type === 'rename') {
        if (edit.from === previous) return known;
        if (edit.to === previous) {
          renamedAt ??= Date.parse(record.appliedAt);
          previous = edit.from;
        }
      } else if (edit.type === 'learn' && edit.heading === previous) {
        for (const row of edit.rows) if (row.after) known.add(row.after);
      }
    }
    const days = new Map<string, string[]>();
    for (const { raw } of rows) {
      const info = attribution(raw);
      if (!info || known.has(raw)) continue;
      const path = this.memory.paths(info.day).log;
      const zh = memoryFile(path)!.zh;
      let recorded = days.get(path);
      if (!recorded) {
        const log = await this.host.read(path);
        const entries = log && memorySections(log.body.split(/\r?\n/u))?.get(memoryNames(zh).changes)?.rows;
        const time = (raw: string) => raw.split(' ')[1]!;
        const local = (raw: string) => Date.parse(info.day + 'T' + time(raw));
        const marker = renamedAt !== undefined && dayKey(renamedAt) === info.day
          ? entries?.findIndex(row => eventText(row.raw) === renameEvent(zh) && local(row.raw) >= renamedAt) ?? -1 : -1;
        recorded = (entries ?? []).flatMap((row, index) => {
          const event = eventText(row.raw);
          if (!event || index <= marker) return [];
          if (renamedAt !== undefined && !(local(row.raw) > renamedAt)) {
            if (marker < 0 || local(row.raw) === renamedAt) return [];
            if (!possibleRemoteTime(info.day, time(row.raw), renamedAt, this.host.clock?.now() ?? Date.now())) return [];
          }
          return [event];
        });
        days.set(path, recorded);
      }
      const value = heading + (zh ? '：' : ': ') + raw.slice(2);
      if (recorded.some(line => /^(?:新记|顶掉|合并|Added|Replaced|Merged) · (.+)$/u.exec(line)?.[1]
        ?.split(/ 原来是：| Previously: /u)[0] === value)) known.add(raw);
    }
    return known;
  }

  private async apply(entry: Entry, authority: string) {
    if (!this.memory.automatic || this.memory.settings?.id !== authority) return;
    const { proof, heading } = entry;
    const file = memoryFile(proof.path)!;
    const day = file.day!;
    const [note, log] = await Promise.all([this.memory.read(), this.host.read(proof.path)]);
    if (!log || log.fields?.tangrow_bot_log_reviewed === true || note.zh !== entry.zh) return;
    const changes = memorySections(log.body.split(/\r?\n/u))?.get(memoryNames(file.zh).changes)?.rows ?? [];
    const added = changes.filter(row => /^(?:新记|顶掉|合并|Added|Replaced|Merged) · /u.test(eventText(row.raw) ?? ''));
    if (added.length >= 5) return;
    const rows = note.rows(heading);
    const update = plan(rows, entry, day, await this.verified(note.path, heading, rows));
    if (!update || !this.memory.automatic || this.memory.settings?.id !== authority) return;
    const id = await this.host.memory!.submit({ authority, target: note.path, edit: { type: 'learn', heading, ...update, proof } });
    await this.memory.journal.flush();
    return id;
  }

  async answer(goal: string, hint?: string) {
    const authority = this.memory.settings?.id;
    if (!authority || !this.memory.journal.enabled) return;
    const text = decision(goal, hint);
    const index = this.host.index();
    if (!text || !index.ready || index.tasks.some(task => task.text.includes(text))) return;
    const zh = memoryFile(this.memory.paths().memory)!.zh;
    const names = memoryNames(zh);
    const matches = index.projects.filter(project => goal.includes(project.name));
    const project = matches[0];
    if (matches.length > 1 || project && !accessibleProject(index, project.path)) return;
    const heading = project ? names.project + project.name : names.about;
    const fact = await this.memory.journal.append(language => ({ facts: [decisionFact(heading, text, language)] }));
    if (!fact?.facts[0] || project && accessibleProject(this.host.index(), project.path)?.name !== project.name) return;
    return this.apply({ text, zh, heading, count: 0, proof: { path: fact.path, line: fact.facts[0] } }, authority);
  }

  async review(day: string, facts: string[], selected: unknown, current: () => boolean) {
    const authority = this.memory.settings?.id;
    if (!authority || !this.memory.automatic || !current() || !Array.isArray(selected)
      || !selected.every(value => Number.isSafeInteger(value))) return;
    const { logPath: path, logDate } = specialPaths(this.host.index(), this.host.today());
    if (!path || day !== logDate) return;
    const file = memoryFile(path)!;
    const note = await this.host.read(path);
    if (!note || note.fields?.tangrow_bot_log_reviewed === true || !current()) return;
    const sections = memorySections(note.body.split(/\r?\n/u));
    const local = sections?.get(memoryNames(file.zh).facts) ?? (!file.zh ? sections?.get("Today's events") : undefined);
    if (!local) return;
    const zh = memoryFile(this.memory.paths().memory)!.zh;
    let accepted = !selected.length;
    for (const [i, [action]] of observedActions(file.zh).entries()) {
      const matches = facts.filter(line => eventText(line) === action);
      const line = matches.at(-1);
      if (!line || matches.length < 2 || !current() || !selected.includes(facts.lastIndexOf(line) + 1)) continue;
      accepted = true;
      const all = local.rows.filter(row => eventText(row.raw) === action);
      if (all.length < matches.length || !all.some(row => row.raw === line)) return;
      await this.apply({ text: observedActions(zh)[i]![1], heading: memoryNames(zh).about, count: all.length, zh, proof: { path, line } }, authority);
    }
    if (accepted && current() && this.memory.automatic && this.memory.settings?.id === authority) {
      await this.memory.journal.append(() => ({ review: true }), day, path);
    }
  }
}
