import type { Bot } from '../entry';
import type { ViewHost } from '../host';
import type { MemoryPage } from '../memory';
import { rules } from '../../engine/memory-patch';
import { button, note } from './controls';
import type { Translate } from './labels';

export function memoryPage(body: HTMLElement, bot: Bot, host: ViewHost, t: Translate, manage: () => void,
  seed = '', done?: () => void) {
  body.addClass('tangrow-bot-memory');
  body.createEl('h3', { text: t('Memory') });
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
    content.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button').forEach(field => { field.disabled = disabled; });
  }
  const edits = new Map<string, string>();
  let pending = seed;
  const refresh = async () => {

    try {
      const page = await bot.memory.page();
      if (!body.isConnected) return;
      content.empty();
      if (!page) { note(content, t('Allow memory in read access before using it.')); return; }
      render(page);
    } catch { warn(); }
  };
  function render(page: MemoryPage) {
    if (!page.groups.length) note(content, t('Check the headings in the memory note.'));
    if (page.exists) button(content, t('Open memory note'), async () => {
      try { if (await bot.memory.page()) await host.revealSource(page.path); } catch { warn(); }
    });
    const preview = content.createDiv();
    function review(text: string | null, row?: { line: number; title: string; key: string }) {
      status.empty();
      preview.empty();
      const plan = page.preview(text, row);
      if (!plan) {
        note(preview, t('Check the line, duplicates and section limit. Use plain text only.'));
        return;
      }
      const card = preview.createDiv({ cls: 'tangrow-bot-card', attr: { tabindex: '-1' } });
      note(card, plan.path + ' · ' + plan.section);
      card.createEl('pre', { cls: 'tangrow-engine-diff', text: [plan.original && '− ' + plan.original,
        plan.replacement && '+ ' + plan.replacement].filter(Boolean).join('\n') });
      const bar = card.createDiv({ cls: 'tangrow-bot-actions' });
      button(bar, t('Cancel'), () => preview.empty());
      button(bar, t(row ? text === null ? 'Confirm deletion' : 'Confirm edit' : 'Remember'), async () => {
        lock(true);
        try {
          await plan.confirm();
          if (row) edits.delete(row.key);
          else { pending = ''; done?.(); }
          seed = '';
          status.textContent = t('Memory updated.');
          await refresh();
        } catch { warn(); }
        finally { lock(false); }
      }, true);
      card.focus();
    }
    const field = content.createEl('input', { attr: { type: 'text', 'aria-label': t('New preference') } });
    field.value = pending;
    field.addEventListener('input', () => { pending = field.value; seed = ''; preview.empty(); });
    button(content, t('Preview preference'), () => review(field.value));
    if (seed) review(seed);
    const latest = page.receipts[0];
    if (latest) {
      button(content, t('Undo latest memory change'), async () => {
        lock(true);
        try {
          if (!await page.undo(latest)) warn();
          else status.textContent = t('Memory change undone.');
          await refresh();
        } catch { warn(); }
        finally { lock(false); }
      });
      note(content, t('Undo before switching to a release build. It may discard this undo record.'));
    }
    note(content, t('Open a line to see its source, edit or delete it.'));
    for (const { title, start, end, rows } of page.groups) {
      const project = /^(项目|Project) · /u.test(title);
      const list = project ? content.createEl('details', { cls: 'tangrow-bot-details' }) : content.createDiv();
      const lines = rows.slice(start, end).filter(r => r.trim());
      list.createEl(project ? 'summary' : 'h4', { text: title + (project ? ' · ' + lines.length : '') });
      if (rules(title)) note(list, t('Your rules · {count} / 2000 characters. Approved requests keep the full text.',
        { count: lines.reduce((n, r) => n + [...r.trim()].length, 0) }));
      for (let line = start; line < end; line++) {
        const raw = rows[line]!.trimEnd();
        if (!raw.trim()) continue;
        const detail = list.createEl('details', { cls: 'tangrow-bot-details' });
        detail.createEl('summary', { text: raw.replace(/^- /u, '').replace(/[（(](?:你说的|我看到的|You said|I noticed).*$/u, '') });
        note(detail, raw);
        const day = /(?:你说的|我看到的|You said|I noticed).*?((?:\d{4}-)?\d\d-\d\d)[）)]\s*$/u.exec(raw)?.[1];
        if (day && !rules(title) && bot.grants?.log) button(detail, t('Open that day’s log'), () => openLog(day));
        const field = detail.createEl('input', { attr: { type: 'text', 'aria-label': t('Edit memory line') } });
        const key = JSON.stringify([title, raw, rows.slice(start, line).filter(r => r.trimEnd() === raw).length]);
        field.value = edits.get(key) ?? raw;
        field.addEventListener('input', () => { edits.set(key, field.value); preview.empty(); });
        const actions = detail.createDiv({ cls: 'tangrow-bot-actions' });
        button(actions, t('Preview edit'), () => review(field.value, { title, line, key }));
        button(actions, t('Delete entry'), () => review(null, { title, line, key }));
      }
    }
  }
  void refresh();
}
