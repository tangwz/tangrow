import { Modal, Notice, type Setting } from 'obsidian';
import { isAgentId } from '../engine/providers/agent-ids';
import { isProviderPresetId, PROVIDER_PRESETS } from '../engine/providers/presets';
import { TASK_LABELS } from '../engine/review-view';
import { reportedCostLabel, usageCounts } from '../engine/usage-display';
import type { UsageSummary, UsageTotals } from '../engine/usage';
import type TangrowPlugin from '../main';

const groups = [
  ['byProvider', 'Provider'],
  ['byKind', 'Usage type'],
  ['byTask', 'Organizing task'],
  ['byDay', 'Day']
] as const;

/** Conversations are shown on their own, apart from manually started organizing tasks (docs/AI-WORKSPACE.md 9). */
const KIND_LABELS: Record<string, string> = { chat: 'Conversations', bot: 'Bot', manual: 'Manual organizing' };

class ClearUsageConfirmation extends Modal {
  constructor(private readonly host: TangrowPlugin, private readonly clear: () => Promise<void>, private readonly closed: () => void) {
    super(host.app);
  }

  onOpen(): void {
    const t = this.host.t.bind(this.host);
    this.setTitle(t('Clear AI usage history?'));
    this.contentEl.createEl('p', { text: t('This removes local usage totals and usage displayed in existing proposals.') });
    const buttons = this.contentEl.createDiv({ cls: 'modal-button-container' });
    const cancel = buttons.createEl('button', { text: t('Cancel'), attr: { type: 'button' } });
    cancel.onclick = () => this.close();
    buttons.createEl('button', { cls: 'mod-warning', text: t('Clear history'), attr: { type: 'button' } }).onclick = () => {
      this.close();
      return this.clear();
    };
    cancel.focus();
  }

  onClose(): void {
    this.contentEl.empty();
    this.closed();
  }
}

export function renderAiUsage(container: HTMLElement, plugin: TangrowPlugin, addClearRow: (parent: HTMLElement) => Setting) {
  const t = plugin.t.bind(plugin);
  const number = (value: number) => value.toLocaleString(plugin.settings.language);
  const heading = container.createEl('h3', { text: t('AI usage'), attr: { tabindex: '-1' } });
  const summary = container.createEl('p', { cls: 'tangrow-usage-metrics', attr: { role: 'status' } });
  const legacy = container.createEl('p', { cls: 'tangrow-usage-metrics' });
  const groupPicker = container.createEl('label', { cls: 'tangrow-usage-picker' });
  groupPicker.createSpan({ text: t('Group usage by') });
  const selector = groupPicker.createEl('select');
  for (const [key, label] of groups) selector.createEl('option', { value: key, text: t(label) });
  selector.value = groups[0][0];
  const list = container.createEl('ul', { cls: 'tangrow-usage-list', attr: { role: 'list' } });
  const clear = addClearRow(container).controlEl.createEl('button', { text: t('Clear history'), attr: { type: 'button' } });
  let usage: UsageSummary;
  let previous = '';
  let confirmation: ClearUsageConfirmation | undefined;
  let clearing = false;
  let disposed = false;

  const tokens = (totals: UsageTotals) => t('{input} in, {output} out tokens', usageCounts(totals.input, totals.output, t, number));
  function metrics(totals: UsageTotals): string {
    const counts = [t('Recorded runs · {count}', { count: number(totals.runs) }), tokens(totals)];
    if (totals.unknownRuns) counts.push(t('Runs with incomplete usage · {count}', { count: number(totals.unknownRuns) }));
    if (totals.costUsd !== null) counts.push(reportedCostLabel(totals.costUsd, plugin.settings.language));
    return counts.join(' · ');
  }

  function renderRows(): void {
    list.empty();
    const [group] = groups.find(([key]) => key === selector.value) ?? groups[0];
    for (const row of usage[group]) {
      let label = row.key;
      if (group === 'byProvider') {
        if (isProviderPresetId(row.key)) label = t(PROVIDER_PRESETS[row.key].label);
        else if (isAgentId(row.key)) label = t(plugin.agentKit?.presets[row.key].label ?? row.key);
        else label = t(row.key === 'openai-compatible' ? 'OpenAI-compatible service' : 'Unknown provider');
      } else if (group === 'byKind') {
        label = t(KIND_LABELS[row.key] ?? 'Unknown task');
      } else if (group === 'byTask') {
        if (Object.hasOwn(TASK_LABELS, row.key)) label = t(TASK_LABELS[row.key]!);
        else if (row.key === 'unknown') label = t('Unknown task');
      }
      const item = list.createEl('li');
      item.createEl('strong', { text: label });
      item.createSpan({ cls: 'tangrow-usage-metrics', text: metrics(row) });
    }
  }

  function refresh(): void {
    usage = plugin.engine.usageSummary();
    const hasRuns = usage.total.runs > 0;
    const canClear = hasRuns || !!usage.legacy || plugin.engine.proposals().some((entry) => entry.usage !== null);
    clear.disabled = clearing || !canClear;
    const next = JSON.stringify(usage);
    if (next === previous) return;
    previous = next;
    summary.hidden = !hasRuns && !!usage.legacy;
    summary.textContent = hasRuns ? metrics(usage.total) : t('No usage recorded.');
    legacy.hidden = !usage.legacy;
    legacy.textContent = usage.legacy ? t('Earlier monthly total · {month} · {tokens}', {
      month: usage.legacy.month, tokens: tokens(usage.legacy)
    }) : '';
    groupPicker.hidden = !hasRuns;
    list.hidden = !hasRuns;
    renderRows();
  }

  selector.onchange = renderRows;
  clear.onclick = () => {
    if (disposed || clear.disabled || confirmation) return;
    confirmation = new ClearUsageConfirmation(plugin, async () => {
      clearing = true;
      clear.disabled = true;
      try {
        await plugin.engine.clearUsage();
        if (!disposed) heading.focus();
      } catch (error) {
        new Notice(plugin.error(error));
      } finally {
        clearing = false;
        if (!disposed) refresh();
      }
    }, () => { confirmation = undefined; });
    confirmation.open();
  };

  refresh();
  return { refresh, dispose: () => { disposed = true; confirmation?.close(); } };
}
