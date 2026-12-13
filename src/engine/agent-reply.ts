import { type App, Modal } from 'obsidian';
import { translate } from '../i18n';
import type { Locale } from '../types';
import { parseJsonReply } from './providers/json';

/** Keep the request in this dialog until the user explicitly copies it. Never read the system clipboard. */
export function requestAgentReply(app: App, locale: Locale, prompt: string, signals: readonly AbortSignal[]): Promise<unknown> {
  if (signals.some((signal) => signal.aborted)) return Promise.resolve(null);
  const t = (source: string) => translate(locale, source);
  const dialog = new Modal(app);
  const { contentEl } = dialog;
  let answer: unknown = null;
  let closed = false;
  dialog.setTitle(t('Continue in WorkBuddy'));
  contentEl.addClass('tangrow-dialog', 'tangrow-agent-reply');
  contentEl.createEl('p', { text: t('WorkBuddy could not connect directly. Start a new task in the desktop app and choose More actions → Mode → Ask each time. Use an empty workspace outside your vault and check that Full Access is off.') });
  contentEl.createEl('p', { text: t('Paste and send the request there, then paste the JSON reply here. Do not grant file access.') });
  const preview = contentEl.createEl('details');
  preview.createEl('summary', { text: t('Review what will be copied') });
  const request = preview.createEl('textarea', { attr: { readonly: '', rows: '5', 'aria-label': t('Request for WorkBuddy') } });
  request.value = prompt;
  const copy = contentEl.createEl('button', { text: t('Copy request and open WorkBuddy'), attr: { type: 'button' } });
  const status = contentEl.createDiv({ cls: 'tangrow-muted', attr: { role: 'status' } });
  const input = contentEl.createEl('textarea', {
    attr: { rows: '5', spellcheck: 'false', 'aria-label': t('WorkBuddy reply'), placeholder: t('Paste the JSON reply here') }
  });
  const error = contentEl.createDiv({ cls: 'tangrow-agent-reply-error', attr: { role: 'alert' } });
  const actions = contentEl.createDiv({ cls: 'tangrow-dialog-actions' });
  const cancel = actions.createEl('button', { text: t('Cancel'), attr: { type: 'button' } });
  const accept = actions.createEl('button', { text: t('Use reply'), cls: 'mod-cta', attr: { type: 'button' } });
  copy.onclick = async () => {
    if (closed || copy.disabled) return;
    copy.disabled = true;
    const view = contentEl.ownerDocument.defaultView;
    try {
      if (!view) throw new Error('No active window.');
      await view.navigator.clipboard.writeText(prompt);
    } catch {
      if (!closed) {
        preview.open = true;
        request.select();
        status.textContent = t('Copy the selected text and open WorkBuddy manually.');
        copy.disabled = false;
      }
      return;
    }
    if (closed) return;
    copy.disabled = false;
    status.textContent = t('Copied. If WorkBuddy does not open, open it manually.');
    // Only launch the app. Note content must not appear in a URL or command-line argument.
    try { view.open('workbuddy://'); } catch { /* The user can still open WorkBuddy directly. */ }
    input.focus();
  };
  cancel.onclick = () => dialog.close();
  accept.disabled = true;
  input.oninput = () => {
    accept.disabled = !input.value.trim();
    error.textContent = '';
    input.removeAttribute('aria-invalid');
  };
  accept.onclick = () => {
    if (closed || accept.disabled) return;
    try {
      const parsed = parseJsonReply(input.value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        answer = parsed;
        dialog.close();
        return;
      }
    } catch { /* Leave the input available for correction. */ }
    input.setAttribute('aria-invalid', 'true');
    error.textContent = t('Paste the complete JSON object from WorkBuddy.');
    input.focus();
  };

  return new Promise((resolve) => {
    const dismiss = () => dialog.close();
    dialog.onClose = () => {
      closed = true;
      for (const signal of signals) signal.removeEventListener('abort', dismiss);
      contentEl.empty();
      resolve(answer);
    };
    for (const signal of signals) signal.addEventListener('abort', dismiss, { once: true });
    dialog.open();
  });
}
