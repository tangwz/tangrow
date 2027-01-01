import { questionForMemory, renderTurn } from './turn';
import type { Row } from '../../engine/assignment';
import { factNotice } from './fact';
import { mountMainReceipts } from './main-receipts';
import { confirmedDetail, preference as ruleIntent } from '../intent';
import { suggestRule } from '../facts';
import type { Bot } from '../entry';
import { mainBrief, type BriefNavigation } from './brief';
import { firstCard } from './first';
import { relayCard } from './relay';
import type { Relays } from '../relay';
import { followQuestions } from './follow-up';
import { signal, type FollowUps } from '../follow-up';
import { focusTaskResult, renderTaskCards, scheduleTaskExpiry } from './tasks';
import type { ViewHost } from '../host';
import type { DraftComposition } from '../../draft-composition';
import type { Decision, Questions, Plan } from '../questions';
import { recoveries, type Thread, type Turn } from '../thread-session';
import { distinctFolders, taskKey } from '../setup';
import { button, check, note, accessEffects } from './controls';
import type { Translate } from './labels';

export interface Conversation {
  id: string;
  anchor?: string;
  selected: string[];
  title: string;
  draft: string;
  sent(question: string): void;
}

// Replace only changed cards. Moving even an unchanged input through a
// detached fragment can interrupt focus, selection and IME composition.
export function reconcileCards(parent: HTMLElement, mounted: Map<string, HTMLElement>,
  next: Map<string, (slot: HTMLElement) => void>) {
  for (const [key, slot] of mounted) {
    if (next.has(key)) continue;
    slot.remove();
    mounted.delete(key);
  }
  let before: HTMLElement | undefined;
  for (const [key, render] of [...next].reverse()) {
    let slot = mounted.get(key);
    if (!slot) {
      slot = parent.createDiv();
      if (before) parent.insertBefore(slot, before);
      mounted.set(key, slot);
      render(slot);
    }
    before = slot;
  }
}

export class QuestionView {
  private thread?: Thread;
  private feed: HTMLElement;
  private compose: HTMLElement;
  private status: HTMLElement;
  private taskStatus?: HTMLElement;
  private input: HTMLTextAreaElement;
  private chips: HTMLElement;
  private choices: HTMLElement;
  private send: HTMLButtonElement;
  private add: HTMLButtonElement;
  private unsubscribe: () => void;
  private key: string;
  private waiting = false;
  private preview?: HTMLElement;
  private releaseReceipt?: ReturnType<typeof mountMainReceipts>;
  private disposed = false;
  private composition?: DraftComposition;
  private cancelled?: DraftComposition;
  private revision = 0;
  private highlighted = 0;

  constructor(body: HTMLElement, private host: ViewHost, private q: Questions, private t: Translate,
    private manage: () => void, private ordinary: () => void, private conversation?: Conversation, private brief?: () => void, private remember?: (seed: string, draft: string) => void, private delegate?: (goal: string, draft: string | undefined, target?: Row | Row[]) => void, private follow?: FollowUps, private relays?: Relays, private extra?: (parent: HTMLElement) => void, private settings?: import('../briefs').Briefs, private bot?: Bot,
    private navigation?: BriefNavigation) {
    this.key = conversation ? 'chat/' + conversation.id : 'main';
    body.addClass('tangrow-bot-thread');
    this.status = body.createDiv({ cls: 'tangrow-bot-status', attr: { role: 'status', 'aria-live': 'polite' } });
    if (!conversation && host.tasks) this.taskStatus = body.createDiv({
      cls: 'tangrow-bot-task-status', attr: { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }
    });
    this.feed = body.createDiv({ cls: 'tangrow-bot-feed', attr: { tabindex: '0', 'aria-label': t('Chats') } });
    this.compose = body.createDiv({ cls: 'tangrow-bot-compose' });
    this.choices = this.compose.createDiv({ cls: 'tangrow-bot-picker' });
    this.chips = this.compose.createDiv({ cls: 'tangrow-bot-chips' });
    note(this.compose, conversation ? t('AI can make mistakes. Review changes before writing.') : t('Bot can make mistakes. Review changes before writing.'));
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
    this.unsubscribe = q.subscribe(cleared => {
      if (cleared) {
        this.revision++;
        this.preview = undefined;
        this.choices.empty();
      }
      this.refresh();
    }, this.key, () => !!this.composition);
    void q.load(this.key).then(thread => {
      if (this.disposed) return;
      this.thread = thread;
      if (conversation && !thread.edited && this.q.busy !== this.key) {
        thread.draft = conversation.draft;
        thread.selected = conversation.selected.slice();
      }
      this.refresh();
    }).catch(() => { if (!this.disposed) this.error(); });
  }

  destroy() {
    this.composition?.flush();
    this.composition?.dispose();
    this.clearTaskExpiry?.();
    this.releaseReceipt?.();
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

  private relaySlot?: HTMLElement;
  private summary?: ReturnType<typeof mainBrief>;
  private relayCards = new Map<string, HTMLElement>();
  refreshRelay() {
    if (this.disposed) return;
    this.releaseReceipt?.refresh();
    const page = this.summary?.();
    const suggested = page?.suggested;
    this.hasBrief = !!page;
    if (this.taskList && this.taskBrief !== (page && this.bot?.taskPlan)) this.refreshTasks();
    if (!this.relaySlot || !this.relays) return;
    const first = this.relays.firstFor(this.conversation?.anchor).filter(f => !f.step.removed
      && !(suggested && taskKey(f.row) === suggested.key && f.row.original === suggested.raw));
    const drafts = this.conversation ? [] : this.relays.list.filter(d => d.relay && !d.relay.hidden && this.relays!.displayStep(d));
    const cards = new Map<string, (slot: HTMLElement) => void>();
    const service = this.relays;
    for (const item of first) cards.set(JSON.stringify(['first', item]), slot => firstCard(slot, service, item, this.t));
    for (const draft of drafts) {
      const group = service.splits.group(draft.relay!.row);
      const key = JSON.stringify(['relay', draft.id, draft.relay?.version, service.row(draft).original,
        service.displayStep(draft), service.canSchedule(draft), group?.id, group?.phase, group && service.splits.progress(group)]);
      cards.set(key, slot => relayCard(slot, service, draft, this.t));
    }
    reconcileCards(this.relaySlot, this.relayCards, cards);
  }
  private followSlot?: HTMLElement;
  refreshFollow() { this.refreshTasks(true); }
  private paintFollow() {
    if (!this.followSlot || !this.follow || this.disposed) return;
    this.followSlot.empty();
    this.extra?.(this.followSlot);
    followQuestions(this.followSlot, this.follow, this.t,
      this.delegate ? (target, goal) => this.delegate!(goal, undefined, target) : undefined);
  }

  private splitSlot?: HTMLElement;
  private splitCards = new Map<string, HTMLElement>();
  private refreshSplits() {
    const service = this.follow?.splits;
    if (this.disposed || !service || !this.splitSlot) return;
    const row = this.follow?.question;
    const inline = row && signal(row, this.follow!.today) === 'moved'
      ? service.group({ path: row.path, line: row.line, original: row.raw }) : undefined;
    const cards = new Map<string, (slot: HTMLElement) => void>();
    for (const group of service.receipts()) {
      if (inline?.id === group.id) continue;
      const key = JSON.stringify(group);
      cards.set(key, slot => {
        const card = slot.createDiv({ cls: 'tangrow-bot-card' });
        note(card, this.t('Added {count} subtasks to {path}', { count: group.children.length, path: group.children[0]!.path }));
        note(card, group.parent.path + ' · ' + (group.parent.line + 1));
        const undo = button(card, this.t('Undo'), async () => {
          if (undo.disabled || !card.isConnected) return;
          undo.disabled = true;
          try {
            const current = service.receipts().find(g => JSON.stringify(g) === key);
            if (!current) throw new Error('Expired');
            await service.undo(current);
          } catch {
            note(card, this.t('Check the task and overview before trying again.')).setAttribute('role', 'alert');
            undo.disabled = false;
          }
          this.refreshSplits();
        });
        note(card, this.t('Undo records stay on this device for up to 7 days. Return to this build to undo.'));
      });
    }
    reconcileCards(this.splitSlot, this.splitCards, cards);
  }

  private taskList?: HTMLElement;
  private taskRevision?: string;
  private taskBrief?: Bot['taskBrief'];
  private hasBrief = false;
  private clearTaskExpiry?: () => void;
  refreshTasks(follow = false) {
    this.refreshSplits();
    const tasks = this.host.tasks;
    if (!tasks || !this.taskList) return;
    const brief = this.hasBrief ? this.bot?.taskPlan : undefined;
    const answer = this.follow?.actions?.last?.id;
    const revision = JSON.stringify([tasks.revision(), answer]);
    if (follow || (answer && this.taskRevision !== revision)) this.paintFollow();
    if (this.taskRevision === revision && this.taskBrief === brief) return;
    this.taskBrief = brief;
    this.taskRevision = revision;
    const active = this.taskList.ownerDocument?.activeElement as HTMLElement | null;
    const focused = active && this.taskList.contains(active) ? active.dataset : undefined;
    const scroll = this.feed.scrollTop;
    const atEnd = scroll + this.feed.clientHeight >= this.feed.scrollHeight - 1;
    this.taskList.empty();
    this.clearTaskExpiry?.();
    const cards = tasks.list();
    renderTaskCards(this.taskList, this.t, tasks, cards.filter(card => card.id !== answer), undefined,
      brief && this.bot && this.navigation && { brief, bot: this.bot, see: this.navigation.see }, this.taskStatus);
    this.clearTaskExpiry = scheduleTaskExpiry(this.taskList, cards, () => {
      if (this.disposed) return;
      this.taskRevision = undefined;
      this.refreshTasks();
    });
    if (focused?.tangrowTaskResult || focused?.tangrowTaskChange) {
      this.feed.scrollTop = scroll;
      if (focused.tangrowTaskResult) focusTaskResult(this.taskList, focused.tangrowTaskResult);
      else Array.from(this.taskList.querySelectorAll<HTMLInputElement>('[data-tangrow-task-change]'))
        .find(box => box.dataset.tangrowTaskChange === focused.tangrowTaskChange)?.focus({ preventScroll: true });
    } else if (atEnd && !this.preview?.isConnected && !this.waiting && this.q.busy !== this.key) this.scroll();
    else this.feed.scrollTop = scroll;
  }

  private latestAnswer?: HTMLElement;

  private scroll(target?: HTMLElement) {
    if (target?.scrollIntoView) target.scrollIntoView({ block: 'start', inline: 'nearest' });
    else this.feed.scrollTop = this.feed.scrollHeight;
  }

  private refresh(earlier = false) {
    if (this.disposed || !this.thread) return;
    const { t, conversation } = this;
    const running = this.q.busy === this.key;
    this.releaseReceipt?.();
    this.releaseReceipt = undefined;
    this.feed.empty();
    this.latestAnswer = undefined;
    const title = this.feed.createDiv({ cls: 'tangrow-bot-thread-title' });
    title.createEl('strong', { text: conversation?.title || t('Main thread') });
    button(title, conversation ? t('Back to chat') : t('Ordinary conversations'), this.ordinary);
    this.status.textContent = this.q.label() ?? t('Review access again');
    const last = !conversation && this.settings?.latestSetting;
    if (last) {
      const row = this.feed.createDiv({ cls: 'tangrow-bot-card' });
      note(row, this.settingLabel(last.after));
      button(row, t('Change back'), () => {
        if (this.disposed || !this.settings) return;
        try { if (!this.settings.undoSetting(last)) return this.error(); this.refresh(); }
        catch { this.error(); }
      });
    }
    if (conversation) {
      note(this.feed, t('Only this question goes to Bot. Previous chat turns stay here.'));
      if (conversation.anchor && !this.thread.selected.length) note(this.feed, t('Include the project for {path} if available.', { path: conversation.anchor }));
    }
    if (!this.q.ready()) {
      note(this.feed, t('Review the connection and sources before sending questions.')).setAttribute('role', 'alert');
      button(this.feed, t('Manage read access'), this.manage, true);
    } else if (!this.thread.turns.length) {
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
    const thread = this.thread;
    let more: HTMLButtonElement | undefined;
    if (!conversation && this.q.hasEarlier(thread)) {
      more = button(this.feed, t('Show earlier messages'), async () => {
        if (!more || more.disabled) return;
        more.disabled = true;
        try {
          if (await this.q.earlier(thread)) this.refresh(true);
        } catch {
          if (!this.disposed) note(this.feed, t('Could not load earlier messages. Reopen the thread to try again.')).setAttribute('role', 'alert');
        } finally { more.disabled = false; }
      });
    }
    for (const [index, turn] of thread.turns.entries()) {
      const retry = () => {
        if (this.composition || this.input.disabled || (this.input.value.trim() && this.input.value.trim() !== turn.question)) return;
        this.thread!.selected = turn.selected.slice();
        this.input.value = turn.question;
        this.edit();
        this.chosen();
        this.input.focus();
      };
      const start = this.feed.childElementCount;
      const pair = recoveries.get(turn);
      try { this.latestAnswer = renderTurn(this.feed, pair?.recovered ?? turn, this.host, t, this.q, this.status, () => this.error(), retry); }
      catch {
        if (pair) thread.turns[index] = pair.original;
        while (this.feed.childElementCount > start) this.feed.children[start]!.remove();
        this.latestAnswer = note(this.feed, t('This question and answer cannot be displayed because the record is damaged. Other questions and answers are unaffected.'));
      }
    }
    if (this.q.failedFor(this.key)) note(this.feed, t(!conversation && this.q.mainDamaged ? 'The main conversation on this device is damaged, so new messages cannot be saved. The saved record was not changed. To start over, open Ordinary conversations, then More actions, then Clear all conversations. This also deletes ordinary conversations.' : 'Could not save on this device. Keep this tab open.')).setAttribute('role', 'alert');
    if (!conversation && this.bot && this.navigation) this.summary = mainBrief(this.feed.createDiv(), this.bot, this.host, t, this.navigation);
    if ((!conversation || conversation.anchor) && this.host.tasks) {
      this.relaySlot = this.feed.createDiv();
      this.relayCards.clear();
    }
    this.refreshRelay();
    if (!conversation && this.host.tasks) {
      this.followSlot = this.feed.createDiv();
      this.splitSlot = this.feed.createDiv();
      this.splitCards.clear();
      this.taskList = this.feed.createDiv({ attr: { tabindex: '-1', role: 'group', 'aria-label': t('Tasks') } });
      this.taskRevision = undefined;
      this.refreshFollow();
    }
    if (!conversation && this.bot) this.releaseReceipt = mountMainReceipts(this.feed, this.bot, this.host, t);
    if (this.q.busy && !running) note(this.feed, t('Bot is answering in another conversation.'));
    if (!this.composition) this.input.value = this.thread.draft;
    this.input.disabled = running || !this.q.ready();
    this.add.disabled = this.input.disabled;
    this.chosen();
    this.icon(this.send, running ? 'square' : 'arrow-up', running ? t('Stop answering') : t('Send question'));
    this.sync();
    if (earlier) {
      this.feed.scrollTop = 0;
      (more ?? this.feed).focus({ preventScroll: true });
    } else this.scroll(running || this.waiting ? this.latestAnswer : undefined);
  }

  private sync() {
    const running = this.q.busy === this.key;
    this.add.disabled = this.input.disabled || !!this.composition;
    this.send.disabled = !running && (this.waiting || !!this.composition || !this.q.ready() || !!this.q.busy || !this.input.value.trim() || this.choices.querySelectorAll('button').length > 0);
    this.input.rows = Math.min(4, Math.max(1, this.input.value.split('\n').length));
  }

  private visibleSelection = '[]';

  private chosen() {
    this.visibleSelection = JSON.stringify(this.thread?.selected ?? []);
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
    this.choices.empty();
    this.mentions();
    this.sync();
  }

  private mentions() {
    const match = this.mentionMatch();
    if (!match) return;
    const revision = this.revision;
    const end = this.input.selectionStart;
    const start = end - match[1]!.length - 1;
    const paths = this.q.candidates(match[1]!).filter(p => !this.thread!.selected.includes(p));
    if (!paths.length) note(this.choices, this.t('No available sources.'));
    this.highlighted = 0;
    paths.forEach((path, index) => {
      const item = button(this.choices, path, () => {
        if (this.composition || this.disposed || this.revision !== revision) return;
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
      this.sync();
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

  private settingLabel(value: string | boolean) {
    return typeof value === 'string' ? this.t('Prepare the daily brief at {time}', { time: value })
      : this.t(value ? 'Include weekend briefs' : 'Skip weekend briefs');
  }

  // Wording alone cannot tell a rule from a question about "always" or
  // "every time", so the user decides and the draft stays until then.
  private offerRule(rule: string, draft: string) {
    this.preview?.remove();
    const card = this.preview = this.feed.createDiv({ cls: 'tangrow-bot-card', attr: { tabindex: '-1' } });
    note(card, this.t('Save this as a preference, or send it as a question?'));
    const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
    this.cancel(actions);
    button(actions, this.t('Send as a question'), () => { if (this.preview === card) return this.submit(true); });
    button(actions, this.t('Preview preference'), () => {
      if (!this.disposed && this.preview === card && this.thread?.draft === draft) this.remember?.(rule, draft);
    }, true);
    this.scroll();
    card.focus({ preventScroll: true });
  }

  private offerMemory(draft: string, revision: number, repeated?: string) {
    this.preview?.remove();
    const card = this.preview = this.feed.createDiv({ cls: 'tangrow-bot-card', attr: { tabindex: '-1' } });
    const valid = () => !this.disposed && !this.composition && this.preview === card && revision === this.revision
      && this.thread?.draft === draft && !this.thread.selected.length;
    note(card, this.t(repeated ? 'You mentioned this twice. Preview it for Your rules?' : 'Allow memory in read access before using it.'));
    if (!repeated || this.bot && !this.bot.access(false)) button(card, this.t('Review access again'), () => { if (valid()) this.manage(); });
    else button(card, this.t('Preview preference'), () => { if (valid()) this.remember?.(repeated, draft); });
    if (repeated) button(card, this.t('Continue asking'), () => { if (valid()) void this.submit(true); });
    this.cancel(card);
    this.scroll(card);
    card.focus({ preventScroll: true });
  }

  private async submit(continueAsQuestion = false) {
    if (this.q.busy === this.key) { this.q.stop(); return; }
    if (!this.thread || this.waiting || this.composition || this.send.disabled || this.disposed) return;
    const revision = this.revision;
    const draft = this.thread.draft;
    if (!this.conversation && (draft !== this.input.value || this.visibleSelection !== JSON.stringify(this.thread.selected))) {
      // Newly selected sources always get their own confirmation. With a
      // different question or a cleared selection, stop before direct send.
      const previewOnly = draft === this.input.value && this.thread.selected.length > 0;
      this.choices.empty();
      this.refresh();
      if (!previewOnly) {
        note(this.feed, this.t('Draft changed in another pane. Review the latest text and sources before sending.')).setAttribute('role', 'alert');
        return;
      }
    }
    const setting = !this.conversation && this.settings?.propose(draft);
    if (setting) {
      this.preview?.remove();
      const card = this.preview = this.feed.createDiv({ cls: 'tangrow-bot-card', attr: { tabindex: '-1' } });
      note(card, this.settingLabel(setting.after));
      note(card, this.t('The automatic brief switch will stay unchanged.'));
      button(card, this.t('Cancel'), () => card.remove());
      button(card, this.t('Confirm setting'), () => {
        if (this.disposed || this.preview !== card || revision !== this.revision || this.thread?.draft !== draft) return;
        try {
          if (!setting.confirm()) return this.error();
          this.q.draft(this.key, '', []);
          this.refresh();
        } catch { this.error(); }
      }, true);
      this.scroll();
      card.focus({ preventScroll: true });
      return;
    }
    if (this.delegate && !this.conversation && !this.thread.selected.length) {
      const matches = this.bot?.delegate?.outlineMatches(draft);
      if (matches?.length) {
        this.delegate(draft.trim(), draft, matches);
        return;
      }
    }
    const assign = /^(?:\/(?:交办|delegate)(?:\s+|$)|交给\s*(?:糖果|Bot)[：:,，\s]*|请帮我准备)(.*)$/isu.exec(draft.trim());
    if (assign) {
      if (this.delegate && !this.conversation && !this.thread.selected.length) this.delegate(assign[1]!.trim(), draft);
      else note(this.feed, this.t('Use /delegate in the main thread without selected sources.'));
      return;
    }
    const local = /^\/(?:记住|remember)(?:\s+|$)/iu.exec(draft.trim());
    if (/^(?:记住|remember)$/iu.test(draft.trim()) && !this.conversation && !this.thread.selected.length && this.remember)
      return this.remember(confirmedDetail(questionForMemory(this.thread.turns.at(-1))) || '', draft);
    if (local) {
      if (this.conversation || this.thread.selected.length || !this.remember) note(this.feed, this.t('Use /remember in the main thread without selected sources.'));
      else if (this.bot && !this.bot.access(false)) this.offerMemory(draft, revision);
      else this.remember(draft.trim().slice(local[0].length), draft);
      return;
    }
    if (!continueAsQuestion && this.remember && !this.conversation && !this.thread.selected.length && preference(draft.trim()))
      return this.offerRule(draft.trim(), draft);
    const selected = [...this.thread.selected];
    if (!this.conversation && this.brief && /^\/(?:简报|brief)$/iu.test(draft.trim())) {
      if (selected.length) {
        this.preview?.remove();
        this.preview = this.feed.createDiv({ cls: 'tangrow-bot-card', attr: { role: 'alert' } });
        note(this.preview, this.t('Briefs use the full approved scope. Remove the selected sources before running this command.'));
        this.scroll();
        return;
      }
      this.q.draft(this.key, '', []);
      this.brief();
      return;
    }
    // A second mention is still a draft. Offer a local preview before preparing
    // a request, and let the user explicitly take the ordinary question path.
    if (!continueAsQuestion && this.remember && !this.conversation && this.key === 'main' && !selected.length) {
      const quote = draft.trim();
      const rule = suggestedRule(quote);
      const now = Date.now();
      const matches = (turn: Turn) => suggestedRule(questionForMemory(turn, now)) === rule;
      let repeated = !!rule && this.thread.turns.some(matches);
      if (rule && !repeated && this.q.hasEarlier(this.thread)) {
        this.waiting = true;
        this.sync();
        try { repeated = await this.q.earlier(this.thread, matches); }
        catch { this.error(); return; }
        finally { this.waiting = false; this.sync(); }
        if (this.disposed || this.composition || revision !== this.revision || this.thread.draft !== draft || this.thread.selected.length) return;
      }
      if (repeated) return this.offerMemory(draft, revision, quote);
    }
    this.preview?.remove();
    this.waiting = true;
    this.sync();
    try {
      const plan = await this.q.prepare({ thread: this.key, goal: draft, selected, anchor: this.conversation?.anchor });
      if (this.disposed || this.revision !== revision || this.thread.draft !== draft || JSON.stringify(this.thread.selected) !== JSON.stringify(selected)) return;
      if (plan.kind === 'direct') { await this.run(plan); return; }
      this.preview = this.feed.createDiv({ cls: 'tangrow-bot-card', attr: { tabindex: '-1' } });
      if (plan.kind === 'selected') this.confirmSources(this.preview, plan);
      else this.folders(this.preview, plan);
      this.scroll(this.preview);
      this.preview.focus({ preventScroll: true });
    } catch { if (!this.disposed) this.error(); }
    finally { this.waiting = false; this.sync(); }
  }

  private async run(plan: Plan, decision?: Decision) {
    if (this.disposed || this.composition || this.q.busy) return;
    this.preview?.remove();
    this.preview = undefined;
    this.waiting = true;
    this.input.disabled = this.add.disabled = true;
    try {
      const main = decision !== 'history' && !this.conversation && !plan.selected.length && plan.thread === 'main';
      const capture = main ? this.bot?.facts?.capture() : undefined;
      const log = capture && this.bot?.memory.logs.capture();
      const lookup = log?.make('lookup');
      let hint: string | undefined;
      let longRules = false;
      const turn = await this.q.send(plan, decision, capture ? clause => { hint = clause; } : undefined,
        main ? () => { longRules = true; } : undefined);
      if (longRules && !this.disposed && this.bot?.grants?.memory && turn.outcome?.requests && turn.outcome.state === 'done')
        note(this.feed, this.t('Your rules exceed 2,000 characters. The full text is still included. Shorten your rules before adding another preference.'));
      if (main && turn.outcome?.state === 'done' && turn.outcome.requests && turn.outcome.blocks.length && !turn.outcome.steps.some(step => step.suspicious)) {
        if (lookup && log && capture?.valid() && this.bot?.access(true) === log.token) {
          lookup.lookup = { notes: new Set(turn.outcome.read.map(part => part.path)).size, steps: turn.outcome.requests };
          await log.send(lookup).catch(() => { if (!this.disposed) this.error(); });
        }
        const result = await capture?.(turn.question, undefined, hint).catch(() => undefined);
        if (result && !this.disposed && this.bot) factNotice(this.feed, this.bot, this.t, result);
        this.scroll(this.latestAnswer);
      }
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
    let folders: string[] = [];
    const history = plan.history;
    const limited = history && !history.empty && button(card, t(history.memory && history.log ? 'Only check authorized Bot memory and logs'
      : history.memory ? 'Only check authorized Bot memory' : 'Only check authorized Bot logs'), () => {
      if (this.preview === card && !folders.length) return this.run(plan, 'history');
    });
    if (history?.empty) note(card, t('No memory or logs to search in this scope.'));
    else if (history) note(card, t('Send this question and permitted results to {name} once. No ordinary notes or access changes.', { name: plan.connection }));
    else note(card, t('I can’t read ordinary notes yet. Choose folders to search.'));
    card.createEl('h4', { text: t('Where should I look?') });
    const choices = card.createDiv({ cls: 'tangrow-bot-folders' });
    const inputs = new Map<string, HTMLInputElement>();
    for (const item of plan.folders) {
      const label = t('{folder} · Notes ({count})', { folder: item.path, count: item.count });
      inputs.set(item.path, check(choices, label, false, on => {
        folders = distinctFolders(on ? [...folders, item.path] : folders.filter(p => p !== item.path));
        refresh();
      }));
    }
    if (!plan.folders.length) note(choices, t('No available folders. Use @ to choose an allowed note.'));
    const summary = card.createEl('p', { cls: 'tangrow-bot-note', attr: { 'aria-live': 'polite' } });
    const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
    const once = button(actions, t('Just this once'), () => this.run(plan, { folders, remember: false }), true);
    const background = this.bot && accessEffects(card, this.bot, t);
    const always = button(actions, t('Always allow'), () => this.run(plan, { folders, remember: true, background: background?.checked }));
    this.cancel(card);
    function refresh() {
      for (const [path, input] of inputs) {
        input.disabled = folders.some(parent => path.startsWith(parent + '/'));
        input.checked = input.disabled || folders.includes(path);
      }
      always.disabled = once.disabled = !folders.length;
      if (limited) limited.disabled = !!folders.length;
      const count = plan.folders.reduce((n, item) => n + (folders.includes(item.path) ? item.count : 0), 0);
      summary.textContent = t('Selected notes · {count}. Text goes to {name}.', { count, name: plan.connection });
    }
    refresh();
  }
}

const questionWords = /[?？]|哪(?!怕)|谁|多少|什么|怎么|为什么|是否|几[个条件]|吗|呢/u;

function suggestedRule(text: string) {
  if (questionWords.test(text)) return;
  return ruleIntent(text)?.rule ?? (suggestRule(text) ? text : undefined);
}

export function preference(text: string) {
  return !!ruleIntent(text)?.explicit && !questionWords.test(text);
}
