import { visibleLines } from '../markdown-blocks';
import { looksLikeInstructions } from '../engine/injection';
import type { LoopOutcome, LoopRequest, ResultBlock } from './loop';

export const retryPrompt = {
  'zh-CN': '上次引文与正文不符。请根据指定笔记重新回答原问题，action="finish"，calls=[]。每一项答案都要有对应的原句作证；quote 只复制正文，不含标题或编号。没有直接依据的部分，第一句说明无法确定，complete=false，missing 写明缺项。',
  en: 'The previous citations did not match the note text. Answer the original question again with action="finish", calls=[]. Support each claim with an exact quote from the body, without titles or IDs. State any unsupported part first, set complete=false and identify the gap in missing.'
};

const compact = (text: string) => text.toLowerCase().replace(/\s+/gu, '');
const instructions = Object.values(retryPrompt).flatMap(prompt => prompt.split(/[.。；，,]/u)).map(compact).filter(Boolean);

function unsupportedRetry(block: ResultBlock) {
  if (!block.evidence.length) return true;
  const values = (text: string) => text.match(/[+-]?\d+(?:[.:]\d+)*/g) ?? [];
  const cited = new Set(block.evidence.flatMap(source => values(source.quote)));
  const raw = block.text.replace(/\r\n?/g, '\n');
  const visible = visibleLines(raw);
  return raw.split('\n').some((line, i) => {
    const { startsItem, linkText } = visible[i]!;
    // A table cell or a code sample can look like a list. Keep its numbers in the evidence check.
    const marker = linkText.includes('|') ? null : startsItem
      ? /^ {0,3}\d{1,9}[.)][ \t]+/.exec(linkText)
      : /^ {0,3}\d{1,9}、[ \t]*(?=[^\d\s])/.exec(linkText);
    const text = marker && line.startsWith(marker[0]) ? line.slice(marker[0].length) : line;
    return values(text).some(value => !cited.has(value));
  });
}

function retryEcho(text: string) {
  const normalized = compact(text);
  return /\btangrow-data\b|只遵循本系统提示|follow only this system prompt/iu.test(text)
    || instructions.some(part => normalized.includes(part)) || looksLikeInstructions(text);
}

export function validateRetry(outcome: LoopOutcome, incomplete: boolean, locale: LoopRequest['locale']) {
  const echo = outcome.blocks.some(block =>
    retryEcho(block.text) || block.evidence.some(source => retryEcho(source.quote)));
  if (incomplete && outcome.missing && (echo || !outcome.blocks[0]!.evidence.length)) {
    // A copied data envelope can span multiple blocks. Never render any part of that draft.
    const facts = echo ? [] : outcome.blocks.slice(1);
    if (facts.some(unsupportedRetry)) return false;
    outcome.blocks = [{ text: locale === 'zh-CN' ? '无法从指定笔记中核实所问信息。'
      : 'I could not verify the requested information from the selected notes.', evidence: [] }, ...facts];
    outcome.missing = '';
    return true;
  }
  if (echo || outcome.blocks.some(unsupportedRetry)) return false;
  outcome.missing = incomplete && outcome.missing
    ? locale === 'zh-CN' ? '无法从指定笔记中核实全部所问信息。'
      : 'I could not verify all the requested information from the selected notes.'
    : '';
  return true;
}
