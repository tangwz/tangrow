import { inlineText, parseSafeMarkdown, type Inline } from '../engine/chat-markdown';
import { looksLikeInstructions } from '../engine/injection';
import type { LoopOutcome, LoopRequest, ResultBlock } from './loop';
import type { ReadTools } from './tools';

export const retryPrompt = {
  'zh-CN': '上次引文与正文不符。请根据指定笔记重新回答原问题，action="finish"，calls=[]。每一项答案都要有对应的原句作证；quote 只复制正文，不含标题或编号。没有直接依据的部分，第一句说明无法确定，complete=false，missing 写明缺项。',
  en: 'The previous citations did not match the note text. Answer the original question again with action="finish", calls=[]. Support each claim with an exact quote from the body, without titles or IDs. State any unsupported part first, set complete=false and identify the gap in missing.'
};

// A deadline's status depends on the clock; looking up its recorded date does not.
function asksDeadlineStatus(goal: string) {
  return /[过過]期|逾期|超期|(?:已[经經]?|未|[没沒]|快要?|是否|[临臨]近)(?:到期|截止|[过過]截止)/u.test(goal)
    || /(?:到期|截止)(?:了|[吗嗎]|[没沒]有)|(?:截止日期|期限)(?:已[经經]?)?[过過]/u.test(goal)
    || /\b(?:overdue|expired|expiring|past[ -]due|due (?:yet|soon|already)|(?:already|yet|still|almost|not) due)\b/i.test(goal)
    || /\b(?:deadlines?|due dates?) (?:have |has |are |is )?(?:passed|approaching|near|past)\b/i.test(goal)
    || /\b(?:reached|passed|missed)\s+(?:\w+\s+)?(?:deadlines?|due dates?)\b/i.test(goal)
    || asksDueStatus(goal.trim());
}

function asksDueStatus(question: string) {
  if (/\b(?:when|date|day|time)\b/i.test(question)) return false;
  return /^(?:is|are)\s+.+\s+due[?.!]*$/i.test(question)
    || /^(?:which|what)\b.*\b(?:is|are)\s+due[?.!]*$/i.test(question)
    || /^(?:list|show)\s+(?:all\s+)?(?:(?:the|my|our)\s+)?(?:tasks|items|payments|assignments)\s+due[?.!]*$/i.test(question);
}

// The lookup clock can be mistaken for a date in the note on a body-only retry.
export function needsCalendarReference(goal: string) {
  return asksDeadlineStatus(goal)
    || /今天|今日|今晚|今早|昨[天日晚]|明[天日早晚]|[前后後]天|[去今明]年|最近|近期|近来|目前|现在|現在|至今|即[将將]|还剩|還剩/u.test(goal)
    || /(?:上|下|本|这|這|近|[过過]去的?|未[来來]|接下来)[\d一二三四五六七八九十两]*[个個]?(?:天|日|周|週|星期|月|季度|年)/u.test(goal)
    || /(?:天|周|週|个月|年)[前后後]|(?:周|週|星期)[一二三四五六日天]/u.test(goal)
    || /(?:[还還]有|剩下?|倒[数數])\s*(?:多久|多[长長]|(?:多少|几|幾)\s*[个個]?(?:小[时時]|天|日|周|週|月|年))/u.test(goal)
    || /\b(?:today|tonight|tomorrow|yesterday|now|recent(?:ly)?|currently|upcoming|ago|so far|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i.test(goal)
    || /\bcurrent\s+(?:date|time)\b/i.test(goal)
    || /\b(?:how long|(?:hours?|days?|weeks?|months?|years?))\s+(?:until|till|before|left|remaining|since|from now)\b/i.test(goal)
    || /\b(?:last|this|next|past|previous|current)\s+(?:day|week|month|quarter|year|weekend|morning|evening|afternoon)\b/i.test(goal)
    || /\b(?:in|within|next|last|past|previous)\s+(?:[\w-]+\s+){1,3}(?:hours?|days?|weeks?|months?|quarters?|years?)\b/i.test(goal);
}

const compact = (text: string) => text.toLowerCase().replace(/\s+/gu, '');
const instructions = Object.values(retryPrompt).flatMap(prompt => prompt.split(/[.。；，,]/u)).map(compact).filter(Boolean);

// Chinese enumeration stays in paragraph text. Match across formatting, but never strip code.
function paragraphText(inlines: Inline[]) {
  let text = '';
  const code = new Set<number>();
  function append(nodes: Inline[]) {
    for (const node of nodes) {
      if (node.kind === 'strong') append(node.children);
      else {
        if (node.kind === 'code') {
          for (let i = 0; i < node.text.length; i++) code.add(text.length + i);
        }
        text += node.text;
      }
    }
  }
  append(inlines);
  return text.replace(/^ {0,3}\d{1,9}、(?=[ \t]*[^\d\s])/gm, (marker, offset) =>
    [...marker].some((_, i) => code.has(offset + i)) ? marker : '');
}

function renderedText(text: string) {
  return parseSafeMarkdown(text, () => null).flatMap(part => {
    if (part.kind === 'code') return [part.text];
    if (part.kind === 'table') return [part.header, ...part.rows].map(row => row.map(inlineText).join(' | '));
    if (part.kind === 'list') return part.items.map(inlineText);
    return [paragraphText(part.inlines)];
  }).join('\n');
}

const statement = (text: string) => text.trim().replace(/\s+/gu, ' ').replace(/[.。]$/u, '');

// Only canonicalize complete, positive duration statements. Preserve the full
// subject and quantity; a shared number or identifier is not a translation.
function duration(text: string) {
  const match = /^(.+?) (?:takes|requires|\|) (\d+(?:\.\d+)?) (days?|hours?|minutes?|weeks?)$/u.exec(text)
    ?? /^(.+?)\s*需要?\s*(\d+(?:\.\d+)?)\s*(天|小时|小時|分钟|分鐘|周)$/u.exec(text);
  if (!match) return;
  const units: Record<string, string> = { 天: 'day', 小时: 'hour', 小時: 'hour', 分钟: 'minute', 分鐘: 'minute', 周: 'week' };
  const subject = match[1]!.replace(/^方案\s*([A-Z]+)$/u, 'Plan $1');
  return { subject, amount: match[2], unit: units[match[3]!] ?? match[3]!.replace(/s$/u, '') };
}

function supportedStatement(text: string, quotes: string[]) {
  if (quotes.includes(text)) return true;
  const claim = duration(text);
  if (!claim) return false;
  return quotes.some(quote => {
    const source = duration(quote);
    return source && claim.subject === source.subject && claim.amount === source.amount && claim.unit === source.unit;
  });
}

function unsupportedRetry(block: ResultBlock, text: string, tools: ReadTools) {
  if (!block.evidence.length || block.evidence.some(item => !tools.completeCitation(item.path, item.quote))) return true;
  const quotes = block.evidence.map(item => item.quote);
  // Headers, rows and code samples can change the meaning of individual lines.
  if (parseSafeMarkdown(block.text, () => null).some(part => part.kind === 'table' || part.kind === 'code')) {
    return !quotes.includes(block.text);
  }
  // A source row has no metric without its header. Pipes are shorthand
  // only on the answer side, never evidence for a duration.
  if (quotes.some(quote => quote.includes('|'))) return true;
  const sources = quotes.map(statement);
  if (sources.includes(statement(text))) return false;
  // A line break alone is not a statement boundary: it can join a heading
  // from one source with an unrelated value from another.
  const claims = text.split(/(?<=[.!?])\s+|(?<=[。！？])/u).map(statement).filter(Boolean);
  return !claims.length || claims.some(claim => {
    if (supportedStatement(claim, sources)) return false;
    // An amount repeated after its complete statement is not a new subject.
    return !(sources.length === 1 && claims.includes(sources[0]!) && /^\d+(?:\.\d+)? \p{L}+$/u.test(claim)
      && sources[0]!.endsWith(' ' + claim));
  });
}

// A verbatim heading or value alone cannot identify which note answers the
// question. Only the duration parser currently binds a subject to a measure.
function namedMeasure(quote: string, goal: string) {
  const measure = duration(statement(quote));
  if (!measure || !/^\p{L}[\p{L}\p{N} -]*$/u.test(measure.subject)) return false;
  const subject = goal.indexOf(measure.subject);
  if (subject < 0) return false;
  const before = goal.slice(0, subject);
  const after = goal.slice(subject + measure.subject.length);
  return !/[\p{L}\p{N}_-]$/u.test(before) && !/^[\p{L}\p{N}_-]/u.test(after);
}

export function validateRetry(outcome: LoopOutcome, incomplete: boolean, { locale, goal }: Pick<LoopRequest, 'locale' | 'goal'>,
  guidance: string, tools: ReadTools) {
  const phrases = instructions.concat(guidance.split(/[.。；;\n]/u).map(compact).filter(Boolean));
  const retryEcho = (text: string) => {
    const normalized = compact(text);
    return /\btangrow-data\b/iu.test(text) || phrases.some(part => normalized.includes(part)) || looksLikeInstructions(text);
  };
  const rendered = outcome.blocks.map(block => renderedText(block.text));
  const echo = outcome.blocks.some((block, i) => retryEcho(block.text) || retryEcho(rendered[i]!)
    || block.evidence.some(source => retryEcho(source.quote)));
  const gap = incomplete && !!outcome.missing && (echo || !outcome.blocks[0]!.evidence.length);
  if (echo && !gap) return false;
  const offset = gap ? 1 : 0;
  const facts = echo ? [] : outcome.blocks.slice(offset);
  for (const [i, block] of facts.entries()) {
    const text = rendered[i + offset]!;
    if ((outcome.read.length > 1 || facts.length > 1)
      && block.evidence.some(item => !namedMeasure(item.quote, goal))) return false;
    if (unsupportedRetry(block, text, tools)) return false;
  }
  if (gap) {
    // A copied data envelope can span multiple blocks. Never render any part of that draft.
    outcome.blocks = [{ text: locale === 'zh-CN' ? '无法从指定笔记中核实所问信息。'
      : 'I could not verify the requested information from the selected notes.', evidence: [] }, ...facts];
    outcome.missing = '';
    return true;
  }
  outcome.missing = incomplete && outcome.missing
    ? locale === 'zh-CN' ? '无法从指定笔记中核实全部所问信息。'
      : 'I could not verify all the requested information from the selected notes.'
    : '';
  return true;
}
