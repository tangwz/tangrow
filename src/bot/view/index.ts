import { firstCard } from './first';
import type { ChatSource } from '../../engine/chat';
import type { Bot } from '../entry';
import type { ViewHost } from '../host';
import { registerLabels, translator } from './labels';
import { button } from './controls';
import type { Row } from '../../engine/assignment';
import { splitCard } from './split';
import { relayCard, stepLabel } from './relay';
import { followCard } from './follow-up';
import { taskActions } from './tasks';
import { detailAnswer, taskStatus } from './tomorrow';
import { BotPanel } from './panel';
import { botIcon, candyIcon } from './icon';
import { singleTab } from './tab';

const TYPE = 'tangrow-bot';

export function registerTab(host: ViewHost, bot: Bot) {
  registerLabels();
  const t = translator(host.language);
  host.registerIcon(botIcon, candyIcon);
  const removal = new EventTarget();
  let disposed = false;
  class BotView extends host.ItemView {
    private panel?: BotPanel;
    getViewType() { return TYPE; }
    getDisplayText() { return t('Bot'); }
    getIcon() { return botIcon; }
    async onOpen() {
      if (disposed) return;
      this.panel = new BotPanel(this, host, bot, removal);
      this.panel.mount();
    }
    delegate(row: Row, kind?: 'relay' | 'proactive', goal?: string) { this.panel?.delegateTask(row, kind, goal); }
    settings() { this.panel?.openSettings(); }
    results() { this.panel?.openResults(); }
    decisions() { this.panel?.openDecisions(); }
    showTasks() {
      if (!this.panel?.showTasks()) throw Error('Task review unavailable');
    }
    ask(source: ChatSource) { this.panel?.ask(source); }
    async onClose() {
      this.panel?.destroy();
      this.panel = undefined;
    }
  }
  host.registerView(TYPE, leaf => new BotView(leaf));
  const reveal = singleTab({
    existing: () => host.leaves(TYPE)[0],
    create: () => host.createLeaf(TYPE),
    reveal: async leaf => {
      if (disposed) return;
      await host.reveal(leaf);
      if (!disposed && leaf.isDeferred) await leaf.loadIfDeferred();
    }
  });
  const openResults = async () => {
    if (disposed || !bot.established) return;
    const leaf = await reveal();
    if (!disposed && leaf.view instanceof BotView && bot.established) leaf.view.results();
  };
  const openDecisions = async () => {
    if (disposed || !bot.established || !bot.delegate?.count) return;
    const leaf = await reveal();
    if (!disposed && leaf.view instanceof BotView && bot.established && bot.delegate.count) leaf.view.decisions();
  };
  let status: HTMLElement | undefined;
  let control: HTMLButtonElement | undefined;
  let unsubscribe: (() => void) | undefined;
  const updateLabel = () => {
    if (!control) return;
    const count = bot.delegate?.count;
    const parts = [t('Open Bot')];
    if (!bot.briefs.active) parts.push(t('Proactive help paused'));
    if (count) parts.push(t('Waiting for my decision · {count}', { count }));
    const label = parts.join(' · ');
    if (control.title === label) return;
    control.title = label;
    control.setAttribute('aria-label', label);
  };
  let stopPruning: (() => void) | undefined;
  function prune() {
    if (disposed || !bot.trial || !bot.established || !bot.briefs.started) return;
    void bot.trial.read().catch(() => {});
    const now = new Date();
    const timer = setTimeout(prune, new Date(now).setHours(24, 0, 0, 0) - now.getTime());
    stopPruning = () => clearTimeout(timer);
  }
  const sync = () => {
    if (disposed) return;
    if (!stopPruning) prune();
    if (!bot.established || !bot.briefs.started) {
      stopPruning?.();
      stopPruning = undefined;
      status?.remove();
      status = undefined;
      control = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
    } else if (host.status && !status) {
      status = host.status();
      control = status.createEl('button', { cls: 'clickable-icon', attr: { type: 'button' } });
      if (host.menu) control.setAttribute('aria-haspopup', 'menu');
      unsubscribe = host.subscribe?.(updateLabel);
      host.setIcon(control, botIcon);
      control.addEventListener('click', event => {
        if (!bot.established || disposed) return;
        if (!host.menu) { void openResults(); return; }
        const count = bot.delegate?.count;
        host.menu(event, [
          ...(count ? [{ label: t('Waiting for my decision · {count}', { count }), run: () => { void openDecisions(); } }] : []),
          { label: t('Open Bot'), run: () => { if (!disposed && bot.established) void reveal(); } },
          { label: t('Results'), run: () => { void openResults(); } },
          ...(bot.manualOnly ? [] : [{ label: bot.briefs.active ? t('Pause proactive help') : t('Resume proactive help'),
            run: () => { if (!disposed && bot.established && !bot.manualOnly) bot.briefs.setActive(!bot.briefs.active); } }])
        ]);
      });
    }
    if (status && control) {
      const count = bot.delegate?.count;
      updateLabel();
      let badge = status.querySelector<HTMLElement>('.tangrow-bot-decisions');
      if (!badge) badge = status.createSpan({ cls: 'tangrow-bot-decisions', attr: { 'aria-hidden': 'true' } });
      badge.textContent = count ? String(count) : '';
    }
    host.refresh?.();
  };
  bot.delegate?.addEventListener('change', sync);
  bot.briefs?.addEventListener('change', sync);
  return {
    taskStatus,
    taskHints(expanded?: Pick<Row, 'path' | 'line'>) {
      const hints = new Map<string, string>();
      if (disposed || !bot.authorized()) return hints;
      for (const { step, row, progress } of bot.relays.firstFor()) {
        if (!step.removed) hints.set(JSON.stringify([row.path, row.line]), progress === 1
          ? t('Is this task done?') : stepLabel(t, { owner: 'user', text: step.text }));
      }
      for (const d of bot.relays.list) {
        const next = bot.relays.displayStep(d);
        if (next && !d.relay?.hidden) hints.set(JSON.stringify([d.patch.path, d.patch.line]), stepLabel(t, next));
      }
      if (!bot.delegate?.enabled || !bot.questions.ready()) return hints;
      for (const row of bot.delegate.candidates('')) {
        // The expanded card already shows progress and owns the approval controls.
        if (expanded?.path === row.path && expanded.line === row.line) continue;
        const key = JSON.stringify([row.path, row.line]);
        if (hints.has(key)) continue;
        const group = bot.splits.group(row);
        if (!group || group.first || group.phase || !group.children?.length) continue;
        const done = bot.splits.progress(group);
        if (done === undefined) continue;
        const count = group.children.length;
        const progress = t('Tasks') + ' ' + done + '/' + count;
        hints.set(key, done === count && !group.dismissed ? progress + ' · ' + t('Is this task done?') : progress);
      }
      return hints;
    },
    today() {
      if (disposed || !bot.established) return;
      const page = bot.briefs.page(false);
      if (page) return { label: t('Today’s brief · {count} important', { count: page.urgent }), open: openResults };
    },
    icon: botIcon,
    get label() { return t('Bot'); },
    get detail() { return t('Open alongside'); },
    get command() { return t('Open Bot'); },
    taskActions(parent: HTMLElement, item: import('../../task-edit').TaskLineRef & { path: string }, later: string, actionStatus?: HTMLElement) {
      const relay = !disposed && bot.relays?.list.find(d => d.patch.path === item.path && d.patch.line === item.line);
      if (relay) relayCard(parent, bot.relays, relay, t, true);
      const first = !disposed && bot.relays?.firstFor().find(f => f.row.path === item.path && f.row.line === item.line);
      if (first) firstCard(parent, bot.relays, first, t, true);
      const follow = !disposed && bot.followUps?.find(item);
      const error = follow ? followCard(parent, bot.followUps, follow, t, true,
        bot.delegate?.enabled ? (target, goal) => this.delegateTask(target, undefined, goal) : undefined, undefined, actionStatus) : undefined;
      if (!disposed && bot.followUps) detailAnswer(parent, bot.followUps, t, item, actionStatus, error);
      if (disposed || !host.tasks || !bot.questions.ready()) return;
      taskActions(parent, t, host.tasks, item, later);
      if (!bot.delegate?.enabled) return;
      const row = bot.delegate.candidates('').find(r => r.path === item.path && r.line === item.line);
      if (row) {
        if (!relay && !first && (!follow || follow.moves < 3)) splitCard(parent, bot.splits, row, t);
        const current = bot.delegate.list.find(d => !d.starting && d.patch.tag === bot.delegate.tag && d.patch.path === row.path && d.patch.line === row.line && d.patch.after === row.original);
        const label = current?.state === 'decision' ? t('Waiting for you') : current?.state === 'working'
          ? t('Working') : current?.state === 'returned' ? t('Draft ready · Please review') : t('Assign to Bot…');
        button(parent, label, () => this.delegateTask(row));
      }
    },
    async delegateTask(row: Row, kind?: 'relay' | 'proactive', goal?: string) {
      const leaf = await reveal();
      if (!disposed && leaf.view instanceof BotView && bot.established) leaf.view.delegate(row, kind, goal);
    },
    async openSettings() {
      if (disposed) return;
      const leaf = await reveal();
      if (!disposed && leaf.view instanceof BotView) leaf.view.settings();
    },
    async openTasks() {
      if (disposed) return;
      const leaf = await reveal();
      if (disposed) return;
      if (!(leaf.view instanceof BotView)) throw Error('Task review unavailable');
      leaf.view.showTasks();
    },
    async open(source?: ChatSource) {
      if (disposed) return;
      const leaf = await reveal();
      if (disposed || !(leaf.view instanceof BotView)) return;
      if (source) return leaf.view.ask(source);
      const root = leaf.view.contentEl;
      if (!root.contains(root.ownerDocument.activeElement)) {
        root.querySelector('.tangrow-bot-header')?.querySelector('button')?.focus({ preventScroll: true });
      }
    },
    dispose() {
      disposed = true;
      stopPruning?.();
      unsubscribe?.();
      bot.delegate?.removeEventListener('change', sync);
      bot.briefs?.removeEventListener('change', sync);
      status?.remove();
    }
  };
}
