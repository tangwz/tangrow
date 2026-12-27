// Result validation (docs/AI-ENGINE.md section 4 "结果校验" and section 5):
// every change must be whitelisted for the task and point only at context files or notes created by the same proposal.

import { CHANGE_KINDS, type Change, type EditTaskChange, type Confidence, type ContextPlan, type DropReason, type DroppedChange } from './types';
import { CONNECTION_HEADINGS, type CardRelation } from '../knowledge-index';
import { leavesBlockOpen } from './markdown-edit';
import { changedTask, readAction } from './task-changes';
import { validMemoryEdit } from './memory-changes';
import type { MemoryChange, MemoryEdit } from './types';
import { validManagedContent } from './managed-block';
import { destinationAt, readMarkdownLinkTarget } from '../markdown-links';

export interface ValidationHost {
  /** A note or folder exists at this vault path. */
  exists(path: string): boolean;
  /** Resolves a link path as written in `from`; null when it does not resolve. */
  resolveLink(linkpath: string, from: string): string | null;
}

const RELATIONS: readonly CardRelation[] = ['supports', 'challenges', 'extends', 'exemplifies', 'contrasts', 'related'];
const CONFIDENCE: readonly Confidence[] = ['high', 'medium', 'low'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown): value is string { return typeof value === 'string'; }
/** Names that would not become plain own keys of the record's item and revision maps. */
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
/** Ids end up inside Markdown comments, file properties and record keys, so they are plain tokens. */
export function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(value) && !RESERVED_IDS.has(value);
}
function nonEmpty(value: unknown): value is string { return typeof value === 'string' && value.trim() !== ''; }

export function normalizePath(path: string): string {
  return path.replace(/\\/gu, '/').replace(/\/{2,}/gu, '/').replace(/^\/+|\/+$/gu, '');
}

/** Resolves `./x` and `../x` against the folder of `from`; null when the link is not relative or escapes the vault. */
/** A `./` or `../` link path resolved against the folder of the note at `from`; null for other paths or above the vault root. */
export function resolveRelative(from: string, linkpath: string): string | null {
  if (!/^\.\.?\//u.test(linkpath)) return null;
  const parts = from.split('/').slice(0, -1);
  for (const segment of linkpath.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') { if (!parts.length) return null; parts.pop(); }
    else parts.push(segment);
  }
  return parts.join('/');
}

function insideFolder(path: string, folder: string): boolean {
  const base = normalizePath(folder);
  return base !== '' && path.startsWith(`${base}/`);
}

function safeNotePath(path: string): boolean {
  return path.endsWith('.md') && !path.split('/').some((part) => part === '' || part === '.' || part === '..' || part.startsWith('.'));
}

/** Section headings are plain one-line titles: no links, embeds or other Markdown that would be written into the note. */
function heading(value: unknown): value is string {
  return nonEmpty(value) && value.length <= 120 && !/[\n\r[\]()<>!`|#*_]/u.test(value);
}

/** A connection destination is exactly one note link (wikilink or relative Markdown link): not plain text, an embed or a URL. */
function noteLink(value: unknown): value is string {
  if (!nonEmpty(value) || /[\r\n]/u.test(value)) return false;
  const link = value.trim();
  return !link.startsWith('!') && readMarkdownLinkTarget(link) !== null && linkPaths(link).length === 1;
}

/** List merges add the given entries; null or empty entries would be written but could not be told apart on undo. */
function mergeable(value: unknown): boolean {
  const entries = Array.isArray(value) ? value : [value];
  return entries.length > 0 && entries.every((entry) => entry !== null && entry !== undefined);
}

/** Text written into an existing note must not leave a code fence or comment open over the rest of that note. */
function closed(value: string): boolean { return !leavesBlockOpen(value); }

/** Shape check: turns model-mapped values into typed changes or null. */
export function readChange(value: unknown): Change | null {
  if (!isRecord(value) || !isSafeId(value.id) || !nonEmpty(value.target) || !text(value.reason)) return null;
  if (!(CHANGE_KINDS as readonly unknown[]).includes(value.kind)) return null;
  if (!Array.isArray(value.sources) || !value.sources.every(nonEmpty)) return null;
  const confidence = CONFIDENCE.includes(value.confidence as Confidence) ? value.confidence as Confidence : 'low';
  if (value.dependsOn !== undefined && !isSafeId(value.dependsOn)) return null;
  if (value.requires !== undefined && !(Array.isArray(value.requires) && value.requires.every(isSafeId))) return null;
  const requires = [...new Set([...(value.requires as string[] | undefined ?? []), ...(value.dependsOn ? [value.dependsOn] : [])])];
  const base = {
    id: value.id, target: normalizePath(value.target), reason: value.reason, sources: value.sources.map(normalizePath),
    confidence, ...(value.dependsOn ? { dependsOn: value.dependsOn } : {}), ...(requires.length ? { requires } : {})
  };
  switch (value.kind as typeof CHANGE_KINDS[number]) {
    case 'create-note':
      return isSafeId(value.objectId) && isRecord(value.fields) && text(value.body)
        ? { ...base, kind: 'create-note', objectId: value.objectId, fields: value.fields, body: value.body } : null;
    case 'append-section':
      return heading(value.heading) && nonEmpty(value.text) && closed(value.text)
        ? { ...base, kind: 'append-section', heading: value.heading.trim(), text: value.text } : null;
    case 'add-connection':
      // Only sections the knowledge index reads relations from, so the relation and reason are not lost.
      return heading(value.heading) && CONNECTION_HEADINGS.has(value.heading.trim().toLowerCase()) && noteLink(value.link)
        && RELATIONS.includes(value.relation as CardRelation) && text(value.note) && closed(value.note)
        ? { ...base, kind: 'add-connection', heading: value.heading.trim(), link: value.link.trim(), relation: value.relation as CardRelation, note: value.note } : null;
    case 'add-task':
      return nonEmpty(value.text) && !value.text.includes('\n') && closed(value.text) ? { ...base, kind: 'add-task', text: value.text } : null;
    case 'update-managed-block':
      return text(value.content) && validManagedContent(value.content) ? { ...base, kind: 'update-managed-block', content: value.content } : null;
    case 'set-property':
      return text(value.key) && value.value !== undefined && (value.merge !== true || mergeable(value.value))
        ? { ...base, kind: 'set-property', key: value.key as `tangrow_${string}`, value: value.value, ...(value.merge === true ? { merge: true } : {}) } : null;
    case 'mark-processed':
      return nonEmpty(value.at) && !Number.isNaN(Date.parse(value.at)) ? { ...base, kind: 'mark-processed', at: value.at } : null;
  }
}

/** Block-container markers that may precede a line's content: quotes and list items, nested in any order. */
const CONTAINERS = String.raw`(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*`;
/** `[label]:` at the start of a line (labels may span lines; `[^1]:` footnotes are not links), up to where the destination may start. */
const REFERENCE_LABEL = new RegExp(String.raw`^${CONTAINERS}\[(?!\^)(?:\\.|[^\[\]\\]){1,999}\]:[ \t]*(?:\r?\n${CONTAINERS})?`, 'gmu');

/**
 * Link paths written in a piece of Markdown: wikilinks, inline Markdown links and reference definitions.
 * Validation drops a change whose links do not resolve inside the context, so this errs on the side of reading
 * too much: destinations are read wherever `](` or a line-start `[label]:` appears (code blocks included), and
 * titles or other text after a destination are not checked.
 */
export function linkPaths(markdown: string): string[] {
  const found: string[] = [];
  for (const match of markdown.matchAll(/!?\[\[([^\]|#^]*)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]/gu)) {
    if (match[1]?.trim()) found.push(match[1].trim());
  }
  const read = (offset: number): void => {
    const range = destinationAt(markdown, offset);
    if (!range) return;
    const target = markdown.slice(range.start, range.end).replace(/\\([!-/:-@[-`{-~])/gu, '$1').trim();
    if (!target || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/iu.test(target)) return;
    let decoded = target;
    try { decoded = decodeURIComponent(target); } catch { /* keep raw */ }
    found.push(decoded.split('#')[0]!);
  };
  for (const match of markdown.matchAll(/\]\(/gu)) read(match.index + match[0].length);
  for (const match of markdown.matchAll(REFERENCE_LABEL)) read(match.index + match[0].length);
  return found;
}

function markdownOf(change: Change): string[] {
  switch (change.kind) {
    case 'create-note': return [change.body, JSON.stringify(change.fields)];
    case 'append-section': return [change.text];
    case 'add-connection': return [change.link, change.note];
    case 'add-task': return [change.text];
    case 'update-managed-block': return [change.content];
    case 'set-property': return [JSON.stringify(change.value)];
    case 'edit-task':
    case 'update-bot-memory':
    case 'mark-processed': return [];
  }
}

export function taskChange(value: unknown, id: string): EditTaskChange | null {
  if (!isRecord(value) || !isSafeId(id) || typeof value.target !== 'string' || !safeNotePath(value.target)
    || /[\\\r\n\0]/u.test(value.target) || typeof value.before !== 'string'
    || typeof value.line !== 'number' || !Number.isSafeInteger(value.line) || value.line < 0) return null;
  const action = readAction(value.action);
  if (!action) return null;
  const after = changedTask(value.before, action);
  if (after === null) return null;
  return { id, kind: 'edit-task', target: value.target, line: value.line, action, before: value.before, after,
    confidence: 'high', sources: [], reason: '' };
}

export function readTaskChange(value: unknown): EditTaskChange | null {
  if (!isRecord(value) || value.kind !== 'edit-task' || !isSafeId(value.id) || value.dependsOn || value.requires) return null;
  const change = taskChange(value, value.id);
  return change && change.after === value.after ? change : null;
}

export function validateTaskChanges(raw: readonly EditTaskChange[], plan: ContextPlan, host: ValidationHost) {
  return validate(raw, plan, host, {}, readTaskChange);
}

export function readMemoryChange(value: unknown): MemoryChange | null {
  if (!isRecord(value) || value.kind !== 'update-bot-memory' || !isSafeId(value.id)
    || !isSafeId(value.authority) || !text(value.target) || value.requires || value.dependsOn) return null;
  const edit = value.edit as MemoryEdit;
  if (!validMemoryEdit(value.target, edit)) return null;
  return { id: value.id, kind: value.kind, authority: value.authority, target: value.target, edit,
    reason: '', sources: [], confidence: 'high' };
}

export function validateMemoryChange(raw: MemoryChange, plan: ContextPlan, host: ValidationHost) {
  return validate([raw], plan, host, {}, readMemoryChange);
}

export interface ValidationResult { changes: Change[]; dropped: DroppedChange[] }

export function validateChanges(
  raw: readonly unknown[], plan: ContextPlan, host: ValidationHost, trustedLinks: Readonly<Record<string, readonly string[]>> = {}
): ValidationResult {
  return validate(raw, plan, host, trustedLinks, readChange);
}

function validate(raw: readonly unknown[], plan: ContextPlan, host: ValidationHost,
  trustedLinks: Readonly<Record<string, readonly string[]>>, read: (value: unknown) => Change | null): ValidationResult {
  const dropped: DroppedChange[] = [];
  const drop = (value: unknown, reason: DropReason): void => {
    const record = isRecord(value) ? value : {};
    dropped.push({ id: isSafeId(record.id) ? record.id : '', kind: typeof record.kind === 'string' && (CHANGE_KINDS as readonly string[]).includes(record.kind) ? record.kind : '', reason });
  };
  const sourcePaths = new Set(plan.sources.map((source) => normalizePath(source.path)));
  const contextPaths = new Set([...sourcePaths, ...plan.targets.map((target) => normalizePath(target.path))]);
  const wikiTargets = new Set(plan.targets.filter((target) => target.role === 'wiki').map((target) => normalizePath(target.path)));
  const ids = new Set<string>();
  const typed: Change[] = [];
  for (const value of raw) {
    const change = read(value);
    if (!change) { drop(value, 'malformed'); continue; }
    if (ids.has(change.id)) { drop(value, 'duplicate-id'); continue; }
    ids.add(change.id);
    typed.push(change);
  }

  // First pass: creations, so later changes may target or link to them.
  const created = new Map<string, string>();
  const accepted = new Map<string, Change>();
  for (const change of typed) {
    if (change.kind !== 'create-note') continue;
    if (!plan.allowedChanges.includes('create-note')) { drop(change, 'kind-not-allowed'); continue; }
    if (!safeNotePath(change.target) || !plan.createFolders.some((folder) => insideFolder(change.target, folder))) { drop(change, 'create-outside-folder'); continue; }
    if (host.exists(change.target) || contextPaths.has(change.target)) { drop(change, 'create-exists'); continue; }
    if ([...created.values()].includes(change.target)) { drop(change, 'duplicate-target'); continue; }
    created.set(change.id, change.target);
    accepted.set(change.id, change);
  }
  // Shape and scope checks that do not depend on which creations survive.
  const candidates: Change[] = [];
  for (const change of typed) {
    if (change.kind !== 'create-note') {
      if (!plan.allowedChanges.includes(change.kind)) { drop(change, 'kind-not-allowed'); continue; }
      if (change.kind === 'set-property' && !/^tangrow_[a-z0-9_]+$/u.test(change.key)) { drop(change, 'property-not-allowed'); continue; }
      if (change.kind === 'update-managed-block' && !wikiTargets.has(change.target)) { drop(change, 'target-outside-context'); continue; }
      const creator = [...created.entries()].find(([, path]) => path === change.target)?.[0];
      if (!contextPaths.has(change.target) && !creator) { drop(change, 'target-outside-context'); continue; }
      if (creator) change.dependsOn = creator;
      else delete change.dependsOn;
    } else if (!accepted.has(change.id)) continue;
    else delete change.dependsOn;
    // Explicit prerequisites must name creations in this proposal; the target's creator is always one.
    const explicit = change.requires ?? [];
    if (explicit.some((id) => !created.has(id) || id === change.id)) { drop(change, 'target-outside-context'); continue; }
    const requires = new Set([...explicit, ...(change.dependsOn ? [change.dependsOn] : [])]);
    if (requires.size) change.requires = [...requires]; else delete change.requires;
    if (!change.sources.every((source) => sourcePaths.has(source))) { drop(change, 'source-outside-context'); continue; }
    candidates.push(change);
  }

  // Links and dependencies refer to creations, so repeat until no further creation is rejected.
  let kept = candidates;
  for (;;) {
    const createdPaths = new Set(kept.filter((change) => change.kind === 'create-note').map((change) => change.target));
    const keptIds = new Set(kept.map((change) => change.id));
    const creatorOf = new Map(kept.filter((change) => change.kind === 'create-note').map((change) => [change.target, change.id]));
    /** Returns '' for a link to an existing context note, the creator id for a new note, or null when not allowed. */
    const linkTarget = (linkpath: string, from: string): string | null => {
      const resolved = host.resolveLink(linkpath, from);
      if (resolved !== null) {
        const path = normalizePath(resolved);
        return contextPaths.has(path) ? '' : creatorOf.get(path) ?? null;
      }
      const bareOf = (path: string): string => path.replace(/\.md$/u, '').toLowerCase();
      const wanted = bareOf(normalizePath(linkpath));
      const relative = resolveRelative(from, linkpath);
      for (const path of createdPaths) {
        const bare = bareOf(path);
        if (bare === wanted || bare.endsWith(`/${wanted}`) || (relative !== null && bare === bareOf(relative))) return creatorOf.get(path)!;
      }
      return null;
    };
    const next = kept.filter((change) => {
      if ((change.requires ?? []).some((id) => !keptIds.has(id))) { drop(change, 'target-outside-context'); return false; }
      const trusted = new Set(trustedLinks[change.id] ?? []);
      const linked = markdownOf(change).flatMap(linkPaths).filter((link) => !trusted.has(link)).map((link) => linkTarget(link, change.target));
      if (linked.some((target) => target === null)) { drop(change, 'link-outside-context'); return false; }
      // A link to a note created by this proposal makes that creation a prerequisite.
      const requires = new Set([...(change.requires ?? []), ...linked.filter((id): id is string => !!id && id !== change.id)]);
      if (requires.size) change.requires = [...requires];
      return true;
    });
    if (next.length === kept.length) break;
    kept = next;
  }
  const changes = kept;
  return { changes, dropped };
}
