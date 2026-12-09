// Revision digests (docs/AI-ENGINE.md section 5): normalized properties + raw body,
// so host YAML rewrites that only reorder or reformat keys do not count as edits.

import { hash } from 'fast-sha256';
import type { EngineHost } from './types';

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map((key) => [key, normalize((value as Record<string, unknown>)[key])]));
  }
  return value;
}

function hex(text: string): string {
  return Array.from(hash(new TextEncoder().encode(text)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function revisionOfParts(fields: Record<string, unknown> | null, body: string, raw: string): string {
  return fields ? `p:${hex(`${JSON.stringify(normalize(fields))}\n${body}`)}` : `r:${hex(raw)}`;
}

export function revisionOf(host: Pick<EngineHost, 'split'>, content: string | null): string | null {
  if (content === null) return null;
  let parts: ReturnType<EngineHost['split']>;
  try { parts = host.split(content); }
  catch { return revisionOfParts(null, content, content); }
  return revisionOfParts(parts.fields, parts.body, content);
}
