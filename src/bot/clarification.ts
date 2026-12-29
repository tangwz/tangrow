import { suspiciousTask } from './task-safety';

export type Reply = { source: 'typed' | 'option'; text: string } | { source: 'delegate' };
export interface Question { question: string; options: string[] }

const delegate = /^(?:你来选|you choose)[。.!！]?$/iu;
export function typedReply(value: string): Reply | undefined {
  const text = value.trim();
  if (!text) return;
  return delegate.test(text) ? { source: 'delegate' } : { source: 'typed', text };
}

function plain(value: string, size: number) {
  return value.length <= size && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>[\]{}\x60]|\/\/|\b(?:www\.|mailto:)/iu.test(value) && !suspiciousTask(value);
}

export function clarification(missing: string, options: unknown, english: boolean): Question {
  const question = missing.trim();
  if (!plain(question, 120) || !/^[^?？]+[?？]?$/u.test(question)) {
    return { question: english ? 'What should I prepare first?' : '先准备哪一部分？',
      options: english ? ['Outline', 'Key points'] : ['提纲', '要点'] };
  }
  const safe = Array.isArray(options) ? options.slice(0, 8).flatMap(value => {
    const text = typeof value === 'string' ? value.trim() : '';
    return text && plain(text, 32) && !/[?？]/u.test(text) && !delegate.test(text) ? [text] : [];
  }) : [];
  return { question, options: [...new Set(safe)].slice(0, 2) };
}
