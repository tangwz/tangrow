import { knownMemorySection as known, plainEntry, rules } from '../engine/memory-patch';

// Pure planning for the synthetic build. No runtime scheduler or write capability.
// Receipts and quotes are supplied by the caller, never inferred from Markdown.
interface Row { raw: string; receipt?: { date: string; original: string } }
interface Fact {
  source: 'user' | 'observed';
  quote: string;
  eligible: boolean;
}
export function planFact(section: string, before: readonly Row[], day: string, used: number,
  facts: readonly Fact[], candidate: string, proposedMerge?: readonly number[]) {
  if (!known(section) || rules(section) || !plainEntry(section) || !plainEntry(candidate)
    || !Number.isInteger(used) || used < 0 || used >= 5 || !/^\d{4}-\d\d-\d\d$/u.test(day)) return;
  const fact = facts.find(f => f.eligible && f.quote === candidate && ['user', 'observed'].includes(f.source));
  if (!fact || before.some(r => r.raw.includes(candidate))) return;
  const raw = '- ' + candidate + '（' + (fact.source === 'user' ? '你说的' : '我看到的') + ' · ' + day + '）';
  const rows = [...before];
  const merged: string[] = [], removed: string[] = [];
  const size = () => rows.reduce((n, r) => n + [...r.raw.trim()].length, [...raw].length);
  const owned = (r: Row) => r.receipt?.original === r.raw && /^\d{4}-\d\d-\d\d$/u.test(r.receipt.date) && r.receipt.date <= day;
  if (size() > 1000 && proposedMerge?.length) {
    const indices = [...new Set(proposedMerge)].sort((a, b) => b - a);
    // A verified newer quote must actually subsume each proposed fact.
    if (indices.every(i => {
      const row = rows[i];
      const text = row && /^- (.+)（(?:你说的|我看到的) · \d{4}-\d\d-\d\d）$/u.exec(row.raw)?.[1];
      return row && owned(row) && text && candidate.includes(text);
    })) for (const i of indices) merged.push(rows.splice(i, 1)[0]!.raw);
  }
  while (size() > 1000) {
    const oldest = rows.filter(owned).sort((a, b) => a.receipt!.date.localeCompare(b.receipt!.date))[0];
    if (!oldest) return;
    removed.push(rows.splice(rows.indexOf(oldest), 1)[0]!.raw);
  }
  return { rows: [...rows, { raw, receipt: { date: day, original: raw } }], merged, removed, used: used + 1 };
}
