import { isSetting } from '../intent';
import type { Bot } from '../entry';
import type { ViewHost } from '../host';
import type { MemoryPage } from '../memory';
import { oversizedRules, rules } from '../../engine/memory-patch';
import { button, note } from './controls';
import type { Translate } from './labels';

export function memoryPage(body: HTMLElement, bot: Bot, host: ViewHost, t: Translate, manage: () => void,
  seed = '', done?: () => void, dayFilter?: string, showAll?: () => void, settled?: () => void) {
  body.addClass('tangrow-bot-memory');
  body.createEl('h3', { text: t('Memory') });
  if (dayFilter && showAll) button(body, t('Open memory'), showAll);
  const tools = body.createDiv({ cls: 'tangrow-bot-actions' });
  button(tools, t('Manage read access'), manage);
  const warn = () => { status.textContent = t('Check access and the current note. Nothing else was changed.'); };
  async function openLog(day?: string) {
    try {
      const path = await bot.memory.logPath(day);
      if (path) await host.revealSource(path);
      else status.textContent = t('No accessible log for that day.');
    } catch { warn(); }
  }
  if (bot.grants?.log) button(tools, t('Open today’s log'), () => openLog());
  if (bot.grants?.log) button(tools, t('Open log folder'), async () => { try { await bot.memory.folder(); } catch { warn(); } });
  const content = body.createDiv();
  const status = body.createDiv({ attr: { role: 'status' } });
  function lock(disabled: boolean) {
    busy = disabled;
    content.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button').forEach(field => { field.disabled = disabled; });
  }
  const edits = new Map<string, string>();
  let pending = seed;
  let busy = false;
  let mounted = false;
  const undoButtons: HTMLButtonElement[] = [];
  function changed() {
    const dirty = !!pending || !!edits.size;
    for (const control of undoButtons) control.disabled = busy || dirty;
    if (!dirty && !busy) settled?.();
  }
  const refresh = async () => {

    try {
      const page = await bot.memory.page();
      if (!body.isConnected) return;
      mounted = false;
      content.empty();
      undoButtons.length = 0;
      if (!page || dayFilter && !bot.grants?.log) { note(content, t('Allow memory in read access before using it.')); return; }
      render(page);
      mounted = true;
      changed();
    } catch { warn(); }
  };
  function render(page: MemoryPage) {
    if (!page.groups.length) note(content, t('Check the headings in the memory note.'));
    if (page.exists) button(content, t('Open memory note'), async () => {
      try { if ((await bot.memory.page())?.path === page.path) await host.revealSource(page.path); } catch { warn(); }
    });
    const preview = content.createDiv();
    function review(text: string | null, row?: { line: number; title: string; key: string }) {
      status.empty();
      preview.empty();
      if (text && isSetting(text)) { note(preview, t('Change this in Bot settings.')); return; }
      const plan = page.preview(text, row);
      if (!plan) {
        note(preview, !row && oversizedRules(page.groups)
          ? t('Your rules exceed 2,000 characters. The full text is still included. Shorten your rules before adding another preference.')
          : t('Check the line, duplicates and section limit. Use plain text only.'));
        return;
      }
      const card = preview.createDiv({ cls: 'tangrow-bot-card', attr: { tabindex: '-1' } });
      note(card, plan.path + ' · ' + plan.section);
      card.createEl('pre', { cls: 'tangrow-engine-diff', text: [plan.original && '− ' + plan.original,
        plan.replacement && '+ ' + plan.replacement].filter(Boolean).join('\n') });
      const bar = card.createDiv({ cls: 'tangrow-bot-actions' });
      button(bar, t('Cancel'), () => preview.empty());
      button(bar, t(row ? text === null ? 'Confirm deletion' : 'Confirm edit' : 'Remember'), async () => {
        if (busy || !body.isConnected || dayFilter && !bot.grants?.log) return;
        lock(true);
        try {
          await plan.confirm();
          if (row) edits.delete(row.key);
          else { pending = ''; done?.(); }
          seed = '';
          status.textContent = t('Memory updated.');
          await refresh();
        } catch { warn(); }
        finally { lock(false); changed(); }
      }, true);
      card.focus();
    }
    if (!dayFilter) {
      const field = content.createEl('input', { attr: { type: 'text', 'aria-label': t('New preference') } });
      field.value = pending;
      field.addEventListener('input', () => { pending = field.value; seed = ''; preview.empty(); changed(); });
      button(content, t('Preview preference'), () => review(field.value));
      button(content, t('Discard draft'), () => { field.value = pending = seed = ''; preview.empty(); changed(); });
      if (seed) review(seed);
      const history = page.receipts.length > 1 ? content.createEl('details') : undefined;
      history?.createEl('summary', { text: t('Earlier memory changes') });
      page.receipts.forEach((id, index) => {
        const when = page.time(id);
        const label = !index ? t('Undo latest memory change') : t('Undo earlier memory change · {number}', { number: index + 1 })
          + (when ? ' · ' + new Date(when).toLocaleString(host.language()) : '');
        undoButtons.push(button(index ? history! : content, label, async () => {
          if (busy || edits.size || pending || !body.isConnected) return;
          lock(true);
          try {
            if (!await page.undo(id)) warn();
            else status.textContent = t('Memory change undone.');
            await refresh();
          } catch { warn(); }
          finally { lock(false); changed(); }
        }));
      });
      if (page.receipts.length) note(content, t('Undo before switching to a release build. It may discard this undo record.'));
    }
    if (dayFilter) note(content, t('Review memory from {date}', { date: dayFilter }));
    note(content, t('Open a line to see its source, edit or delete it.'));
    const unmatched = new Set(edits.keys());
    for (const { title, start, end, rows } of page.groups) {
      const inReview = (raw: string) => !dayFilter || !rules(title) && /(?:你说的|我看到的|You said|I noticed).*?(\d{4}-\d\d-\d\d)[）)]\s*$/u.exec(raw)?.[1] === dayFilter;
      if (dayFilter && !rows.slice(start, end).some(inReview)) continue;
      const project = /^(项目|Project) · /u.test(title);
      const list = project ? content.createEl('details', { cls: 'tangrow-bot-details' }) : content.createDiv();
      const lines = rows.slice(start, end).filter(r => r.trim() && inReview(r));
      list.createEl(project ? 'summary' : 'h4', { text: title + (project ? ' · ' + lines.length : '') });
      if (rules(title)) note(list, t('Your rules · {count} / 2000 characters. Approved requests keep the full text.',
        { count: lines.reduce((n, r) => n + [...r.trim()].length, 0) }));
      for (let line = start; line < end; line++) {
        const raw = rows[line]!.trimEnd();
        if (!raw.trim() || !inReview(raw)) continue;
        const detail = list.createEl('details', { cls: 'tangrow-bot-details' });
        detail.createEl('summary', { text: raw.replace(/^- /u, '').replace(/[（(](?:你说的|我看到的|You said|I noticed).*$/u, '') });
        note(detail, raw);
        const day = /(?:你说的|我看到的|You said|I noticed).*?((?:\d{4}-)?\d\d-\d\d)[）)]\s*$/u.exec(raw)?.[1];
        if (day && !rules(title) && bot.grants?.log) button(detail, t('Open that day’s log'), () => openLog(day));
        const field = detail.createEl('input', { attr: { type: 'text', 'aria-label': t('Edit memory line') } });
        const key = JSON.stringify([title, raw, rows.slice(start, line).filter(r => r.trimEnd() === raw).length]);
        unmatched.delete(key);
        field.value = edits.get(key) ?? raw;
        detail.open = edits.has(key);
        field.addEventListener('input', () => {
          if (field.value === raw) edits.delete(key);
          else edits.set(key, field.value);
          preview.empty();
          changed();
        });
        const actions = detail.createDiv({ cls: 'tangrow-bot-actions' });
        button(actions, t('Discard edit'), () => { field.value = raw; edits.delete(key); preview.empty(); changed(); });
        button(actions, t('Preview edit'), () => review(field.value, { title, line, key }));
        button(actions, t('Delete entry'), () => review(null, { title, line, key }));
      }
    }
    // Never attach unmatched drafts to a different row. Leave a copy the
    // user can recover or discard, even when duplicate ordinals changed.
    for (const key of unmatched) {
      const draft = content.createDiv();
      note(draft, t('The original line changed. Copy your draft before discarding it.'));
      draft.createEl('pre', { text: edits.get(key)! });
      button(draft, t('Discard edit'), () => {
        edits.delete(key);
        draft.empty();
        changed();
      });
    }
  }
  void refresh();
  return () => {
    if (!busy && (!mounted || !pending && !edits.size)) return false;
    status.textContent = t('Finish or discard your edits before leaving.');
    return true;
  };
}
