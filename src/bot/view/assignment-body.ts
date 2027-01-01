import { MODEL_TIMEOUT_MESSAGE } from '../../engine/providers/types';
import type { Draft } from '../drafts';
import type { Trial } from '../trial';
import type { ViewHost } from '../host';
import type { Translate } from './labels';
import { button, disclosure, note } from './controls';
import { whenSeen } from './trial-visible';

export function showDraft(parent: HTMLElement, host: ViewHost, t: Translate, draft: Draft, trial: Trial) {
  const result = draft.outcome;
  if (draft.state === 'decision' && (result?.state === 'stopped' || (!result && !draft.starting && !draft.preparation?.missing)))
    note(parent, t('Interrupted. No further requests will be sent.')).setAttribute('role', 'status');
  if (!result) return;
  if (result.state === 'excluded' && draft.preparation)
    note(parent, t('The sources or access changed. Review the task and access before continuing.')).setAttribute('role', 'status');
  if (result.state === 'quota-paused')
    note(parent, t('The daily background limit was reached. Bot will continue after the reset if the task and access are unchanged.')).setAttribute('role', 'status');
  const timedOut = draft.state === 'decision' && draft.lastAttemptTimedOut === true;
  const requestFailed = draft.state === 'decision' && result.state === 'error';
  const paragraphs: HTMLElement[] = [];
  for (const block of result.blocks) {
    const paragraph = parent.createEl('p', { text: block.text });
    if (block.text.trim()) paragraphs.push(paragraph);
    for (const { path, quote, line } of block.evidence)
      button(parent, path, () => host.revealSource(path, quote, line));
  }
  if (draft.state === 'returned' || draft.state === 'filed') whenSeen(paragraphs, trial, { kind: 'openDraft', id: draft.id, returnedAt: draft.returnedAt, revisions: draft.changes.length });
  if (timedOut) note(parent, t(MODEL_TIMEOUT_MESSAGE)).setAttribute('role', 'status');
  if (requestFailed) note(parent, t(timedOut
    ? 'To retry, review access and start again.'
    : 'The model request failed. Check the connection, then review access and start again to retry.'
  )).setAttribute('role', 'status');
  if (result.state === 'step-limit') {
    note(parent, t('Stopped after {steps} steps. Notes read: {count}.', {
      steps: result.requests, count: new Set(result.read.map(part => part.path)).size
    }));
    if (!result.missing) note(parent, t(result.blocks.length
      ? 'The draft is incomplete. No remaining steps were specified.'
      : 'No draft was returned. Review the scope before another round.'));
  }
  if (result.missing) note(parent, result.missing);
  disclosure(parent, t('Steps'), result.steps.map(s => s.step + ' · ' + (s.calls.length
    ? s.calls.join(', ')
    : t(result.state === 'error' ? 'Request failed' : 'No action recorded'))), t('No results yet.'));
  const sources = new Map(result.read.map(part => [part.path, part.how]));
  if (sources.size) parent.createEl('h4', { text: t('Related sources · {count}', { count: sources.size }) });
  for (const [path, how] of sources) {
    button(parent, path, () => host.revealSource(path));
    note(parent, t(how === 'full' ? 'Read the whole note for this round.' : 'Used an excerpt for this round.'));
  }
  disclosure(parent, t('Task lines and titles'), result.listed.map(r => r.path), t('No results yet.'));
}
