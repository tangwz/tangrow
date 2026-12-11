// Read-only development task (docs/AI-ENGINE.md section 15, E0): sends one note and asks the model for a
// single `append-section` to today's Journal, so run → proposal → confirm → write → undo can be tried end to end.
// Registered only in owner and development builds.

import { ContextLoader, renderContextData, selectContext, type ContextExclusions, type ContextSelection, type TokenBudget } from '../context';
import { KnowledgeIndex } from '../knowledge-query';
import type { TaskSpec } from '../registry';
import type { ContextPlan, EngineHost } from '../types';

export const DEV_ECHO_VERSION = 1;
const HEADING_LIMIT = 60;
/** The echo sends one note; this keeps a long note from becoming an expensive test. */
export const DEV_ECHO_BUDGET: TokenBudget = { limit: 16000, reserved: 1500 };

export interface EchoNote { path: string }
export interface EchoJournal {
  path: string;
  /** Properties and body for a Journal that does not exist yet; null when it exists. */
  create: { fields: Record<string, unknown>; body: string } | null;
}

export interface EchoContext { plan: ContextPlan; selection: ContextSelection; note: EchoNote; journal: EchoJournal }

export interface EchoContextOptions {
  /** Ready knowledge index; an empty one is used when absent (titles then come from paths). */
  index?: KnowledgeIndex;
  exclusions?: ContextExclusions;
  budget?: TokenBudget;
}

/**
 * Context for the test task through the shared context selection (section 9): exclusions, token budget, send
 * preview and the data region all come from `src/engine/context.ts`. The note and the Journal are each read once,
 * and every revision comes from that same read (section 5).
 */
export async function selectEchoContext(
  host: Pick<EngineHost, 'read' | 'split'>, notePath: string, journalPath: string,
  newJournal: () => { fields: Record<string, unknown>; body: string }, options: EchoContextOptions = {}
): Promise<EchoContext> {
  const loader = new ContextLoader(host);
  let index = options.index;
  if (!index) { index = new KnowledgeIndex(); index.build([]); }
  let create: EchoJournal['create'] = null;
  const targets = [];
  if (journalPath !== notePath) {
    const journal = await loader.load(journalPath);
    if (journal.content === null) create = newJournal();
    else targets.push({ path: journalPath, role: 'journal' });
  }
  const folder = journalPath.slice(0, journalPath.lastIndexOf('/'));
  const selection = await selectContext({
    taskId: 'dev-echo', taskVersion: DEV_ECHO_VERSION,
    allowedChanges: create ? ['create-note', 'append-section'] : ['append-section'],
    createFolders: create && folder ? [folder] : [],
    notes: [{ path: notePath, role: 'source', priority: 1, send: 'full', required: true }],
    targets
  }, { loader, index, exclusions: options.exclusions ?? {}, budget: options.budget ?? DEV_ECHO_BUDGET });
  return { plan: selection.plan, selection, note: { path: notePath }, journal: { path: journalPath, create } };
}

interface EchoOutput { heading?: unknown; text?: unknown; reason?: unknown; confidence?: unknown }

function cleanHeading(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.replace(/[\n\r[\]()<>!`|#*_]/gu, ' ').replace(/\s+/gu, ' ').trim() : '';
  return (text || fallback).slice(0, HEADING_LIMIT);
}

export function createEchoTask(context: EchoContext): TaskSpec<EchoOutput> {
  return {
    id: 'dev-echo',
    version: DEV_ECHO_VERSION,
    allowedChanges: ['create-note', 'append-section'],
    buildPrompt(_plan, locale) {
      const language = locale === 'zh-CN' ? 'Simplified Chinese' : 'English';
      const data = renderContextData(context.selection, locale);
      return {
        system: [
          'You test a note organizing pipeline. Read the source note in the data region and write a two or three sentence echo of its main point for the user\'s daily journal.',
          data.notice,
          `Write the heading and text in ${language}. Reply with JSON only.`
        ].join('\n'),
        messages: [{ role: 'user', content: data.data }],
        schema: {
          type: 'object', additionalProperties: false, required: ['heading', 'text', 'reason', 'confidence'],
          properties: {
            heading: { type: 'string', description: 'Short section heading, plain text' },
            text: { type: 'string', description: 'Markdown paragraph to append' },
            reason: { type: 'string', description: 'One sentence on why this is worth keeping' },
            confidence: { type: 'string', enum: ['high', 'medium', 'low'] }
          }
        },
        maxTokens: 800
      };
    },
    toChanges(output) {
      const text = typeof output?.text === 'string' ? output.text.trim() : '';
      if (!text) return [];
      const journal = context.journal;
      const changes: unknown[] = [];
      if (journal.create) {
        changes.push({
          id: 'journal', kind: 'create-note', target: journal.path, objectId: `journal-${journal.path.replace(/\.md$/u, '').replace(/[^A-Za-z0-9_-]+/gu, '-')}`.slice(0, 64),
          fields: journal.create.fields, body: journal.create.body, reason: '', sources: [], confidence: 'high'
        });
      }
      changes.push({
        id: 'echo', kind: 'append-section', target: journal.path, heading: cleanHeading(output.heading, 'Echo'), text,
        reason: typeof output.reason === 'string' ? output.reason : '', sources: [context.note.path],
        confidence: output.confidence, ...(journal.create ? { dependsOn: 'journal' } : {})
      });
      return changes;
    }
  };
}
