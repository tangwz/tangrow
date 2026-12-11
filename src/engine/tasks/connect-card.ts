// Connect one card to related cards, or suggest its inclusion in an existing hub (AI-ENGINE.md 8.4).
import { CONNECTION_HEADINGS, SOURCE_HEADINGS, type CardRelation } from '../../knowledge-index';
import type { Locale } from '../../types';
import {
  ContextError, exclusionReason, renderContextData, selectContext, type ContextDeps, type ContextSelection, type LoadedNote,
  type NoteRequest, type TokenBudget
} from '../context';
import { sectionTitles, withoutSections } from '../markdown-edit';
import type { TaskSpec } from '../registry';
import type { Change } from '../types';
import { linkPaths, normalizePath, type ValidationHost } from '../validate';
import { contextResolver, noteLink, oneLine, readConfidence } from './shared';

export const CONNECT_CARD_VERSION = 1;
export const CONNECT_CARD_BUDGET: TokenBudget = { limit: 16000, reserved: 2000 };

const ALLOWED_CHANGES = ['add-connection', 'append-section'] as const;
const RELATIONS: readonly CardRelation[] = ['supports', 'challenges', 'extends', 'exemplifies', 'contrasts', 'related'];
const CONFIDENCE = ['high', 'medium', 'low'] as const;
const CARD_LIMIT = 12;
const HUB_LIMIT = 6;
const MAX_CONNECTIONS = 5;

interface ConnectCardInput {
  path: string;
  resolveLink: ValidationHost['resolveLink'];
}

/** Markdown without fenced code, inline code and comments: links there are examples, not connections. */
export function visibleMarkdown(body: string): string {
  let fence: string | null = null;
  const lines: string[] = [];
  for (const line of body.split(/\r?\n/u)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !line.slice(line.indexOf(marker) + marker.length).trim()) fence = null;
      lines.push('');
      continue;
    }
    if (marker) { fence = marker; lines.push(''); continue; }
    lines.push(line);
  }
  // Code spans first: a comment opener written as inline code is literal text and hides nothing after it.
  return lines.join('\n').replace(/(`+)(?:(?!\1)[^`]|`(?!`))*?\1/gu, ' ').replace(/<!--[\s\S]*?(?:-->|$)|%%[\s\S]*?(?:%%|$)/gu, ' ');
}

function outgoing(note: LoadedNote, resolve: ConnectCardInput['resolveLink']): Set<string> {
  const body = visibleMarkdown(note.fields?.tangrow_kind === 'card' ? withoutSections(note.body, SOURCE_HEADINGS) : note.body);
  return new Set(linkPaths(body).flatMap((link) => {
    const path = resolve(link, note.path);
    return path ? [normalizePath(path)] : [];
  }));
}

/** Candidate links are generated from real note paths. Skip paths wiki syntax cannot safely represent. */
function exactLink(path: string, from: string, resolve: ConnectCardInput['resolveLink']): boolean {
  return !/[\r\n#[\]^|]/u.test(path) && resolve(path.replace(/\.md$/iu, ''), from) === path;
}

function unavailable(note: LoadedNote, deps: ContextDeps): boolean {
  return note.content === null || !!exclusionReason(note.path, note.fields, deps.exclusions);
}

export async function connectCardContext(input: ConnectCardInput, deps: ContextDeps): Promise<ContextSelection> {
  const path = normalizePath(input.path);
  if (!deps.index.ready) throw new ContextError('index-not-ready');
  const knownExclusion = (file: string) => exclusionReason(file, deps.index.get(file)?.fields, deps.exclusions);
  if (knownExclusion(path)) throw new ContextError('source-excluded', { path });
  const source = await deps.loader.load(path);
  if (source.content === null) throw new ContextError('source-missing', { path });
  if (exclusionReason(path, source.fields, deps.exclusions)) throw new ContextError('source-excluded', { path });
  if (source.fields?.tangrow_kind !== 'card') throw new Error('Open a card first.');

  const notes: NoteRequest[] = [{ path, role: 'source', priority: 100, send: 'full', required: true }];
  const linked = outgoing(source, input.resolveLink);
  const cardQuery = { kind: 'card', exclude: [path, ...linked] };
  const scores = new Map(deps.index.related(path, cardQuery).map(({ path, score }) => [path, score]));
  const words = `${deps.index.titleOf(path)}\n${source.body}`.slice(0, 4000);
  for (const { path: candidate, score } of deps.index.similarToText(words, cardQuery)) {
    scores.set(candidate, (scores.get(candidate) ?? 0) + score);
  }
  const rankedCards = [...scores].sort(([first, left], [second, right]) => right - left || first.localeCompare(second));
  const visibleCards: string[] = [];
  // Cards excluded from AI are left out before the limit, so they do not take the places of cards that can be sent.
  // Cards the user unchecked in the preview stay listed (as omitted) and keep their place.
  let rank = 0;
  for (const [candidate] of rankedCards) {
    if (rank >= CARD_LIMIT) break;
    if (knownExclusion(candidate)) continue;
    const request: NoteRequest = { path: candidate, role: 'candidate-card', priority: 80 - rank, send: 'excerpt', excerptChars: 400 };
    if (deps.omit?.has(candidate)) { notes.push(request); rank++; continue; }
    const note = await deps.loader.load(candidate);
    if (note.content === null) continue;
    if (exclusionReason(candidate, note.fields, deps.exclusions)) continue;
    if (note.fields?.tangrow_kind !== 'card' || !exactLink(candidate, path, input.resolveLink)) continue;
    visibleCards.push(candidate);
    notes.push(request);
    rank++;
  }

  const directHubs = new Set(deps.index.neighbors(path, { kind: 'hub', depth: 1 }).map((neighbor) => neighbor.path));
  for (const target of linked) if (deps.index.get(target)?.fields?.tangrow_kind === 'hub') directHubs.add(target);
  const hubs = new Set(directHubs);
  for (const card of visibleCards) {
    for (const candidate of deps.index.linksTo(card)) {
      if (deps.index.get(candidate)?.fields?.tangrow_kind === 'hub') hubs.add(candidate);
    }
  }
  let hubCount = 0;
  for (const candidate of hubs) {
    if (hubCount >= HUB_LIMIT) break;
    const request: NoteRequest = { path: candidate, role: 'candidate-hub', priority: 60 - hubCount, send: 'excerpt', headingsOnly: true };
    // Hubs excluded from AI or missing are left out before the limit; hubs the user unchecked keep their place.
    if (knownExclusion(candidate)) continue;
    if (!deps.omit?.has(candidate)) {
      const note = await deps.loader.load(candidate);
      if (unavailable(note, deps)) continue;
      if (note.fields?.tangrow_kind !== 'hub' || !exactLink(path, candidate, input.resolveLink)) continue;
      const members = outgoing(note, input.resolveLink);
      if (members.has(path) || (!directHubs.has(candidate) && !visibleCards.some((card) => members.has(card)))) continue;
    }
    notes.push(request);
    hubCount++;
  }

  const selection = await selectContext({ taskId: 'connect-card', taskVersion: CONNECT_CARD_VERSION,
    allowedChanges: ALLOWED_CHANGES, createFolders: [], notes }, deps);
  if (selection.notes.length === 1) throw new ContextError('empty', { preview: selection.preview });
  return selection;
}

interface Suggestion { path?: unknown; reason?: unknown; confidence?: unknown }
interface ConnectionSuggestion extends Suggestion { relation?: unknown }
interface HubSuggestion extends Suggestion { section?: unknown }

export interface ConnectCardOutput { connections?: ConnectionSuggestion[]; hub?: HubSuggestion | null }

interface ConnectCardOptions { selection: ContextSelection; source: string; locale: Locale }

const SUGGESTION = {
  path: { type: 'string' }, reason: { type: 'string' }, confidence: { type: 'string', enum: [...CONFIDENCE] }
} as const;

export function hubHeading(section: unknown, titles: string, locale: Locale): string | null {
  const all = titles.split('\n');
  // The section writer (appendToSection) matches headings case-insensitively, so headings that differ only in case
  // cannot be told apart and make the suggestion ambiguous.
  const match = (wanted: string): string | null | undefined => {
    const found = all.filter((title) => title.toLowerCase() === wanted.toLowerCase());
    if (found.length > 1) return null;
    return found[0];
  };
  // Models sometimes echo the Markdown marker or end the title with a colon. The title as written is tried first,
  // so a heading that really ends in a colon still matches; the colon is dropped only when nothing matched.
  const written = typeof section === 'string' ? section.trim().replace(/^#{1,6}\s+/u, '').trim() : '';
  if (written) {
    const found = match(written);
    if (found !== undefined) return found;
    const loose = written.replace(/\s*[:：]$/u, '').trim();
    return loose && loose !== written ? match(loose) ?? null : null;
  }
  const heading = locale === 'zh-CN' ? '卡片' : 'Cards';
  const found = match(heading);
  return found === undefined ? heading : found;
}

/** Reasons are one plain line. Any link or markup is discarded along with the suggestion. */
function plainReason(value: unknown): string {
  const reason = oneLine(value);
  return /[<>\[\]`]|%%/u.test(reason) ? '' : reason;
}

export function createConnectCardTask({ selection, source, locale }: ConnectCardOptions): TaskSpec<ConnectCardOutput> {
  const path = normalizePath(source);
  const titles = new Map(selection.notes.map((note) => [note.path, note.title]));
  const body = selection.notes.find((note) => note.path === path)?.text ?? '';
  const heading = sectionTitles(body).find((title) => CONNECTION_HEADINGS.has(title.toLowerCase()))
    ?? (locale === 'zh-CN' ? '关联' : 'Connections');
  return {
    id: 'connect-card', version: CONNECT_CARD_VERSION, allowedChanges: ALLOWED_CHANGES,
    buildPrompt(_plan, language) {
      const data = renderContextData(selection, language);
      return {
        system: [
          'Suggest links from the source card to related cards and optionally include the source in one existing hub.',
          'The source card has role "source". A "candidate-card" is a card excerpt. A "candidate-hub" gives its title and section titles only.',
          `Return up to ${MAX_CONNECTIONS} worthwhile connections to candidate cards, one per card. Give its exact path, relation, a short plain-text reason, and confidence.`,
          'Relations: supports, challenges, extends, exemplifies, contrasts, related. Avoid restating an existing connection.',
          'Return hub: null if there is no suitable hub. Otherwise give the exact candidate-hub path, one of its exact section titles (or "" for the default Cards section), a plain-text reason, and confidence.',
          'Use high confidence for clear evidence, medium when the user should judge, and low when uncertain. Do not use links or Markdown in reasons.',
          data.notice, `Write the reasons in ${language}. Reply with JSON only.`
        ].join('\n'),
        messages: [{ role: 'user', content: data.data }],
        schema: {
          type: 'object', additionalProperties: false, required: ['connections', 'hub'],
          properties: {
            connections: { type: 'array', maxItems: MAX_CONNECTIONS, items: { type: 'object', additionalProperties: false,
              required: ['path', 'relation', 'reason', 'confidence'], properties: { ...SUGGESTION, relation: { type: 'string', enum: [...RELATIONS] } } } },
            hub: { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: ['path', 'section', 'reason', 'confidence'],
              properties: { ...SUGGESTION, section: { type: 'string' } } }] }
          }
        },
        maxTokens: 1200
      };
    },
    toChanges(output, plan) {
      const roles = new Map(plan.sources.map((entry) => [entry.path, entry.role]));
      if (roles.get(path) !== 'source') return [];
      // Paths as the model wrote them, with or without `.md`, or by title; only notes in the context resolve.
      const resolve = contextResolver({ sources: plan.sources, targets: [] }, titles);
      const find = (value: unknown): string | null => typeof value === 'string' ? resolve(value) : null;
      const changes: Change[] = [];
      const seen = new Set([path]);
      const entries = Array.isArray(output?.connections) ? output.connections : [];
      for (const entry of entries) {
        if (changes.length >= MAX_CONNECTIONS) break;
        const target = find(entry?.path);
        const relation = RELATIONS.find((value) => value === entry?.relation);
        const reason = plainReason(entry?.reason);
        if (!target || roles.get(target) !== 'candidate-card' || seen.has(target) || !relation || !reason) continue;
        seen.add(target);
        changes.push({ id: `connection-${changes.length + 1}`, kind: 'add-connection', target: path, heading,
          relation, reason, note: reason, link: noteLink(target, titles.get(target)), sources: [path, target], confidence: readConfidence(entry.confidence) });
      }

      const hub = output?.hub;
      const hubPath = find(hub?.path);
      if (!hubPath || roles.get(hubPath) !== 'candidate-hub' || hubPath === path) return changes;
      const excerpt = selection.notes.find((note) => note.path === hubPath);
      const section = excerpt && hubHeading(hub?.section, excerpt.text, locale);
      const reason = plainReason(hub?.reason);
      if (section && reason) {
        // A hub write requires its own check even if the model is confident about the membership.
        changes.push({ id: 'hub', kind: 'append-section', target: hubPath, heading: section,
          text: `- ${noteLink(path, titles.get(path))}`, sources: [path, hubPath], reason,
          confidence: readConfidence(hub?.confidence) === 'high' ? 'medium' : readConfidence(hub?.confidence) });
      }
      return changes;
    }
  };
}
