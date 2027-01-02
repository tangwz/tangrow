import { Modal, Notice } from 'obsidian';
import type { AccessResult } from '../access';
import { ACTIVATING_MESSAGE, accessErrorMessage, openPurchase, renewAccess } from '../access-messages';
import type TangrowPlugin from '../main';
import { settingRows } from './sections';

const stateLabels = {
  not_started: 'Trial not started',
  trial: 'Trial in progress',
  expired: 'Trial expired',
  active: 'Activated',
  needs_network: 'Internet connection required'
} as const;

export function renderAccessStatus(container: HTMLElement, plugin: TangrowPlugin): void {
  const { state } = plugin.access.snapshot();
  container.empty();
  container.createSpan({ cls: `tangrow-settings-dot is-${state}`, attr: { 'aria-hidden': 'true' } });
  container.createSpan({ text: plugin.t(plugin.access.ownerBuild ? 'Owner build' : stateLabels[state]) });
}

class ReleaseConfirmation extends Modal {
  constructor(private host: TangrowPlugin, private release: () => void) { super(host.app); }

  onOpen(): void {
    this.setTitle(this.host.t('Release this device?'));
    this.contentEl.createEl('p', { text: this.host.t('You will need to enter your redemption code again to activate this device.') });
    const actions = this.contentEl.createDiv({ cls: 'modal-button-container' });
    actions.createEl('button', { text: this.host.t('Cancel') }).onclick = () => this.close();
    actions.createEl('button', { cls: 'mod-warning', text: this.host.t('Release this device') }).onclick = () => {
      this.close();
      this.release();
    };
  }

  onClose(): void { this.contentEl.empty(); }
}

export function renderActivation(container: HTMLElement, plugin: TangrowPlugin): { refresh(): void; dispose(): void } {
  const t = plugin.t.bind(plugin);
  const access = plugin.access;
  const rows = settingRows(plugin, 'activation');
  const renderVersion = () => {
    const version = rows.text(container, 'version');
    version.textContent = t('Current version v{version}', { version: plugin.manifest.version }) + ' · ';
    version.createEl('a', { text: t('Check for updates ↗'), href: 'https://github.com/tangwz/tangrow/releases', attr: { target: '_blank', rel: 'noopener noreferrer' } });
  };
  if (access.ownerBuild) {
    container.createEl('p', { text: t('This owner build is for your own vaults. Access is never restricted, the trial stays unused, and nothing is sent to the activation service.') });
    renderVersion();
    return { refresh() {}, dispose() {} };
  }
  const redemption = rows.row(container, 'redemption');
  const redemptionHelp = redemption.descEl.textContent;
  const formatId = `tangrow-redemption-format-${crypto.randomUUID()}`;
  redemption.controlEl.addClass('tangrow-redemption-controls');
  const code = redemption.controlEl.createEl('input', {
    type: 'text', placeholder: 'TGRW-XXXX-XXXX-XXXX-XXXX',
    attr: { 'aria-label': t('Redemption code'), 'aria-describedby': formatId, autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' }
  });
  const format = redemption.infoEl.createDiv({
    cls: 'tangrow-redemption-format', text: t('Format: {code}', { code: code.placeholder }),
    attr: { id: formatId, 'aria-hidden': 'true' }
  });
  const activate = redemption.controlEl.createEl('button', { cls: 'mod-cta', text: t('Activate this device') });
  const purchaseRow = rows.row(container, 'purchase');
  purchaseRow.controlEl.createEl('button', { text: t('Buy with Alipay ↗') }).onclick = () => openPurchase(plugin.settings.language);
  const trialRow = rows.row(container, 'trial');
  const trial = trialRow.controlEl.createEl('button', { text: t('Start 24-hour trial') });
  const message = container.createEl('p', { cls: 'tangrow-access-message', attr: { role: 'status' } });
  const entitlement = rows.row(container, 'entitlement');
  const entitlementValue = entitlement.controlEl.createSpan();
  const devices = rows.row(container, 'devices');
  const deviceCount = devices.controlEl.createSpan();
  const renew = devices.controlEl.createEl('button', { text: t('Refresh linked devices') });
  const release = devices.controlEl.createEl('button', { text: t('Release this device') });
  const list = container.createEl('ul', { cls: 'tangrow-settings-devices' });
  const limitHelp = container.createEl('p', { text: t('All computer slots are in use. Release an old computer, wait until it has gone 45 days without renewal, or contact the seller. Releasing a phone or tablet frees no slot.') });

  container.createEl('p', { text: t('One purchase covers all local features, including future versions. AI usage is billed by the provider you connect, through an API key or a local AI tool. Claudian is a separate plugin.') });
  container.createEl('p', { text: t('A code covers up to 3 computers; phones and tablets do not count toward the limit. Go online to activate and at least once every 30 days to renew.') });
  renderVersion();

  let busy = false;
  let disposed = false;
  let messageKind: 'status' | 'error' | 'activation_in_progress' = 'status';
  let confirmation: ReleaseConfirmation | undefined;
  let renderedList: typeof access.deviceList | undefined;

  function refresh(): void {
    const { state, remainingMs } = access.snapshot();
    const minutes = Math.ceil(remainingMs / 60000);
    const hours = Math.floor(minutes / 60);
    entitlementValue.textContent = state === 'trial'
      ? hours > 0 ? t('Trial remaining: {hours} h {minutes} min', { hours, minutes: minutes % 60 })
        : t('Trial remaining: {minutes} min', { minutes })
      : t(stateLabels[state]);
    const hasLease = access.hasLease();
    const full = access.deviceLimitReached;
    redemption.descEl.textContent = hasLease ? t(accessErrorMessage('release_first')) : redemptionHelp;
    format.hidden = hasLease;
    code.disabled = hasLease;
    activate.disabled = busy || hasLease;
    purchaseRow.settingEl.hidden = hasLease;
    trialRow.settingEl.hidden = state !== 'not_started';
    trial.disabled = busy;
    release.hidden = !hasLease;
    release.disabled = busy;
    renew.hidden = !hasLease;
    renew.disabled = busy;
    renew.textContent = t(state === 'needs_network' ? 'Renew online' : 'Refresh linked devices');
    if (hasLease && messageKind === 'activation_in_progress') showMessage('');
    message.hidden = !message.textContent;
    limitHelp.hidden = !full;
    const visibleList = full || hasLease ? access.deviceList : null;
    deviceCount.textContent = visibleList
      ? visibleList.mobileDevices?.length
        ? t('Computers {used}/{limit} · Phones and tablets {mobile}', { used: visibleList.devices.length, limit: visibleList.deviceLimit, mobile: visibleList.mobileDevices.length })
        : `${visibleList.devices.length}/${visibleList.deviceLimit}`
      : t(hasLease ? 'Refresh to load the device list.' : 'Activate to see linked devices.');
    if (renderedList === visibleList) return;
    renderedList = visibleList;
    list.empty();
    const linked = [...visibleList?.devices ?? [], ...visibleList?.mobileDevices ?? []];
    list.hidden = !linked.length;
    const dates = new Intl.DateTimeFormat(plugin.settings.language, { dateStyle: 'medium' });
    for (const device of linked) {
      const date = new Date(device.lastRenewedAt * 1000);
      const lastUsed = Number.isNaN(date.getTime()) ? t('Unknown date') : dates.format(date);
      list.createEl('li', { text: t(device.isCurrent ? '{platform} (this device) · Last used {date}' : '{platform} · Last used {date}', { platform: device.platform ?? t('Unknown device'), date: lastUsed }) });
    }
  }

  function showMessage(text: string, kind: typeof messageKind = 'status'): void {
    messageKind = kind;
    message.textContent = text;
    message.dataset.error = String(kind !== 'status');
  }

  async function run(operation: () => AccessResult | Promise<AccessResult>, success: string, progress = ''): Promise<void> {
    if (busy || disposed) return;
    busy = true;
    showMessage(progress && t(progress));
    refresh();
    try {
      const result = await operation();
      if (disposed) {
        if (result.ok || result.error === 'stale') return;
        if (result.error === 'activation_in_progress' && access.hasLease()) return;
        new Notice(t(accessErrorMessage(result.error)));
        return;
      }
      if (result.ok) showMessage(t(success));
      else showMessage(t(accessErrorMessage(result.error)), result.error === 'activation_in_progress' ? result.error : 'error');
    } catch (error) {
      if (!disposed) showMessage(plugin.error(error), 'error');
    } finally {
      busy = false;
      if (!disposed) refresh();
    }
  }

  activate.onclick = () => {
    const submitted = code.value;
    void run(async () => {
      const result = await access.activate(submitted);
      if (result.ok && code.value === submitted) code.value = '';
      return result;
    }, 'This device is activated.', ACTIVATING_MESSAGE);
  };
  code.onkeydown = (event) => {
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); activate.click(); }
  };
  trial.onclick = () => { void run(() => access.startTrial(), 'Your 24-hour trial has started.'); };
  renew.onclick = () => { void run(() => renewAccess(access), 'Access refreshed.'); };
  release.onclick = () => {
    confirmation = new ReleaseConfirmation(plugin, () => {
      confirmation = undefined;
      void run(() => access.release(), 'This device was released.');
    });
    confirmation.open();
  };

  refresh();
  return {
    refresh,
    dispose() {
      disposed = true;
      confirmation?.close();
    }
  };
}
