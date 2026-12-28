import { focusCard } from './focus';
import { journalNotice, memoryPage } from './memory';
import type { ItemView } from 'obsidian';
import type { ChatSource } from '../../engine/chat';
import type { Bot } from '../entry';
import { visibleReview } from '../setup';
import type { ViewHost } from '../host';
import { QuestionView, type Conversation } from './question';
import { assignments } from './assignments';
import type { Row } from '../../engine/assignment';
import { evidence } from './evidence';
import type { BriefStart } from '../brief';
import { results, startBriefTask } from './brief';
import { consent } from './consent';
import { trialSettings } from './trial';
import { button, note, type Action } from './controls';
import { translator } from './labels';
import { botIcon } from './icon';

type Page = 'memory' | 'lookup' | 'ordinary' | 'preview' | 'consent' | 'main' | 'assigned' | 'results' | 'settings' | 'remove' | 'start';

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

function updateTabBadge(badge: HTMLElement | undefined, count: number) {
  const tab = badge?.parentElement;
  if (!badge || !tab) return;
  const text = count ? String(count) : '';
  if (badge.textContent === text) return;
  badge.textContent = text;
  tab.setAttribute('aria-label', text ? `${tab.title} ${text}` : tab.title);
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
  private checkPreview?: () => boolean;
  private mounted = false;
  private connected = false;
  private selected?: BriefStart;
  private refreshStart?: () => void;
  private badge?: HTMLElement;
  private settingsKey = '';
  private releasePiles?: () => void;
  private releaseAssignments?: ReturnType<typeof assignments>;
  private decisions?: HTMLElement;
  delegateTask(row: Row, kind?: 'relay' | 'proactive', goal = '') { this.show('assigned', undefined, goal, undefined, row, kind); }
  private results?: ReturnType<typeof results>;
  private question?: QuestionView;
  private releaseJournal?: () => void;
  private releaseUsage?: () => void;
  private memoryEditing?: ReturnType<typeof memoryPage>;
  private delayedLanguage = false;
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
      this.memoryEditing?.checkAccess();
      this.updateBrief();
      this.releaseAssignments?.refresh();
      if (locale !== this.host.language()) {
        locale = this.host.language();
        if (this.memoryEditing?.() || this.root.querySelector('.tangrow-bot-focus[data-editing]')) {
          this.delayedLanguage = true;
          return;
        }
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
    this.refreshStart = this.selected = undefined;
    this.question?.destroy();
    this.releaseUsage?.();
    this.releaseUsage = undefined;
    this.releaseJournal?.();
    this.checkPreview = undefined;
    this.memoryEditing = undefined;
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

  openSettings() { this.show(this.bot.established ? 'settings' : 'preview'); }
  openResults() { if (this.bot.established) this.show('results'); }
  openDecisions() { if (this.bot.established) this.show('assigned'); }

  private readonly updateFollow = () => {
    if (this.page === 'main') this.question?.refreshFollow();
    if (this.page === 'results') this.results?.render();
  };

  private readonly updateBrief = () => {
    if (!this.mounted) return;
    this.checkPreview?.();
    if (!this.bot.established) {
      this.refreshStart?.();
      return;
    }
    if (this.bot.authorized()) {
      void this.bot.delegate?.restore().catch(() => {});
      this.bot.splits?.ensure();
    }
    if (this.page === 'main' && !this.bot.focus?.pending) {
      const card = this.root.querySelector('.tangrow-bot-focus');
      card?.remove();
      if (card && this.delayedLanguage) {
        this.show('main');
        return;
      }
    }
    const briefs = this.bot.briefs;
    if (this.page === 'settings' && this.settingsKey !== JSON.stringify(briefs.settings)) {
      this.show('settings');
      return;
    }
    if (this.page === 'main' || this.page === 'lookup') this.question?.refreshRelay();
    this.refreshStart?.();
    updateTabBadge(this.decisions, this.bot.delegate?.count ?? 0);
    updateTabBadge(this.badge, Number(!!briefs.unread) + (this.bot.delegate?.unread ?? 0));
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

  private legacyHistory(parent: HTMLElement) {
    const history = this.host.legacyHistory?.();
    if (!history) return;
    const details = parent.createEl('details', { cls: 'tangrow-bot-details' });
    details.createEl('summary', { text: this.t('Earlier version · {pending} pending, {changes} change records (read-only)', history) });
    note(details, this.t('Back up the vault including {file}. To review or undo old changes, use the earlier version on a backup on the original device. Do not downgrade this vault.', history));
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
        this.legacyHistory(intro);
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
    const nested = ['memory', 'preview', 'consent', 'settings', 'remove', 'start'].includes(this.page);
    if (nested) this.icon(bar, 'chevron-left', this.t('Back'), () => this.back());
    else this.icon(bar, 'menu', this.t('Conversations'), () => {
      if (this.page !== 'ordinary') this.show('ordinary');
      this.chat.showConversations();
    });
    const avatar = bar.createDiv({ cls: 'tangrow-bot-avatar', attr: { 'aria-hidden': 'true' } });
    this.host.setIcon(avatar, botIcon);
    if (nested) this.icon(bar, 'x', this.t('Close'), () => this.show(this.bot.established ? 'main' : 'ordinary'));
    else if (this.bot.established) this.icon(bar, 'settings', this.t('Bot settings'), () => this.show('settings'));
    else this.icon(bar, 'settings', this.t('Connection settings'), () => this.host.openSettings());
  }

  private tabs() {
    const nav = this.root.createEl('nav', { cls: 'tangrow-bot-tabs', attr: { 'aria-label': this.t('Bot') } });
    nav.createEl('style', { text: `
      .tangrow-bot-view .tangrow-bot-tabs { flex-wrap: nowrap; }
      .tangrow-bot-view .tangrow-bot-tabs button.tangrow-bot-action.tangrow-bot-icon {
        flex: 1 1 0; min-height: 36px; padding: 6px 2px; flex-direction: row;
      }
      .tangrow-bot-view .tangrow-bot-tabs svg { flex: none; width: 18px; height: 18px; }
      .tangrow-bot-tabs span:empty { display: none; }
    ` });
    for (const [page, label, icon] of [
      ['main', 'Chats', 'messages-square'], ['assigned', 'Tasks', 'list-checks'], ['results', 'Results', 'files']
    ] as const) {
      const active = page === this.page || (page === 'main' && ['ordinary', 'lookup', 'start'].includes(this.page));
      const item = this.icon(nav, icon, this.t(label), () => this.show(page));
      item.setAttribute('aria-pressed', String(active));
      if (page === 'assigned') this.decisions = item.createSpan();
      if (page === 'results') this.badge = item.createSpan();
    }
  }

  private show(page: Page, action?: 'prepare' | 'pile', seed = '', draft?: string, row?: Row | Row[], kind?: 'relay' | 'proactive', reviewDay?: string) {
    if (!this.mounted || this.bot.established && this.memoryEditing?.()) return;
    this.checkPreview = undefined;
    this.memoryEditing = undefined;
    this.delayedLanguage = false;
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
    this.releaseUsage?.();
    this.releaseUsage = undefined;
    this.releaseJournal?.();
    this.releaseJournal = undefined;
    this.badge = this.decisions = undefined;
    this.refreshStart = undefined;
    if (page !== 'start') this.selected = undefined;
    this.page = page;
    this.waiting = false;
    const revision = ++this.revision;
    this.root.empty();
    this.header();
    this.root.createEl('style', { text: panelStyles });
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
        this.memoryEditing = memoryPage(body, this.bot, this.host, t, () => this.show('consent'), seed,
          () => {
            if (draft && this.bot.established) void this.bot.questions.load('main').then(thread => {
              if (thread.draft === draft && this.bot.established) this.bot.questions.draft('main', '', []);
            }).catch(() => {});
          }, reviewDay, () => this.show('memory'), () => {
            if (this.delayedLanguage && this.revision === revision) this.show('memory', undefined, '', undefined, undefined, undefined, reviewDay);
          }, () => this.show('results'));
        break;
      case 'settings':
        body.createEl('h3', { text: t('Bot settings') });
        this.legacyHistory(body);
        this.connected = this.bot.authorized();
        if (!this.connected) note(body, t('The connection changed or is unavailable. Review access again.'));
        this.releaseJournal = journalNotice(body, this.bot.memory.logs, t);
        this.settingsKey = JSON.stringify(this.bot.briefs.settings);
        this.releaseUsage = trialSettings(body, this.bot, t, {
          consent: () => this.show('consent'), memory: () => this.show('memory'),
          reload: () => this.show('settings'), failure: () => this.error(this.root)
        });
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
        if (page === 'main') this.releaseJournal = journalNotice(body, this.bot.memory.logs, t);
        if (page === 'main') focusCard(body, this.bot, t);
        this.question = new QuestionView(body, this.host, this.bot.questions, t, () => this.show('consent'),
          () => this.show('ordinary'), page === 'lookup' ? this.conversation : undefined, () => this.show('results', 'prepare'), (seed, draft) => this.show('memory', undefined, seed, draft),
          this.bot.delegate?.enabled ? (goal, original, target) => this.show('assigned', undefined, goal, original, target) : undefined, this.bot.followUps, this.bot.relays, parent => {
            if (!this.bot.briefs.active || this.bot.briefs.settings.questions === false) return;
            const task = this.bot.briefs.page(true)?.visible.find(item => item.completed);
            if (task) evidence(parent, this.bot.briefs, task, t, true);
          }, this.bot.briefs, this.bot, {
            see: () => this.openResults(),
            start: selected => { this.selected = selected; this.show('start'); },
            pile: () => this.show('results', 'pile')
          });
        break;
      case 'start':
        if (this.selected) this.refreshStart = startBriefTask(body, this.bot, t, this.selected, () => this.openResults());
        break;
      case 'results': {
        const brief = action === 'pile' ? undefined : body.createDiv();
        const slot = body.createDiv();
        if (this.bot.piles?.choice !== undefined) {
          let disposed = false;
          let release: (() => void) | undefined;
          void import('./pile').then(({ mountReviews }) => {
            if (!disposed) release = mountReviews(slot, this.bot.piles, this.host, t, () => this.show('consent'), id => {
              if (!this.bot.delegate?.list.some(d => d.id === id)) return false;
              this.show('assigned', undefined, '', id);
              return true;
            });
          });
          this.releasePiles = () => { disposed = true; release?.(); };
        }
        this.results = results(brief ?? body.createDiv(), this.bot, t, () => this.show('consent'), action === 'prepare', day => this.show('memory', undefined, '', undefined, undefined, undefined, day),
          this.bot.delegate?.enabled ? (target, goal) => this.show('assigned', undefined, goal, undefined, target) : undefined);
        if (this.bot.delegate?.enabled) this.releaseAssignments = assignments(body.createDiv(), this.bot, this.host, t, '', undefined, true);
        break;
      }
      case 'assigned':
        if (this.bot.delegate?.enabled) this.releaseAssignments = assignments(body, this.bot, this.host, t, seed, row, false, kind, draft);
        else {
          body.createEl('h3', { text: t('Tasks') });
          note(body, t('No tasks for Bot yet.'));
        }
        break;
    }
    if (this.bot.established && ['ordinary', 'lookup', 'main', 'start', 'assigned', 'results'].includes(page)) this.tabs();
    this.updateBrief();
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
      let review = await this.bot.review();
      if (revision !== this.revision) return;
      status.remove();
      if (review.loading) {
        this.waiting = true;
        note(body, this.t('Loading the task index…'));
        button(body, this.t('Check again'), () => this.show('consent'));
        return;
      }
      let turn = 0;
      const expire = () => {
        this.bot.cancel(review);
        this.checkPreview = undefined;
        body.empty();
        note(body, this.t('Sources or connection changed. Review them before confirming.')).setAttribute('role', 'alert');
        button(body, this.t('Review again'), () => this.show('consent'));
        return false;
      };
      const limit = this.bot.briefs.settings.limit;
      this.checkPreview = () => (this.bot.previewCurrent(review) && limit === this.bot.briefs.settings.limit) || expire();
      if (!this.checkPreview()) return;
      body.addEventListener('toggle', () => { if (revision === this.revision) this.checkPreview?.(); }, true);
      const saved = this.bot.grants;
      let scope = { memory: saved?.memory ?? true, log: saved?.log ?? true };
      consent(body, this.t, review, saved, {
        settings: () => this.host.openSettings(),
        cancel: () => this.back(),
        refresh: () => this.show('consent'),
        automatic: this.bot.briefs.consentChoice,
        limit,
        pile: this.bot.piles?.choice,
        work: this.bot.proactive?.choices,
        follow: this.bot.followUps.choice,
        recheck: async (selected, show) => {
          if (revision !== this.revision || !this.checkPreview?.()) return;
          const request = ++turn;
          const shared = { memory: scope.memory && selected.memory, log: scope.log && selected.log };
          try {
            const next = await this.bot.review(selected);
            if (revision !== this.revision || request !== turn || !this.checkPreview) return;
            if (!this.bot.previewCurrent(next) || JSON.stringify(visibleReview(next, shared)) !== JSON.stringify(visibleReview(review, shared))) {
              expire();
              return;
            }
            scope = selected;
            review = next;
            show(next);
          } catch { if (revision === this.revision && request === turn) expire(); }
        },
        submit: async (choice, automatic, follow, pile, work) => {
          if (revision !== this.revision || !this.checkPreview?.()) return;
          const request = ++turn;
          try {
            const first = !this.bot.established;
            const saved = await this.bot.confirm(review, choice, automatic, follow, { pile, ...work, calibrate: first, limit });
            if (revision !== this.revision || request !== turn) return;
            if (saved) this.show('main');
            else expire();
          } catch { if (revision === this.revision && request === turn) this.error(body); }
        }
      });
    } catch {
      if (revision !== this.revision) return;
      this.error(body);
      button(body, this.t('Check again'), () => this.show('consent'));
    }
  }
}

const panelStyles = `
.tangrow-bot-view .tangrow-bot-consent { font-size: var(--font-ui-small); }
.tangrow-bot-consent [hidden] { display: none !important; }
.tangrow-bot-consent .tangrow-bot-field { margin-top: 6px; min-width: 0; }
.tangrow-bot-view .tangrow-bot-consent .tangrow-bot-details { padding: 5px 8px; border-radius: var(--radius-s); }
.tangrow-bot-view .tangrow-bot-preview-sources .tangrow-bot-details { margin: 3px 0; padding-block: 2px; }
.tangrow-bot-consent summary { min-height: 24px; line-height: 1.6; }
.tangrow-bot-consent summary:focus-visible { outline: 2px solid var(--interactive-accent); outline-offset: 2px; }
.tangrow-bot-consent .tangrow-bot-actions { margin-top: 8px; }
.tangrow-bot-view .tangrow-bot-consent > .tangrow-bot-note { margin-block: 4px; }
@container (min-width: 250px) {
  .tangrow-bot-view .tangrow-bot-consent .tangrow-bot-actions { flex-direction: row; }
  .tangrow-bot-view .tangrow-bot-consent .tangrow-bot-action { flex: 1 1 90px; }
}
.tangrow-bot-view .tangrow-bot-suggestion > :first-child {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
.tangrow-bot-view .tangrow-bot-suggestion strong { min-width: 0; }
@container (min-width: 235px) {
  .tangrow-bot-view .tangrow-bot-suggestion .tangrow-bot-actions { flex-direction: row; }
  .tangrow-bot-view .tangrow-bot-suggestion .tangrow-bot-action { flex: 1 1 5em; }
}
.tangrow-bot-view button.tangrow-brief-original {
  display: block;
  padding-inline: 0;
  border: none;
  border-radius: var(--radius-s);
  text-align: start;
}
.tangrow-bot-view .tangrow-bot-card input[type="text"] { max-width: 100%; }
.tangrow-bot-view .tangrow-bot-log-retry:empty { display: none; }
.tangrow-bot-view .tangrow-bot-log-retry {
  max-height: 30%;
  overflow-y: auto;
  padding: 3px;
}
.tangrow-bot-view .tangrow-bot-memory-change {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  padding: 8px;
  margin-block: 8px;
  border-inline-start: 2px solid var(--interactive-accent);
  overflow-wrap: anywhere;
  user-select: text;
}
.tangrow-bot-view .tangrow-bot-memory-change :is(del, ins) { white-space: pre-wrap; }
.tangrow-bot-view .tangrow-bot-memory-change del { color: var(--text-muted); }
.tangrow-bot-view .tangrow-bot-memory-change ins { color: var(--text-normal); text-decoration: none; }
.tangrow-bot-view .tangrow-bot-start pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  padding: var(--size-4-2);
  background: var(--background-secondary);
}
`;
