import type { Bot } from '../entry';
import type { ViewHost } from '../host';
import type { Translate } from './labels';

export function statusBar(host: ViewHost, bot: Bot, icon: string, t: Translate,
  show: (page: 'brief' | 'settings' | 'assigned') => Promise<void>) {
  let root: HTMLElement | undefined;
  let control: HTMLButtonElement | undefined;
  let stop: (() => void) | undefined;
  let menu: HTMLElement | undefined;
  const decisions = () => t('Waiting for my decision · {count}', { count: bot.waitingForDecision });
  function remove() {
    menu?.remove();
    menu = undefined;
    root?.remove();
    root = control = undefined;
  }
  function open() {
    if (!control || !bot.established) return;
    if (menu?.matches(':popover-open')) { menu.hidePopover(); return; }
    menu?.remove();
    const box = menu = control.ownerDocument.body.createDiv({
      cls: 'tangrow-bot-status-menu', attr: { popover: 'auto', role: 'dialog', 'aria-label': t('Bot') }
    });
    box.addEventListener('toggle', () => control?.setAttribute('aria-expanded', String(box.matches(':popover-open'))));
    const action = (label: string, run: () => void) => {
      const item = box.createEl('button', { text: label, attr: { type: 'button' } });
      item.addEventListener('click', () => {
        box.hidePopover();
        if (bot.established && control) run();
      });
      return item;
    };
    const first = action(decisions(), () => { void show('assigned'); });
    const settings = bot.briefs.settings;
    if (settings) {
      action(t(settings.proactive ? 'Pause proactive help' : 'Resume proactive help'), () => {
        if (settings !== bot.briefs.settings) return;
        try { bot.briefs.update({ proactive: !settings.proactive }); }
        catch { void show('settings'); }
      });
    } else action(t('Review and enable daily briefs'), () => { void show('settings'); });
    box.showPopover();
    first.focus();
  }
  function update() {
    if (!host.statusBar || !bot.established || bot.removal) {
      stop?.();
      stop = undefined;
      remove();
      return;
    }
    stop ??= host.subscribe(update);
    if (!control) {
      root = host.statusBar();
      control = root.createEl('button', { cls: 'tangrow-bot-indicator clickable-icon', attr: { type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' } });
      control.addEventListener('click', open);
      host.setIcon(control, icon);
      if (bot.waitingForDecision) control.createSpan({ text: String(bot.waitingForDecision) });
    }
    const paused = bot.briefs.settings?.proactive === false;
    const label = [t('Bot'), decisions(), paused && t('Paused')].filter(Boolean).join(' · ');
    control.title = label;
    control.setAttribute('aria-label', label);
    control.classList.toggle('is-paused', paused);
  }
  return {
    update,
    dispose() { stop?.(); remove(); }
  };
}
