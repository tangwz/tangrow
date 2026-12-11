/** Nested tags from the host metadata index. Pure logic: no note is read or written here. */

export interface TagNode {
  /** Full tag without `#`, in its most used spelling. */
  name: string;
  /** Last path segment, for tree rows. */
  segment: string;
  /** Notes (or tasks) using this tag or a descendant. */
  count: number;
  children: TagNode[];
}

export function tagKey(tag: string): string {
  return tag.replace(/^#/, '').normalize('NFC').toLowerCase();
}

/** True when `tags` contains `filter` itself or one of its descendants. */
export function tagMatches(tags: readonly string[], filter: string): boolean {
  const key = tagKey(filter);
  return tags.some((tag) => {
    const value = tagKey(tag);
    return value === key || value.startsWith(`${key}/`);
  });
}

/** Only the excluded tag itself is hidden; its child tags are ordinary tags and stay in the tree under it. */
function excluded(key: string, exclude: readonly string[]): boolean {
  return exclude.some((tag) => { const hidden = tagKey(tag); return hidden !== '' && key === hidden; });
}

function segments(tag: string): string[] {
  return tag.replace(/^#/, '').split('/').filter(Boolean);
}

/**
 * Builds a tree where each item (a note's or a task's tags) counts once per node, even when it uses several
 * descendants. Spellings are merged without case; the most used one is shown, ties going to the smallest.
 */
export function buildTagTree(items: Iterable<readonly string[]>, exclude: readonly string[] = []): TagNode[] {
  const counts = new Map<string, number>();
  const spellings = new Map<string, Map<string, number>>();
  for (const tags of items) {
    const seen = new Set<string>();
    for (const tag of tags) {
      const parts = segments(tag);
      if (excluded(tagKey(parts.join('/')), exclude)) continue;
      for (let depth = 1; depth <= parts.length; depth++) {
        const spelling = parts.slice(0, depth).join('/');
        const key = tagKey(spelling);
        const forms = spellings.get(key) ?? new Map<string, number>();
        forms.set(spelling, (forms.get(spelling) ?? 0) + 1);
        spellings.set(key, forms);
        if (seen.has(key)) continue;
        seen.add(key);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  const nodes = new Map<string, TagNode>();
  const roots: TagNode[] = [];
  const display = (key: string): string => [...spellings.get(key)!].sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1))[0]![0];
  for (const key of [...counts.keys()].sort((left, right) => left.split('/').length - right.split('/').length)) {
    const name = display(key);
    const parent = key.includes('/') ? nodes.get(key.slice(0, key.lastIndexOf('/'))) : undefined;
    // A child keeps its parent's displayed spelling so the tree never shows two forms of one path.
    const fullName = parent ? `${parent.name}/${name.slice(name.lastIndexOf('/') + 1)}` : name;
    const node: TagNode = { name: fullName, segment: fullName.slice(fullName.lastIndexOf('/') + 1), count: counts.get(key)!, children: [] };
    nodes.set(key, node);
    (parent?.children ?? roots).push(node);
  }
  const order = (list: TagNode[]): TagNode[] => {
    list.sort((left, right) => right.count - left.count || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const node of list) order(node.children);
    return list;
  };
  return order(roots);
}

export function flattenTags(nodes: readonly TagNode[]): TagNode[] {
  return nodes.flatMap((node) => [node, ...flattenTags(node.children)]);
}

export function findTag(nodes: readonly TagNode[], tag: string): TagNode | undefined {
  const key = tagKey(tag);
  return flattenTags(nodes).find((node) => tagKey(node.name) === key);
}

/**
 * Candidates for what follows `#`. After `parent/` only its descendants are offered; otherwise prefix matches
 * (of the full tag or any level) come before tags that merely contain the text, then by use.
 */
export function suggestTags(nodes: readonly TagNode[], query: string, limit = 8): TagNode[] {
  const text = tagKey(query);
  const slash = text.lastIndexOf('/');
  const parent = slash >= 0 ? text.slice(0, slash) : '';
  const partial = slash >= 0 ? text.slice(slash + 1) : text;
  const pool = parent ? flattenTags(findTag(nodes, parent)?.children ?? []) : flattenTags(nodes);
  const ranked = pool.flatMap((node) => {
    const key = tagKey(node.name);
    const rest = parent ? key.slice(parent.length + 1) : key;
    const rank = !partial || rest.startsWith(partial) || rest.split('/').some((part) => part.startsWith(partial)) ? 0
      : rest.includes(partial) ? 1 : -1;
    return rank < 0 || key === text ? [] : [{ node, rank }];
  });
  return ranked.sort((left, right) => left.rank - right.rank || right.node.count - left.node.count
    || (left.node.name < right.node.name ? -1 : 1)).slice(0, limit).map(({ node }) => node);
}

/** The `#tag` around the caret: `query` is the part before the caret, `end` where the whole tag ends. */
export function tagQueryAt(text: string, caret: number): { start: number; end: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = /(?:^|\s)#([\p{L}\p{M}\p{N}_/-]*)$/u.exec(before);
  if (!match) return null;
  const rest = /^[\p{L}\p{M}\p{N}_/-]*/u.exec(text.slice(caret))?.[0] ?? '';
  return { start: caret - match[1]!.length - 1, end: caret + rest.length, query: match[1]! };
}
