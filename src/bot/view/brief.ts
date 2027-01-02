import { whenSeen } from './trial-visible';
import { trackBriefUndo } from './brief-undo';
import { MODEL_TIMEOUT_MESSAGE, ProviderError } from '../../engine/providers/types';
import { dayKey } from '../../model';
import { BLOCK_ID } from '../../task-edit';
import { parseTaskDisplay } from '../../task-display';
import { openTaskLabel } from '../../task-tools';
import { currentSuggestion, type BriefPage, type BriefStart, type LocalProject } from '../brief';
import type { ViewHost } from '../host';
import { taskKey } from '../setup';
import { localNotes, readyAt, unfinishedBrief } from './brief-status';
import { evidence } from './evidence';
import { firstCard } from './first';
import { followCard, projectCard, type FirstAction } from './follow-up';
import { briefAnswer, taskStatus } from './tomorrow';
import { scheduleTaskExpiry } from './tasks';
import type { Bot } from '../entry';
import { button, note } from './controls';
import { briefMemory, todayLogButton, type DateRetry } from './brief-memory';
import type { Translate } from './labels';

type Task = BriefPage['visible'][number];
export interface BriefNavigation {
  see(): void;
  start(selected: BriefStart): void;
  pile(): void;
}

function title(task: Task, t: Translate) {
  const name = BLOCK_ID.test(task.raw) ? task.title.replace(BLOCK_ID, '') || task.title : task.title;
  return task.duplicate ? t('Line {line} · {title}', { line: task.line + 1, title: name }) : name;
}

function dates(task: Task, t: Translate) {
  return [
    task.planned ? t('Planned for {date}', { date: task.planned }) : t('Unscheduled'),
    task.due ? t('Due {date}', { date: task.due }) : t('No deadline'),
    task.overdue && t('Overdue')
  ].filter(Boolean).join(' · ');
}

function sourceLink(parent: HTMLElement, bot: Bot, task: Task, t: Translate) {
  const link = button(parent, title(task, t), async () => {
    try { await bot.briefs.openOriginal(task.key, task.raw); }
    catch { note(parent, t('Could not open this task. Refresh the brief.')).setAttribute('role', 'alert'); }
  });
  link.title = t('Open original task');
  link.addClass('tangrow-brief-original');
  note(parent, dates(task, t));
}

function planButton(parent: HTMLElement, label: string, t: Translate, submit: () => Promise<string | null>, primary = false) {
  const review = button(parent, label, async () => {
    if (review.disabled || !review.isConnected) return;
    review.disabled = true;
    if (await submit().catch(() => null)) return;
    review.disabled = false;
    note(parent, t('No change prepared. Check the task, date and access.')).setAttribute('role', 'alert');
  }, primary);
}

export function mainBrief(parent: HTMLElement, bot: Bot, host: ViewHost, t: Translate, nav: BriefNavigation) {
  let previous = '';
  return () => {
    const page = bot.authorized() ? bot.briefs.page(false) : undefined;
    const task = page?.suggested;
    const pile = bot.piles?.screens.some(s => s.pile.available);
    const state = JSON.stringify([page?.day, page?.preparedAt, page?.consent, page?.urgent, page?.planToday.length, task, pile]);
    if (previous === state) return page;
    previous = state;
    parent.empty();
    if (page) {
      note(parent, readyAt(page, t));
      const morning = page.preparedAt === undefined || new Date(page.preparedAt).getHours() < 12;
      const greeting = page.urgent ? t(morning ? 'Morning. You have {count} important items today.' : 'You have {count} important items today.', { count: page.urgent }) : t(morning ? 'Morning. Your brief is ready.' : 'Your brief is ready.');
      const text = page.planToday.length ? [greeting, t('I’ve picked out what to plan for today.')].join(host.language() === 'en' ? ' ' : '') : greeting;
      parent.createDiv({ cls: 'tangrow-bot-bubble', text });
      if (task) {
        const card = parent.createDiv({ cls: 'tangrow-bot-card tangrow-bot-suggestion' });
        const heading = card.createDiv();
        host.setIcon(heading.createSpan({ attr: { 'aria-hidden': 'true' } }), 'sparkles');
        heading.createEl('strong', { text: t('Start with {name}', { name: title(task, t) }) });
        note(card, dates(task, t));
        const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
        button(actions, t('See brief'), nav.see);
        const { day, consent, preparedAt } = page;
        button(actions, t('Start'), () => nav.start({ day, consent, preparedAt, key: task.key, raw: task.raw }), true);
      } else button(parent, t('See brief'), nav.see);
    }
    if (pile) button(parent, t('Go through yesterday’s notes'), nav.pile);
    return page;
  };
}

export function startBriefTask(parent: HTMLElement, bot: Bot, t: Translate, selected: BriefStart, see: () => void) {
  let previous = '';
  return () => {
    const task = bot.authorized() ? currentSuggestion(bot.briefs.page(false), selected) : undefined;
    const first = task && bot.relays?.firstFor().find(item => taskKey(item.row) === task.key && item.row.original === task.raw);
    const state = JSON.stringify([task, first, bot.briefs.busy]);
    if (previous === state) return;
    previous = state;
    parent.empty();
    if (task) {
      const card = parent.createDiv({ cls: 'tangrow-bot-card tangrow-bot-start' });
      sourceLink(card, bot, task, t);
      card.createEl('pre', { text: task.raw });
      if (task.planned !== selected.day && !bot.briefs.busy) {
        note(card, t('Review the plan before applying. The deadline stays the same.'));
        planButton(card, t('Plan for today'), t, () => bot.planSuggested(selected), true);
      }
    } else note(parent, t('The task is no longer available.')).setAttribute('role', 'status');
    button(parent, t('See brief'), see);
    if (first) firstCard(parent, bot.relays, first, t, true);
  };
}

function preparedDrafts(bot: Bot, page: BriefPage) {
  const visible = new Map(page.visible.map(task => [task.key, task]));
  const inline = new Map<string, number | undefined>();
  const separate: { goal: string; returnedAt?: number }[] = [];
  for (const draft of bot.delegate?.list ?? []) {
    if (!draft.preparation || draft.state !== 'returned') continue;
    const task = visible.get(taskKey(draft.patch));
    if (task && !inline.has(task.key) && task.raw === (draft.scheduled ?? draft.patch.after)) inline.set(task.key, draft.returnedAt);
    else separate.push({ goal: draft.goal, returnedAt: draft.returnedAt });
  }
  return { inline, separate };
}

export function results(parent: HTMLElement, bot: Bot, t: Translate, consent: () => void, prepare: boolean, openMemory?: (day: string) => void, first?: FirstAction) {
  parent.empty();
  const status = taskStatus(parent);
  const { heading, answer, update } = briefAnswer(parent, bot.followUps, t, status);
  const header = parent.createDiv();
  let todayLog: ReturnType<typeof todayLogButton> | undefined;
  const briefs = bot.briefs;
  let clearExpiry: (() => void) | undefined;
  let expanded = false;
  let assignmentContent = false;
  let loading = true;
  let feedback: 'empty' | 'failed' | 'timeout' | undefined;
  async function refresh() {
    if (disposed) return;
    feedback = undefined;
    try {
      if (await briefs.refresh(true) === 'empty') feedback = 'empty';
    } catch (error) { feedback = error instanceof ProviderError && error.code === 'timeout' ? 'timeout' : 'failed'; }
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

  const summary = briefMemory(bot, () => paint());

  function projectLink(container: HTMLElement, project: LocalProject, label: string) {
    if (!project.notePath) return note(container, label);
    const state = previous;
    const current = () => !disposed && previous === state && bot.authorized();
    const link = button(container, label, async () => {
      if (!current()) return;
      if (!await briefs.openProject(project, current).catch(() => false) && current()) {
        previous = '';
        render();
        note(parent, t('Project or access changed.')).setAttribute('role', 'alert');
      }
    });
    link.title = t('Open project note');
    return link;
  }

  function render() { paint('auto'); }
  function paint(retry?: DateRetry) {
    if (disposed) return;
    const approved = briefs.approved;
    const connected = bot.authorized();
    const active = briefs.active;
    const busy = briefs.busy;
    const pending = bot.preview().loading;
    const page = pending || !approved || !connected ? undefined : briefs.page(expanded);
    if (!approved || !connected || busy || (feedback === 'empty' && page)) feedback = undefined;
    const highlights = bot.followUps.highlights;
    const inBrief = new Set(page?.keys);
    const activeKeys = new Map(highlights.map(row => [taskKey(row), row]));
    const extra = highlights.filter(row => !inBrief.has(taskKey(row)));
    const projects = bot.followUps.projects;
    const local = approved && connected && !loading && !pending && (page || feedback === 'empty') ? briefs.localSignals() : undefined;
    const unfinished = !page && briefs.unfinished;
    const followed = new Set(projects.map(project => project.path));
    const priorities = local?.projects.filter(project => !followed.has(project.path)) ?? [];
    const reminder = (project: LocalProject) => project.name + ' · ' + t(project.open ? 'No changes for 14 days' : 'No next task');
    const notes = localNotes(local, t);
    const prior = approved && connected && page && bot.grants?.log ? bot.memory.previousLog() : undefined;
    const drafts = page && preparedDrafts(bot, page);
    // Saving the last returned draft can leave its detail, undo preview or error open in this panel.
    const hasAssignments = !page && bot.delegate?.enabled && (assignmentContent || bot.delegate.list.some(item => item.state === 'returned'));
    const showEmpty = !page && !unfinished && !bot.followUps.actions?.last && !feedback && !busy && !hasAssignments
      && !highlights.length && !projects.length && !bot.piles?.screens.length && !bot.piles?.backlog;
    const batch = page && briefs.factBatch;
    const changes = prior && batch?.day === prior.date ? bot.facts?.count(batch) ?? 0 : 0;
    const daily = summary.get(openMemory && prior, changes, retry);
    const recorded = daily?.count ?? 0;
    const receipt = bot.followUps.actions?.receipt(bot.followUps.tasks);
    const last = bot.followUps.actions?.last;
    const expiredUndo = trackBriefUndo(status, approved && connected, last, render, t('The 7-day undo period has expired.'));
    const expiryWarning = receipt ? undefined : expiredUndo;
    const state = JSON.stringify([last, receipt, expiryWarning, recorded, daily?.retry, changes, drafts && [...drafts.inline], drafts?.separate, projects, highlights, prior, bot.grants?.log,
      approved, connected, active, busy, briefs.held, pending, loading, feedback, showEmpty, unfinished, briefs.retryReason, local?.projects, notes, page, expanded, bot.piles?.backlog, bot.piles?.screens.length]);
    // The task index can hide the brief for one paint without changing log access.
    if (!approved || !connected || !bot.grants?.log || (!pending && !page)) todayLog = undefined;
    if (page && !loading && bot.grants?.log) todayLog ??= todayLogButton(parent, bot, t, el => !disposed && el === todayLog?.log);
    if (!pending) todayLog?.resume();
    if (state === previous) return;
    previous = state;
    clearExpiry?.();
    clearExpiry = receipt?.undoable ? scheduleTaskExpiry(parent, [receipt], render) : undefined;
    for (const child of Array.from(parent.children)) if (child !== status && child !== heading && child !== answer && child !== header && child !== todayLog?.log) child.remove();
    header.empty();
    update(approved && connected, receipt);
    if (!approved || !connected) {
      note(parent, t('Review access before preparing a brief.'));
      button(parent, t('Manage read access'), consent);
      return;
    }
    if (loading || pending) note(header, t('Loading the task index…')).setAttribute('role', 'status');
    if (expiryWarning) note(header, expiryWarning);
    if (loading || pending) return;
    if (page && drafts) {
      queueMicrotask(seen);
      parent.createEl('h4', { text: t('Today’s brief · {count} overdue', { count: page.overdue }) });
      const body: HTMLElement[] = [];
      note(parent, readyAt(page, t));
      const priority = priorities.shift();
      if (priority) projectLink(parent, priority, t('Project · {detail}', { detail: reminder(priority) }));
      function draftLabel(returnedAt?: number) {
        const label = t('Draft ready · Please review');
        // Older drafts only recorded when work started, not when it was ready.
        if (typeof returnedAt !== 'number' || returnedAt <= 0) return label;
        const at = new Date(returnedAt);
        if (!Number.isFinite(at.getTime())) return label;
        const time = dayKey(returnedAt) + ' ' + at.toTimeString().slice(0, 5);
        return [t('Assignment drafts'), time, label].join(' · ');
      }
      if (drafts.separate.length) {
        parent.createEl('strong', { text: t('Prepared for you') });
        for (const { goal, returnedAt } of drafts.separate) {
          const name = parseTaskDisplay(openTaskLabel(goal) || goal).title;
          body.push(note(parent, (name.replace(BLOCK_ID, '') || name || goal) + ' · ' + draftLabel(returnedAt)));
        }
      }
      for (const [group, label] of [['urgent', 'Important'], ['ready', 'Ready for you'], ['later', 'Can wait']] as const) {
        const rows = page.visible.filter(task => task.group === group);
        if (!rows.length) continue;
        const card = parent.createDiv({ cls: 'tangrow-bot-card' });
        card.createEl('strong', { text: t(label) });
        for (const task of rows) {
          const line = card.createDiv();
          sourceLink(line, bot, task, t);
          body.push(line);
          if (drafts.inline.has(task.key)) note(card, draftLabel(drafts.inline.get(task.key)));
          evidence(card, briefs, task, t);
          const match = activeKeys.get(task.key);
          if (match?.raw === task.raw) {
            const details = card.createEl('details');
            details.createEl('summary', { text: t('Follow-up') });
            details.addEventListener('toggle', () => {
              if (details.open && details.childElementCount === 1) followCard(details, bot.followUps, match, t, false, first, undefined, status, heading);
            });
          }
          if (task.planToday) note(card, t('Suggested for today'));
        }
      }
      whenSeen(body, bot.trial, { kind: 'openBrief', day: page.day });
      if (page.visible.some(task => task.duplicate && !task.rowRevision)) {
        note(parent, t('Identical tasks in this note. Make the lines distinct before scheduling them.'));
      }
      if (page.planToday.length && !busy) {
        const source = briefs.unreadItem;
        planButton(parent, t('Review plans for today · {count}', { count: page.planToday.length }), t,
          async () => !disposed && source === briefs.unreadItem ? bot.planToday(page.day, page.planToday) : null);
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
    } else if (feedback === 'empty') {
      note(parent, t('No eligible tasks planned by tomorrow or due within three days. Nothing was sent.')).setAttribute('role', 'status');
    } else if (unfinished && !feedback) {
      note(parent, unfinishedBrief(briefs.retryReason, t, bot.grants?.connection)).setAttribute('role', 'status');
    } else if (showEmpty) note(parent, t('No results yet.'));
    if (priorities.length || notes.length) {
      const list = parent.createEl('details', { cls: 'tangrow-bot-details' });
      list.open = !page || priorities.length > 0;
      list.createEl('summary', { text: t('Local updates · {count}', { count: notes.length + priorities.length }) });
      for (const project of priorities) projectLink(list, project, reminder(project));
      for (const line of notes) note(list, line);
    }
    if (extra.length) {
      const list = parent.createEl('details');
      list.createEl('summary', { text: t('Local follow-ups · {count}', { count: extra.length }) });
      let shown = 0;
      const more = button(list, t('Show more follow-ups'), () => append());
      function append() {
        for (const item of extra.slice(shown, shown + 5)) followCard(list, bot.followUps, item, t, false, first, undefined, status, heading);
        shown += 5;
        list.appendChild(more);
        more.hidden = shown >= extra.length;
      }
      list.addEventListener('toggle', () => { if (list.open && !shown) append(); });
    }
    if (projects.length) {
      const list = parent.createEl('details');
      list.createEl('summary', { text: t('Projects without open tasks · {count}', { count: projects.length }) });
      const targets = new Map(local?.projects.map(project => [project.path, project]));
      for (const project of projects) {
        projectCard(list, bot.followUps, project, t);
        const target = targets.get(project.path);
        if (target?.notePath && target.name === project.name) projectLink(list, target, t('Open project note'));
      }
    }
    if (feedback === 'timeout' || (!feedback && briefs.timedOut)) note(parent, t(MODEL_TIMEOUT_MESSAGE)).setAttribute('role', 'alert');
    if (feedback === 'failed') note(parent, t('Could not prepare the brief. Check access and local storage.')).setAttribute('role', 'alert');
    if (!active) {
      note(parent, t('Automatic briefs are paused. You can still prepare one manually.'));
    }
    if (busy) note(parent, t(briefs.held ? 'Today’s brief is ready. It appears when you pause.' : 'Preparing today’s brief…')).setAttribute('role', 'status');
    else {
      note(parent, t('If tasks qualify, send task lines, project summaries and approved sources to your connection once. If logging is enabled, preparing a brief records a local event.'));
      button(parent, page ? t('Refresh brief') : t('Prepare today’s brief'), refresh, true);
    }
    if (prior) {
      if (daily && recorded && openMemory) {
        const title = prior.yesterday ? t('Recorded yesterday · {count} · View memory', { count: recorded })
          : t('Recorded on {day} · {count} · View memory', { day: prior.date, count: recorded });
        button(parent.createDiv(), title, () => {
          if (!disposed && bot.authorized() && briefs.approved && bot.memory.previousLog()?.path === prior.path
            && summary.get(prior, changes) === daily) openMemory(prior.date);
          else render();
        });
        if (changes > recorded) note(parent, t('Memory changes in this batch · {count}', { count: changes }));
      }
      if (daily?.retry) button(parent, t('Recheck dates without a year'), () => {
        if (previous === state) paint('manual');
      });
      const label = prior.yesterday ? t('Yesterday’s log · Open') : t('Previous log · {date} · Open', { date: prior.date.slice(5) });
      button(parent, label, async () => {
        if (!await bot.openLog(prior).catch(() => false) && !disposed) render();
      });
    }
  }

  bot.delegate?.addEventListener('change', render);
  for (const event of ['change', 'held']) briefs.addEventListener(event, render);
  bot.piles?.addEventListener('change', render);
  render();
  const requested = prepare && bot.authorized() && briefs.approved && !bot.preview().loading;
  void briefs.restore().catch(() => { feedback = 'failed'; }).finally(() => {
    loading = false;
    if (requested && !disposed && !feedback) void refresh();
    else render();
  });
  return { render, showAssignments(visible: boolean) {
    if (assignmentContent === visible) return;
    assignmentContent = visible;
    render();
  }, destroy() {
    disposed = true;
    clearExpiry?.();
    summary.clear();
    visibility.disconnect();
    doc.removeEventListener('visibilitychange', seen);
    bot.delegate?.removeEventListener('change', render);
    for (const event of ['change', 'held']) briefs.removeEventListener(event, render);
    bot.piles?.removeEventListener('change', render);
  } };
}
