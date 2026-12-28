import { isSetting } from '../intent';
import type { Bot } from '../entry';
import type { ViewHost } from '../host';
import { sourceDate, type MemoryPage, type MemoryReceipt } from '../memory';
import { oversizedRules, rules } from '../../engine/memory-patch';
import { button, check, note } from './controls';
import type { Translate } from './labels';

export { journalNotice } from './journal-notice';

export function memoryPage(body: HTMLElement, bot: Bot, host: ViewHost, t: Translate, manage: () => void,
  seed = '', done?: () => void, dayFilter?: string, showAll?: () => void, settled?: () => void, closeReview?: () => void) {
  body.addClass('tangrow-bot-memory');
  body.createEl('h3', { text: t('Memory') });
  const tools = body.createDiv({ cls: 'tangrow-bot-actions' });
  const needsReview = bot.grants?.memory && !bot.access(false);
  button(tools, needsReview ? t('Review access again') : t('Manage read access'), manage);
  const warn = () => { if (checkAccess()) status.textContent = t('Check access and the current note. Nothing else was changed.'); };
  async function openLog(day?: string, page?: MemoryPage) {
    if (!body.isConnected || page && !current(page)) return;
    const sameSource = () => !page || !dayFilter || scope?.inspect()?.revision === loadedRevision;
    try {
      const path = sameSource() && await bot.memory.logPath(day, page && dayFilter);
      if (!body.isConnected || page && !current(page)) return;
      if (path && sameSource()) await host.revealSource(path);
      else if (checkAccess()) status.textContent = t('No accessible log for that day.');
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
  const recent = new Set<string>();
  const scope = bot.memory.scope(dayFilter);
  // The source question remains a draft until its entries are saved.
  let pending = scope ? seed : '';
  let partial: { saved: number; total: number } | undefined;
  let busy = false;
  let mounted: MemoryPage | 'hidden' | undefined;
  type ProjectReview = { opener: HTMLButtonElement; sameProject?(): boolean };
  let approval: { card: HTMLElement; project?: ProjectReview } | undefined;
  let loadedFile: object | null | undefined;
  let failedDraft: { id: string; key?: string; value: string; file: typeof loadedFile } | undefined;
  let loadedRevision: string | undefined;
  let retryDate = false;
  let reading = false;
  let generation = 0;
  const cleanOnly: HTMLButtonElement[] = [];
  const dirty = () => !!pending || !!edits.size;
  function complete(id: string, key?: string) {
    if (key) { edits.delete(key); recent.add(id); }
    else { pending = ''; partial = undefined; done?.(); }
    seed = '';
    failedDraft = undefined;
  }
  function hide() {
    const ticket = ++generation;
    mounted = 'hidden';
    loadedFile = undefined;
    approval = undefined;
    reading = false;
    content.empty();
    status.empty();
    cleanOnly.length = 0;
    recent.clear();
    seed = '';
    if (needsReview) note(content, t('Pending reconfirmation. Review access before editing memory.'));
    if (!dirty()) {
      failedDraft = undefined;
      if (!needsReview) note(content, dayFilter ? t('Allow memory and log access to review that day.') : t('Allow memory in read access before using it.'));
      return;
    }
    note(content, t('Unsaved edits are hidden until the original memory note is accessible again with the same permission.'));
    button(content, t('Discard all unsaved edits'), () => {
      if (busy || ticket !== generation || !body.isConnected) return;
      edits.clear();
      pending = '';
      failedDraft = undefined;
      partial = undefined;
      hide();
      changed();
    }).disabled = busy;
  }
  function access() {
    if (!body.isConnected) return;
    const state = scope?.inspect();
    if (state && (!dayFilter || bot.grants?.log)) {
      if (mounted && mounted !== 'hidden' && state.file !== loadedFile && (!busy || mounted.exists)) hide();
      return state;
    }
    if (mounted !== 'hidden' || reading) hide();
  }
  function idle() {
    const field = body.ownerDocument?.activeElement;
    return !busy && !dirty() && !approval && !(field?.tagName === 'INPUT' && body.contains(field));
  }
  function checkAccess() {
    const state = access();
    if (!state) return false;
    const revised = state.revision !== loadedRevision;
    const moved = !busy && approval?.project?.sameProject?.() === false;
    if (!busy && approval?.project && (revised || moved)) {
      approval.card.remove();
      approval = undefined;
      syncActions();
      status.textContent = t('Project or access changed.');
    }
    if (!reading && !busy) {
      if (mounted === 'hidden') void refresh();
      else if ((revised || moved || retryDate) && idle()) void refresh(undefined, true);
    }
    return true;
  }
  function current(page: MemoryPage) {
    return !!access() && mounted === page;
  }
  function syncActions() {
    for (const control of cleanOnly) control.disabled = busy || dirty() || !!approval;
  }
  function changed() {
    syncActions();
    if (!dirty() && !busy) {
      settled?.();
      if (mounted && mounted !== 'hidden' && !reading) checkAccess();
    }
  }
  async function refresh(focus?: string, passive = false) {
    const before = access();
    if (!before) return;
    const ticket = ++generation;
    reading = true;
    try {
      const page = await bot.memory.page(dayFilter);
      if (ticket !== generation) return;
      const after = access();
      if (!after) return;
      if (before.file !== after.file) return refresh(focus);
      if (passive && !idle()) return;
      if (before.revision !== after.revision) return refresh(focus, passive);
      if (!page || page.path !== scope?.path) { hide(); return; }
      if (mounted === 'hidden') status.empty();
      retryDate = page.dateUnavailable && (loadedFile !== after.file || loadedRevision !== after.revision);
      mounted = page;
      loadedFile = after.file;
      loadedRevision = after.revision;
      approval = undefined;
      content.empty();
      cleanOnly.length = 0;
      render(page, focus);
      changed();
    } catch {
      if (ticket !== generation || !body.isConnected) return;
      const after = access();
      if (!after) return;
      if (before.file !== after.file) return refresh(focus);
      hide();
      status.textContent = t('Check access and the current note. Nothing else was changed.');
    } finally {
      if (ticket === generation) reading = false;
    }
  }
  function render(page: MemoryPage, focus?: string) {
    const history = page.history();
    const inline = history.filter(item => recent.has(item.id) && item.edit);
    function receipt(parent: HTMLElement, { id, edit, time, laterRule }: MemoryReceipt, index?: number, failed = false) {
      const date = time && new Date(time).toLocaleString(host.language?.());
      const title = [edit?.section, date].filter(Boolean).join(' · ');
      const card = parent.createDiv({ cls: 'tangrow-bot-memory-change', attr: { role: 'group', 'aria-label': title, tabindex: '-1' } });
      card.createEl('strong', { text: title });
      if (edit?.original) card.createEl('del', { text: '− ' + edit.original });
      if (edit?.replacement) card.createEl('ins', { text: '+ ' + edit.replacement });
      if (failed) {
        note(card, t('This memory change was not saved. Check the original line before retrying.'));
        button(card, t('Retry memory change'), async () => {
          if (busy || !current(page)) return;
          const draft = failedDraft?.id === id && failedDraft.file === loadedFile ? failedDraft : undefined;
          const same = draft && (draft.key ? !pending && edits.size === 1 && edits.get(draft.key) === draft.value
            : !edits.size && pending === draft.value);
          if (approval || dirty() && !same) {
            status.textContent = t('Finish or discard your edits before retrying.');
            return;
          }
          lock(true);
          try {
            const saved = await page.retry(id).catch(() => false);
            if (!body.isConnected || !scope?.active()) return;
            if (saved && same) complete(id, draft.key);
            if (!current(page)) return;
            if (saved) status.textContent = t('Memory updated.');
            else warn();
            await refresh(saved ? id : undefined);
          } finally { lock(false); if (checkAccess()) changed(); }
        });
        return;
      }
      if (laterRule) {
        note(card, t('Undo newer rules first to keep the original line numbers.'));
        return;
      }
      const label = index === undefined ? edit?.replacement ? t('Undo edit') : t('Put back')
        : index === 0 ? t('Undo latest memory change') : t('Undo earlier memory change · {number}', { number: index + 1 });
      cleanOnly.push(button(card, label, async () => {
        if (busy || dirty() || !current(page)) return;
        lock(true);
        try {
          const undone = await page.undo(id);
          if (!current(page)) return;
          if (!undone) warn();
          else status.textContent = t('Memory change undone.');
          await refresh();
        } catch { warn(); }
        finally { lock(false); if (checkAccess()) changed(); }
      }));
      if (focus === id) card.focus();
    }
    if (!page.groups.length) note(content, t('Check the headings in the memory note.'));
    if (page.exists) button(content, t('Open memory note'), async () => {
      if (!current(page)) return;
      try { if ((await bot.memory.page())?.path === page.path && current(page)) await host.revealSource(page.path); } catch { warn(); }
    });
    const preview = content.createDiv();
    function cancel() {
      if (approval) {
        approval = undefined;
        syncActions();
      }
      preview.empty();
    }
    function confirmAction(card: HTMLElement, label: string, apply: () => Promise<void>, project?: ProjectReview) {
      approval = { card, project };
      syncActions();
      const bar = card.createDiv({ cls: 'tangrow-bot-actions' });
      button(bar, t('Cancel'), () => {
        if (busy || approval?.card !== card || !current(page)) return;
        cancel();
        changed();
        project?.opener.focus();
      });
      button(bar, label, async () => {
        if (busy || approval?.card !== card || !current(page)) return;
        if (project && (!checkAccess() || approval?.card !== card)) return;
        lock(true);
        try { await apply(); }
        catch { warn(); }
        finally { lock(false); if (checkAccess()) changed(); }
      }, true);
      card.focus();
    }
    function projectLink(parent: HTMLElement, title: string) {
      const link = page.disconnects?.get(title);
      if (!link || !link.linked && !link.restore) return;
      const open = button(parent, link.linked ? t('Unlink') : t('Undo adding the project ID'), () => {
        if (busy || dirty() || approval || !current(page)) return;
        status.empty();
        cancel();
        const card = preview.createDiv({ cls: 'tangrow-bot-card', attr: { tabindex: '-1' } });
        card.createEl('strong', { text: title });
        let restore = !link.linked;
        if (link.linked) {
          note(card, t('Bot will stop using this section and its matching log entries. The heading and memory entries stay in the note.'));
          note(card, link.synced ? t('This change syncs with the memory note.') : t('This affects only the current session.'));
          if (link.restore) check(card, t('Also remove the project ID added to {path}', { path: link.restore }),
            false, checked => { restore = checked; });
        } else if (link.restore) {
          note(card, t('Remove the added project ID and restore {path} without linking any memory.', { path: link.restore }));
        }
        confirmAction(card, link.linked ? t('Confirm unlink') : t('Confirm ID removal'), async () => {
          if (dirty()) return;
          const result = await link.disconnect(restore).catch(() => 'check');
          if (!current(page)) return;
          if (result === 'check') status.textContent = t('Check the project note and Bot memory to see what changed.');
          else if (result === 'retained') status.textContent = t('Project memory unlinked. The project ID was kept.');
          else if (!result) warn();
          else if (!link.linked) status.textContent = t('Project note restored.');
          else status.textContent = restore ? t('Project memory unlinked and project note restored.') : t('Project memory unlinked.');
          await refresh();
        }, { opener: open, sameProject: link.sameProject });
        checkAccess();
      });
      cleanOnly.push(open);
    }
    function editField(field: HTMLInputElement, initial: string, update: (value: string) => void) {
      function change(discard: boolean) {
        if (busy || !current(page)) return;
        if (discard) field.value = initial;
        update(field.value);
        cancel();
        changed();
      }
      field.addEventListener('input', () => change(false));
      return () => change(true);
    }
    function review(text: string | null, row?: { line: number; title: string; key: string }) {
      if (busy || !current(page)) return;
      status.empty();
      cancel();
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
      confirmAction(card, t(row ? text === null ? 'Confirm deletion' : 'Confirm edit' : 'Remember'), async () => {
        const id = await plan.confirm().catch(() => undefined);
        if (!id) {
          if (!current(page)) return;
          seed = '';
          warn();
          await refresh();
          if (text && mounted && mounted !== 'hidden') {
            const failed = mounted.failures().find(({ id, edit }) => edit?.section === plan.section
              && edit.original === plan.original && edit.replacement === plan.replacement
              && (!row || edit.line === row.line) && !page.failures().some(item => item.id === id));
            if (failed && page.authorized()) failedDraft = { id: failed.id, key: row?.key, value: row ? text : pending, file: loadedFile };
          }
          return;
        }
        if (!body.isConnected || !scope?.active()) return;
        complete(id, row?.key);
        if (!current(page)) { hide(); return; }
        status.textContent = t('Memory updated.');
        await refresh(id);
      });
    }
    for (const item of page.failures()) receipt(content, item, undefined, true);
    if (!dayFilter) {
      const form = content.createDiv();
      const split = (text: string) => text.split(/\r\n?|[\n\u2028\u2029]/u).filter(line => line.trim());
      function reviewDraft(lines: string[]) {
        if (busy || !current(page)) return;
        if (lines.length <= 1) return review(lines[0] ?? '');
        status.empty();
        cancel();
        if (lines.some(isSetting)) { note(preview, t('Change this in Bot settings.')); return; }
        if (lines.length > page.batchLimit) {
          note(preview, t('Preview up to {limit} lines at a time.', { limit: page.batchLimit }));
          return;
        }
        const batch = page.previewMany(lines);
        if (!batch) {
          note(preview, oversizedRules(page.groups)
            ? t('Your rules exceed 2,000 characters. The full text is still included. Shorten your rules before adding another preference.')
            : t('Check the line, duplicates and section limit. Use plain text only.'));
          return;
        }
        const card = preview.createDiv({ cls: 'tangrow-bot-card', attr: { tabindex: '-1' } });
        note(card, page.path + ' · ' + batch.section);
        note(card, t('Save line by line. A conflict stops the rest. Undo the newest line first.'));
        for (const line of batch.additions) card.createEl('pre', { cls: 'tangrow-engine-diff', text: '+ ' + line });
        confirmAction(card, t('Remember'), async () => {
          const saved = await batch.confirm();
          if (!body.isConnected || !scope?.active()) return;
          seed = '';
          pending = lines.slice(saved.length).join('\n');
          // Metadata can be missing while the first line is indexed. Keep only
          // counts across the hidden state, and report them beside the draft.
          partial = pending ? { saved: saved.length, total: lines.length } : undefined;
          if (!pending) done?.();
          if (!current(page)) return;
          if (!pending) status.textContent = t('Memory updated.');
          await refresh(saved.at(-1));
        });
      }
      function draftFields() {
        form.empty();
        const alert = pending && partial
          ? note(form, t('Confirmed {saved} of {total} saved. Check the next line in the note before trying again.', partial))
          : undefined;
        alert?.setAttribute('role', 'status');
        const entries = split(pending);
        if (!entries.length) entries.push('');
        const update = () => {
          partial = undefined;
          alert?.remove();
          seed = '';
          pending = entries.join('\n');
        };
        function replace(index: number, lines: string[]) {
          if (busy || !current(page)) return;
          entries.splice(index, 1, ...lines);
          update();
          cancel();
          draftFields();
          const fields = form.querySelectorAll('input');
          fields[Math.min(index, fields.length - 1)]?.focus();
          changed();
        }
        for (const [i, entry] of entries.entries()) {
          const row = entries.length === 1 ? form : form.createDiv({ attr: {
            role: 'group', 'aria-label': t('Draft line {line}', { line: i + 1 })
          } });
          const field = row.createEl('input', { attr: { type: 'text', 'aria-label': t('New preference') } });
          field.value = entry;
          editField(field, '', value => { entries[i] = value; update(); });
          // A single-line HTML input silently joins lines when pasting.
          field.addEventListener('paste', e => {
            const text = e.clipboardData?.getData('text/plain');
            if (!text || !/[\r\n\u2028\u2029]/u.test(text)) return;
            e.preventDefault();
            replace(i, split(field.value.slice(0, field.selectionStart ?? 0) + text + field.value.slice(field.selectionEnd ?? 0)));
          });
          if (entries.length > 1) button(row, t('Remove this draft line'), () => replace(i, []));
        }
        const controls = form.createDiv({ cls: 'tangrow-bot-actions' });
        button(controls, t('Preview preference'), () => reviewDraft(entries));
        button(controls, t('Discard draft'), () => {
          if (busy || !current(page)) return;
          pending = seed = '';
          partial = undefined;
          cancel();
          draftFields();
          changed();
        });
      }
      draftFields();
      if (seed) reviewDraft(split(seed));
      let earlier: HTMLDetailsElement | undefined;
      for (const [index, item] of history.entries()) {
        if (recent.has(item.id) && item.edit) continue;
        if (index && !earlier) {
          earlier = content.createEl('details', { cls: 'tangrow-bot-details' });
          earlier.createEl('summary', { text: t('Earlier memory changes') });
        }
        receipt(earlier ?? content, item, index);
      }
      if (page.receipts.length) note(content, t('Undo before switching to a release build. It may discard this undo record.'));
    }
    if (dayFilter) {
      note(content, t('Review memory from {date}', { date: dayFilter }));
      if (page.dateUnavailable) cleanOnly.push(button(content, t('Recheck dates without a year'), () => {
        if (!reading && current(page) && idle()) void refresh(undefined, true);
      }));
      note(content, t('Editing or deleting an entry changes only that line in Bot memory.'));
    }
    else note(content, t('Open a line to see its source, edit or delete it.'));
    const totals = dayFilter || !page.groups.length ? undefined : note(content, '');
    let defined = 0;
    let recorded = 0;
    const unmatched = new Set(edits.keys());
    for (const { title, start, end, rows } of page.groups) {
      const inReview = (raw: string) => !dayFilter || page.recordedOn(title, raw);
      const updates = inline.filter(item => item.edit?.section === title);
      if (dayFilter && !updates.length && !rows.slice(start, end).some(inReview)) continue;
      const project = /^(项目|Project) · /u.test(title);
      const list = project && !dayFilter ? content.createEl('details', { cls: 'tangrow-bot-details' }) : content.createDiv();
      const lines = rows.slice(start, end).filter(r => r.trim() && inReview(r));
      if (rules(title)) defined += lines.length;
      else recorded += lines.length;
      const pendingProject = !dayFilter && page.unconfirmed?.get(title);
      list.createEl(project && !dayFilter ? 'summary' : 'h4', { text: title + (project ? ' · ' + lines.length : '')
        + (pendingProject ? ' · ' + t('Review needed') : '') });
      if (pendingProject) {
        note(list, t('Check the entries below before using this section for {path}. Earlier project logs stay private.', { path: pendingProject.path }));
        if (pendingProject.identify) note(list, t('This adds a tangrow_id to {path} and saves the link in Bot memory.', { path: pendingProject.identify }));
        else note(list, pendingProject.synced ? t('The link syncs with the memory note.') : t('Only for this session. Recheck after reopening the vault.'));
        cleanOnly.push(button(list, t('Use this memory for this project'), async () => {
          if (busy || dirty() || approval || !current(page)) return;
          lock(true);
          try {
            const result = await pendingProject.confirm();
            if (!current(page)) return;
            if (result === true) status.textContent = t('Project memory confirmed.');
            else if (result === 'check') status.textContent = t('Check the project note and memory. If the ID was saved, retrying will reuse it.');
            else warn();
            await refresh();
          } catch { warn(); }
          finally { lock(false); if (checkAccess()) changed(); }
        }));
      }
      if (project && !dayFilter) projectLink(list, title);
      if (updates.length && 'open' in list) list.open = true;
      if (rules(title)) note(list, t('Your rules · {count} / 2000 characters. Approved requests keep the full text.',
        { count: lines.reduce((n, r) => n + [...r.trim()].length, 0) }));
      for (let line = start; line <= end; line++) {
        for (const item of updates) {
          if (Math.min(end, Math.max(start, item.edit!.line)) === line) receipt(list, item);
        }
        if (line === end) break;
        const raw = rows[line]!.trimEnd();
        if (!raw.trim() || !inReview(raw)) continue;
        const detail = list.createEl('details', { cls: 'tangrow-bot-details' });
        detail.createEl('summary', { text: raw.replace(/^- /u, '').replace(/[（(](?:你说的|我看到的|You said|I noticed).*$/u, '') });
        note(detail, raw);
        const day = sourceDate(title, raw);
        if (day && bot.grants?.log) button(detail, t('Open that day’s log'), () => openLog(day, page));
        const field = detail.createEl('input', { attr: { type: 'text', 'aria-label': t('Edit memory line') } });
        const key = JSON.stringify([title, raw, rows.slice(start, line).filter(r => r.trimEnd() === raw).length]);
        unmatched.delete(key);
        field.value = edits.get(key) ?? raw;
        detail.open = !!dayFilter || edits.has(key);
        if (edits.has(key) && 'open' in list) list.open = true;
        const discard = editField(field, raw, value => {
          if (value === raw) edits.delete(key);
          else edits.set(key, value);
        });
        const actions = detail.createDiv({ cls: 'tangrow-bot-actions' });
        button(actions, t('Discard edit'), discard);
        button(actions, t('Preview edit'), () => review(field.value, { title, line, key }));
        button(actions, t('Delete entry'), () => review(null, { title, line, key }));
      }
    }
    if (totals) totals.textContent = t('Your rules · {rules} · Recorded · {count}', { rules: defined, count: recorded });
    // Never attach unmatched drafts to a different row. Leave a copy the
    // user can recover or discard, even when duplicate ordinals changed.
    for (const key of unmatched) {
      const draft = content.createDiv();
      note(draft, t('The original line changed. Copy your draft before discarding it.'));
      draft.createEl('pre', { text: edits.get(key)! });
      button(draft, t('Discard edit'), () => {
        if (busy || !current(page)) return;
        edits.delete(key);
        draft.empty();
        changed();
      });
    }
    if (dayFilter) {
      const actions = content.createDiv({ cls: 'tangrow-bot-actions' });
      if (showAll) cleanOnly.push(button(actions, t('Open memory'), () => { if (current(page)) showAll(); }));
      if (closeReview) cleanOnly.push(button(actions, t('Looks good'), () => { if (current(page)) closeReview(); }, true));
    }
  }
  void refresh();
  return Object.assign(() => {
    if (!busy && !dirty()) return false;
    status.textContent = t('Finish or discard your edits before leaving.');
    return true;
  }, { checkAccess, dayFilter });
}
