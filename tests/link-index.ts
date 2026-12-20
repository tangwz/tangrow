// What Obsidian's metadata cache indexes in a note, for tests: every wikilink, embed and Markdown link in the text,
// and every property whose value is one link, keyed as Obsidian keys them (`related.0`). Obsidian leaves links in
// code and comments out; a test that needs that passes the links to leave out.
import type { EngineHost, IndexedLinks } from '../src/engine/types';

const LINKS = /!?\[\[[^[\]\r\n]+\]\]|!?\[[^[\]\r\n]*\]\([^()\r\n]*(?:\([^()\r\n]*\)[^()\r\n]*)*\)/gu;

export function linkIndex(host: Pick<EngineHost, 'split'>, content: string, leaveOut: (link: string, start: number) => boolean = () => false): IndexedLinks {
  const { fields, body } = host.split(content);
  const offset = content.length - body.length;
  const index: IndexedLinks = { body: [], properties: [] };
  for (const match of body.matchAll(LINKS)) {
    if (leaveOut(match[0], offset + match.index)) continue;
    index.body.push({ start: offset + match.index, end: offset + match.index + match[0].length, original: match[0] });
  }
  const walk = (value: unknown, key: string): void => {
    if (typeof value === 'string') {
      if ((value.startsWith('[[') && value.endsWith(']]')) || (value.startsWith('[') && value.endsWith(')'))) index.properties.push({ key, original: value });
    } else if (Array.isArray(value)) value.forEach((item, at) => walk(item, key ? `${key}.${at}` : String(at)));
    else if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) walk(item, key ? `${key}.${name}` : name);
  };
  walk(fields, '');
  return index;
}
