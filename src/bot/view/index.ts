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
import { BotPanel } from './panel';
import { singleTab } from './tab';

const TYPE = 'tangrow-bot';
const ICON = 'tangrow-bot-sprout';
const SPROUT = '<g fill="none" stroke="currentColor" stroke-width="7" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M29 12h42a20 20 0 0 1 20 20v26a20 20 0 0 1-20 20H49L26 92V78A20 20 0 0 1 9 58V32a20 20 0 0 1 20-20Z"/>'
  + '<path d="M50 63V49C50 35 61 29 74 29C74 43 66 51 50 51ZM50 54C34 54 27 46 27 35C40 35 50 41 50 54Z"/></g>';

export function registerTab(host: ViewHost, bot: Bot) {
  registerLabels();
  const t = translator(host.language);
  host.registerIcon(ICON, SPROUT);
  const removal = new EventTarget();
  let disposed = false;
  class BotView extends host.ItemView {
    private panel?: BotPanel;
    getViewType() { return TYPE; }
    getDisplayText() { return t('Bot'); }
    getIcon() { return ICON; }
    async onOpen() {
      if (disposed) return;
      this.panel = new BotPanel(this, host, bot, removal);
      this.panel.mount();
    }
    delegate(row: Row, kind?: 'relay' | 'proactive', goal?: string) { this.panel?.delegateTask(row, kind, goal); }
    settings() { this.panel?.openSettings(); }
    results() { this.panel?.openResults(); }
    decisions() { this.panel?.openDecisions(); }
    showTasks() { this.panel?.showTasks(); }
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
    const label = count ? t('Open Bot') + ' · ' + t('Waiting for my decision · {count}', { count }) : t('Open Bot');
    if (control.title === label) return;
    control.title = label;
    control.setAttribute('aria-label', label);
  };
  const sync = () => {
    if (disposed) return;
    if (!bot.established || !bot.briefs.started) {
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
      host.setIcon(control, ICON);
      control.addEventListener('click', event => {
        if (!bot.established || disposed) return;
        if (!host.menu) { void openResults(); return; }
        const count = bot.delegate?.count;
        host.menu(event, [
          ...(count ? [{ label: t('Waiting for my decision · {count}', { count }), run: () => { void openDecisions(); } }] : []),
          { label: t('Open Bot'), run: () => { if (!disposed && bot.established) void reveal(); } },
          { label: t('Results'), run: () => { void openResults(); } },
          { label: bot.briefs.active ? t('Pause proactive help') : t('Resume proactive help'),
            run: () => { if (!disposed && bot.established) bot.briefs.setActive(!bot.briefs.active); } }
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
    taskHints() {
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
      return hints;
    },
    today() {
      if (disposed || !bot.established) return;
      const page = bot.briefs.page(false);
      if (page) return { label: t('Today’s brief · {count} important', { count: page.urgent }), open: openResults };
    },
    icon: ICON,
    get label() { return t('Bot'); },
    get detail() { return t('Open alongside'); },
    get command() { return t('Open Bot'); },
    taskActions(parent: HTMLElement, item: import('../../task-edit').TaskLineRef & { path: string }, later: string) {
      const relay = !disposed && bot.relays?.list.find(d => d.patch.path === item.path && d.patch.line === item.line);
      if (relay) relayCard(parent, bot.relays, relay, t, true);
      const first = !disposed && bot.relays?.firstFor().find(f => f.row.path === item.path && f.row.line === item.line);
      if (first) firstCard(parent, bot.relays, first, t, true);
      const follow = !disposed && bot.followUps?.find(item);
      if (follow) followCard(parent, bot.followUps, follow, t, true,
        bot.delegate?.enabled ? (target, goal) => this.delegateTask(target, undefined, goal) : undefined);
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
      const leaf = await reveal();
      if (!disposed && leaf.view instanceof BotView) leaf.view.showTasks();
    },
    async open(source?: ChatSource) {
      if (disposed) return;
      const leaf = await reveal();
      if (source && !disposed && leaf.view instanceof BotView) leaf.view.ask(source);
    },
    dispose() {
      disposed = true;
      unsubscribe?.();
      bot.delegate?.removeEventListener('change', sync);
      bot.briefs?.removeEventListener('change', sync);
      status?.remove();
    }
  };
}
