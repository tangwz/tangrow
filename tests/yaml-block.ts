/**
 * A block-YAML reader for tests that compare generated Bases by structure, the way the host's
 * parseYaml does. It covers nested mappings and sequences, quoted keys and scalars, and comments;
 * flow collections other than [] and {} are rejected like any other unsupported syntax.
 */
type Yaml = string | number | boolean | null | Yaml[] | { [key: string]: Yaml };

interface Line { indent: number; text: string }

function isItem(text: string): boolean {
  return text === '-' || text.startsWith('- ');
}

function unquote(raw: string): string {
  if (raw.startsWith('"')) return JSON.parse(raw) as string;
  if (raw.length < 2 || !raw.endsWith("'")) throw new Error(`Unterminated scalar: ${raw}`);
  return raw.slice(1, -1).replace(/''/g, "'");
}

function scalar(raw: string): Yaml {
  if (raw.startsWith('"') || raw.startsWith("'")) return unquote(raw);
  if (raw === '[]') return [];
  if (raw === '{}') return {};
  if (raw === 'null' || raw === '~') return null;
  if (raw === 'true' || raw === 'false') return raw === 'true';
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  if (/^[[{|>&*!%@`]/.test(raw)) throw new Error(`Unsupported YAML: ${raw}`);
  return raw;
}

/** Splits `key: value` at the first separator outside quotes. */
function splitPair(text: string): [string, string] | undefined {
  let quote: string | null = null;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quote) {
      if (quote === '"' && character === '\\') index++;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") quote = character;
    else if (character === ':' && (index === text.length - 1 || text[index + 1] === ' ')) {
      const key = text.slice(0, index).trim();
      return [key.startsWith('"') || key.startsWith("'") ? unquote(key) : key, text.slice(index + 1).trim()];
    }
  }
  return undefined;
}

export function parseBlockYaml(content: string): Record<string, unknown> {
  const lines: Line[] = content.split('\n')
    .filter((line) => line.trim() && !line.trimStart().startsWith('#'))
    .map((line) => {
      if (/^\s*\t/.test(line)) throw new Error('Tabs cannot indent YAML.');
      return { indent: line.length - line.trimStart().length, text: line.trim() };
    });
  let index = 0;

  const block = (indent: number): Yaml => isItem(lines[index]!.text) ? sequence(indent) : mapping(indent);
  // A key's value is the following deeper block, or a sequence at the key's own indent.
  const child = (parent: number): Yaml => {
    const next = lines[index];
    if (next && (next.indent > parent || (next.indent === parent && isItem(next.text)))) return block(next.indent);
    return null;
  };

  function mapping(indent: number): Record<string, Yaml> {
    const result: Record<string, Yaml> = {};
    while (index < lines.length && lines[index]!.indent === indent && !isItem(lines[index]!.text)) {
      const pair = splitPair(lines[index]!.text);
      if (!pair) throw new Error(`Expected a mapping entry: ${lines[index]!.text}`);
      if (Object.hasOwn(result, pair[0])) throw new Error(`Duplicate key: ${pair[0]}`);
      index++;
      result[pair[0]] = pair[1] === '' ? child(indent) : scalar(pair[1]);
    }
    return result;
  }

  function sequence(indent: number): Yaml[] {
    const result: Yaml[] = [];
    while (index < lines.length && lines[index]!.indent === indent && isItem(lines[index]!.text)) {
      const line = lines[index]!;
      const rest = line.text.slice(1).trimStart();
      if (!rest) {
        index++;
        const next = lines[index];
        result.push(next && next.indent > indent ? block(next.indent) : null);
      } else if (splitPair(rest)) {
        // `- key: value` starts a mapping whose later keys align with this first one.
        lines[index] = { indent: indent + line.text.length - rest.length, text: rest };
        result.push(mapping(lines[index]!.indent));
      } else {
        index++;
        result.push(scalar(rest));
      }
    }
    return result;
  }

  if (!lines.length) return {};
  const parsed = block(lines[0]!.indent);
  if (index < lines.length) throw new Error(`Unexpected indentation: ${lines[index]!.text}`);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('A YAML document must be a mapping.');
  return parsed;
}
