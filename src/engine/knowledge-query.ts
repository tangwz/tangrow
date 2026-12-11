// Queryable knowledge index for the organizing engine (docs/AI-ENGINE.md section 4, ZETTELKASTEN 8.1).
// Pure logic over host metadata snapshots: the host adapter builds `NoteSnapshot`s (see `noteSnapshot`)
// and feeds them in at startup and on file events. No Obsidian runtime import, no vector store.

import type { CachedMetadata, MetadataCache, TFile } from 'obsidian';
import { readKnowledgeRecord, resolvePropertyLink, type KnowledgeRecord, type ResolveAnchor } from '../knowledge-index';

/** What the index needs to know about one Markdown note, taken from host metadata (no body text). */
export interface NoteSnapshot {
  path: string;
  /** Display title, normally the file name without extension. */
  title: string;
  /** Parsed properties; `null` when the note has none or they do not parse. */
  fields: Record<string, unknown> | null;
  /** Resolved outgoing links to Markdown notes (body and properties). */
  links: readonly string[];
  /** Semantic relations parsed by `readKnowledgeRecord`, when the note has any. */
  record?: KnowledgeRecord;
  /** Resolved `tangrow_project` links. */
  projects?: readonly string[];
  headings?: readonly string[];
  tags?: readonly string[];
  aliases?: readonly string[];
  /** Optional short plain text the host already has (never required). */
  excerpt?: string;
}

export type IndexState = 'empty' | 'building' | 'ready';

export interface Neighbor { path: string; distance: 1 | 2; outgoing: boolean; incoming: boolean }
export interface SharedSource { path: string; shared: string[] }
export interface SimilarNote { path: string; score: number; terms: string[] }
export interface RelatedNote { path: string; score: number; reasons: Array<'link' | 'link-2' | 'source' | 'keyword'> }

export interface QueryOptions {
  /** Only notes with this `tangrow_kind` (or any of these). */
  kind?: string | readonly string[];
  /** Paths never returned. */
  exclude?: Iterable<string>;
  /** Extra filter applied after kind and exclude. */
  filter?: (snapshot: NoteSnapshot) => boolean;
  limit?: number;
}

// ---------------------------------------------------------------------------
// Tokenizing: Latin words and CJK character bigrams, no dictionary.

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'was', 'were', 'not', 'but', 'you', 'your',
  'our', 'its', 'has', 'have', 'had', 'can', 'will', 'would', 'should', 'about', 'what', 'when', 'how', 'why',
  'which', 'who', 'them', 'they', 'their', 'there', 'then', 'than', 'too', 'very', 'all', 'any', 'more', 'most',
  'some', 'such', 'only', 'also', 'just', 'one', 'two', 'out', 'use', 'via', 'per', 'md',
  '我们', '你们', '他们', '一个', '这个', '那个', '这些', '那些', '可以', '没有', '什么', '因为', '所以', '但是',
  '如果', '就是', '还是', '已经', '不是', '自己', '这样', '那样', '以及', '或者', '之后', '之前', '时候', '的时', '是一'
]);

/** Lower-cased search terms: Latin/digit words of two or more characters and overlapping CJK bigrams. */
export function searchTerms(text: string): string[] {
  const found: string[] = [];
  const push = (term: string): void => { if (!STOP_WORDS.has(term)) found.push(term); };
  for (const match of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    let latin = '';
    let cjk = '';
    const flushLatin = (): void => { if (latin.length >= 2) push(latin); latin = ''; };
    const flushCjk = (): void => {
      const chars = Array.from(cjk);
      if (chars.length === 1) push(chars[0]!);
      for (let i = 0; i + 1 < chars.length; i++) push(chars[i]! + chars[i + 1]!);
      cjk = '';
    };
    for (const char of match[0]) {
      if (CJK.test(char)) { flushLatin(); cjk += char; } else { flushCjk(); latin += char; }
    }
    flushLatin();
    flushCjk();
  }
  return found;
}

function weightedTerms(snapshot: NoteSnapshot): Map<string, number> {
  const weights = new Map<string, number>();
  const add = (text: string | undefined, weight: number): void => {
    if (!text) return;
    for (const term of searchTerms(text)) weights.set(term, (weights.get(term) ?? 0) + weight);
  };
  add(snapshot.title, 3);
  for (const alias of snapshot.aliases ?? []) add(alias, 2);
  for (const heading of snapshot.headings ?? []) add(heading, 1.5);
  for (const tag of snapshot.tags ?? []) add(tag.replace(/^#/u, '').replace(/[/_-]+/gu, ' '), 1.5);
  add(snapshot.excerpt, 1);
  return weights;
}

function termCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const term of searchTerms(text)) counts.set(term, (counts.get(term) ?? 0) + 1);
  return counts;
}

function addTo(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) map.set(key, set = new Set());
  set.add(value);
}
function removeFrom(map: Map<string, Set<string>>, key: string, value: string): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(value);
  if (!set.size) map.delete(key);
}

function kindOf(snapshot: NoteSnapshot): string {
  const kind = snapshot.fields?.tangrow_kind;
  return typeof kind === 'string' ? kind : '';
}

/** Paths of semantic connections (body links outside source sections, and the parent card). */
function connectionPaths(snapshot: NoteSnapshot): string[] {
  const record = snapshot.record;
  if (!record) return [];
  return [...record.body, ...record.parent].flatMap((link) => link.path && link.path !== snapshot.path ? [link.path] : []);
}

function sourcePaths(snapshot: NoteSnapshot): string[] {
  return [...new Set((snapshot.record?.sources ?? []).flatMap((link) => link.path && link.path !== snapshot.path ? [link.path] : []))];
}

// ---------------------------------------------------------------------------

export class KnowledgeIndex {
  private notes = new Map<string, NoteSnapshot>();
  private outgoing = new Map<string, Set<string>>();
  private incoming = new Map<string, Set<string>>();
  private connectionsOut = new Map<string, Set<string>>();
  private connectionsIn = new Map<string, Set<string>>();
  private sourcesOf = new Map<string, Set<string>>();
  private derived = new Map<string, Set<string>>();
  private projectMembers = new Map<string, Set<string>>();
  private terms = new Map<string, Map<string, number>>();
  private postings = new Map<string, Set<string>>();
  private kinds = new Map<string, Set<string>>();
  private currentState: IndexState = 'empty';
  /** Bumped on every change, so callers can cache query results. */
  version = 0;

  get state(): IndexState { return this.currentState; }
  get ready(): boolean { return this.currentState === 'ready'; }
  get size(): number { return this.notes.size; }

  /** Starts a full (re)build; incremental updates may arrive meanwhile and are kept. */
  beginBuild(): void {
    this.clear();
    this.currentState = 'building';
  }
  finishBuild(): void {
    this.currentState = 'ready';
    this.version++;
  }
  /** Convenience for a synchronous full build. */
  build(snapshots: Iterable<NoteSnapshot>): void {
    this.beginBuild();
    for (const snapshot of snapshots) this.upsert(snapshot);
    this.finishBuild();
  }
  clear(): void {
    for (const map of [this.notes, this.outgoing, this.incoming, this.connectionsOut, this.connectionsIn, this.sourcesOf,
      this.derived, this.projectMembers, this.terms, this.postings, this.kinds] as Array<Map<string, unknown>>) map.clear();
    this.currentState = 'empty';
    this.version++;
  }

  /** Adds or replaces one note (file created or metadata changed). */
  upsert(snapshot: NoteSnapshot): void {
    this.detach(snapshot.path);
    const path = snapshot.path;
    this.notes.set(path, snapshot);
    for (const target of new Set(snapshot.links)) {
      if (target === path) continue;
      addTo(this.outgoing, path, target);
      addTo(this.incoming, target, path);
    }
    for (const target of new Set(connectionPaths(snapshot))) {
      addTo(this.connectionsOut, path, target);
      addTo(this.connectionsIn, target, path);
    }
    for (const source of sourcePaths(snapshot)) {
      addTo(this.sourcesOf, path, source);
      addTo(this.derived, source, path);
    }
    for (const project of new Set(snapshot.projects ?? [])) if (project !== path) addTo(this.projectMembers, project, path);
    const terms = weightedTerms(snapshot);
    this.terms.set(path, terms);
    for (const term of terms.keys()) addTo(this.postings, term, path);
    addTo(this.kinds, kindOf(snapshot), path);
    this.version++;
  }

  /** Removes one note (file deleted). Links other notes hold to it stay as unresolved edges until they update. */
  remove(path: string): void {
    if (!this.notes.has(path)) return;
    this.detach(path);
    this.version++;
  }

  /** File renamed: the host re-reads metadata for the new path; notes linking to it update through their own events. */
  rename(oldPath: string, snapshot: NoteSnapshot): void {
    this.remove(oldPath);
    this.upsert(snapshot);
  }

  private detach(path: string): void {
    const previous = this.notes.get(path);
    if (!previous) return;
    for (const target of this.outgoing.get(path) ?? []) removeFrom(this.incoming, target, path);
    this.outgoing.delete(path);
    for (const target of this.connectionsOut.get(path) ?? []) removeFrom(this.connectionsIn, target, path);
    this.connectionsOut.delete(path);
    for (const source of this.sourcesOf.get(path) ?? []) removeFrom(this.derived, source, path);
    this.sourcesOf.delete(path);
    for (const project of previous.projects ?? []) removeFrom(this.projectMembers, project, path);
    for (const term of this.terms.get(path)?.keys() ?? []) removeFrom(this.postings, term, path);
    this.terms.delete(path);
    removeFrom(this.kinds, kindOf(previous), path);
    this.notes.delete(path);
  }

  // -------------------------------------------------------------------------
  // Lookups

  get(path: string): NoteSnapshot | undefined { return this.notes.get(path); }
  has(path: string): boolean { return this.notes.has(path); }
  paths(): string[] { return [...this.notes.keys()]; }
  titleOf(path: string): string { return this.notes.get(path)?.title ?? path.replace(/^.*\//u, '').replace(/\.md$/iu, ''); }

  private accept(options: QueryOptions): (path: string) => boolean {
    const kinds = options.kind === undefined ? null : new Set(typeof options.kind === 'string' ? [options.kind] : options.kind);
    const exclude = new Set(options.exclude ?? []);
    return (path) => {
      const snapshot = this.notes.get(path);
      if (!snapshot || exclude.has(path)) return false;
      if (kinds && !kinds.has(kindOf(snapshot))) return false;
      return !options.filter || options.filter(snapshot);
    };
  }
  private limited<T>(items: T[], options: QueryOptions): T[] {
    return options.limit === undefined ? items : items.slice(0, Math.max(0, options.limit));
  }

  /** Notes with the given `tangrow_kind` (`''` for notes without one), sorted by path. */
  byKind(kind: string, options: Omit<QueryOptions, 'kind'> = {}): string[] {
    const accept = this.accept(options);
    return this.limited([...this.kinds.get(kind) ?? []].filter(accept).sort(), options);
  }

  /** Resolved outgoing links to indexed notes. */
  linksFrom(path: string): string[] { return [...this.outgoing.get(path) ?? []].filter((target) => this.notes.has(target)).sort(); }
  /** Indexed notes linking to `path` (backlinks). */
  linksTo(path: string): string[] { return [...this.incoming.get(path) ?? []].sort(); }

  /** Link proximity: direct neighbours (either direction) first, then notes two links away. */
  neighbors(path: string, options: QueryOptions & { depth?: 1 | 2 } = {}): Neighbor[] {
    const accept = this.accept({ ...options, exclude: [path, ...options.exclude ?? []] });
    const first = new Map<string, Neighbor>();
    for (const target of this.outgoing.get(path) ?? []) first.set(target, { path: target, distance: 1, outgoing: true, incoming: false });
    for (const source of this.incoming.get(path) ?? []) {
      const entry = first.get(source);
      if (entry) entry.incoming = true;
      else first.set(source, { path: source, distance: 1, outgoing: false, incoming: true });
    }
    const result = [...first.values()].filter((entry) => accept(entry.path));
    if ((options.depth ?? 1) === 2) {
      const second = new Set<string>();
      for (const middle of first.keys()) {
        for (const next of [...this.outgoing.get(middle) ?? [], ...this.incoming.get(middle) ?? []]) {
          if (next !== path && !first.has(next)) second.add(next);
        }
      }
      for (const next of [...second].sort()) {
        if (accept(next)) result.push({ path: next, distance: 2, outgoing: false, incoming: false });
      }
    }
    result.sort((left, right) => left.distance - right.distance
      || Number(right.outgoing && right.incoming) - Number(left.outgoing && left.incoming) || left.path.localeCompare(right.path));
    return this.limited(result, options);
  }

  /** `tangrow_sources` of a note. */
  sourcesFor(path: string): string[] { return [...this.sourcesOf.get(path) ?? []].sort(); }
  /** Notes whose `tangrow_sources` include `source`. */
  derivedFrom(source: string, options: QueryOptions = {}): string[] {
    const accept = this.accept(options);
    return this.limited([...this.derived.get(source) ?? []].filter(accept).sort(), options);
  }
  /** Notes sharing at least one `tangrow_sources` entry with `path`, most shared first. */
  sharedSources(path: string, options: QueryOptions = {}): SharedSource[] {
    const accept = this.accept({ ...options, exclude: [path, ...options.exclude ?? []] });
    const shared = new Map<string, string[]>();
    for (const source of [...this.sourcesOf.get(path) ?? []].sort()) {
      for (const other of this.derived.get(source) ?? []) {
        if (!accept(other)) continue;
        const list = shared.get(other) ?? [];
        list.push(source);
        shared.set(other, list);
      }
    }
    const result = [...shared].map(([other, sources]) => ({ path: other, shared: sources }))
      .sort((left, right) => right.shared.length - left.shared.length || left.path.localeCompare(right.path));
    return this.limited(result, options);
  }

  /** Notes whose `tangrow_project` links to `project`. */
  projectNotes(project: string, options: QueryOptions = {}): string[] {
    const accept = this.accept(options);
    return this.limited([...this.projectMembers.get(project) ?? []].filter(accept).sort(), options);
  }

  /** Title and keyword similarity to free text, by TF-IDF cosine over title, aliases, headings, tags and excerpt. */
  similarToText(text: string, options: QueryOptions = {}): SimilarNote[] {
    const query = termCounts(text);
    if (!query.size) return [];
    const total = Math.max(1, this.notes.size);
    const idf = (term: string): number => Math.log(1 + total / (this.postings.get(term)?.size ?? 1));
    let queryNorm = 0;
    for (const [term, count] of query) queryNorm += (count * idf(term)) ** 2;
    queryNorm = Math.sqrt(queryNorm);
    const accept = this.accept(options);
    const candidates = new Set<string>();
    for (const term of query.keys()) for (const path of this.postings.get(term) ?? []) candidates.add(path);
    const result: SimilarNote[] = [];
    for (const path of candidates) {
      if (!accept(path)) continue;
      const terms = this.terms.get(path)!;
      let dot = 0;
      let norm = 0;
      const matched: string[] = [];
      for (const [term, weight] of terms) {
        const w = weight * idf(term);
        norm += w * w;
        const q = query.get(term);
        if (q) { dot += w * q * idf(term); matched.push(term); }
      }
      if (dot > 0 && norm > 0) result.push({ path, score: dot / (Math.sqrt(norm) * queryNorm), terms: matched.sort() });
    }
    result.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));
    return this.limited(result, options);
  }

  /** Keyword similarity to another indexed note. */
  similarTo(path: string, options: QueryOptions = {}): SimilarNote[] {
    const snapshot = this.notes.get(path);
    if (!snapshot) return [];
    const text = [snapshot.title, ...snapshot.aliases ?? [], ...snapshot.headings ?? [], ...snapshot.tags ?? [], snapshot.excerpt ?? ''].join('\n');
    return this.similarToText(text, { ...options, exclude: [path, ...options.exclude ?? []] });
  }

  /** Cards with no knowledge connection in either direction (sources do not count; ZETTELKASTEN 6.1, 8.2). */
  unconnected(options: Omit<QueryOptions, 'kind'> & { kind?: string } = {}): string[] {
    const kind = options.kind ?? 'card';
    const accept = this.accept({ ...options, kind });
    const linked = (path: string): boolean =>
      [...this.connectionsOut.get(path) ?? []].some((target) => this.notes.has(target))
      || [...this.connectionsIn.get(path) ?? []].some((source) => this.notes.has(source));
    return this.limited([...this.kinds.get(kind) ?? []].filter((path) => accept(path) && !linked(path)).sort(), options);
  }

  /** Combined candidates for connecting a note: link proximity, shared sources and keyword similarity. */
  related(path: string, options: QueryOptions = {}): RelatedNote[] {
    const scores = new Map<string, RelatedNote>();
    const bump = (other: string, score: number, reason: RelatedNote['reasons'][number]): void => {
      const entry = scores.get(other) ?? { path: other, score: 0, reasons: [] };
      entry.score += score;
      if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
      scores.set(other, entry);
    };
    const inner = { ...options, limit: undefined };
    for (const neighbor of this.neighbors(path, { ...inner, depth: 2 })) bump(neighbor.path, neighbor.distance === 1 ? 1 : 0.4, neighbor.distance === 1 ? 'link' : 'link-2');
    for (const entry of this.sharedSources(path, inner)) bump(entry.path, 0.6 * Math.min(entry.shared.length, 3), 'source');
    for (const entry of this.similarTo(path, inner)) bump(entry.path, entry.score, 'keyword');
    const result = [...scores.values()].sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));
    return this.limited(result, options);
  }
}

// ---------------------------------------------------------------------------
// Host adapter helper: builds a snapshot from the Obsidian metadata cache, reusing knowledge-index parsing.

/** Builds a snapshot for one Markdown file. The host calls it at startup and on `metadataCache` `changed`/`resolved`. */
export function noteSnapshot(
  metadataCache: MetadataCache, file: TFile, cache: CachedMetadata | null, resolveAnchor?: ResolveAnchor
): NoteSnapshot {
  const fields = cache?.frontmatter ? { ...cache.frontmatter } as Record<string, unknown> : null;
  const resolved = metadataCache.resolvedLinks?.[file.path] ?? {};
  const links = Object.keys(resolved).filter((path) => /\.md$/iu.test(path));
  const record = cache ? readKnowledgeRecord(metadataCache, file, cache, undefined, resolveAnchor) : undefined;
  const projectValue: unknown = fields?.tangrow_project;
  const projects = (Array.isArray(projectValue) ? projectValue : [projectValue])
    .flatMap((value) => resolvePropertyLink(metadataCache, file, value)?.path ?? []);
  const aliasValue: unknown = fields?.aliases;
  const aliases = (Array.isArray(aliasValue) ? aliasValue : [aliasValue]).filter((value): value is string => typeof value === 'string');
  const tagValue: unknown = fields?.tags;
  const tags = [
    ...(cache?.tags ?? []).map((tag) => tag.tag),
    ...(Array.isArray(tagValue) ? tagValue : [tagValue]).filter((value): value is string => typeof value === 'string')
  ];
  return {
    path: file.path, title: file.basename, fields, links,
    ...(record ? { record } : {}),
    ...(projects.length ? { projects } : {}),
    headings: (cache?.headings ?? []).map((heading) => heading.heading),
    tags: [...new Set(tags)],
    aliases
  };
}
