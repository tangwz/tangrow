import { collected } from '../../engine/assignment';
import type { Draft } from '../drafts';
import type { Bot } from '../entry';
import type { ViewHost } from '../host';
import type { MemoryPage } from '../memory';
import { rules } from '../../engine/memory-patch';
import { button, note } from './controls';
import type { Translate } from './labels';
import { memoryReceipt, unlinkPreview } from './memory-receipt';

// A reserved inverse is not evidence that the write finished. Never infer a
// saved result from a model reply, an in-flight draft or its unread flag.
function assignmentKey(bot: Bot, item: Draft) {
  if (item.starting || item.undoing || item.collecting || item.unfiling || item.state === 'working'
    || !bot.delegate.canUndo(item)) return;
  if (item.state === 'filed') {
    if (item.collectionId && item.filed && item.collected?.path === item.filed) return item.collectionId;
  } else if (!item.preparation && !item.filed && !item.patch.unchanged && item.patch.original !== item.patch.after) {
    return item.id;
  }
}

function assignments(root: HTMLElement, bot: Bot, host: ViewHost, t: Translate, live: () => boolean) {
  const service = bot.delegate;
  const allowed = () => live() && service?.enabled && bot.authorized() && bot.taskAccess();
  // A collected result is not a task, and a completed last task can drop
  // out of the task index. Verify those approved destinations by exact path,
  // not via a limited list of @ suggestions. This only checks local access.
  const readable = (path: string) => bot.permits({ kind: 'note', path }, [path]);
  function visible() {
    const rows = host.tasks?.taskLines?.();
    const paths = rows && new Set(rows.map(row => row.path));
    return async (item: Draft) => {
      const path = item.patch.path;
      const task = paths && !item.collected?.done ? paths.has(path) : await readable(path);
      if (!task) return false;
      return !item.filed || readable(item.filed);
    };
  }
  type Receipt = { item: Draft; id: string };
  let shown: Receipt[] = [];
  let generation = 0;
  const status = root.createDiv({ attr: { role: 'status' } });
  const cards = root.createDiv();
  function refresh() {
    const ticket = ++generation;
    const list = allowed() ? service.list : [];
    const next = list.flatMap(item => {
      const id = assignmentKey(bot, item);
      return id ? [{ item, id }] : [];
    });
    if (!next.length) return draw([]);
    const check = visible();
    void Promise.all(next.map(({ item }) => check(item))).then(results => {
      if (ticket !== generation || !live()) return;
      draw(allowed() ? next.filter(({ item, id }, i) => results[i] && assignmentKey(bot, item) === id) : []);
    }).catch(() => { if (ticket === generation) draw([]); });
  }
  function draw(next: Receipt[]) {
    if (next.length === shown.length && next.every(({ item, id }, i) => shown[i]!.item === item && shown[i]!.id === id)) return;
    cards.empty();
    shown = next;
    let target: HTMLElement = cards;
    for (const [index, { item, id }] of next.entries()) {
      if (index === 1) {
        target = cards.createEl('details', { cls: 'tangrow-bot-details' });
        target.createEl('summary', { text: t('Earlier task results · {count}', { count: next.length - 1 }) });
      }
      const { patch, filed, collected: output } = item;
      const card = target.createDiv({ cls: 'tangrow-bot-card' });
      note(card, patch.path + ' · ' + (patch.line + 1));
      const current = () => shown === next && card.isConnected !== false && allowed() && service.list.includes(item)
        && assignmentKey(bot, item) === id;
      let checking = false;
      async function check() {
        if (checking || !current() || service.busy) return false;
        checking = true;
        try { return await visible()(item) && current() && !service.busy; }
        catch { return false; }
        finally { checking = false; }
      }
      async function undo(confirmed = () => true) {
        if (!await check() || !confirmed()) return;
        status.empty();
        try {
          if (filed) await service.unfile(item);
          else await service.undo(item);
        } catch {
          status.textContent = t('Check the task, access and destination again. A created note may remain.');
        }
        refresh();
      }
      if (!filed || !output) {
        note(card, patch.append ? t('Added to task overview') : '+ #' + patch.tag);
        if (patch.append) note(card, patch.after);
        button(card, t('Undo'), undo);
        continue;
      }
      note(card, t('Saved to vault') + ' · ' + filed);
      const review = button(card, t('Review undo'), async () => {
        if (review.disabled || !await check()) return;
        review.disabled = true;
        const preview = card.createDiv();
        note(preview, t('Restore the task and move the unchanged result to trash. The draft stays here.'));
        preview.createDiv().createEl('del', { text: '− ' + collected(patch, output) });
        preview.createDiv().createEl('ins', { text: '+ ' + patch.after });
        const actions = preview.createDiv({ cls: 'tangrow-bot-actions' });
        let cancelled = false;
        button(actions, t('Cancel'), () => {
          cancelled = true;
          preview.remove();
          review.disabled = false;
          review.focus();
        });
        button(actions, t('Undo collection'), () => undo(() => !cancelled && preview.isConnected !== false));
      });
    }
  }
  return refresh;
}

function memory(root: HTMLElement, bot: Bot, host: ViewHost, t: Translate, live: () => boolean) {
  const status = root.createDiv({ attr: { role: 'status' } });
  const cards = root.createDiv();
  let generation = 0;
  let busy = false;
  let shown: { page: MemoryPage; key: string; valid: () => boolean } | undefined;
  const warn = () => { status.textContent = t('Check access and the current note. Nothing else was changed.'); };
  function clear() {
    shown = undefined;
    cards.empty();
  }
  function refresh() {
    if (!live()) return;
    const ticket = ++generation;
    if (shown && !shown.valid()) clear();
    const scope = bot.memory?.scope?.();
    const source = scope?.inspect();
    if (!scope || !source || source.file === null) { clear(); status.empty(); return; }
    // A local association, an expired receipt or a completed retry can change
    // without a new file revision. Keep the current preview only for the same
    // authorized document, links and receipts.
    void bot.memory.page().then(page => {
      if (!live() || ticket !== generation) return;
      if (!page) return clear();
      const links = [...page.disconnects].filter(([, link]) => link.linked && link.sameProject?.() !== false);
      const valid = () => {
        const now = scope.inspect();
        return !!now && now.file === source.file && now.revision === source.revision && page.authorized()
          && links.every(([, link]) => link.sameProject?.() !== false);
      };
      if (!valid()) return clear();
      const key = JSON.stringify([page.history().map(r => [r.id, r.laterRule, !!r.edit]),
        links.map(([title, link]) => [title, link.synced, link.restore])]);
      if (shown?.key === key && shown.valid()) return;
      clear();
      shown = { page, key, valid };
      render(page, () => live() && shown?.page === page && valid());
    }).catch(() => { if (ticket === generation) clear(); });
  }

  function render(page: MemoryPage, current: () => boolean) {
    const apply = async (run: () => Promise<string | undefined>) => {
      if (busy || !current() || !page.authorized()) return;
      busy = true;
      cards.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button').forEach(el => { el.disabled = true; });
      status.empty();
      try {
        const message = await run();
        if (scopeActive()) {
          if (message) status.textContent = message;
          else warn();
        }
      } catch { if (scopeActive()) warn(); }
      finally { busy = false; clear(); refresh(); }
    };
    const scopeActive = () => live() && page.authorized();
    let target: HTMLElement = cards;
    // New automatic facts already have a contextual notice. Preserve manual
    // corrections even if the user kept a date. Project headings have their
    // own unlink confirmation, never a line-level Undo.
    const history = page.history().filter(({ edit }) => edit
      && (rules(edit.section) || edit.original && !edit.original.startsWith('## ')));
    for (const [index, item] of history.entries()) {
      if (index === 1) {
        target = cards.createEl('details', { cls: 'tangrow-bot-details' });
        target.createEl('summary', { text: t('Earlier memory changes') });
      }
      const receipt = memoryReceipt(target, item, host.language(), t, index, false);
      if (!receipt) continue;
      button(receipt.card, receipt.label, () => apply(async () =>
        await page.undo(item.id) ? t('Memory change undone.') : undefined));
    }
    for (const [title, link] of page.disconnects) {
      if (!link.linked || link.sameProject?.() === false) continue;
      const card = cards.createDiv({ cls: 'tangrow-bot-card' });
      note(card, title);
      note(card, link.synced ? t('The link syncs with the memory note.') : t('Only for this session. Recheck after reopening the vault.'));
      const open = button(card, t('Unlink'), () => {
        if (busy || !current() || open.disabled || link.sameProject?.() === false) return;
        open.disabled = true;
        const preview = card.createDiv({ attr: { tabindex: '-1' } });
        const review = unlinkPreview(preview, title, link, t);
        const actions = preview.createDiv({ cls: 'tangrow-bot-actions' });
        button(actions, t('Cancel'), () => { if (busy) return; preview.remove(); open.disabled = false; open.focus(); });
        button(actions, review.label, () => {
          if (open.disabled && preview.isConnected !== false && link.sameProject?.() !== false) return apply(review.apply);
        }, true);
        preview.focus();
      });
    }
  }
  return refresh;
}

export function mountMainReceipts(feed: HTMLElement, bot: Bot, host: ViewHost, t: Translate) {
  const root = feed.createDiv({ cls: 'tangrow-bot-write-receipts' });
  let released = false;
  const live = () => !released && root.isConnected !== false;
  const tasks = assignments(root, bot, host, t, live);
  const changes = memory(root, bot, host, t, live);
  let off: (() => void) | undefined;
  const piles = bot.piles;
  if (piles?.choice) {
    const slot = feed.createDiv();
    void import('./pile').then(({ mountMainReceipt }) => {
      if (released) return;
      // QuestionView already scrolled before this lazy import resolved.
      const atEnd = feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 1;
      off = mountMainReceipt(slot, piles, host.language);
      if (atEnd && slot.childElementCount) feed.scrollTop = feed.scrollHeight;
    });
  }
  const refresh = () => { tasks(); changes(); };
  refresh();
  return Object.assign(() => { released = true; off?.(); }, { refresh });
}
