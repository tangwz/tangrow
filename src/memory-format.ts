export const MEMORY_TASK = 'bot-memory';

export function localDateKey(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/u.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
}

export function memoryFile(path: string) {
  const match = /^(.+)\/(Bot (?:记忆|memory)\.md|Bot (?:日志|log)\/(\d{4}-\d{2}-\d{2})\.md)$/u.exec(path);
  const folder = match?.[1];
  if (!folder || /[\\:\u0000-\u001f]/u.test(folder)
    || folder.split('/').some(part => !part || part.startsWith('.') || part.trim() !== part)) return;
  const day = match[3];
  if (day && !localDateKey(day)) return;
  return { folder, day, zh: /^Bot [记日]/u.test(match[2]!) };
}

export function memoryNames(zh: boolean) {
  return zh
    ? { rules: '你定的', about: '关于你', project: '项目 · ', facts: '今天发生的事', changes: '记下的', empty: '当天没有记下新的。' }
    : { rules: 'Your rules', about: 'About you', project: 'Project · ', facts: 'What happened today', changes: 'Recorded', empty: 'Nothing new was recorded that day.' };
}

export function plainMemoryText(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\u0000-\u001f\u007f\u2028\u2029<>#\[\]]|(?:https?:\/\/|obsidian:|%%)/iu.test(value);
}

export function projectName(heading: string) {
  return /^(?:项目|Project) · (.+)$/u.exec(heading)?.[1];
}

export function memoryText(line: string) {
  return line.replace(/^[-*+] +/u, '').trim();
}

export function attribution(line: string) {
  const match = /^- (.+?)(?:（|\()(你说的|我看到的|You said|I noticed)(?: · (?:见过 (\d+) 次|seen (\d+) times?))? · (\d{4}-\d\d-\d\d)(?:）|\))$/u.exec(line);
  if (!match || !localDateKey(match[5]!)) return;
  const count = Number(match[3] ?? match[4] ?? 0);
  if (!Number.isSafeInteger(count) || !!count !== ['我看到的', 'I noticed'].includes(match[2]!)) return;
  return { text: match[1]!.trim(), source: match[2]!, count, day: match[5]! };
}

export interface MemorySection {
  heading: string;
  start: number;
  end: number;
  rows: { raw: string; at: number }[];
}

export function memorySections(lines: readonly string[]) {
  const sections = new Map<string, MemorySection>();
  let current: MemorySection | undefined;
  for (const [i, line] of lines.entries()) {
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/u.test(line)) {
      if (current) current.end = i;
      const heading = /^##[ \t]+(.+)$/u.exec(line)?.[1]?.trim();
      if (heading && sections.has(heading)) return;
      current = heading ? { heading, start: i, end: lines.length, rows: [] } : undefined;
      if (current) sections.set(current.heading, current);
    } else if (current && line.trim()) {
      current.rows.push({ raw: line, at: i - current.start - 1 });
    }
  }
  return sections;
}

export function memorySize(lines: string[]) {
  return lines.reduce((sum, line) => sum + Array.from(memoryText(line)).length, 0);
}
