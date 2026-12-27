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
    if (i && lines[i - 1]!.trim() && /^ {0,3}(?:-+|=+)[ \t]*$/u.test(line)) return;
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

export function decisionFact(heading: string, text: string, zh: boolean) {
  return (zh ? '用户决定 · ' : 'User decision · ') + heading + (zh ? '：' : ': ') + text;
}

function decisionSubject(text: string) {
  return /^(.*?(?:例子|案例|示例|方案|版本)(?:用|选)|.{2,}?(?:排在|约在|定在)|.+? (?:is )?scheduled for )\s*\S/iu.exec(text)?.[1]?.toLowerCase();
}

function decisionSpans(text: string) {
  const spans: { key: string; start: number; end: number }[] = [];
  for (const match of text.matchAll(/(^|[,，]\s*)([^,，]+)/gu)) {
    const key = decisionSubject(match[2]!);
    if (!key) continue;
    const previous = spans.at(-1);
    if (previous) previous.end = match.index;
    spans.push({ key, start: match.index + match[1]!.length, end: text.length });
  }
  return spans;
}

export function revisedDecision(parts: string[], next: string, zh: boolean) {
  const [change, other] = decisionSpans(next);
  if (!change || change.start || other) return;
  const matches = parts.flatMap((part, index) => decisionSpans(part)
    .filter(span => span.key === change.key).map(span => ({ ...span, index })));
  if (matches.length !== 1) return;
  const { start, end, index } = matches[0]!;
  return parts.map((part, i) => i === index ? part.slice(0, start) + next + part.slice(end) : part).join(zh ? '，' : ', ');
}

export function matchesDecisionRevision(before: string, next: string, after: string, zh: boolean) {
  if (revisedDecision([before], next, zh) === after) return true;
  const separator = zh ? '，' : ', ';
  const key = decisionSubject(next);
  if (!key) return false;
  for (let i = after.indexOf(next); i >= 0; i = after.indexOf(next, i + 1)) {
    const prefix = after.slice(0, i);
    const suffix = after.slice(i + next.length);
    if (prefix && !prefix.endsWith(separator) || suffix && !suffix.startsWith(separator)) continue;
    if (!before.startsWith(prefix) || !before.endsWith(suffix) || prefix.length + suffix.length >= before.length) continue;
    if (decisionSubject(before.slice(i, before.length - suffix.length)) === key) return true;
  }
  return false;
}

export function observedActions(zh: boolean) {
  return zh ? [
    ['改了任务的计划日期', '调整了任务的计划日期'],
    ['改了任务的截止日期', '调整了任务的截止日期'],
    ['改了任务的以后标签', '调整了任务的以后标签']
  ] as const : [
    ['Changed task planned date', 'Adjusted task plans'],
    ['Changed task deadline', 'Adjusted task deadlines'],
    ['Changed task later tag', 'Changed which tasks are for later']
  ] as const;
}

export function eventText(line: string) {
  return /^- (?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)? (.+)$/u.exec(line)?.[1];
}

export function learnedText(text: string, day: string, zh: boolean, count = 0) {
  const origin = count ? zh ? '我看到的 · 见过 ' + count + ' 次' : 'I noticed · seen ' + count + ' times'
    : zh ? '你说的' : 'You said';
  return '- ' + text + (zh ? '（' : ' (') + origin + ' · ' + day + (zh ? '）' : ')');
}
