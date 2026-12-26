import { looksLikeInstructions } from '../engine/injection';
import { LookupAccess, specialSource } from './access';
import type { BotHost } from './host';
import { markdownBlocks } from './markdown';
import { load, type Authorization } from './store';

interface Evidence { path: string; quote: string; revision: string }
const pair = { type: 'object', additionalProperties: false, required: ['task', 'source'],
  properties: { task: { type: 'integer' }, source: { type: 'integer' } } };
export const possibleDone = { type: 'array', items: pair };

export async function collectEvidence(host: BotHost, grants: Authorization, signal: AbortSignal) {
  const scope = { ...grants, channel: 'main' as const };
  const access = new LookupAccess(host, () => JSON.stringify(load(host)) === JSON.stringify(grants) ? scope : null, signal);
  const journal = host.yesterdayJournal?.(host.today());
  const projects = new Set(access.index.projects.flatMap(p => p.notes.map(n => n.path)));
  const now = host.automatic!.now().getTime();
  const files = [...access.entries.values()].filter(n => !specialSource(n.path, access.index.exclusions)
    && (n.path === journal || n.fields?.tangrow_kind === 'capture' || projects.has(n.path))
    && now - n.modified >= 60000 && now - n.modified <= 7 * 86400000)
    .sort((a, b) => b.modified - a.modified).slice(0, 8);
  const rows: Evidence[] = [];
  for (const file of files) {
    const source = await access.open(file.path);
    if (!source?.revision || source.filtered || looksLikeInstructions(source.body)) continue;
    for (const line of markdownBlocks(source.body).lines) {
      const quote = line.text.trim();
      if (line.kind !== 'text' || line.quotes || quote.length > 180 || /[\[\]<>?？]|%%|还没|没有|未完成|打算|计划|\b(?:not|never|will)\b/iu.test(quote)
        || !/已(?:经)?(?:完成|交|发|付|提交|处理|办|结束)|(?:交|发|付|提交|完成|办好|做完|处理完)了|\b(?:submitted|sent|finished|completed|paid)\b/iu.test(quote)) continue;
      access.track(source);
      rows.push({ path: file.path, quote, revision: source.revision });
      if (rows.length >= 20) break;
    }
    if (rows.length >= 20) break;
  }
  return { access, rows };
}

export function evidenceFor(task: number, reply: unknown, rows: Evidence[]) {
  if (!Array.isArray(reply)) return;
  const match = reply.find(item => item?.task === task && Number.isInteger(item.source) && item.source > 0);
  if (match) return rows[match.source - 1];
}
