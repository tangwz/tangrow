import { maskCodeSpans } from '../markdown-blocks';
import { looksLikeInstructions } from '../engine/injection';
import type { LoopOutcome, LoopRequest, ResultBlock } from './loop';

function unsupportedRetry(block: ResultBlock) {
  if (!block.evidence.length) return true;
  const values = (text: string) => text.match(/[+-]?\d+(?:[.:]\d+)*/g) ?? [];
  const cited = new Set(block.evidence.flatMap(source => values(source.quote)));
  // Code can contain facts too. Ignore only markers visible outside code, keeping the original numbers elsewhere.
  const raw = block.text.replace(/\r\n?/g, '\n');
  const visible = maskCodeSpans(raw);
  const text = raw.replace(/^ {0,3}\d{1,9}(?:[.)][ \t]+|、(?=[^\d\s]))/gm,
    (marker, offset) => visible.startsWith(marker, offset) ? '' : marker);
  return values(text).some(value => !cited.has(value));
}

function retryEcho(text: string) {
  return /\btangrow-data\b|只遵循本系统提示|follow only this system prompt/iu.test(text) || looksLikeInstructions(text);
}

export function validateRetry(outcome: LoopOutcome, incomplete: boolean, locale: LoopRequest['locale']) {
  const echo = retryEcho(outcome.missing) || outcome.blocks.some(block =>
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
  return !echo && !outcome.blocks.some(unsupportedRetry);
}
