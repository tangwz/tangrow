import type { ChatSource } from '../../engine/chat';
import type { Bot } from '../entry';
import { button } from './controls';
import type { TaskStart, TaskTarget, ViewHost } from '../host';
import { registerLabels, translator } from './labels';
import { BotPanel } from './panel';
import { singleTab } from './tab';
import { summarize } from '../brief';
import { statusBar } from './status';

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
    editTask(start: TaskStart) { this.panel?.editTask(start); }
    show(page: 'brief' | 'settings' | 'assigned') {
      if (page === 'brief') this.panel?.openBrief();
      if (page === 'settings') this.panel?.openSettings();
      if (page === 'assigned') this.panel?.openDecisions();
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
  const show = async (page: 'brief' | 'settings' | 'assigned') => {
    if (disposed || !bot.established) return;
    const leaf = await reveal();
    if (!disposed && leaf.view instanceof BotView) leaf.view.show(page);
  };
  const status = statusBar(host, bot, ICON, t, show);
  return {
    icon: ICON,
    refreshStatus: status.update,
    get today() {
      const items = bot.briefs.items();
      if (!items.length) return;
      const label = t('Today’s brief · {count} important', { count: summarize(items).important });
      const count = bot.waitingForDecision;
      return { label: count ? label + ' · ' + t('Waiting for my decision · {count}', { count }) : label, open: () => show('brief') };
    },
    get label() { return t('Bot'); },
    get detail() { return t('Open alongside'); },
    get command() { return t('Open Bot'); },
    taskActions(parent: HTMLElement, task: TaskTarget, later: boolean) {
      const row = parent.createDiv({ cls: 'tangrow-tasks-field tangrow-bot-task-actions' });
      row.createSpan({ cls: 'tangrow-tasks-field-label', text: t('Bot') });
      const actions = row.createDiv({ cls: 'tangrow-chips' });
      const add = (kind: TaskStart['kind'], label: string) => button(actions, label, async () => {
        if (disposed || !bot.tasks) return;
        const leaf = await reveal();
        if (!disposed && bot.tasks && leaf.view instanceof BotView) leaf.view.editTask({ task, kind });
      });
      add('plan', t('⏳ Plan…'));
      add('due', t('📅 Due…'));
      if (!later && bot.tasks?.laterTag()) add('later', t('Move to Later…'));
      add('complete', t('Mark complete…'));
    },
    async open(source?: ChatSource) {
      if (disposed) return;
      const leaf = await reveal();
      if (source && !disposed && leaf.view instanceof BotView) leaf.view.ask(source);
    },
    dispose() {
      disposed = true;
      status.dispose();
    }
  };
}
