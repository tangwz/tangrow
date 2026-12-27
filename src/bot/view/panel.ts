import type { ItemView } from 'obsidian';
import type { ChatSource } from '../../engine/chat';
import type { Bot } from '../entry';
import type { TaskStart, ViewHost } from '../host';
import { QuestionView, type Conversation } from './question';
import { consent } from './consent';
import { button, note, type Action } from './controls';
import { translator } from './labels';
import { BriefPage } from './brief';
import { MemoryView } from './memory';
import { briefSettings } from './preferences';
import type { BriefItem } from '../brief';

type Page = 'lookup' | 'ordinary' | 'preview' | 'consent' | 'main' | 'assigned' | 'results' | 'settings' | 'remove' | 'brief' | 'start' | 'memory';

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
  private established = false;
  private vault?: string;
  private connected = false;
  private question?: QuestionView;
  private brief?: BriefPage;
  private preferences?: () => void;
  private readonly memory: MemoryView;
  private locale: ReturnType<ViewHost['language']>;
  private editing?: string;
  private unread?: HTMLElement;
  private conversation?: Conversation;

  constructor(view: ItemView, private readonly host: ViewHost, private readonly bot: Bot,
    private readonly removal: EventTarget) {
    this.root = view.contentEl;
    this.locale = host.language();
    this.t = translator(() => this.locale);
    this.memory = new MemoryView(bot, host, this.t, () => this.show('memory'), () => this.show('settings'),
      () => this.show('consent'), () => this.show('main'), active => this.editorsChanged(active));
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
    this.removal.addEventListener('change', this.refreshIntro);
    this.show(this.page);
    this.unsubscribe = this.host.subscribe(() => {
      if (this.vault !== this.bot.vaultId || (this.established && !this.bot.established && this.page !== 'consent')) {
        this.show('ordinary');
      } else if (this.editing ? this.editing !== this.editAccess() : this.locale !== this.host.language()) {
        this.show(this.page);
      } else if (this.page === 'ordinary') {
        this.chat.refresh();
        this.badges();
      }
      else if ((this.page === 'main' || this.page === 'lookup' || this.page === 'settings') && this.connected !== this.bot.authorized()) this.show(this.page);
      else if (this.waiting && !this.bot.preview().loading) this.show(this.page);
      else {
        if (this.page === 'main') this.question?.refreshTasks();
        this.brief?.refresh();
        this.preferences?.();
        this.badges();
      }
    });
  }

  destroy() {
    this.mounted = false;
    this.brief?.destroy();
    this.question?.destroy();
    this.revision++;
    this.unsubscribe?.();
    this.unwatchStatusBar?.();
    this.root.removeEventListener('keydown', this.onKey);
    this.removal.removeEventListener('change', this.refreshIntro);
    this.bot.cancel();
    this.chat.destroy();
    this.root.empty();
    this.root.removeClass('tangrow-bot-view');
  }

  openBrief() { if (this.bot.established) this.show('brief'); }
  openDecisions() { if (this.bot.established) this.show('assigned'); }
  openSettings() { if (this.bot.established) this.show('settings'); }

  editTask(start: TaskStart) {
    if (!this.bot.tasks) return;
    if (this.page !== 'main') this.show('main');
    this.question?.editTask(start);
  }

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
    else if (this.page === 'brief') this.show('results');
    else if (this.page === 'remove') this.show('settings');
    else if (this.page === 'consent') this.show(this.bot.established ? 'settings' : 'preview');
    else this.show(this.bot.established ? 'main' : 'ordinary');
  }

  private entryButton(parent: HTMLElement) {
    if (this.bot.established) {
      button(parent, this.t('Main thread'), () => this.show('main'));
      if (this.bot.memory?.available) void this.memory.entry(parent);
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
    const nested = ['preview', 'consent', 'settings', 'remove', 'brief', 'start', 'memory'].includes(this.page);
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

  private badges() {
    if (!this.unread) return;
    const service = this.bot.briefs;
    this.unread.hidden = !service.current || service.current.read || !service.items().length;
    this.unread.textContent = this.unread.hidden ? '' : '1';
  }

  private tabs() {
    const nav = this.root.createEl('nav', { cls: 'tangrow-bot-tabs', attr: { 'aria-label': this.t('Bot') } });
    for (const [page, label, icon] of [
      ['main', 'Chats', 'messages-square'], ['assigned', 'Tasks', 'list-checks'], ['results', 'Results', 'files']
    ] as const) {
      const active = page === this.page || (page === 'results' && this.page === 'brief')
        || (page === 'main' && (this.page === 'ordinary' || this.page === 'lookup' || this.page === 'start'));
      const item = button(nav, '', () => this.show(page));
      item.title = this.t(label);
      const symbol = item.createSpan({ attr: { 'aria-hidden': 'true' } });
      this.host.setIcon(symbol, icon);
      item.createSpan({ text: this.t(label) });
      if (page === 'results') this.unread = item.createSpan({ cls: 'tangrow-bot-badge' });
      if (page === 'assigned' && this.bot.waitingForDecision) item.createSpan({ cls: 'tangrow-bot-badge', text: String(this.bot.waitingForDecision) });
      item.setAttribute('aria-pressed', String(active));
    }
    this.badges();
  }

  private editAccess() {
    const { bot } = this;
    const grants = bot.grants;
    return JSON.stringify([bot.vaultId, bot.memory.settings?.id, grants?.connection, grants?.memory, grants?.log]);
  }

  private editorsChanged(active: boolean) {
    if (active) this.editing ??= this.editAccess();
    else if (this.editing) {
      const current = this.editing === this.editAccess();
      this.editing = undefined;
      if (this.locale !== this.host.language()) this.show(this.page, undefined, current ? this.question?.composerSelection : undefined);
    }
  }

  private show(page: Page, first?: BriefItem, selection?: QuestionView['composerSelection']) {
    if (!this.mounted) return;
    if (this.vault !== undefined && this.vault !== this.bot.vaultId) {
      this.conversation = undefined;
      page = 'ordinary';
    }
    this.editing = undefined;
    this.locale = this.host.language();
    this.vault = this.bot.vaultId;
    this.established = this.bot.established;
    if (!this.established && !['ordinary', 'preview', 'consent'].includes(page)) page = 'ordinary';
    const moveFocus = this.page !== page && this.root.contains(this.root.ownerDocument.activeElement);
    this.bot.cancel();
    if (this.page === 'ordinary') this.chat.destroy();
    this.question?.destroy();
    this.question = undefined;
    this.brief?.destroy();
    this.brief = undefined;
    this.preferences = undefined;
    this.unread = undefined;
    this.page = page;
    this.waiting = false;
    const revision = ++this.revision;
    this.root.empty();
    this.header();
    const body = this.root.createDiv({ cls: 'tangrow-bot-body', attr: { tabindex: '-1' } });
    const t = this.t;
    if (page === 'main' || page === 'results' || page === 'brief' || page === 'start') {
      this.brief = new BriefPage(page, this.bot, this.host, t, (next, item) => this.show(next, item), () => this.show('consent'), first,
        this.bot.memory?.available ? parent => this.memory.footer(parent, (day, title) => {
          this.show('main');
          this.question?.reviewMemory(day, title);
        }) : undefined, () => {
          this.show('main');
          this.question?.showCalibration();
        });
    }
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
      case 'memory': void this.memory.page(body); break;
      case 'settings':
        body.createEl('h3', { text: t('Bot settings') });
        this.connected = this.bot.authorized();
        if (!this.connected) note(body, t('The connection changed or is unavailable. Review access again.'));
        if (this.bot.memory?.available) this.memory.preferences(body);
        this.preferences = briefSettings(body, t, this.bot.briefs, () => this.show('consent'));
        button(body, t('Manage read access'), () => this.show('consent'));
        note(body, t('Undo task and memory changes before switching back to an older 1.0.x release. It may discard the undo history.'));
        button(body, t('Connection settings'), () => this.host.openSettings());
        button(body, t('Remove Bot'), () => this.show('remove')).addClass('is-danger');
        break;
      case 'remove': {
        body.createEl('h3', { text: t('Remove Bot?') });
        note(body, t('Removing Bot clears its access and local conversation state for this vault. Notes, tasks, memory, logs, ordinary chats and organizing history stay. Undo any task and memory changes you want to reverse before removing Bot.'));
        const actions = body.createDiv({ cls: 'tangrow-bot-actions' });
        button(actions, t('Cancel'), () => this.show('settings'));
        button(actions, t('Remove Bot'), () => this.remove(), true);
        break;
      }
      case 'lookup':
      case 'main':
        this.connected = this.bot.authorized();
        this.question = new QuestionView(body, this.host, this.bot.questions, t, () => this.show('consent'),
          () => this.show('ordinary'), page === 'lookup' ? this.conversation : undefined, page === 'main' ? this.bot.tasks : undefined,
          this.brief, page === 'main' ? () => {
            this.show('brief');
            if (!this.bot.memory?.settings?.first) void this.bot.briefs.refresh();
          } : undefined,
          page === 'main' && this.bot.memory?.available ? this.memory : undefined, selection);
        break;
      case 'assigned':
        body.createEl('h3', { text: t('Tasks') });
        body.createEl('h4', { text: t('Waiting for my decision · {count}', { count: this.bot.waitingForDecision }) });
        note(body, t('No tasks for Bot yet.'));
        break;
      case 'start':
      case 'brief':
      case 'results':
        this.brief?.attach(body);
        break;
    }
    if (this.bot.established && ['ordinary', 'lookup', 'main', 'assigned', 'results', 'brief', 'start'].includes(page)) this.tabs();
    if (moveFocus) body.focus({ preventScroll: true });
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
      if (this.vault !== this.bot.vaultId) { this.show('ordinary'); return; }
      status.remove();
      if (review.loading) {
        this.waiting = true;
        note(body, this.t('Loading the task index…'));
        button(body, this.t('Check again'), () => this.show('consent'));
        return;
      }
      const access = this.bot.reviewed(review);
      if (!access) {
        note(body, this.t('Sources or connection changed. Review them before confirming.')).setAttribute('role', 'alert');
        button(body, this.t('Review again'), () => this.show('consent'));
        return;
      }
      consent(body, this.t, review, access.grants, {
        settings: () => this.host.openSettings(),
        cancel: () => this.back(),
        refresh: () => this.show('consent'),
        schedule: access.schedule,
        writing: this.bot.memory?.available ? !!access.writing : undefined,
        submit: async (choice, enable, writing) => {
          try {
            const saved = await this.bot.confirm(review, choice, enable, writing);
            if (revision !== this.revision) return;
            if (saved) this.show('main');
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
