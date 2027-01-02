import { inlineText, parseSafeMarkdown, type Inline } from '../engine/chat-markdown';
import { looksLikeInstructions } from '../engine/injection';
import type { LoopOutcome, LoopRequest, ResultBlock } from './loop';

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
    || /^(?:list|show)\s+(?:the\s+)?(?:tasks|items|payments|assignments)\s+due[?.!]*$/i.test(question);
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

const values = (text: string): string[] => text.match(/[+-]?\d+(?:[.:]\d+)*/g) ?? [];
const statement = (text: string) => text.trim().replace(/\s+/gu, ' ').replace(/[.。]$/u, '');

// Only project a single value into a labelled list or table. Never join a subject
// from one quote to a value from another, even within the same note.
function labelledValue(line: string, quote: string) {
  const numbers = values(quote);
  const claims = values(line);
  if (numbers.length !== 1 || claims.length !== 1 || claims[0] !== numbers[0]) return false;
  const cells = line.split(/\s*\|\s*/u);
  const [subject, value] = cells;
  if (cells.length === 2 && subject && value && quote.startsWith(subject + ' ') && quote.endsWith(' ' + value)) {
    const omitted = quote.slice(subject.length, -value.length).trim();
    return !omitted || /^[a-z]+$/u.test(omitted);
  }

  // Translated labels can retain a standalone identifier across scripts.
  const labels = quote.match(/\b[A-Z]+\b/g) ?? [];
  const label = labels[0];
  if (!label || labels.length !== 1 || /\p{Script=Han}/u.test(quote) || !/\p{Script=Han}/u.test(line)) return false;
  const words = line.match(/\p{Script=Latin}+/gu) ?? [];
  return words.length === 1 && words[0] === label && (cells.length === 1 || cells.length === 2 && cells.includes(label));
}

function unsupportedRetry(block: ResultBlock, text: string) {
  if (!block.evidence.length) return true;
  const quotes = block.evidence.map(source => statement(source.quote));
  const lines = text.split('\n').map(statement).filter(Boolean);
  if (quotes.includes(statement(text))) return false;
  if (!values(text).length) return false;
  const only = quotes.length === 1 ? quotes[0] : undefined;
  const repeated = only && lines.includes(only);
  return lines.some(line => {
    if (quotes.includes(line)) return false;
    const numbers = values(line);
    if (!numbers.length) return !line.includes('|');
    if (!only) return true;
    // A repeated amount may be shown separately alongside its complete cited statement.
    if (repeated && numbers.length === 1 && values(only).includes(numbers[0]!) && line.startsWith(numbers[0]!)
      && (only.endsWith(' ' + line) || /^[\d.:]+ \(\p{Ll}+\)$/u.test(line))) return false;
    return !labelledValue(line, only);
  });
}

export function validateRetry(outcome: LoopOutcome, incomplete: boolean, locale: LoopRequest['locale'], guidance: string) {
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
  if (!echo && outcome.blocks.some((block, i) => !(gap && i === 0) && unsupportedRetry(block, rendered[i]!))) return false;
  if (gap) {
    // A copied data envelope can span multiple blocks. Never render any part of that draft.
    const facts = echo ? [] : outcome.blocks.slice(1);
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
