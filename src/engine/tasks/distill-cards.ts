// Card distilling (docs/AI-ENGINE.md 8.2). The source is a capture, a literature note or any plain note; E1b adds
// distilling one section, with the user's selected passage as its own data block.
// The model drafts 0–5 cards; each becomes a `create-note` in the card folder with `tangrow_origin: ai`,
// `tangrow_stage: seed` and `tangrow_sources`. Connections to existing cards go into the new card's own
// connections section, so no existing note is touched. A capture stays pending; "mark processed" is offered
// unchecked in the same review (ZETTELKASTEN 5.2).

import { connectionLine } from '../markdown-edit';
import { renderContextData, type ContextSelection, type TokenBudget } from '../context';
import type { TaskSpec } from '../registry';
import type { CardRelation } from '../../knowledge-index';
import { scanBlocks } from '../../markdown-blocks';
import { TASK_LINE } from '../../task-tools';
import type { Change, ContextPlan } from '../types';
import { normalizePath } from '../validate';
import { FOCUS_HINT_RULE } from './wiki-compile';
import { cleanTitle, contextResolver, keepContextLinks, noteLink, oneLine, readConfidence, text, uniqueTarget } from './shared';

export const DISTILL_CARDS_VERSION = 2;
export const DISTILL_CARDS_BUDGET: TokenBudget = { limit: 24000, reserved: 2500 };
export const MAX_CARDS = 5;
const MAX_CONNECTIONS = 3;
const CARD_ROLES = new Set(['similar-card', 'derived-card']);
const RELATIONS: readonly CardRelation[] = ['supports', 'challenges', 'extends', 'exemplifies', 'contrasts', 'related'];

export interface DistillCardsOptions {
  selection: ContextSelection;
  /** The capture or note being distilled. */
  source: string;
  cardFolder: string;
  locale: 'zh-CN' | 'en';
  /** ISO time written as `created` and as the processed time. */
  now: string;
  /** New `tangrow_id` for each card. */
  id(): string;
  exists(path: string): boolean;
}

interface CardOutput {
  title?: unknown; body?: unknown; reason?: unknown; confidence?: unknown; duplicateOf?: unknown;
  connections?: Array<{ path?: unknown; relation?: unknown; note?: unknown }>;
}
export interface DistillOutput { cards?: CardOutput[] }

function cards(output: DistillOutput | null | undefined): CardOutput[] {
  return Array.isArray(output?.cards) ? output.cards.filter((card): card is CardOutput => !!card && typeof card === 'object').slice(0, MAX_CARDS) : [];
}

function isChecklistOnly(passage: string): boolean {
  const lines = passage.split(/\r\n?|\n/u);
  for (const { line, end } of scanBlocks(lines).headings) lines.fill('', line, end + 1);
  const body = lines.filter(line => line.trim());
  return body.length > 0 && body.every(line => TASK_LINE.test(line));
}

export function createDistillCardsTask(options: DistillCardsOptions): TaskSpec<DistillOutput> {
  const source = normalizePath(options.source);
  const passage = options.selection.blocks.find(block => block.id === 'selection')?.text
    ?? options.selection.notes.find(note => note.role === 'source')?.text;
  const checklistOnly = passage && isChecklistOnly(passage);
  const titles = new Map(options.selection.notes.map((note) => [note.path, note.title]));
  const sourceTitle = titles.get(source) ?? source.replace(/^.*\//u, '').replace(/\.md$/u, '');
  const cardPaths = (plan: ContextPlan): Set<string> =>
    new Set(plan.sources.filter((entry) => CARD_ROLES.has(entry.role ?? '')).map((entry) => entry.path));
  /** Pure mapping shared by `toChanges` and `annotate`, so both see the same change ids. */
  const mapCards = (output: DistillOutput, plan: ContextPlan): { changes: unknown[]; duplicates: Map<string, string> } => {
    const duplicates = new Map<string, string>();
    if (checklistOnly) return { changes: [], duplicates };
    const resolve = contextResolver(plan, titles);
    const known = cardPaths(plan);
    const taken = new Set<string>();
    const changes: unknown[] = [];
    let index = 0;
    for (const card of cards(output)) {
      const title = cleanTitle(card.title);
      const draft = text(card.body).trim();
      if (!title || !draft) continue;
      const id = `card-${++index}`;
      const target = uniqueTarget(options.cardFolder, title, taken, options.exists);
      const duplicate = typeof card.duplicateOf === 'string' ? resolve(card.duplicateOf) : null;
      if (duplicate && known.has(duplicate)) duplicates.set(id, duplicate);
      const lines: string[] = [];
      const linked = new Set<string>();
      for (const connection of Array.isArray(card.connections) ? card.connections : []) {
        if (lines.length >= MAX_CONNECTIONS || !connection || typeof connection !== 'object') continue;
        const path = typeof connection.path === 'string' ? resolve(connection.path) : null;
        const relation = RELATIONS.find((value) => value === connection.relation);
        if (!path || !known.has(path) || !relation || linked.has(path)) continue;
        linked.add(path);
        lines.push(connectionLine({ link: noteLink(path, titles.get(path)), relation, note: oneLine(connection.note) }, options.locale));
      }
      const heading = options.locale === 'zh-CN' ? '关联' : 'Connections';
      const body = [`# ${title}`, keepContextLinks(draft, () => null), ...(lines.length ? [`## ${heading}`, lines.join('\n')] : [])].join('\n\n');
      changes.push({
        id, kind: 'create-note', target, objectId: options.id(),
        fields: {
          tangrow_kind: 'card', tangrow_stage: 'seed', tangrow_origin: 'ai', created: options.now,
          tangrow_sources: [noteLink(source, sourceTitle)]
        },
        // Connected cards are sources too: an edit to one before applying pauses the card whose rationale it informed.
        body: `${body}\n`, reason: oneLine(card.reason, 400), sources: [source, ...linked],
        // A possible duplicate never starts checked (section 6, item 8: the tier decides, confidence only lowers it).
        confidence: duplicates.has(id) ? 'low' : readConfidence(card.confidence)
      });
    }
    // Distilling leaves the capture pending; marking it processed is offered, unchecked (medium risk, medium confidence).
    if (changes.length && plan.allowedChanges.includes('mark-processed')) {
      changes.push({
        id: 'processed', kind: 'mark-processed', target: source, at: options.now, sources: [source], confidence: 'medium',
        reason: options.locale === 'zh-CN' ? '提炼不改变速记的处理状态。确定这条速记已经处理完时再勾选。' : 'Distilling keeps the capture pending. Check this only when the capture is fully handled.'
      });
    }
    return { changes, duplicates };
  };

  return {
    id: 'distill-cards',
    version: DISTILL_CARDS_VERSION,
    allowedChanges: ['create-note', 'mark-processed'],
    buildPrompt(_plan, locale) {
      const language = locale === 'zh-CN' ? 'Simplified Chinese' : 'English';
      const data = renderContextData(options.selection, locale);
      return {
        system: [
          'You help the user distill permanent notes (cards) from a note in their Obsidian vault: a quick capture, a literature note or any other note.',
          'The note with role "source" is that note (or one section of it). Notes with role "similar-card" or "derived-card" are existing cards, sent as excerpts.',
          'When the data region has a block labelled "Selected passage", the user selected that text in the source: draw the cards from the passage only, and use the rest of the source just to understand it.',
          `Propose 0 to ${MAX_CARDS} cards. Each card holds exactly one idea that can be understood on its own.`,
          'The title states the idea as a short claim, not a topic. The body is a first draft of two to six sentences that explains the idea, its premise and, when the source gives one, an example. Stay with what the source says; do not add facts, sources or numbers it does not contain.',
          'Propose no card when the source holds no idea worth keeping (for example a pure to-do or a bare link). Never split one idea into several cards.',
          'If an existing card already states the same idea, still propose the card only if it adds something, and set duplicateOf to the path of that existing card; otherwise set duplicateOf to "".',
          `Suggest up to ${MAX_CONNECTIONS} connections per card, only to existing cards in the data region, by their exact path. relation is one of supports, challenges, extends, exemplifies, contrasts, related; note is one short sentence on why.`,
          'Do not put links in the body; connections are written separately.',
          'Write links only as [[wikilinks]] to notes in the data region. Never write reference-style links ([label]: target) or lines that start with a bracketed label followed by a colon, such as [Note]: …; footnotes like [^1]: are fine.',
          'confidence is high when the idea is clearly in the source and well formed, medium when it needs the user\'s judgment, low when it is a guess.',
          ...(options.selection.blocks.some((block) => block.id === 'focus-hint') ? [FOCUS_HINT_RULE] : []),
          data.notice,
          `Write titles, bodies, notes and reasons in ${language}. Reply with JSON only.`
        ].join('\n'),
        messages: [{ role: 'user', content: data.data }],
        schema: {
          type: 'object', additionalProperties: false, required: ['cards'],
          properties: {
            cards: {
              type: 'array', maxItems: MAX_CARDS,
              items: {
                type: 'object', additionalProperties: false,
                required: ['title', 'body', 'reason', 'confidence', 'duplicateOf', 'connections'],
                properties: {
                  title: { type: 'string', description: 'The idea as a short claim, plain text' },
                  body: { type: 'string', description: 'Markdown draft without links' },
                  reason: { type: 'string', description: 'One sentence on why this idea is worth a card' },
                  confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
                  duplicateOf: { type: 'string', description: 'Path of an existing card with the same idea, or ""' },
                  connections: {
                    type: 'array', maxItems: MAX_CONNECTIONS,
                    items: {
                      type: 'object', additionalProperties: false, required: ['path', 'relation', 'note'],
                      properties: {
                        path: { type: 'string' },
                        relation: { type: 'string', enum: [...RELATIONS] },
                        note: { type: 'string' }
                      }
                    }
                  }
                }
              }
            }
          }
        },
        maxTokens: 3000
      };
    },
    toChanges(output, plan) {
      return mapCards(output, plan).changes;
    },
    annotate(output, plan, changes: readonly Change[]) {
      const { duplicates } = mapCards(output, plan);
      const hints: Record<string, { duplicateOf: string[] }> = {};
      for (const change of changes) {
        const duplicate = duplicates.get(change.id);
        if (duplicate) hints[change.id] = { duplicateOf: [duplicate] };
      }
      return { hints };
    }
  };
}
