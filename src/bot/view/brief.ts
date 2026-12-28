import { evidence } from './evidence';
import { followCard, projectCard, type FirstAction } from './follow-up';
import type { Bot } from '../entry';
import { button, note } from './controls';
import type { Translate } from './labels';

export function results(parent: HTMLElement, bot: Bot, t: Translate, consent: () => void, prepare: boolean, openMemory?: (day: string) => void, first?: FirstAction) {
  const briefs = bot.briefs;
  let expanded = false;
  let loading = true;
  let failed = false;
  async function refresh() {
    failed = false;
    try { await briefs.refresh(true); }
    catch { failed = true; }
    render();
  }
  let previous = '';
  let disposed = false;
  let visible = false;
  const visibility = new parent.ownerDocument.defaultView!.IntersectionObserver(entries => {
    visible = !!entries.at(-1)?.isIntersecting;
    seen();
  });
  let attempted: object | undefined;
  function seen() {
    if (!disposed && visible && !parent.ownerDocument.hidden && parent.getClientRects().length
      && parent.querySelector('h4') && briefs.unread && attempted !== briefs.unreadItem) {
      attempted = briefs.unreadItem;
      briefs.markRead();
    }
  }
  visibility.observe(parent);
  const doc = parent.ownerDocument;
  doc.addEventListener('visibilitychange', seen);

  function render() {
    if (disposed) return;
    const approved = briefs.approved;
    const connected = bot.authorized();
    const active = briefs.active;
    const busy = briefs.busy;
    const pending = bot.preview().loading;
    const page = pending ? undefined : briefs.page(expanded);
    const highlights = bot.followUps.highlights;
    const inBrief = new Set(page?.keys);
    const activeKeys = new Map(highlights.map(row => [JSON.stringify([row.path, row.line]), row]));
    const extra = highlights.filter(row => !inBrief.has(JSON.stringify([row.path, row.line])));
    const projects = bot.followUps.projects;
    const prior = approved && connected && page && bot.grants?.log ? bot.memory.previousLog() : undefined;
    const prepared = bot.delegate?.list.filter(d => d.preparation && d.state === 'returned') ?? [];
    const batch = page && briefs.factBatch;
    const recorded = bot.facts?.count(batch) ?? 0;
    const state = JSON.stringify([recorded, prepared.map(d => d.id), projects, highlights, prior, bot.grants?.log, approved, connected, active, busy, pending, loading, failed, page, expanded, bot.piles?.backlog, bot.piles?.screens.length]);
    if (state === previous) return;
    previous = state;
    parent.empty();
    parent.createEl('h3', { text: t('Results') });
    if (!approved || !connected) {
      note(parent, t('Review access before preparing a brief.'));
      button(parent, t('Manage read access'), consent);
      return;
    }
    if (loading || pending) {
      note(parent, t('Loading the task index…')).setAttribute('role', 'status');
      return;
    }
    if (page) {
      queueMicrotask(seen);
      if (bot.grants?.log) button(parent, t('Open today’s log'), async () => {
        if (!await bot.openLog().catch(() => false)) note(parent, t('No log available today.'));
      });
      parent.createEl('h4', { text: t('Today’s brief · {count} overdue', { count: page.overdue }) });
      if (prepared.length) {
        parent.createEl('strong', { text: t('Prepared for you') });
        for (const item of prepared) note(parent, item.goal + ' · ' + t('Draft ready · Please review'));
      }
      for (const [group, label] of [['urgent', 'Important'], ['ready', 'Ready for you'], ['later', 'Can wait']] as const) {
        const rows = page.visible.filter(task => task.group === group);
        if (!rows.length) continue;
        const card = parent.createDiv({ cls: 'tangrow-bot-card' });
        card.createEl('strong', { text: t(label) });
        for (const task of rows) {
          const label = task.duplicate ? t('Line {line} · {title}', { line: task.line + 1, title: task.title }) : task.raw;
          const link = button(card.createDiv(), label, async () => {
            try { await briefs.openOriginal(task.key, task.raw); }
            catch { render(); if (!disposed) note(parent, t('Could not open this task. Refresh the brief.')); }
          });
          link.title = t('Open original task');
          link.addClass('tangrow-brief-original');
          evidence(card, briefs, task, t);
          if (task.overdue) note(card, t('Overdue'));
          const match = activeKeys.get(task.key);
          if (match?.raw === task.raw) {
            const details = card.createEl('details');
            details.createEl('summary', { text: t('Follow-up') });
            details.addEventListener('toggle', () => {
              if (details.open && details.childElementCount === 1) followCard(details, bot.followUps, match, t, false, first);
            });
          }
          if (task.planToday) note(card, t('Suggested for today'));
        }
      }
      if (page.visible.some(task => task.duplicate)) {
        note(parent, t('Identical tasks in this note. Make the lines distinct before scheduling them.'));
      }
      if (page.planToday.length && !busy) {
        const review = button(parent, t('Review plans for today · {count}', { count: page.planToday.length }), async () => {
          if (disposed || review.disabled) return;
          review.disabled = true;
          try {
            if (briefs.page(true)?.consent === page.consent && await bot.planToday(page.day, page.planToday)) return;
          } catch { /* Report stale data and storage failures without exposing note contents. */ }
          if (!disposed) {
            review.disabled = false;
            note(parent, t('No change prepared. Check the task, date and access.')).setAttribute('role', 'alert');
          }
        });
      }
      if (page.hidden || expanded) {
        const label = expanded ? t('Collapse') : page.hiddenOverdue
          ? t('Show {count} more tasks · {overdue} overdue', { count: page.hidden, overdue: page.hiddenOverdue })
          : t('Show {count} more tasks', { count: page.hidden });
        const toggle = button(parent, label, () => {
          expanded = !expanded;
          render();
          parent.querySelector<HTMLElement>('[aria-expanded]')?.focus();
        });
        toggle.setAttribute('aria-expanded', String(expanded));
      }
      if (batch && recorded && openMemory) button(parent, t('Recorded on {day} · {count} · View memory', { day: batch.day, count: recorded }), () => openMemory(batch.day));
    } else if (!busy && !highlights.length && !projects.length && !bot.piles?.screens.length && !bot.piles?.backlog) note(parent, t('No results yet.'));
    if (extra.length) {
      const list = parent.createEl('details');
      list.createEl('summary', { text: t('Local follow-ups · {count}', { count: extra.length }) });
      let shown = 0;
      const more = button(list, t('Show more follow-ups'), () => append());
      function append() {
        for (const item of extra.slice(shown, shown + 5)) followCard(list, bot.followUps, item, t, false, first);
        shown += 5;
        list.appendChild(more);
        more.hidden = shown >= extra.length;
      }
      list.addEventListener('toggle', () => { if (list.open && !shown) append(); });
    }
    if (projects.length) {
      const list = parent.createEl('details');
      list.createEl('summary', { text: t('Projects without open tasks · {count}', { count: projects.length }) });
      for (const project of projects) projectCard(list, bot.followUps, project, t);
    }
    if (failed) note(parent, t('Could not prepare the brief. Check access and local storage.')).setAttribute('role', 'alert');
    if (!active) {
      note(parent, t('Automatic briefs are paused. You can still prepare one manually.'));
    }
    if (busy) note(parent, t('Preparing today’s brief…')).setAttribute('role', 'status');
    else {
      note(parent, t('Send task lines, project summaries and approved sources to your connection once. If logging is enabled, preparing a brief records a local event.'));
      button(parent, page ? t('Refresh brief') : t('Prepare today’s brief'), refresh, true);
    }
    if (prior) {
      const label = prior.yesterday ? t('Yesterday’s log · Open') : t('Previous log · {date} · Open', { date: prior.date.slice(5) });
      button(parent, label, async () => {
        if (!await bot.openLog(prior).catch(() => false) && !disposed) render();
      });
    }
  }

  bot.delegate?.addEventListener('change', render);
  briefs.addEventListener('change', render);
  bot.piles?.addEventListener('change', render);
  render();
  const requested = prepare && bot.authorized() && briefs.approved && !bot.preview().loading;
  void briefs.restore().catch(() => { failed = true; }).finally(() => {
    loading = false;
    if (requested && !disposed && !failed) void refresh();
    else render();
  });
  return { render, destroy() {
    disposed = true;
    visibility.disconnect();
    doc.removeEventListener('visibilitychange', seen);
    bot.delegate?.removeEventListener('change', render);
    briefs.removeEventListener('change', render);
    bot.piles?.removeEventListener('change', render);
  } };
}
