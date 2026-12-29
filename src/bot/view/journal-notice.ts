import type { Bot } from '../entry';
import { button, note } from './controls';
import type { Translate } from './labels';

export function journalNotice(body: HTMLElement, logs: Bot['memory']['logs'], t: Translate) {
  const notice = body.createDiv({ cls: 'tangrow-bot-log-retry' });
  let stopped = false;
  const render = () => {
    if (stopped) return;
    notice.empty();
    const failure = logs.failure;
    const queue = failure && logs.capture();
    if (!queue) return;
    const message = note(notice, failure === 'write'
      ? t('Some daily log entries are pending on this device. Check the log for conflicts or unsaved edits.')
      : t('Cannot access the log queue. Keep this vault open and check local storage.'));
    message.setAttribute('role', 'alert');
    const retry = button(notice, t('Retry log'), async () => {
      if (stopped || retry.disabled || !body.isConnected || !logs.failure || logs.capture()?.token !== queue.token) return;
      retry.disabled = true;
      retry.textContent = t('Retrying…');
      try { await queue.flush(); }
      catch { render(); }
      finally {
        retry.disabled = false;
        retry.textContent = t('Retry log');
      }
    });
  };
  const off = logs.subscribe(render);
  render();
  return () => { stopped = true; off(); };
}
