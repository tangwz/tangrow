// The receipt lives inside the managed block and travels with it through recovery and undo.

const RECEIPT = /(?:^|\r?\n\r?\n)<!-- tangrow:wiki-sources (\{[^\r\n]*\}) -->\r?\n?$/u;

export function readWikiReceipt(content: string): { content: string; revisions: Record<string, string> } {
  const match = RECEIPT.exec(content);
  if (!match) return { content, revisions: {} };
  try {
    const value: unknown = JSON.parse(match[1]!);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const revisions = Object.fromEntries(Object.entries(value).filter(([path, revision]) =>
        path.endsWith('.md') && typeof revision === 'string' && revision.length > 0));
      return { content: content.slice(0, match.index), revisions };
    }
  } catch { /* An invalid receipt cannot mark any material compiled. */ }
  return { content: content.slice(0, match.index), revisions: {} };
}

export function withWikiReceipt(content: string, revisions: Readonly<Record<string, string>>): string {
  const ordered = Object.fromEntries(Object.keys(revisions).sort().map((path) => [path, revisions[path]]));
  const json = JSON.stringify(ordered).replace(/-/gu, '\\u002d');
  return `${content}\n\n<!-- tangrow:wiki-sources ${json} -->`;
}
