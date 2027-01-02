import { OWNER_BUILD } from '../../build-flags';
import { trackPileInput } from './pile-input';
import { addTranslations, translate, type TranslationValues } from '../../i18n';
import labels from '../../locales/bot-pile.zh-CN.json';
import type { Locale } from '../../types';
import type { Edit, Pile } from '../pile';

/** Mount in a dedicated Bot brief or conversation slot. Dispose before replacing the slot. */
export function mountPile(root: HTMLElement, pile: Pile, language: () => Locale, opened = false) {
  if (!OWNER_BUILD) throw new Error('Owner build required.');
  addTranslations(labels);
  const t = (key: keyof typeof labels, values?: TranslationValues) => translate(language(), key, values);
  const box = root.createDiv({ cls: 'tangrow-bot-pile' });
  const drafts = new Map<string, string>();
  let editing = false;
  let details = false;
  let last = pile.current;
  const fields: ReturnType<typeof trackPileInput>[] = [];
  const composing = () => fields.some(field => field.composing);
  const release = () => { for (const field of fields.splice(0)) field.dispose(); };
  let disposed = false;
  const line = (text: string, parent = box) => parent.createDiv({ cls: 'tangrow-bot-pile-note', text });
  function button(parent: HTMLElement, text: string, action: () => void, primary = false) {
    const el = parent.createEl('button', { text, cls: primary ? 'is-primary' : '', attr: { type: 'button' } });
    el.disabled = pile.busy;
    el.addEventListener('keydown', event => {
      if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
    });
    el.addEventListener('click', event => {
      if (event.detail > 1) return;
      if (!disposed && !composing() && !pile.busy && box.contains(el)) action();
    });
    return el;
  }
  function field(parent: HTMLElement, id: string, value: string, label: string) {
    const input = parent.createEl('textarea', { attr: { 'aria-label': label, rows: '6' } });
    input.value = drafts.get(id) ?? value;
    input.required = true;
    input.disabled = pile.busy;
    fields.push(trackPileInput(input, text => drafts.set(id, text)));
    return input;
  }
  function render() {
    if (disposed) return;
    const active = root.ownerDocument.activeElement;
    const focus = box.contains(active);
    const checkIndex = Array.from(box.querySelectorAll('input')).findIndex(node => node === active);
    release();
    box.empty();
    const unavailable = pile.current && !pile.available && !pile.busy;
    const item = unavailable ? undefined : pile.current;
    if (item !== last) { last = item; editing = false; drafts.clear(); }
    const status = box.createDiv({ cls: 'tangrow-bot-pile-note', attr: { role: 'status' } });
    if (pile.busy) status.textContent = t('Working…');
    else if (pile.error === 'decision') status.textContent = t('Could not confirm the change. Check the proposal and try again.');
    else if (pile.error === 'undo') status.textContent = t('Some changes could not be undone. Check the details.');
    else if (pile.error === 'paused') status.textContent = t('Some changes are paused. Check the review before continuing.');
    if (!pile.total) { line(t('Nothing to review.')); return; }
    const actions = () => box.createDiv({ cls: 'tangrow-bot-pile-actions' });
    if (unavailable && pile.current) {
      const expired = pile.current;
      line(t('This proposal is no longer available.'));
      button(actions(), t('Skip'), () => void pile.decide(expired, false));
      if (!pile.receipts.length) return;
    }
    if (!item) {
      const filing = pile.receipts.find(row => row.kind === 'filing');
      if (!unavailable && !pile.error) {
        const heading = pile.hasFiling && !filing ? 'Yesterday’s notes · Filing skipped' : 'Yesterday’s notes are ready';
        box.createEl('strong', { text: t(heading) });
      }
      if (!pile.receipts.length) { if (!pile.error) line(t('No changes made.')); return; }
      const cards = pile.receipts.filter(row => row.kind === 'card');
      const remaining = cards.filter(row => row.state !== 'undone').length;
      if (pile.receipts.every(row => row.state === 'undone')) line(t('All changes undone.'));
      else if (filing?.state === 'undone') line(t('New cards: {cards}. Filing undone.', { cards: remaining }));
      else if (filing?.state === 'kept') line(t('New cards: {cards}. Some filing changes were kept.', { cards: remaining }));
      else if (filing?.partialWrites) line(t('New cards: {cards}. Filing partially applied. Changes: {n}.', { cards: remaining, n: filing.partialWrites }));
      else if (!filing) line(t('New cards: {cards}.', { cards: remaining }));
      else line(t(filing.plain ? 'New cards: {cards}. Notes filed: {notes}.' : 'New cards: {cards}. Captures filed: {notes}.',
        { cards: remaining, notes: filing.count }));
      const bar = actions();
      const see = button(bar, t('See details'), () => { details = !details; render(); });
      see.setAttribute('aria-expanded', String(details));
      if (pile.receipts.some(row => pile.canUndo(row))) button(bar, t('Undo'), () => void pile.undo());
      const kept = cards.filter(row => row.state === 'kept').length;
      if (kept) line(t('Edited cards kept: {n}.', { n: kept }));
      if (details) {
        box.createEl('h4', { text: t('Organized notes') });
        for (const row of pile.receipts) {
          const record = box.createDiv({ cls: 'tangrow-bot-pile-row' });
          const title = row.kind === 'card' ? row.target : row.partialWrites ? t('Filing changes ({n})', { n: row.partialWrites })
            : t(row.plain ? 'Note destinations ({n})' : 'Capture destinations ({n})', { n: row.count });
          record.createEl(row.state === 'undone' ? 's' : 'strong', { text: title });
          if (row.partialWrites && row.state !== 'undone') {
            for (const { kind, target } of pile.partialFiling) {
              if (kind === 'create-note') line(t('Created note: {path}', { path: target }), record);
              else if (kind === 'add-task') line(t('Added task to {path}', { path: target }), record);
              else line(t(kind === 'mark-processed' ? 'Marked a capture processed' : 'Updated a note property'), record);
            }
          }
          if (row.state === 'undone') line(t(row.kind === 'card' ? 'Undone. This card is no longer in the vault.' : 'Filing undone.'), record);
          else if (row.state === 'kept') line(t('Changes were kept where the note had changed.'), record);
          else if (pile.canUndo(row)) {
            button(record, t('Undo'), () => void pile.undo(row)).setAttribute('aria-label', t('Undo {title}', { title }));
          } else line(t('Undo unavailable'), record);
        }
        if (cards.length) line(t('An undone card must be drafted again.'));
      }
    } else if (pile.retryCheckpoint) {
      if (!pile.busy && !pile.error) status.textContent = t('Write paused. Check file permissions and locks, then retry the confirmed changes.');
      line(t('Item {n} of {total}', { n: pile.position, total: pile.total }));
      if (item.kind === 'card') line(t('Create in {path}', { path: item.card.target }));
      else for (const row of item.rows) if (row.checked) line(row.path);
      const bar = actions();
      button(bar, t('Retry'), () => { opened = true; void pile.decide(item, true); }, true);
      button(bar, t('Skip'), () => { opened = true; void pile.decide(item, false); });
    } else if (!opened) {
      box.createEl('strong', { text: t('Yesterday’s notes are ready') });
      button(actions(), t('Go through'), () => { opened = true; render(); }, true).dataset.openPile = 'true';
    } else {
      line(t('Item {n} of {total}', { n: pile.position, total: pile.total }));
      box.createEl('h4', { text: t('Go through yesterday’s notes') });
      if (item.kind === 'card') {
        const card = item.card;
        line(t('New card · AI draft'));
        line(t('Source: {path}', { path: card.sources[0] ?? '' }));
        if (editing) field(box, card.id, card.body, t('Card text'));
        else {
          const [heading, ...rest] = card.body.trim().split('\n');
          box.createEl('strong', { text: heading?.replace(/^#\s+/u, '') });
          box.createDiv({ cls: 'tangrow-bot-pile-text', text: rest.join('\n').trim() });
        }
        line(t('Create in {path}', { path: card.target }));
        const bar = actions();
        button(bar, t('No thanks'), () => void pile.decide(item, false));
        button(bar, t(editing ? 'Cancel edit' : 'Rewrite'), () => {
          editing = !editing;
          drafts.clear();
          render();
          box.querySelector('textarea')?.focus();
        });
        button(bar, t('Accept'), () => {
          const body = drafts.get(card.id);
          if (editing && body !== undefined && !body.trim()) { box.querySelector('textarea')?.focus(); return; }
          void pile.decide(item, true, body !== undefined ? [{ id: card.id, body }] : []);
        }, true);
        line(t('Accepting creates a note in your cards folder. The capture stays intact. Try putting the idea in your own words.'));
      } else {
        const plain = item.rows.some(row => row.plain);
        box.createEl('strong', { text: t(plain ? 'Note destinations ({n})' : 'Capture destinations ({n})', { n: item.rows.length }) });
        for (const row of item.rows) {
          const group = box.createDiv({ cls: 'tangrow-bot-pile-row' });
          const label = group.createEl('label');
          const check = label.createEl('input', { attr: { type: 'checkbox' } });
          check.checked = row.checked;
          check.disabled = pile.busy;
          check.addEventListener('change', () => {
            if (!disposed && !composing()) pile.choose(item, row, check.checked);
            else check.checked = row.checked;
          });
          label.createSpan({ text: row.path });
          if (row.changes[0]?.reason) line(row.changes[0].reason, group);
          for (const change of row.changes) {
            if (change.kind === 'create-note' || change.kind === 'add-task') {
              line(t(change.kind === 'create-note' ? 'Create in {path}' : 'Add a task to {path}', { path: change.target }), group);
              if (change.kind === 'create-note' && change.fields.tangrow_project) {
                line(t('Link to project {project}', { project: String(change.fields.tangrow_project) }), group);
              }
              const text = change.kind === 'create-note' ? change.body : change.text;
              if (row.checked) field(group, change.id, text, t('Edit {path}', { path: change.target }));
              else group.createDiv({ cls: 'tangrow-bot-pile-text', text: drafts.get(change.id) ?? text });
            } else if (change.kind === 'set-property' && change.key === 'tangrow_project') {
              line(t('Link to project {project}', { project: String(change.value) }), group);
            } else if (change.kind === 'mark-processed') line(t('Mark processed'), group);
          }
        }
        const selected = item.rows.filter(row => row.checked);
        const bar = actions();
        button(bar, t('Skip'), () => void pile.decide(item, false));
        const file = button(bar, t('File selected ({n})', { n: selected.length }), () => {
          const empty = Array.from(box.querySelectorAll('textarea')).find(input => !input.value.trim());
          if (empty) { empty.focus(); empty.reportValidity(); return; }
          const edits: Edit[] = [];
          for (const { changes } of selected) for (const { id, kind } of changes) {
            const value = drafts.get(id);
            if (value !== undefined) edits.push(kind === 'create-note' ? { id, body: value } : { id, text: value });
          }
          void pile.decide(item, true, edits);
        }, true);
        file.disabled ||= !selected.length;
        line(t('Only the notes and tasks shown here will be created. Captures are marked processed without changing their text.'));
        if (plain) line(t('Ordinary notes are only linked to an existing project. Nothing is moved.'));
      }
    }
    if (focus) {
      const next = box.querySelectorAll('input')[checkIndex] ?? box.querySelector<HTMLElement>('button:enabled, input:enabled');
      next?.focus({ preventScroll: true });
    }
  }
  const off = pile.subscribe(render);
  render();
  return () => { disposed = true; off(); release(); box.remove(); };
}

/** The main thread mirrors only the finished review, never its proposals or source list. */
export function mountMainReceipt(root: HTMLElement, piles: import('../piles').Piles, language: () => Locale, feed?: HTMLElement) {
  let watched: Pile | undefined;
  let unsubscribe: (() => void) | undefined;
  let release: (() => void) | undefined;
  function sync() {
    const pile = piles.todayReview;
    const show = pile && !pile.current && pile.receipts.length && (pile !== watched || !release);
    const atEnd = show && feed && feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 1;
    if (pile !== watched) {
      unsubscribe?.();
      release?.();
      release = undefined;
      watched = pile;
      unsubscribe = pile?.subscribe(sync);
    }
    // A paused decision prevents a success heading, not undo of confirmed writes.
    if (show) {
      release = mountPile(root, pile, language);
      if (atEnd) feed.scrollTop = feed.scrollHeight;
    }
  }
  piles.addEventListener('change', sync);
  sync();
  return () => {
    piles.removeEventListener('change', sync);
    unsubscribe?.();
    release?.();
  };
}

/** Companion brief item when cardDraftStatus returns rewrite-first. No write action. */
export function mountRewriteReminder(root: HTMLElement, locale: Locale, count: number, start: () => void) {
  if (!OWNER_BUILD) throw new Error('Owner build required.');
  addTranslations(labels);
  const box = root.createDiv({ cls: 'tangrow-bot-pile' });
  box.createEl('strong', { text: translate(locale, 'Rewrite three cards first') });
  box.createDiv({ text: translate(locale, 'There are {n} AI drafts. I’ll wait before drafting more.', { n: count }) });
  const bar = box.createDiv({ cls: 'tangrow-bot-pile-actions' });
  bar.createEl('button', { text: translate(locale, 'Later'), attr: { type: 'button' } }).onclick = () => box.remove();
  bar.createEl('button', { text: translate(locale, 'Start'), cls: 'is-primary', attr: { type: 'button' } }).onclick = start;
  box.createDiv({ cls: 'tangrow-bot-pile-note', text: translate(locale, 'Your captures are still where you left them.') });
  return () => box.remove();
}

export function mountReviews(root: HTMLElement, piles: import('../piles').Piles, ui: import('../host').ViewHost, t: import('./labels').Translate, reviewAccess: () => void, openAssignment?: (id: string) => boolean) {
  // Inserting a new day's batch must not detach another day's focused textarea.
  const mounted = new Map<Pile, { element: HTMLElement; release(): void }>();
  const blocked = root.createDiv();
  const reminder = root.createDiv();
  let dismiss: (() => void) | undefined;
  function render() {
    for (const [pile, view] of mounted) {
      if (piles.screens.some(s => s.pile === pile)) continue;
      view.release();
      view.element.remove();
      mounted.delete(pile);
    }
    let next: HTMLElement = reminder;
    for (const { day, pile, paths } of [...piles.screens].reverse()) {
      const existing = mounted.get(pile);
      if (existing) { next = existing.element; continue; }
      const element = root.createDiv();
      root.insertBefore(element, next);
      next = element;
      element.createEl('small', { text: day });
      mounted.set(pile, { element, release: mountPile(element, pile, ui.language) });
      if (!paths.length) continue;
      const disclosure = element.createEl('details');
      disclosure.createEl('summary', { text: t('Read for these proposals') });
      for (const path of paths) {
        const link = disclosure.createEl('button', { text: path });
        link.onclick = () => void ui.revealSource(path);
      }
    }
    blocked.empty();
    const backlog = piles.backlog;
    if (backlog) {
      blocked.createEl('p', { text: t('Paused organizing while {count} items wait for you.', { count: backlog.count }) });
      const bar = blocked.createDiv({ cls: 'tangrow-bot-pile-actions' });
      bar.createEl('button', { text: t('Continue today') }).onclick = () => void piles.continueToday();
      bar.createEl('button', { text: t('Review together') }).onclick = () => {
        if (openAssignment?.(backlog.oldest)) return;
        const oldest = piles.screens.find(s => s.batch.id === backlog.oldest);
        if (!oldest) { void ui.tasks?.review(backlog.oldest); return; }
        const view = mounted.get(oldest.pile)?.element;
        view?.querySelector<HTMLButtonElement>('[data-open-pile]')?.click();
        view?.scrollIntoView({ block: 'start' });
        view?.querySelector('button')?.focus({ preventScroll: true });
      };
    }
    dismiss?.();
    reminder.empty();
    if (piles.rewrite) {
      const cards = piles.rewrite.paths;
      dismiss = mountRewriteReminder(reminder, ui.language(), piles.rewrite.count, () => {
        if (!cards.length) return reviewAccess();
        if (reminder.querySelector('.tangrow-bot-rewrite-links')) return;
        const links = reminder.createDiv({ cls: 'tangrow-bot-rewrite-links' });
        for (const path of cards) {
          const button = links.createEl('button', { text: path });
          button.onclick = () => void ui.revealSource(path);
        }
      });
    }
  }
  piles.addEventListener('change', render);
  render();
  return () => {
    piles.removeEventListener('change', render);
    for (const view of mounted.values()) view.release();
    dismiss?.();
    root.empty();
  };
}
