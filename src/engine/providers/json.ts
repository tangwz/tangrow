import { ProviderError } from './types';

/**
 * Parses a model reply that should be one JSON value. Tolerates a Markdown code fence or prose around a single
 * object, which some OpenAI-compatible models add in JSON mode. Schema validation stays with the engine.
 */
export function parseJsonReply(text: string): unknown {
  // Some hosted open models put their reasoning in the content, wrapped in a leading <think> block.
  const trimmed = text.trim().replace(/^<think>[\s\S]*?<\/think>/u, '').trim();
  if (!trimmed) throw new ProviderError('invalid-output', 'The assistant returned an empty reply. Try again.');
  try { return JSON.parse(trimmed); } catch { /* Try the outermost object below. */ }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(trimmed.slice(start, end + 1)); } catch { /* Reported below. */ }
  }
  throw new ProviderError('invalid-output', 'The assistant reply could not be read. Try again.');
}
