export function plainMemoryText(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\u0000-\u001f\u007f\u2028\u2029<>#\[\]]|(?:https?:\/\/|obsidian:|%%)/iu.test(value);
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

export const workTopic = /例子|方案|案例|示例|版本|章节|项目|计划日期|截止日期|评审|会议|写作|复盘|文章|任务|发布|文档|排期|需求|交付|线稿|example|chapter|project|writing|task|meeting|release|review|deadline|document/iu;
// Shared by owner planning and journal replay. Keep these lookup tables
// free of import-time effects so the public build drops the entire parser.
const grammar = /* @__PURE__ */ (() => {
  const quotes = ['《》', '〈〉', '「」', '『』', '“”', '‘’', '""', "''"];
  const pairs = new Map([...quotes, '()', '（）', '【】', '[]', '{}']
    .map(pair => [pair[0]!, pair[1]!] as const));
  const closing = new Set(pairs.values());
  const choiceVerb = /(?:例子|案例|示例|方案|版本)(?:用|选)/u;
  const titlePrefix = new RegExp(choiceVerb.source + '$', 'u');
  const decisionVerb = new RegExp(choiceVerb.source + '|(排在|约在|定在)|( (?:is )?scheduled for )', 'giu');
  const workNoun = new RegExp('^(?:' + workTopic.source + ')$', 'iu');
  return { quotes, pairs, closing, titlePrefix, decisionVerb, workNoun };
})();

function completeTitle(text: string, start: number, end: number) {
  return grammar.titlePrefix.test(text.slice(0, start).trimEnd()) && /^\s*(?:[,，]|$)/u.test(text.slice(end));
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
    const close = grammar.pairs.get(c);
    if (current?.close === c) {
      stack.pop();
      if (!current.quoted) {
        if (!stack.length && !completeTitle(text, current.start, i + 1)) return;
        const note = outer.slice(current.start + 1, i).join('');
        if ((' ' + note).search(grammar.decisionVerb) >= 0 || note.split(/[,，]/u).some(part => independentDecision(part.trim()))) return;
      }
      outer.fill('_', current.start + 1, i + 1);
    } else if (close) stack.push({ close, start: i, quoted: current?.quoted || grammar.quotes.includes(c + close) });
    else if (grammar.closing.has(c)) return;
  }
  if (!stack.length) return outer.join('').split(/[,，]/u);
}

function scheduleSubject(subject: string) {
  const [, determiner, modifier, noun] = /^(?:(the|an?|our) )?(?:(\p{L}[\p{L}-]*(?:\d+|['’]s?)?) )?(\p{L}+)$/iu.exec(subject) ?? [];
  if (!noun || !grammar.workNoun.test(noun)) return false;
  return !modifier || !!determiner || grammar.workNoun.test(modifier) || /(?:\d|['’]s?)$/iu.test(modifier);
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
    const [verb, extra] = outer.matchAll(grammar.decisionVerb);
    if (extra) return;
    const previous = spans.at(-1);
    const choice = /^(and )?(?:(?:(?:I|we) chose|use|choose|switch to) )?(?:an?|the) ([\p{L}'’-]+(?: [\p{L}'’-]+)*) (?:as (?:an?|the) (example)|for (chapter [\p{L}\d]+))$/iu.exec(outer);
    if (choice && !verb && !/\b(?:and|or|for|as)\b/iu.test(choice[2]!)) {
      const subject = (choice[3] ?? choice[4])!.toLowerCase();
      spans.push({ key: 'choice:' + subject, schedule: false, start: start + (choice[1]?.length ?? 0), end });
    } else if (verb) {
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

// One verified line can hold multiple decisions. Only replace one unique
// subject with a complete replacement clause, preserving every other byte.
export function revisedDecision(before: string, next: string) {
  const [replacement, other] = decisionSpans(next) ?? [];
  if (!replacement || other || replacement.start !== 0 || replacement.end !== next.length) return;
  const matches = decisionSpans(before)?.filter(span => span.key === replacement.key);
  if (matches?.length !== 1) return;
  const { start, end } = matches[0]!;
  return before.slice(0, start) + next + before.slice(end);
}
