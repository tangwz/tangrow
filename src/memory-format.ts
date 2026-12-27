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

export function timeSlot(value: string) {
  const date = /^(?:今[天日]|明天|后天|(?:(?:下|本|这|每)?周|(?:下个?|本|这|每)?星期)[一二三四五六日天]|(?:\d{4}年)?(?:1[0-2]|0?[1-9])月(?:3[01]|[12]\d|0?[1-9])[日号]|\d{4}-(?:1[0-2]|0[1-9])-(?:3[01]|[12]\d|0[1-9]))/u;
  const period = /^(?:清晨|早上|上午|中午|下午|傍晚|晚上|晚间)/u;
  const rest = value.replace(date, '').trim().replace(period, '').trim();
  return !!value && (!rest || /^(?:(?:[01]?\d|2[0-3])[:：][0-5]\d|(?:[01]?\d|2[0-3]|[一二三四五六七八九十]|十[一二])点(?:半|[0-5]?\d分)?)$/u.test(rest));
}

function scheduleDetail(text: string) {
  const rest = text.replace(/^(?:January|February|March|April|May|June|July|August|September|October|November|December) (?:[12]\d|3[01]|[1-9])\b/iu, '').trim();
  const clock = rest.replace(/^at /iu, '');
  return !rest || timeSlot(clock)
    || /^(?:0?[1-9]|1[0-2])(?:[:：][0-5]\d)?\s*[ap]m$/iu.test(clock)
    || /^at (?:noon|midnight|[01]?\d|2[0-3])$/iu.test(rest)
    || /^(?:before|after) (?:the|our) [\p{L}-]+$/iu.test(text)
    || /^(?:in|at) (?:room [\p{L}\d-]+|\p{Lu}[\p{L}-]*(?: \p{Lu}[\p{L}-]*){0,2})$/u.test(text)
    || /^在[\p{Script=Han}\d]{1,12}(?:室|馆|厅|楼|站|中心)$/u.test(text);
}

const quotes = ['《》', '〈〉', '「」', '『』', '“”', '‘’', '""', "''"];
const pairs = new Map([...quotes, '()', '（）', '【】', '[]', '{}']
  .map(pair => [pair[0]!, pair[1]!] as const));
const closing = new Set(pairs.values());
const choiceVerb = /(?:例子|案例|示例|方案|版本)(?:用|选)/u;
const titlePrefix = new RegExp(choiceVerb.source + '$', 'u');
const decisionVerb = new RegExp(choiceVerb.source + '|(排在|约在|定在)|( (?:is )?scheduled for )', 'giu');

function completeTitle(text: string, start: number, end: number) {
  return titlePrefix.test(text.slice(0, start).trimEnd()) && /^\s*(?:[,，]|$)/u.test(text.slice(end));
}

function outerClauses(text: string) {
  const stack: { close: string; start: number; quoted: boolean }[] = [];
  const outer = text.split('');
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const current = stack.at(-1);
    const previous = text[i - 1] ?? '';
    if ((c === "'" || c === '’') && /[\p{Script=Latin}\d]/u.test(previous)) {
      if (/[\p{Script=Latin}\d]/u.test(text[i + 1] ?? '')) continue;
      if (current?.close !== c) {
        if (/s/iu.test(previous)) continue;
        return;
      }
    }
    const close = pairs.get(c);
    if (current?.close === c) {
      stack.pop();
      if (!current.quoted) {
        if (!stack.length && !completeTitle(text, current.start, i + 1)) return;
        const note = outer.slice(current.start + 1, i).join('');
        if ((' ' + note).search(decisionVerb) >= 0 || note.split(/[,，]/u).some(part => independentDecision(part.trim()))) return;
      }
      outer.fill('_', current.start + 1, i + 1);
    } else if (close) stack.push({ close, start: i, quoted: current?.quoted || quotes.includes(c + close) });
    else if (closing.has(c)) return;
  }
  if (!stack.length) return outer.join('').split(/[,，]/u);
}

export const workTopic = /例子|方案|案例|示例|版本|章节|项目|计划日期|截止日期|评审|会议|写作|复盘|文章|任务|发布|文档|排期|需求|交付|线稿|example|chapter|project|writing|task|meeting|release|review|deadline|document/iu;
const workNoun = new RegExp('^(?:' + workTopic.source + ')$', 'iu');

function scheduleSubject(subject: string) {
  const [, determiner, modifier, noun] = /^(?:(the|an?|our) )?(?:(\p{L}[\p{L}-]*(?:\d+|['’]s?)?) )?(\p{L}+)$/iu.exec(subject) ?? [];
  if (!noun || !workNoun.test(noun)) return false;
  return !modifier || !!determiner || workNoun.test(modifier) || /(?:\d|['’]s?)$/iu.test(modifier);
}

function independentDecision(clause: string) {
  return /^(?:and )?(?:(?:I|we) chose|use) (?:an?|the) [\p{L}'’-]+(?: [\p{L}'’-]+)* (?:as (?:an?|the) example|for chapter [\p{L}\d]+)$/iu.test(clause)
    || /^keep the (?:[\p{L}-]+ )*(?:notes|data)$/iu.test(clause)
    || /^(?:我(?:们)?决定(?:最后)?附上|\p{Script=Han}+(?:选择|保留))\p{Script=Han}+$/u.test(clause);
}

type DecisionSpan = { key: string; schedule: boolean; start: number; end: number };

export function decisionSpans(text: string): DecisionSpan[] | undefined {
  const clauses = outerClauses(text);
  if (!clauses) return;
  const spans: DecisionSpan[] = [];
  let from = 0;
  for (const part of clauses) {
    const end = from + part.length;
    const outer = part.trimStart();
    const start = end - outer.length;
    const clause = text.slice(start, end);
    if (!clause) return;
    const [verb, extra] = outer.matchAll(decisionVerb);
    if (extra) return;
    const previous = spans.at(-1);
    if (verb) {
      const skip = from && verb[2] ? /^and +/iu.exec(outer)?.[0].length ?? 0 : 0;
      if (verb[2] && /\band\b/iu.test(outer.slice(skip))) return;
      if (from && verb[2] && !scheduleSubject(outer.slice(skip, verb.index))) return;
      const keyEnd = verb.index + verb[0].length;
      const key = clause.slice(skip, keyEnd).toLowerCase();
      if (!clause.slice(keyEnd).trim() || verb[1] && verb.index < 2 || clauses.length > 1 && !workTopic.test(key)) return;
      spans.push({ key, schedule: !!(verb[1] || verb[2]), start: start + skip, end });
    } else if (previous?.schedule && previous.end === from - 1 && scheduleDetail(clause)) previous.end = end;
    else if (clauses.length > 1 && !independentDecision(clause)) return;
    from = end + 1;
  }
  return spans;
}

type Revision = { next: string } | { after: string };

export function revisedDecision(parts: string[], change: Revision, zh: boolean) {
  const separator = zh ? '，' : ', ';
  const before = parts.join(separator);
  if ('after' in change && change.after === before) return;
  let offset = 0;
  const spans: (DecisionSpan & { index: number; offset: number })[] = [];
  for (const [index, part] of parts.entries()) {
    const ranges = decisionSpans(part);
    if (!ranges) return;
    for (const range of ranges) spans.push({ ...range, index, offset });
    offset += part.length + separator.length;
  }
  for (const span of spans) {
    const { key, start, end, index, offset } = span;
    if (spans.some(other => other !== span && other.key === key)) continue;
    const next = 'next' in change ? change.next
      : change.after.slice(offset + start, offset + end + change.after.length - before.length);
    const [replacement, other] = decisionSpans(next) ?? [];
    if (other || replacement?.key !== key || replacement.start !== 0 || replacement.end !== next.length) continue;
    const updated = parts.map((part, i) => i === index ? part.slice(0, start) + next + part.slice(end) : part);
    const text = updated.join(separator);
    if ('next' in change || text === change.after) return { text, parts: updated, next };
  }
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
