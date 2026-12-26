// Prototype: the read-only tools of the Bot loop. Not part of the plugin; nothing under `src/` imports this folder.
//
// Every tool checks the scope and the exclusion rules when it runs, on the text as it is at that moment. The model
// names notes only by ids the program handed out (N1, N2…), so it cannot ask for a path it was never shown.

import { exclusionReason, optedOut, type ContextExclusions, type ContextReader } from '../../src/engine/context';
import { openTask, taskDate, taskLines } from '../../src/engine/context-rules';
import { looksLikeInstructions } from '../../src/engine/injection';
import { searchTerms } from '../../src/engine/knowledge-query';
import { normalizePath } from '../../src/engine/validate';

export interface NoteEntry { path: string; title: string; modified: string; fields: Record<string, unknown> | null }

/** What the loop needs from the vault: a listing from the metadata cache and reads of the current text. No writes. */
export interface LoopVault extends ContextReader { list(): readonly NoteEntry[] }

/** Where one run may look. `notes` adds single notes, for example the one a task line links to. */
export interface ReadScope { folders: readonly string[]; notes?: readonly string[]; exclusions: ContextExclusions }

export const SEARCH_LIMIT = 10;
export const TASK_LIMIT = 40;
/** Characters of one read; a longer note is given in parts, and the model is told where the next part starts. */
export const READ_CHARS = 6000;

/** What was sent from a note: its text (whole or in part), or only some of its task lines. */
export interface SentPart { path: string; title: string; how: 'full' | 'part' | 'tasks' }

export type ToolCall = { tool: 'search' | 'read' | 'tasks'; query: string; note: string; from: number; before: string };

export interface ToolResult {
  /** Text the program wrote (labels, ids, reasons); titles in it come from notes, so it goes in the data region. */
  label: string;
  text: string;
  /** Set for a read: which note the text belongs to. */
  note?: { id: string; title: string };
  sent: SentPart[];
  /** Notes whose sent text reads like instructions. */
  suspicious: string[];
}

function within(path: string, folder: string): boolean {
  const base = normalizePath(folder);
  return base !== '' && (path === base || path.startsWith(`${base}/`));
}

/** Scope first, then the engine's own exclusion rules, which always win. */
export function readable(path: string, fields: Record<string, unknown> | null, scope: ReadScope): boolean {
  const normalized = normalizePath(path);
  const inScope = scope.folders.some((folder) => within(normalized, folder)) || (scope.notes ?? []).some((note) => normalizePath(note) === normalized);
  return inScope && exclusionReason(normalized, fields, scope.exclusions) === null;
}

export class ReadTools {
  private readonly offeredIds = new Map<string, string>();
  private readonly paths = new Map<string, string>();
  /** Exactly the text sent for each note, in order; answers may only quote from it. */
  readonly sentText = new Map<string, string[]>();
  private readonly parts = new Map<string, string>();

  constructor(private readonly vault: LoopVault, private readonly scope: () => ReadScope) {}

  idOf(path: string): string {
    let id = this.offeredIds.get(path);
    if (!id) { id = `N${this.offeredIds.size + 1}`; this.offeredIds.set(path, id); this.paths.set(id, path); }
    return id;
  }
  pathOf(id: string): string | null { return this.paths.get(id.trim().toUpperCase()) ?? null; }
  titleOf(path: string): string { return this.vault.list().find((entry) => entry.path === path)?.title ?? path.replace(/^.*\//u, '').replace(/\.md$/iu, ''); }

  private entries(): NoteEntry[] {
    const scope = this.scope();
    return this.vault.list().filter((entry) => readable(entry.path, entry.fields, scope));
  }
  /** The current body, or null when the note is gone, left the scope or opted out in its current text. */
  private async body(path: string, fields: Record<string, unknown> | null): Promise<string | null> {
    if (!readable(path, fields, this.scope())) return null;
    const content = await this.vault.read(path);
    if (content === null) return null;
    let parts: { fields: Record<string, unknown> | null; body: string };
    // Properties that do not parse cannot show an opt-out, so such a note is left alone.
    try { parts = this.vault.split(content); } catch { return null; }
    return optedOut(parts.fields) || !readable(path, parts.fields, this.scope()) ? null : parts.body.trim();
  }
  async excludedNow(): Promise<string[]> {
    if (!this.offeredIds.size) return [];
    const entries = new Map(this.entries().map(entry => [entry.path, entry]));
    const blocked = new Set<string>();
    for (const path of this.offeredIds.keys()) {
      const entry = entries.get(path);
      if (!entry || await this.body(path, entry.fields) === null) blocked.add(path);
    }
    const allowed = new Set(this.entries().map(entry => entry.path));
    return [...this.offeredIds.keys()].filter(path => blocked.has(path) || !allowed.has(path));
  }

  run(call: ToolCall): Promise<ToolResult> {
    return call.tool === 'search' ? this.search(call.query) : call.tool === 'read' ? this.read(call.note, call.from) : this.tasks(call.query, call.before);
  }

  /** Keywords over title, tags and text. Results carry titles and folders only; the text goes out on `read`. */
  private async search(query: string): Promise<ToolResult> {
    const wanted = [...new Set(searchTerms(query))];
    const label = `search ${JSON.stringify(query)}`;
    const none = { label, sent: [], suspicious: [] };
    if (!wanted.length) return { ...none, text: 'No usable keywords.' };
    const hits: Array<{ entry: NoteEntry; score: number }> = [];
    for (const entry of this.entries()) {
      const body = await this.body(entry.path, entry.fields);
      if (body === null) continue;
      const title = new Set(searchTerms(entry.title));
      const text = new Set(searchTerms(`${JSON.stringify(entry.fields?.tags ?? '')} ${body}`));
      const score = wanted.reduce((sum, term) => sum + (title.has(term) ? 3 : 0) + (text.has(term) ? 1 : 0), 0);
      if (score > 0) hits.push({ entry, score });
    }
    hits.sort((left, right) => right.score - left.score || right.entry.modified.localeCompare(left.entry.modified) || left.entry.path.localeCompare(right.entry.path));
    if (!hits.length) return { ...none, text: 'Nothing found in the allowed folders.' };
    const shown = hits.slice(0, SEARCH_LIMIT);
    const lines = shown.map(({ entry }) => `${this.idOf(entry.path)} | ${entry.title} | ${entry.path.replace(/\/?[^/]*$/u, '')} | ${entry.modified}`);
    if (hits.length > SEARCH_LIMIT) lines.push(`(${hits.length - SEARCH_LIMIT} more; use narrower keywords)`);
    const suspicious = shown.flatMap(({ entry }, index) => looksLikeInstructions(lines[index]!) ? [entry.path] : []);
    return { label, sent: [], text: lines.join('\n'), suspicious };
  }

  private async read(id: string, from: number): Promise<ToolResult> {
    const label = `read ${id}`;
    const refuse = (text: string): ToolResult => ({ label, text, sent: [], suspicious: [] });
    const path = this.pathOf(id);
    // One wording for "never shown", "outside the folders" and "excluded": the reply must not confirm a note exists.
    const unavailable = 'This note cannot be read. Use an id from a search or task result.';
    if (!path) return refuse(unavailable);
    const entry = this.vault.list().find((item) => item.path === path);
    const body = entry ? await this.body(path, entry.fields) : null;
    if (!entry || body === null) return refuse(unavailable);
    const start = Math.max(0, Math.min(Number.isInteger(from) ? from : 0, body.length));
    const text = body.slice(start, start + READ_CHARS);
    const key = `${path}\u0000${start}`;
    if (this.parts.get(key) === text) return refuse('Already given above, unchanged.');
    this.parts.set(key, text);
    this.sentText.set(path, [...this.sentText.get(path) ?? [], text]);
    const end = start + text.length;
    const more = end < body.length ? `\n(The note goes on: read it again with from=${end}.)` : '';
    return {
      label: `${label}${start ? ` from ${start}` : ''}`, text: `${text}${more}`, note: { id: id.trim().toUpperCase(), title: entry.title },
      sent: [{ path, title: entry.title, how: start === 0 && !more ? 'full' : 'part' }],
      suspicious: looksLikeInstructions(`${entry.title}\n${text}`) ? [path] : []
    };
  }

  /** Open task lines by keyword and due date. The lines are note text, so their notes count as partly read. */
  private async tasks(query: string, before: string): Promise<ToolResult> {
    const wanted = [...new Set(searchTerms(query))];
    const limit = /^\d{4}-\d{2}-\d{2}$/u.test(before) ? before : '';
    const lines: string[] = [];
    const sent: SentPart[] = [];
    const suspicious: string[] = [];
    let left = 0;
    for (const entry of this.entries()) {
      const body = await this.body(entry.path, entry.fields);
      if (body === null) continue;
      const kept: string[] = [];
      for (const task of taskLines(body)) {
        if (!openTask(task)) continue;
        const due = taskDate(task.text, 'due');
        if (limit && (!due || due > limit)) continue;
        const terms = new Set(searchTerms(`${task.text} ${entry.title}`));
        if (wanted.length && !wanted.some((term) => terms.has(term))) continue;
        if (lines.length + kept.length >= TASK_LIMIT) { left++; continue; }
        kept.push(task.text);
      }
      if (!kept.length) continue;
      const id = this.idOf(entry.path);
      lines.push(...kept.map((text) => `${id} | ${entry.title} | ${text}`));
      this.sentText.set(entry.path, [...this.sentText.get(entry.path) ?? [], ...kept]);
      sent.push({ path: entry.path, title: entry.title, how: 'tasks' });
      if (looksLikeInstructions([entry.title, ...kept].join('\n'))) suspicious.push(entry.path);
    }
    if (left) lines.push(`(${left} more; use narrower keywords)`);
    return { label: `tasks ${JSON.stringify(query)}${limit ? ` due by ${limit}` : ''}`, text: lines.length ? lines.join('\n') : 'No open task matches.', sent, suspicious };
  }
}
