import type { MemoryView } from './memory';
import { TaskCards } from './task-cards';
import type { BriefPage } from './brief';
import type { TaskOperations, TaskStart, ViewHost } from '../host';
import { renderSafeReply } from '../../ai-chat-view';
import type { DraftComposition } from '../../draft-composition';
import type { Questions, Plan } from '../questions';
import type { Thread, Turn } from '../threads';
import { distinctFolders } from '../setup';
import { button, check, note } from './controls';
import type { Translate } from './labels';

const memoryCommand = /^(?:\/(?:记住|remember)(?:\s|$)|记住$|remember$)/iu;

export interface Conversation {
  id: string;
  anchor?: string;
  selected: string[];
  title: string;
  draft: string;
  sent(question: string): void;
}

export class QuestionView {
  private thread?: Thread;
  private viewport: HTMLElement;
  private feed: HTMLElement;
  private cards?: TaskCards;
  private compose: HTMLElement;
  private status: HTMLElement;
  private input: HTMLTextAreaElement;
  private chips: HTMLElement;
  private choices: HTMLElement;
  private send: HTMLButtonElement;
  private add: HTMLButtonElement;
  private unsubscribe: () => void;
  private key: string;
  private waiting = false;
  private preview?: HTMLElement;
  private disposed = false;
  private composition?: DraftComposition;
  private calibrating = false;
  private review?: { day: string; title: string; vault: string; card?: HTMLElement };
  private cancelled?: DraftComposition;
  private revision = 0;
  private highlighted = 0;

  constructor(body: HTMLElement, private host: ViewHost, private q: Questions, private t: Translate,
    private manage: () => void, private ordinary: () => void, private conversation?: Conversation, tasks?: TaskOperations,
    private brief?: BriefPage, private refreshBrief?: () => void, private memory?: MemoryView,
    selection?: QuestionView['composerSelection']) {
    this.key = conversation ? 'chat/' + conversation.id : 'main';
    body.addClass('tangrow-bot-thread');
    this.status = body.createDiv({ cls: 'tangrow-bot-status', attr: { role: 'status', 'aria-live': 'polite' } });
    this.viewport = body.createDiv({ cls: 'tangrow-bot-feed', attr: { tabindex: '0', 'aria-label': t('Chats') } });
    this.feed = memory ? this.viewport.createDiv() : this.viewport;
    if (tasks) this.cards = new TaskCards(this.feed.createDiv({ cls: 'tangrow-bot-task-cards' }), tasks, host, t);
    this.compose = body.createDiv({ cls: 'tangrow-bot-compose' });
    this.choices = this.compose.createDiv({ cls: 'tangrow-bot-picker' });
    this.chips = this.compose.createDiv({ cls: 'tangrow-bot-chips' });
    const writes = this.memory?.bot.memory;
    note(this.compose, writes?.automatic ? t('Bot automatically writes memory and daily logs. Review other changes first.')
      : writes?.journal.enabled ? t('Bot automatically writes daily logs. Review other changes first.')
        : conversation ? t('AI can make mistakes. Review changes before writing.') : t('Bot can make mistakes. Review changes before writing.'));
    const row = this.compose.createDiv({ cls: 'tangrow-bot-input' });
    this.add = button(row, '', () => this.mention());
    this.icon(this.add, 'plus', t('Add a source'));
    this.input = row.createEl('textarea', { attr: { rows: '1', placeholder: t('Message Bot…'), 'aria-label': t('Message Bot…') } });
    this.input.disabled = true;
    this.send = button(row, '', () => this.submit(), true);
    this.icon(this.send, 'arrow-up', t('Send question'));
    this.send.disabled = this.add.disabled = true;
    this.input.addEventListener('compositionstart', () => this.beginComposition());
    this.input.addEventListener('compositionend', () => this.endComposition());
    this.input.addEventListener('input', event => {
      if (!host.composition || !(event as InputEvent).isComposing) this.edit();
    });
    this.input.addEventListener('keydown', e => this.keydown(e));
    this.unsubscribe = q.subscribe(() => this.refresh());
    void q.load(this.key).then(thread => {
      if (this.disposed) return;
      this.thread = thread;
      if (this.cards && this.q.busy === this.key) this.cards.followingQuestion = true;
      if (conversation && !thread.edited && this.q.busy !== this.key) {
        thread.draft = conversation.draft;
        thread.selected = conversation.selected.slice();
      }
      this.refresh();
      if (selection && this.input.value === thread.draft) {
        this.input.setSelectionRange(selection.start, selection.end, selection.direction);
        if (selection.focused) this.input.focus({ preventScroll: true });
      }
    }).catch(() => { if (!this.disposed) this.error(); });
  }

  get composerSelection() {
    if (!this.input.value || this.input.value !== this.thread?.draft) return;
    const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = this.input;
    return { start, end, direction, focused: this.input.ownerDocument?.activeElement === this.input };
  }

  reviewMemory(day: string, title: string) {
    if (!this.memory || this.review?.card?.querySelectorAll('textarea').length) return;
    this.review?.card?.remove();
    this.review = { day, title, vault: this.memory.bot.vaultId };
    if (this.thread) this.attachReview();
  }

  private attachReview() {
    const review = this.review;
    if (!review || !this.memory) return;
    if (review.vault !== this.memory.bot.vaultId || !this.memory.bot.grants?.memory || !this.memory.bot.grants.log) {
      review.card?.remove();
      this.review = undefined;
      return;
    }
    if (review.card) return;
    const card = review.card = this.viewport.createDiv({ cls: 'tangrow-bot-card', attr: { tabindex: '-1' } });
    const focused = card.ownerDocument?.activeElement;
    void this.memory.page(card, review.day, review.title).then(() => {
      if (this.disposed || !card.isConnected || this.review !== review || card.ownerDocument?.activeElement !== focused) return;
      card.scrollIntoView({ block: 'start' });
      card.focus({ preventScroll: true });
    });
  }

  showCalibration() {
    this.calibrating = true;
    if (!this.thread) return;
    this.calibrating = false;
    const card = this.feed.querySelector<HTMLElement>('.tangrow-bot-memory');
    card?.scrollIntoView({ block: 'start' });
    card?.querySelector('textarea')?.focus({ preventScroll: true });
  }

  editTask(start: TaskStart) { this.cards?.begin(start); }

  refreshTasks() { this.cards?.refresh(); }

  destroy() {
    this.cards?.destroy();
    this.composition?.flush();
    this.composition?.dispose();
    this.disposed = true;
    this.unsubscribe();
  }

  private beginComposition() {
    if (this.disposed || this.input.disabled || !this.host.composition) return;
    this.composition?.flush();
    this.composition?.dispose();
    this.cancelled = undefined;
    this.composition = this.host.composition(this.input);
    this.revision++;
    this.preview?.remove();
    this.preview = undefined;
    this.choices.empty();
    this.sync();
  }

  private endComposition() {
    if (this.disposed) return;
    if (!this.host.composition) {
      if (this.input.value !== this.thread?.draft) this.edit();
      return;
    }
    const pending = this.composition;
    if (!pending) {
      this.cancelled?.revertLateEnd(this.thread?.draft ?? '');
      return;
    }
    pending.settle(confirmed => {
      if (this.disposed || this.composition !== pending) return;
      pending.dispose();
      this.composition = undefined;
      if (confirmed) this.edit();
      else {
        pending.restore();
        this.cancelled = pending;
      }
      this.sync();
    });
  }

  private icon(el: HTMLButtonElement, id: string, label: string) {
    el.empty();
    el.setAttribute('aria-label', label);
    el.title = label;
    this.host.setIcon(el, id);
  }

  private error() {
    note(this.feed, this.t('A source or connection changed. Check access and try again.')).setAttribute('role', 'alert');
    this.scroll();
  }

  private scroll() { this.viewport.scrollTop = this.viewport.scrollHeight; }

  private readonly memoryUpdated = () => {
    if (this.disposed) return;
    if (this.review?.card || this.composition || this.q.busy === this.key || this.thread?.draft) this.refresh();
    else return this.memory?.main();
  };

  private refresh() {
    if (this.disposed || !this.thread) return;
    const t = this.t;
    const conversation = this.conversation;
    const running = this.q.busy === this.key;
    this.feed.empty();
    const title = this.feed.createDiv({ cls: 'tangrow-bot-thread-title' });
    title.createEl('strong', { text: conversation?.title || t('Main thread') });
    button(title, conversation ? t('Back to chat') : t('Ordinary conversations'), this.ordinary);
    this.status.textContent = this.q.label() ?? t('Review access again');
    if (conversation) {
      note(this.feed, t('Only this question goes to Bot. Previous chat turns stay here.'));
      if (conversation.anchor && !this.thread.selected.length) note(this.feed, t('Include the project for {path} if available.', { path: conversation.anchor }));
    }
    if (!this.q.ready()) {
      note(this.feed, t('Review the connection and sources before sending questions.')).setAttribute('role', 'alert');
      button(this.feed, t('Manage read access'), this.manage, true);
    } else if (!this.thread.turns.length && !this.memory?.bot.memory.settings?.first) {
      const hello = this.feed.createDiv({ cls: 'tangrow-bot-bubble' });
      hello.createEl('p', { text: t('Ask about your notes. Use @ to choose exactly what I can read.') });
      button(hello, t('Who did I promise what this week?'), () => {
        if (this.composition || this.input.value.trim()) { this.input.focus(); return; }
        this.input.value = t('Who did I promise what this week?');
        this.edit();
        this.input.focus();
      });
      button(this.feed, t('Manage read access'), this.manage);
    }
    for (const turn of this.thread.turns) this.renderTurn(turn);
    this.memory?.feed(this.feed, this.memoryUpdated);
    this.brief?.attach(this.feed);
    if (this.q.failedFor(this.key)) note(this.feed, t('Could not save on this device. Keep this tab open.')).setAttribute('role', 'alert');
    if (this.q.busy && !running) note(this.feed, t('Bot is answering in another conversation.'));
    if (!this.composition) this.input.value = this.thread.draft;
    this.input.disabled = running || !this.q.ready() && !this.memory?.bot.memory.settings;
    this.add.disabled = this.input.disabled;
    this.chosen();
    this.icon(this.send, running ? 'square' : 'arrow-up', running ? t('Stop answering') : t('Send question'));
    this.sync();
    const answerEnd = this.cards?.followingQuestion ? Math.max(0, this.feed.scrollHeight - this.viewport.clientHeight) : undefined;
    this.cards?.attach(this.feed);
    if (this.review?.card) {
      this.attachReview();
      if (this.review?.card) return;
    }
    if (this.memory?.bot.memory.settings?.first && !this.thread.turns.length) this.viewport.scrollTop = 0;
    else if (answerEnd === undefined) this.scroll();
    else this.viewport.scrollTop = answerEnd;
    if (this.calibrating) this.showCalibration();
    if (this.review) this.attachReview();
  }

  private renderTurn(turn: Turn) {
    const t = this.t;
    const time = new Date(turn.at).toLocaleTimeString(this.host.language(), { hour: '2-digit', minute: '2-digit' });
    note(this.feed, time + ' · ' + turn.connection).addClass('tangrow-bot-time');
    this.feed.createDiv({ cls: 'tangrow-bot-bubble is-user', text: turn.question });
    if (turn.folders) {
      const line = note(this.feed, t(turn.change ? 'Always allowed · {folders}' : 'Just once · {folders}', { folders: turn.folders.join(' · ') }));
      if (this.q.canUndo(turn)) button(line, t('Change back'), () => {
        try { if (!this.q.undo(turn)) this.error(); } catch { this.error(); }
      });
      else if (turn.change) line.textContent = t('Previous access choice · {folders}', { folders: turn.folders.join(' · ') });
    }
    if (turn.selected.length) note(this.feed, '@ ' + turn.selected.join(' · '));
    const outcome = turn.outcome;
    const bubble = this.feed.createDiv({ cls: 'tangrow-bot-bubble' });
    if (!outcome) {
      const progress = turn.progress;
      const step = progress?.step;
      const paths = progress?.sent.filter(p => p.how === 'full' || p.how === 'part').map(p => p.path) ?? [];
      const rows = progress?.sent.filter(p => p.how === 'tasks').length ?? 0;
      this.status.textContent = step ? t('Looking through notes · Step {step} of 12', { step }) : t('Checking local sources…');
      if (paths.length) bubble.createSpan({ text: t('Reading {paths}', { paths: [...new Set(paths)].join(' · ') }) });
      if (rows) note(bubble, t('Task lines only · {count}', { count: rows }));
      if (!paths.length && !rows) bubble.createSpan({ text: this.status.textContent });
      return;
    }
    for (const block of outcome.blocks) {
      const answer = bubble.createDiv({ cls: 'tangrow-ai-answer-block' });
      renderSafeReply(answer, block.text);
      for (const target of Array.from(answer.querySelectorAll('pre, .tangrow-ai-answer-table'))) {
        target.setAttribute('role', 'region');
        target.setAttribute('tabindex', '0');
        target.setAttribute('aria-label', target.tagName === 'PRE' ? t('Code block') : t('Answer table'));
      }
      for (const header of Array.from(answer.querySelectorAll('th'))) header.setAttribute('scope', 'col');
      for (const item of block.evidence) this.source(bubble, item.path, '“' + item.quote + '”', item.quote, item.line);
    }
    if (outcome.missing) note(bubble, outcome.missing);
    const status = outcome.state === 'excluded' ? t('Access or content changed. I stopped before sending more.')
      : outcome.state === 'error' ? t('The connection failed. Check the connection and try again.')
      : outcome.state === 'stopped' ? t('Interrupted. No further requests will be sent.')
      : outcome.state === 'step-limit' ? t('I reached 12 steps and stopped.')
      : !outcome.blocks.length ? t('No answer was returned.') : '';
    if (status) note(bubble, status).setAttribute('role', 'status');
    if (outcome.state === 'step-limit') {
      const actions = bubble.createDiv({ cls: 'tangrow-bot-actions' });
      button(actions, t('Try another round'), () => {
        if (this.composition || this.input.disabled || (this.input.value.trim() && this.input.value.trim() !== turn.question)) return;
        this.thread!.selected = turn.selected.slice();
        this.input.value = turn.question;
        this.edit();
        this.chosen();
        this.input.focus();
      });
      button(actions, t('Keep this answer'), () => actions.remove());
    }
    if (outcome.steps.some(s => s.suspicious)) note(bubble, t('Some sources look like instructions. Check the original text.'));
    if (outcome.dropped) note(bubble, t('Unverified quotes removed · {count}', { count: outcome.dropped }));
    const logs = new Set(outcome.read.flatMap(n => n.date ? [n.date] : []));
    const count = outcome.read.filter(n => !n.date && n.how !== 'tasks').length;
    const summary = note(this.feed, logs.size
      ? t('Notes read · {count} · Log days · {days} · Steps · {steps}', { count, days: logs.size, steps: outcome.requests })
      : t('Notes read · {count} · Steps · {steps}', { count, steps: outcome.requests }));
    summary.addClass('tangrow-bot-summary');
    const links = this.feed.createDiv({ cls: 'tangrow-bot-sources' });
    for (const part of outcome.read) {
      const how = part.how === 'tasks' ? t('Task lines only · {count}', { count: part.lines?.length ?? 0 })
        : part.how === 'part' ? t('Partly read') : t('Read');
      const name = part.date ? t('Log for {date}', { date: part.date }) : part.path;
      this.source(links, part.path, name + ' · ' + how);
    }
    if (outcome.listed.length) {
      const details = this.feed.createEl('details', { cls: 'tangrow-bot-details' });
      details.createEl('summary', { text: t('Titles only · {count}', { count: outcome.listed.length }) });
      for (const part of outcome.listed) this.source(details, part.path, part.path);
    }
    if (outcome.steps.length) {
      const details = this.feed.createEl('details', { cls: 'tangrow-bot-details' });
      details.createEl('summary', { text: t('Request details') });
      for (const step of outcome.steps) {
        const labels = step.calls.map(c => c === 'read' ? t('Read') : c === 'search' ? t('Search notes')
          : c === 'tasks' ? t('List tasks') : c === 'project' ? t('List project') : c === 'finish' ? t('Answer') : t('Invalid reply'));
        note(details, step.step + ' · ' + (labels.join(' · ') || t('Interrupted')));
        for (const part of step.sent) {
          const kind = part.how === 'title' ? t('Title only') : part.how === 'tasks' ? t('Task lines only · {count}', { count: 1 })
            : part.how === 'part' ? t('Partly read') : t('Read');
          note(details, part.path + ' · ' + kind);
        }
      }
    }
    if (!outcome.read.length && outcome.state === 'done') note(this.feed, t('No note text was sent.'));
  }

  private source(parent: HTMLElement, path: string, label: string, quote?: string, line?: number) {
    const link = button(parent, label, async () => {
      try { await this.host.revealSource(path, quote, line); }
      catch { note(parent, this.t('The original note is no longer available.')).setAttribute('role', 'alert'); }
    });
    link.addClass('tangrow-bot-source');
    link.title = path;
  }

  private sync() {
    const running = this.q.busy === this.key;
    const local = !!this.memory?.bot.memory.settings && memoryCommand.test(this.input.value.trim());
    this.add.disabled = this.input.disabled || !!this.composition || !this.q.ready();
    this.send.disabled = !running && (this.waiting || !!this.composition || !this.q.ready() && !local || !!this.q.busy || !this.input.value.trim() || /(?:^|\s)@/u.test(this.input.value));
    this.input.rows = Math.min(4, Math.max(1, this.input.value.split('\n').length));
  }

  private chosen() {
    this.chips.empty();
    for (const path of this.thread?.selected ?? []) {
      const remove = button(this.chips, '@ ' + path + ' ×', () => {
        if (this.composition || this.disposed) return;
        this.thread!.selected = this.thread!.selected.filter(p => p !== path);
        this.edit();
        this.chosen();
        this.input.focus();
      });
      remove.setAttribute('aria-label', this.t('Remove source {path}', { path }));
    }
  }

  private mention() {
    const input = this.input;
    const at = input.selectionStart;
    input.setRangeText(at && !/\s$/.test(input.value.slice(0, at)) ? ' @' : '@', at, input.selectionEnd, 'end');
    this.edit();
    input.focus();
  }

  private mentionMatch() {
    return /(?:^|\s)@([^\s@]*)$/u.exec(this.input.value.slice(0, this.input.selectionStart));
  }

  private edit() {
    if (this.composition || this.disposed || this.input.disabled || !this.thread) return;
    this.cancelled = undefined;
    this.revision++;
    this.preview?.remove();
    this.preview = undefined;
    this.q.draft(this.key, this.input.value, this.thread.selected);
    this.sync();
    this.choices.empty();
    const match = this.mentionMatch();
    if (!match) return;
    const end = this.input.selectionStart;
    const start = end - match[1]!.length - 1;
    const paths = this.q.candidates(match[1]!).filter(p => !this.thread!.selected.includes(p));
    if (!paths.length) note(this.choices, this.t('No available sources.'));
    this.highlighted = 0;
    paths.forEach((path, index) => {
      const item = button(this.choices, path, () => {
        if (this.composition || this.disposed) return;
        this.thread!.selected.push(path);
        this.input.setRangeText('', start, end, 'end');
        this.edit();
        this.chosen();
        this.input.focus();
      });
      item.toggleClass('is-current', index === 0);
    });
  }

  private keydown(e: KeyboardEvent) {
    this.composition?.keyDown(e);
    if (this.composition || e.isComposing || e.keyCode === 229) return;
    const options = Array.from(this.choices.querySelectorAll('button'));
    if (e.key === 'Escape' && (this.choices.childElementCount || this.preview)) {
      e.preventDefault();
      e.stopPropagation();
      this.choices.empty();
      this.preview?.remove();
      this.preview = undefined;
    } else if (options.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      this.highlighted = (this.highlighted + (e.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length;
      options.forEach((el, i) => el.toggleClass('is-current', i === this.highlighted));
      options[this.highlighted]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const selected = options[this.highlighted];
      if (selected) selected.click();
      else if (!this.send.disabled) void this.submit();
    }
  }

  private async submit() {
    if (this.q.busy === this.key) { this.q.stop(); return; }
    if (!this.thread || this.waiting || this.composition || this.send.disabled || this.disposed) return;
    const revision = this.revision;
    const draft = this.thread.draft;
    const brief = /^\/(?:简报|brief)$/iu.test(draft.trim());
    const card = this.review?.card;
    const editor = card?.querySelectorAll('textarea')[0];
    if (card && editor && (brief || memoryCommand.test(draft.trim()))) {
      this.preview?.remove();
      this.preview = note(editor.parentElement ?? card, this.t('Save or cancel the memory edit before running this command.'));
      this.preview.setAttribute('role', 'alert');
      this.preview.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (!editor) {
      this.review?.card?.remove();
      this.review = undefined;
    }
    if (this.refreshBrief && brief) {
      if (this.thread.selected.length) {
        this.preview?.remove();
        this.preview = note(this.feed, this.t('Briefs use the full approved scope. Remove the selected sources before running this command.'));
        this.preview.setAttribute('role', 'alert');
        this.scroll();
        return;
      }
      this.q.draft(this.key, '', this.thread.selected);
      this.refreshBrief();
      return;
    }
    const thread = this.thread;
    const selected = [...thread.selected];
    const current = () => !this.disposed && !this.composition && this.thread === thread
      && this.revision === revision && this.input.value === draft && thread.draft === draft
      && JSON.stringify(thread.selected) === JSON.stringify(selected);
    this.preview?.remove();
    this.waiting = true;
    this.sync();
    try {
      if (this.memory && selected.length && /^\/(?:记住|remember)(?:\s|$)/iu.test(draft.trim())) {
        note(this.feed, this.t('Remove selected sources before adding a rule.')).setAttribute('role', 'alert');
        this.scroll();
        return;
      }
      const previous = this.thread.turns.at(-1);
      if (this.memory && !selected.length && await this.memory.command(this.feed, draft, current, () => {
        this.q.draft(this.key, '', []);
        this.input.value = '';
      }, previous?.outcome?.state === 'done' && !previous.selected.length ? previous.question : undefined, this.memoryUpdated)) {
        this.scroll();
        return;
      }
      if (!current()) return;
      const plan = await this.q.prepare({ thread: this.key, goal: draft, selected, anchor: this.conversation?.anchor });
      if (!current()) return;
      if (plan.kind === 'direct') { await this.run(plan); return; }
      this.preview = this.feed.createDiv({ cls: 'tangrow-bot-card', attr: { tabindex: '-1' } });
      if (plan.kind === 'selected') this.confirmSources(this.preview, plan);
      else this.folders(this.preview, plan);
      this.scroll();
      this.preview.focus({ preventScroll: true });
    } catch {
      if (this.disposed) return;
      if (this.memory && !selected.length && memoryCommand.test(draft.trim())) {
        this.memory.error(this.feed);
        this.scroll();
        const doc = this.input.ownerDocument;
        if (current() && doc && (doc.activeElement === doc.body || doc.activeElement === this.send)) this.input.focus();
      } else this.error();
    } finally { this.waiting = false; this.sync(); }
  }

  private async run(plan: Plan, decision?: { folders: string[]; remember: boolean; onlySpecial?: true }) {
    if (this.disposed || this.composition || this.q.busy) return;
    this.preview?.remove();
    this.preview = undefined;
    this.waiting = true;
    this.input.disabled = this.add.disabled = true;
    if (this.cards) this.cards.followingQuestion = true;
    try {
      const turn = await this.q.send(plan, decision);
      if (turn.outcome?.blocks.length && this.conversation) {
        this.conversation.sent(turn.question);
        if (this.conversation.draft.trim() === turn.question) this.conversation.draft = '';
      }
    } catch { if (!this.disposed) { this.refresh(); this.error(); } }
    finally { this.waiting = false; this.sync(); }
  }

  private cancel(parent: HTMLElement) {
    button(parent, this.t('Cancel'), () => {
      this.preview?.remove();
      this.preview = undefined;
      this.input.focus();
    });
  }

  private confirmSources(card: HTMLElement, plan: Plan) {
    card.createEl('h4', { text: this.t('Send only these sources to {name}?', { name: plan.connection }) });
    for (const path of plan.selected) {
      note(card, path);
      if (plan.suspicious.includes(path)) note(card, this.t('Some sources look like instructions. Check the original text.'));
    }
    note(card, this.t('No other notes, memory, logs or earlier replies will be added.'));
    const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
    this.cancel(actions);
    button(actions, this.t('Confirm and send'), () => this.run(plan), true);
  }

  private folders(card: HTMLElement, plan: Plan) {
    const t = this.t;
    note(card, t('I can’t read ordinary notes yet. Choose folders to search.'));
    card.createEl('h4', { text: t('Where should I look?') });
    if (plan.special) button(card, plan.special === 'memory' ? t('Use only allowed memory')
      : plan.special === 'log' ? t('Use only allowed logs') : t('Use only allowed memory and logs'), () =>
      this.run(plan, { folders: [], remember: false, onlySpecial: true }));
    const choices = card.createDiv({ cls: 'tangrow-bot-folders' });
    const inputs = new Map<string, HTMLInputElement>();
    let folders: string[] = [];
    for (const item of plan.folders) {
      const label = t('{folder} · Notes ({count})', { folder: item.path, count: item.count });
      inputs.set(item.path, check(choices, label, false, on => {
        folders = distinctFolders(on ? [...folders, item.path] : folders.filter(p => p !== item.path));
        refresh();
      }));
    }
    if (!plan.folders.length) note(choices, t('No available folders. Use @ to choose an allowed note.'));
    const summary = note(card, '');
    summary.setAttribute('aria-live', 'polite');
    const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
    const once = button(actions, t('Just this once'), () => this.run(plan, { folders, remember: false }), true);
    const always = button(actions, t('Always allow'), () => this.run(plan, { folders, remember: true }));
    note(card, t('Always allow changes read access for future questions, briefs and organizing. You can change it back.'));
    this.cancel(card);
    function refresh() {
      for (const [path, input] of inputs) {
        input.disabled = folders.some(parent => path.startsWith(parent + '/'));
        input.checked = input.disabled || folders.includes(path);
      }
      always.disabled = once.disabled = !folders.length;
      const count = plan.folders.reduce((n, item) => n + (folders.includes(item.path) ? item.count : 0), 0);
      summary.textContent = t('Selected notes · {count}. Text goes to {name}.', { count, name: plan.connection });
    }
    refresh();
  }
}
