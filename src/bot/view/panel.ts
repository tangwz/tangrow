import { memoryPage } from './memory';
import type { ItemView } from 'obsidian';
import type { ChatSource } from '../../engine/chat';
import type { Bot } from '../entry';
import type { ViewHost } from '../host';
import { QuestionView, type Conversation } from './question';
import { assignments } from './assignments';
import type { Row } from '../../engine/assignment';
import { evidence } from './evidence';
import { results } from './brief';
import { consent } from './consent';
import { button, check, note, type Action } from './controls';
import { translator } from './labels';

type Page = 'memory' | 'lookup' | 'ordinary' | 'preview' | 'consent' | 'main' | 'assigned' | 'results' | 'settings' | 'remove';

export function watchStatusBar(root: HTMLElement, observe: ViewHost['observeStatusBar']) {
  let observer = observe(root);
  const off = root.onWindowMigrated?.(() => {
    observer?.disconnect();
    observer = observe(root);
  });
  return () => {
    off?.();
    observer?.disconnect();
  };
}

export class BotPanel {
  private readonly root: HTMLElement;
  private readonly chat: ReturnType<ViewHost['chat']>;
  private readonly t: ReturnType<typeof translator>;
  private page: Page;
  private unsubscribe?: () => void;
  private unwatchStatusBar?: () => void;
  private revision = 0;
  private waiting = false;
  private mounted = false;
  private connected = false;
  private summary?: HTMLElement;
  private badge?: HTMLElement;
  private settingsKey = '';
  private releasePiles?: () => void;
  private releaseAssignments?: () => void;
  private decisions?: HTMLElement;
  delegateTask(row: Row, kind?: 'relay' | 'proactive') { this.show('assigned', false, '', undefined, row, kind); }
  private results?: ReturnType<typeof results>;
  private question?: QuestionView;
  private conversation?: Conversation;

  constructor(view: ItemView, private readonly host: ViewHost, private readonly bot: Bot,
    private readonly removal: EventTarget) {
    this.root = view.contentEl;
    this.t = translator(host.language);
    this.page = bot.established ? 'main' : 'ordinary';
    this.chat = host.chat(view, {
      sessions: box => this.entryButton(box),
      lookup: (box, open) => {
        if (!bot.established) return;
        button(box, this.t('Look up with Bot'), () => {
          this.conversation = open();
          this.show('lookup');
        });
      },
      warning: () => this.t('AI can make mistakes. Review changes before writing.')
    });
  }

  mount() {
    this.mounted = true;
    this.root.addClass('tangrow-bot-view');
    this.unwatchStatusBar = watchStatusBar(this.root, this.host.observeStatusBar);
    this.root.addEventListener('keydown', this.onKey);
    this.bot.followUps.addEventListener('change', this.updateFollow);
    this.bot.delegate?.addEventListener('change', this.updateBrief);
    this.bot.briefs.addEventListener('change', this.updateBrief);
    this.bot.briefs.addEventListener('change', this.updateFollow);
    this.bot.piles?.addEventListener('change', this.updateBrief);
    this.removal.addEventListener('change', this.refreshIntro);
    this.show(this.page);
    let locale = this.host.language();
    this.unsubscribe = this.host.subscribe(() => {
      this.updateBrief();
      if (locale !== this.host.language()) {
        locale = this.host.language();
        this.show(this.page);
      } else if (this.page === 'results') this.results?.render();
      else if (this.page === 'ordinary') this.chat.refresh();
      else if ((this.page === 'main' || this.page === 'lookup' || this.page === 'settings') && this.connected !== this.bot.authorized()) this.show(this.page);
      else if (this.page === 'main') this.question?.refreshTasks();
      else if (this.waiting && !this.bot.preview().loading) this.show(this.page);
    });
  }

  destroy() {
    this.mounted = false;
    this.releaseAssignments?.();
    this.releaseAssignments = undefined;
    this.releasePiles?.();
    this.releasePiles = undefined;
    this.results?.destroy();
    this.results = undefined;
    this.question?.destroy();
    this.revision++;
    this.unsubscribe?.();
    this.unwatchStatusBar?.();
    this.root.removeEventListener('keydown', this.onKey);
    this.bot.followUps.removeEventListener('change', this.updateFollow);
    this.bot.delegate?.removeEventListener('change', this.updateBrief);
    this.bot.briefs.removeEventListener('change', this.updateBrief);
    this.bot.briefs.removeEventListener('change', this.updateFollow);
    this.bot.piles?.removeEventListener('change', this.updateBrief);
    this.removal.removeEventListener('change', this.refreshIntro);
    this.bot.cancel();
    this.chat.destroy();
    this.root.empty();
    this.root.removeClass('tangrow-bot-view');
  }

  openResults() { if (this.bot.established) this.show('results'); }

  private readonly updateFollow = () => {
    if (this.page === 'main') this.question?.refreshFollow();
    if (this.page === 'results') this.results?.render();
  };

  private readonly updateBrief = () => {
    if (!this.mounted || !this.bot.established) return;
    if (this.bot.authorized()) {
      void this.bot.delegate?.restore().catch(() => {});
      this.bot.splits?.ensure();
    }
    const briefs = this.bot.briefs;
    if (this.page === 'settings' && this.settingsKey !== JSON.stringify(briefs.settings)) {
      this.show('settings');
      return;
    }
    if (this.page === 'main') this.question?.refreshRelay();
    if (this.decisions) this.decisions.textContent = this.bot.delegate?.count ? String(this.bot.delegate.count) : '';
    const page = this.summary && briefs.page(false);
    if (this.summary) {
      const title = this.bot.piles?.screens.some(s => s.pile.available) ? this.t('Go through yesterday’s notes') : page ? this.t('Today’s brief · {count} important', { count: page.urgent }) : '';
      if (this.summary.textContent !== title) this.summary.textContent = title;
      this.summary.hidden = !title;
    }
    const count = Number(!!briefs.unread) + (this.bot.delegate?.unread ?? 0);
    if (this.badge) this.badge.textContent = count ? String(count) : '';
  };
  showTasks() { if (this.bot.established) this.show('main'); }

  ask(source: ChatSource) {
    if (this.page !== 'ordinary') this.show('ordinary');
    this.chat.startConversation([source]);
  }

  private readonly onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || this.page === 'ordinary') return;
    event.preventDefault();
    event.stopPropagation();
    this.back();
  };

  private back() {
    if (this.page === 'lookup') this.show('ordinary');
    else if (this.page === 'remove') this.show('settings');
    else if (this.page === 'consent') this.show(this.bot.established ? 'settings' : 'preview');
    else this.show(this.bot.established ? 'main' : 'ordinary');
  }

  private entryButton(parent: HTMLElement) {
    if (this.bot.established) {
      button(parent, this.t('Main thread'), () => this.show('main'));
      button(parent, this.t('Memory'), () => this.show('memory'));
    }
    else button(parent, this.t('Set up Bot'), () => {
      if (!this.bot.removal) this.show('preview');
    }, true).hidden = !!this.bot.removal;
  }

  private readonly refreshIntro = () => {
    const intro = this.root.querySelector<HTMLElement>('.tangrow-bot-intro');
    if (!intro) return;
    const entry = this.root.querySelector<HTMLButtonElement>('.tangrow-ai-sessions > .tangrow-bot-action');
    if (entry) entry.hidden = !!this.bot.removal;
    intro.empty();
    const t = this.t;
    switch (this.bot.removal) {
      case 'pending':
        note(intro, t('Removing local Bot data…')).setAttribute('role', 'status');
        break;
      case 'blocked':
        note(intro, t('Access is off. Waiting for other windows to release Bot data. Removal will then finish automatically.')).setAttribute('role', 'status');
        break;
      case 'retry':
        note(intro, t('Removal did not finish. Check local storage and retry.')).setAttribute('role', 'alert');
        button(intro, t('Retry removal'), () => this.remove(), true);
        break;
      default:
        note(intro, t('Use ordinary conversations now, or preview your tasks before setting up Bot.'));
        this.entryButton(intro);
    }
  };

  private async remove() {
    const changed = () => { this.removal.dispatchEvent(new Event('change')); };
    const request = this.bot.remove(changed);
    if (this.page !== 'ordinary') this.show('ordinary');
    else this.refreshIntro();
    await request.then(changed, changed);
  }

  private icon(parent: HTMLElement, icon: string, name: string, run: Action) {
    const el = button(parent, '', run);
    el.addClass('tangrow-bot-icon');
    el.setAttribute('aria-label', name);
    el.title = name;
    this.host.setIcon(el, icon);
    return el;
  }

  private header() {
    const bar = this.root.createDiv({ cls: 'tangrow-bot-header' });
    const nested = ['memory', 'preview', 'consent', 'settings', 'remove'].includes(this.page);
    if (nested) this.icon(bar, 'chevron-left', this.t('Back'), () => this.back());
    else this.icon(bar, 'menu', this.t('Conversations'), () => {
      if (this.page !== 'ordinary') this.show('ordinary');
      this.chat.showConversations();
    });
    const sprout = bar.createDiv({ cls: 'tangrow-bot-avatar', attr: { 'aria-hidden': 'true' } });
    this.host.setIcon(sprout, 'sprout');
    if (nested) this.icon(bar, 'x', this.t('Close'), () => this.show(this.bot.established ? 'main' : 'ordinary'));
    else if (this.bot.established) this.icon(bar, 'settings', this.t('Bot settings'), () => this.show('settings'));
    else this.icon(bar, 'settings', this.t('Connection settings'), () => this.host.openSettings());
  }

  private tabs() {
    const nav = this.root.createEl('nav', { cls: 'tangrow-bot-tabs', attr: { 'aria-label': this.t('Bot') } });
    for (const [page, label, icon] of [
      ['main', 'Chats', 'messages-square'], ['assigned', 'Assignments', 'list-checks'], ['results', 'Results', 'files']
    ] as const) {
      const active = page === this.page || (page === 'main' && (this.page === 'ordinary' || this.page === 'lookup'));
      const item = button(nav, '', () => this.show(page));
      const symbol = item.createSpan({ attr: { 'aria-hidden': 'true' } });
      this.host.setIcon(symbol, icon);
      item.createSpan({ text: this.t(label) });
      item.setAttribute('aria-pressed', String(active));
      if (page === 'assigned') this.decisions = item.createSpan();
      if (page === 'results') this.badge = item.createSpan();
    }
  }

  private show(page: Page, prepare = false, seed = '', draft?: string, row?: Row, kind?: 'relay' | 'proactive') {
    if (!this.mounted) return;
    const moveFocus = this.page !== page && this.root.contains(this.root.ownerDocument.activeElement);
    this.bot.cancel();
    if (this.page === 'ordinary') this.chat.destroy();
    this.releaseAssignments?.();
    this.releaseAssignments = undefined;
    this.releasePiles?.();
    this.releasePiles = undefined;
    this.results?.destroy();
    this.results = undefined;
    this.question?.destroy();
    this.question = undefined;
    this.summary = this.badge = undefined;
    this.page = page;
    this.waiting = false;
    const revision = ++this.revision;
    this.root.empty();
    this.header();
    const body = this.root.createDiv({ cls: 'tangrow-bot-body', attr: { tabindex: '-1' } });
    const t = this.t;
    switch (page) {
      case 'ordinary':
        if (!this.bot.established) {
          body.createDiv({ cls: 'tangrow-bot-intro' });
          this.refreshIntro();
        }
        this.chat.mount(body);
        break;
      case 'preview': this.preview(body); break;
      case 'consent': void this.authorize(body, revision); break;
      case 'memory':
        memoryPage(body, this.bot, this.host, t, () => this.show('consent'), seed,
          () => {
            if (draft && this.bot.established) void this.bot.questions.load('main').then(thread => {
              if (thread.draft === draft && this.bot.established) this.bot.questions.draft('main', '', []);
            }).catch(() => {});
          });
        break;
      case 'settings':
        button(body, t('Memory'), () => this.show('memory'));
        body.createEl('h3', { text: t('Bot settings') });
        this.connected = this.bot.authorized();
        if (!this.connected) note(body, t('The connection changed or is unavailable. Review access again.'));
        this.schedule(body);
        if (this.bot.delegate?.enabled) {
          const tag = body.createEl('input', { attr: { 'aria-label': t('Assignment tag') } });
          tag.value = this.bot.delegate.tag;
          button(body, t('Assignment tag'), () => {
            try { this.bot.delegate.rename(tag.value); tag.value = this.bot.delegate.tag; }
            catch { note(body, t('Choose a valid tag different from Later.')); }
          });
          note(body, t('Renaming only affects future assignments. Existing task lines stay unchanged.'));
        }
        button(body, t('Manage read access'), () => this.show('consent'));
        button(body, t('Connection settings'), () => this.host.openSettings());
        button(body, t('Remove Bot'), () => this.show('remove')).addClass('is-danger');
        break;
      case 'remove': {
        body.createEl('h3', { text: t('Remove Bot?') });
        note(body, t('Bot will stop. Its access and local state in this vault will be cleared. Your notes, tasks, memory, logs and ordinary conversations will stay.'));
        const actions = body.createDiv({ cls: 'tangrow-bot-actions' });
        button(actions, t('Cancel'), () => this.show('settings'));
        button(actions, t('Remove Bot'), () => this.remove(), true);
        break;
      }
      case 'lookup':
      case 'main':
        this.bot.splits?.ensure();
        void this.bot.delegate?.restore().catch(() => {});
        this.connected = this.bot.authorized();
        if (page === 'main') this.summary = button(body, '', () => this.show('results'));
        this.question = new QuestionView(body, this.host, this.bot.questions, t, () => this.show('consent'),
          () => this.show('ordinary'), page === 'lookup' ? this.conversation : undefined, () => this.show('results', true), (seed, draft) => this.show('memory', false, seed, draft),
          this.bot.delegate?.enabled ? (goal, original) => this.show('assigned', false, goal, original) : undefined, this.bot.followUps, this.bot.relays, parent => {
            if (!this.bot.briefs.active || this.bot.briefs.settings.questions === false) return;
            const task = this.bot.briefs.page(true)?.visible.find(item => item.completed);
            if (task) evidence(parent, this.bot.briefs, task, t, true);
          });
        break;
      case 'results': {
        const slot = body.createDiv();
        if (this.bot.piles?.choice !== undefined) {
          let disposed = false;
          let release: (() => void) | undefined;
          void import('./pile').then(({ mountReviews }) => {
            if (!disposed) release = mountReviews(slot, this.bot.piles, this.host, t, () => this.show('consent'), id => {
              if (!this.bot.delegate?.list.some(d => d.id === id)) return false;
              this.show('assigned', false, '', id);
              return true;
            });
          });
          this.releasePiles = () => { disposed = true; release?.(); };
        }
        this.results = results(body.createDiv(), this.bot, t, () => this.show('consent'), prepare);
        if (this.bot.delegate?.enabled) this.releaseAssignments = assignments(body.createDiv(), this.bot, this.host, t, '', undefined, true);
        break;
      }
      case 'assigned':
        if (this.bot.delegate?.enabled) this.releaseAssignments = assignments(body, this.bot, this.host, t, seed, row, false, kind, draft);
        else note(body, t('No assignments yet.'));
        break;
    }
    if (this.bot.established && ['ordinary', 'lookup', 'main', 'assigned', 'results'].includes(page)) this.tabs();
    this.updateBrief();
    if (moveFocus) body.focus({ preventScroll: true });
  }

  private schedule(body: HTMLElement) {
    const { briefs } = this.bot;
    const state = briefs.settings;
    this.settingsKey = JSON.stringify(state);
    const t = this.t;
    const change = (patch: Parameters<typeof briefs.configure>[0]) => {
      try { briefs.configure(patch); }
      catch { this.show('settings'); this.error(this.root); }
    };
    check(body, t('Proactive help'), state.active, active => change({ active }));
    if (this.bot.followUps.choice) {
      check(body, t('Proactive questions · up to 5 a day'), state.questions !== false,
        questions => change({ questions })).disabled = !state.active;
    }
    const card = body.createDiv({ cls: 'tangrow-bot-card' });
    check(card, t('Daily brief'), state.brief, brief => change({ brief })).disabled = !state.active;
    const label = card.createEl('label', { cls: 'tangrow-bot-field' });
    label.createSpan({ text: t('Prepare at') });
    const time = label.createEl('input', { attr: { type: 'time', required: '' } });
    time.value = state.time;
    time.disabled = !state.active || !state.brief;
    time.addEventListener('change', () => {
      if (time.value && time.validity.valid) change({ time: time.value });
      else time.value = state.time;
    });
    if (!state.active) note(card, t('Paused'));
    else if (!briefs.consentChoice || !state.brief) note(card, t(this.bot.piles?.choice
      ? 'Organizing stays on when daily briefs are off.' : 'Manual briefs are still available.'));
  }

  private preview(body: HTMLElement) {
    const t = this.t;
    const { loading, tasks } = this.bot.preview();
    this.waiting = loading;
    body.createEl('h3', { text: t('Today’s tasks') });
    note(body, t('Local preview only. Nothing has been sent.'));
    if (loading) {
      note(body, t('Loading the task index…')).setAttribute('role', 'status');
      button(body, t('Check again'), () => this.show('preview'));
    } else if (!tasks.length) {
      body.createDiv({ cls: 'tangrow-bot-bubble', text: t('There are no tasks to handle today.') });
      button(body, t('Back to Tangrow'), () => { this.show('ordinary'); return this.host.back(); });
    } else {
      const list = body.createEl('ul', { cls: 'tangrow-bot-card' });
      for (const task of tasks) {
        const item = list.createEl('li');
        item.createEl('strong', { text: task.title });
        const dates = [
          task.planned && t('Planned for {date}', { date: task.planned }),
          task.due && t('Due {date}', { date: task.due }), task.overdue && t('Overdue')
        ];
        note(item, dates.filter(Boolean).join(' · '));
      }
    }
    note(body, t('Next, review what your AI connection could receive.'));
    button(body, t('Help me prepare for today'), () => this.show('consent'), true).disabled = loading;
    button(body, t('Maybe later'), () => this.show('ordinary'));
  }

  private error(body: HTMLElement) {
    note(body, this.t('Could not update Bot. Check local storage and try again.')).setAttribute('role', 'alert');
  }

  private async authorize(body: HTMLElement, revision: number) {
    const status = note(body, this.t('Checking local sources…'));
    status.setAttribute('role', 'status');
    try {
      const review = await this.bot.review();
      if (revision !== this.revision) return;
      status.remove();
      if (review.loading) {
        this.waiting = true;
        note(body, this.t('Loading the task index…'));
        button(body, this.t('Check again'), () => this.show('consent'));
        return;
      }
      note(body, this.t('Read access does not approve task edits. Only your separate approval can change a task line.'));
      consent(body, this.t, review, this.bot.grants, {
        settings: () => this.host.openSettings(),
        cancel: () => this.back(),
        refresh: () => this.show('consent'),
        automatic: this.bot.briefs.consentChoice,
        pile: this.bot.piles?.choice,
        work: this.bot.proactive?.choices,
        follow: this.bot.followUps.choice,
        submit: async (choice, automatic, follow, pile, work) => {
          try {
            const first = !this.bot.established;
            const saved = await this.bot.confirm(review, choice, automatic, follow, { pile, ...work });
            if (revision !== this.revision) return;
            if (saved) {
              this.show('main');
              const projects = review.projects.slice(0, 2).map(project => project.name).join(' · ');
              const feed = this.root.querySelector<HTMLElement>('.tangrow-bot-body');
              if (first && choice.memory && projects && feed) {
                const card = feed.createDiv({ cls: 'tangrow-bot-card tangrow-bot-memory' });
                feed.prepend(card);
                note(card, this.t('What I know about you'));
                const input = card.createEl('input', { attr: { type: 'text', 'aria-label': this.t('New preference') } });
                input.value = this.t('I work on {projects}.', { projects });
                note(card, this.t('Recent focus · {count} current tasks. Only the preference above can be saved.',
                  { count: review.tasks.filter(task => task.current).length }));
                button(card, this.t('Preview preference'), () => this.show('memory', false, input.value));
                button(card, this.t('Maybe later'), () => card.remove());
              }
            }
            else {
              note(body, this.t('Sources or connection changed. Review them before confirming.')).setAttribute('role', 'alert');
              button(body, this.t('Review again'), () => this.show('consent'));
            }
          } catch { if (revision === this.revision) this.error(body); }
        }
      });
    } catch {
      if (revision !== this.revision) return;
      this.error(body);
      button(body, this.t('Check again'), () => this.show('consent'));
    }
  }
}
