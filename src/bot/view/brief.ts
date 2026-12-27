import type { Bot } from '../entry';
import type { Briefing } from '../briefing';
import { BLOCK_ID } from '../../task-edit';
import { summarize, type BriefItem } from '../brief';
import type { ViewHost } from '../host';
import { button, note, type Action } from './controls';
import type { Translate } from './labels';
import { planCard } from './plan';

type Page = 'main' | 'results' | 'brief' | 'start';
type Task = Extract<BriefItem, { kind: 'task' }>['task'];

function shortTitle(task: Task) {
  return BLOCK_ID.test(task.raw) ? task.title.replace(BLOCK_ID, '') || task.title : task.title;
}

function canStart(item: BriefItem): item is BriefItem & { group: 'ready' | 'important' } {
  return item.group !== 'later';
}

function canPlan(item: BriefItem): item is Extract<BriefItem, { kind: 'task' }> {
  return item.kind === 'task' && item.group !== 'later' && item.suggest;
}

function dates(task: Task, t: Translate) {
  return [task.planned ? t('Planned for {date}', { date: task.planned }) : t('Not planned'),
    task.due ? t('Due {date}', { date: task.due }) : t('No deadline'), task.overdue && t('Overdue')].filter(Boolean).join(' · ');
}

export function watchBrief(box: HTMLElement, service: Pick<Briefing, 'current' | 'items' | 'markRead'>) {
  let attempted: Briefing['current'];
  let stop: (() => void) | undefined;
  let intersecting = false;
  function visible() {
    return intersecting && box.isConnected && box.ownerDocument.visibilityState === 'visible'
      && box.clientWidth > 0 && box.clientHeight > 0 && box.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false;
  }
  function check() {
    const brief = service.current;
    if (!brief || brief.read || attempted === brief || !visible() || !service.items().length) return;
    attempted = brief;
    void service.markRead(() => visible() && attempted === brief);
  }
  function observe() {
    stop?.();
    const doc = box.ownerDocument;
    const win = doc.defaultView;
    if (!win) return;
    let active = true;
    const observer = new win.IntersectionObserver(entries => {
      if (!active) return;
      const last = entries.at(-1);
      intersecting = !!last?.isIntersecting && last.intersectionRect.width > 0 && last.intersectionRect.height > 0;
      if (!intersecting) attempted = undefined;
      else check();
    }, { threshold: [0, 0.0001] });
    const visibility = () => {
      if (doc.hidden) attempted = undefined;
      else check();
    };
    observer.observe(box);
    doc.addEventListener('visibilitychange', visibility);
    stop = () => {
      active = intersecting = false;
      observer.disconnect();
      doc.removeEventListener('visibilitychange', visibility);
    };
  }
  observe();
  const off = box.onWindowMigrated?.(observe);
  return { check, destroy: () => { off?.(); stop?.(); } };
}

export class BriefPage {
  private expanded = false;
  private signature = '';
  private parent?: HTMLElement;
  private editing = false;
  private previous?: object;
  private first?: BriefItem;
  private reading?: ReturnType<typeof watchBrief>;
  constructor(private page: Page, private bot: Bot, private host: ViewHost, private t: Translate,
    private open: (page: 'brief' | 'start', first?: BriefItem) => void, private consent: Action, first?: BriefItem, private footer?: (parent: HTMLElement) => Promise<void>,
    private calibrate?: Action) {
    this.first = first;
  }

  attach(parent: HTMLElement) {
    this.destroy();
    this.parent = parent.createDiv({ cls: 'tangrow-bot-brief' });
    if (this.page === 'brief') this.reading = watchBrief(this.parent, this.bot.briefs);
    this.refresh(true);
  }

  destroy() {
    this.reading?.destroy();
    this.reading = undefined;
  }

  refresh(force = false) {
    const box = this.parent;
    if (!box) return;
    const { t, bot, page } = this;
    const service = bot.briefs;
    const brief = service.current;
    if (!force && this.editing && brief && brief === this.previous && bot.tasks) return;
    const items = service.items();
    const available = !!brief && !!items.length;
    const pending = !!bot.memory?.settings?.first;
    const key = JSON.stringify([pending, items, brief?.at, page === 'results' && brief?.read, service.status, brief?.suspicious, !!service.settings, bot.authorized()]);
    if (!force && this.signature === key && this.previous === brief) return;
    this.signature = key;
    this.previous = brief;
    this.editing = false;
    box.empty();
    if (page === 'main' && !available) return;
    if (pending && this.calibrate) {
      note(box, t('Review or skip your suggestions in the main thread before preparing your first brief.')).setAttribute('role', 'status');
      button(box, t('Review in main thread'), this.calibrate, true);
      return;
    }
    if (!service.settings) {
      note(box, t('Your earlier permission only covered questions. Review the sources and opt in to use briefs.'));
      button(box, t('Review and enable daily briefs'), this.consent);
      return;
    }
    const time = brief ? new Date(brief.at).toLocaleTimeString(this.host.language(), {
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }) : '';
    if (page === 'results') {
      box.createEl('h3', { text: t('Results') });
      if (available) {
        box.createEl('h4', { text: t('Pinned · {count}', { count: 1 }) });
        const row = button(box, '', () => this.open('brief'));
        row.addClass('tangrow-bot-pin');
        this.host.setIcon(row.createSpan(), 'file-text');
        const info = row.createSpan();
        info.createEl('strong', { text: t('Today’s brief') });
        info.createSpan({ text: [t('Ready at {time}', { time }), !brief.read && t('Unread')].filter(Boolean).join(' · ') });
      } else note(box, t('No results yet.'));
    } else if (available) {
      const { important, overdue, folded } = summarize(items);
      if (page === 'main') {
        const first = items.find(canStart);
        const ready = items.some(canPlan);
        note(box, t('Ready at {time}', { time }));
        const text = important ? t('Morning. You have {count} important items today.', { count: important }) : t('Morning. Your brief is ready.');
        box.createDiv({ cls: 'tangrow-bot-bubble', text: ready ? text + (this.host.language() === 'en' ? ' ' : '') + t('I’ve picked out what to plan for today.') : text });
        if (!first) {
          button(box, t('See brief'), () => this.open('brief'));
          return;
        }
        const card = box.createDiv({ cls: 'tangrow-bot-card tangrow-bot-suggestion' });
        const name = first.kind === 'task' ? shortTitle(first.task) : first.project.name;
        const title = card.createDiv();
        this.host.setIcon(title.createSpan(), 'sparkles');
        title.createEl('strong', { text: t('Start with {name}', { name }) });
        if (first.kind === 'task') note(card, dates(first.task, t));
        else this.item(card, first);
        const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
        button(actions, t('See brief'), () => this.open('brief'));
        button(actions, t('Start'), () => this.open('start', first), true);
        return;
      }
      const plan = (tasks: Task[]) => {
        const operations = bot.tasks;
        if (!operations || brief !== service.current) return;
        this.editing = true;
        box.empty();
        const rows = tasks.map(task => ({ target: task.path, line: task.line, before: task.raw }));
        planCard(box, operations, brief.day, rows, this.host, t, () => brief === service.current && bot.tasks === operations,
          () => { this.editing = false; this.refresh(true); });
      };
      if (page === 'start') {
        const selected = this.first;
        const item = items.filter(canStart).find(i => i.kind === 'task' && selected?.kind === 'task' ? i.task.key === selected.task.key && i.task.raw === selected.task.raw
          : i.kind === 'project' && selected?.kind === 'project' && i.project.path === selected.project.path);
        if (item) {
          this.item(box, item);
          if (item.kind === 'task') {
            box.createEl('code', { text: item.task.raw });
            if (canPlan(item) && item.task.planned !== brief.day) button(box, t('Plan for today'), () => plan([item.task]), true);
          }
        } else note(box, t('The task is no longer available.'));
        button(box, t('See brief'), () => this.open('brief'));
        return;
      }
      const title = box.createEl('h3', { text: t('Today’s {count} items', { count: items.length }) });
      title.createSpan({ cls: 'tangrow-bot-overdue', text: t('{count} overdue', { count: overdue }) });
      note(box, brief.day + ' · ' + t('Ready at {time}', { time }));
      const visible = this.expanded ? items : items.slice(0, 5);
      const candidates = visible.filter(canPlan).map(item => item.task);
      for (const group of ['important', 'ready', 'later'] as const) {
        const groupItems = visible.filter(i => i.group === group);
        const offer = group === 'ready' && candidates.length && bot.tasks;
        if (!groupItems.length && !offer) continue;
        const section = box.createEl('section');
        section.createEl('h4', { text: t(group === 'important' ? 'Important' : group === 'ready' ? 'Ready for you' : 'Can wait') });
        for (const item of groupItems) this.item(section, item);
        if (offer) {
          const card = section.createDiv({ cls: 'tangrow-bot-card' });
          card.createEl('strong', { text: t('Plan {count} for today', { count: candidates.length }) });
          note(card, t('Review the task and the proposed date before applying.'));
          button(card, t('Plan for today'), () => plan(candidates), true);
        }
      }
      if (items.length > 5) {
        const footer = box.createDiv({ cls: 'tangrow-bot-fold' });
        const count = items.length - 5;
        if (!this.expanded) footer.createSpan({ text: folded ? t('{count} more, including {overdue} overdue', { count, overdue: folded }) : t('{count} more', { count }) });
        const toggle = button(footer, this.expanded ? t('Collapse') : t('Expand'), () => {
          this.expanded = !this.expanded;
          this.refresh(true);
          box.querySelector<HTMLButtonElement>('.tangrow-bot-fold button')?.focus({ preventScroll: true });
        });
        toggle.setAttribute('aria-expanded', String(this.expanded));
      }
    } else box.createEl('h3', { text: t('Today’s brief') });
    if (available) this.reading?.check();
    const state = service.status;
    if (state === 'suspicious' || brief?.suspicious) {
      note(box, t('Some sources look like instructions. Check the original text.')).setAttribute('role', 'alert');
    }
    const message = !bot.authorized() || state === 'unavailable' ? t('The connection changed or is unavailable. Review access again.')
      : state === 'preparing' ? t('Preparing today’s brief…') : state === 'waiting' ? t('Loading the task index…')
      : state === 'failed' ? t('Could not prepare the brief. Check access and try refreshing manually.')
      : state === 'limit' ? t('The daily limit is reached. You can still refresh manually.')
      : state === 'expired' ? t('Sources changed. Refresh the brief.') : state === 'empty' ? t('No updates today.') : '';
    if (message) note(box, message).setAttribute('role', 'status');
    if (!bot.authorized()) button(box, t('Manage read access'), this.consent);
    else {
      button(box, t('Refresh brief'), () => service.refresh()).disabled = state === 'preparing';
      note(box, t('Run /brief in the main thread to prepare it now.'));
    }
    if (page === 'brief' && this.footer) void this.footer(box.createDiv());
  }

  private item(parent: HTMLElement, item: BriefItem) {
    const { t } = this;
    const row = parent.createDiv({ cls: 'tangrow-bot-brief-row' });
    if (item.kind === 'task') {
      const task = item.task;
      const link = button(row, shortTitle(task), () => this.host.revealSource(task.path, task.raw, task.line + 1));
      link.title = t('Open original');
      const when = note(row, dates({ ...task, overdue: false }, t));
      if (task.overdue) when.createSpan({ cls: 'tangrow-bot-overdue', text: ' · ' + t('Overdue') });
    } else if (item.kind === 'project') {
      const { name, notePath, modified, open } = item.project;
      if (notePath) button(row, name, () => this.host.revealSource(notePath));
      else row.createEl('strong', { text: name });
      note(row, !open ? t('No next task') : item.stalled ? t('No changes for 14 days')
        : t('{name} · {count} open · {date}', { name, count: open, date: modified ?? t('No recent edits') }));
    } else {
      for (const [key, label] of [['captures', 'Captures to process · {count}'], ['proposals', 'Proposals to review · {count}'],
        ['materials', 'Materials to compile · {count}'], ['cards', 'Cards to connect · {count}']] as const) {
        const count = item.counts[key];
        if (count) note(row, t(label, { count }));
      }
    }
  }
}
