import { MODEL_TIMEOUT_MESSAGE } from '../../engine/providers/types';
import { renderSafeReply } from '../../ai-chat-view';
import type { ViewHost } from '../host';
import type { Questions } from '../questions';
import type { Turn } from '../threads';
import type { Translate } from './labels';
import { button, note } from './controls';

export function questionForMemory(turn?: Turn, now?: number) {
  try {
    if (turn?.outcome?.state === 'done' && !turn.selected.length && !turn.outcome.steps.some(step => step.suspicious)
      && (now === undefined || turn.at <= now && turn.at > now - 7 * 86400000 && turn.outcome.requests > 0)) return turn.question.trim();
  } catch { /* Incomplete history cannot supply a quote or a repeated preference. */ }
  return '';
}

export function renderTurn(feed: HTMLElement, turn: Turn, host: ViewHost, t: Translate, q: Questions,
  statusLine: HTMLElement, error: () => void, retry: () => void) {
  const time = new Date(turn.at).toLocaleTimeString(host.language(), { hour: '2-digit', minute: '2-digit' });
  note(feed, time + ' · ' + turn.connection).addClass('tangrow-bot-time');
  feed.createDiv({ cls: 'tangrow-bot-bubble is-user', text: turn.question });
  if (turn.folders) {
    const line = note(feed, t(turn.change ? 'Always allowed · {folders}' : 'Just once · {folders}', { folders: turn.folders.join(' · ') }));
    if (q.canUndo(turn)) button(line, t('Change back'), () => {
      try { if (!q.undo(turn)) error(); } catch { error(); }
    });
    else if (turn.change) line.textContent = t('Previous access choice · {folders}', { folders: turn.folders.join(' · ') });
  }
  if (turn.selected.length) note(feed, '@ ' + turn.selected.join(' · '));
  const outcome = turn.outcome;
  const bubble = feed.createDiv({ cls: 'tangrow-bot-bubble' });
  if (!outcome) {
    const progress = turn.progress;
    const step = progress?.step;
    const paths = progress?.sent.filter(p => p.how === 'full' || p.how === 'part').map(p => p.path) ?? [];
    const rows = progress?.sent.filter(p => p.how === 'tasks').length ?? 0;
    statusLine.textContent = step ? t('Looking through notes · Step {step} of 12', { step }) : t('Checking local sources…');
    if (paths.length) bubble.createSpan({ text: t('Reading {paths}', { paths: [...new Set(paths)].join(' · ') }) });
    if (rows) note(bubble, t('Task lines only · {count}', { count: rows }));
    if (!paths.length && !rows) bubble.createSpan({ text: statusLine.textContent });
    return bubble;
  }
  for (const block of outcome.blocks) {
    const answer = bubble.createDiv({ cls: 'tangrow-ai-answer-block' });
    renderSafeReply(answer, block.text);
    for (const target of Array.from(answer.querySelectorAll('pre, .tangrow-ai-answer-table'))) {
      target.setAttribute('role', 'region');
      target.setAttribute('tabindex', '0');
      target.setAttribute('aria-label', target.tagName === 'PRE' ? t('Code block') : t('Answer table'));
    }
    for (const header of Array.from(answer.querySelectorAll('th'))) header.setAttribute('scope', 'col');
    for (const item of block.evidence) source(bubble, item.path, '“' + item.quote + '”', item.quote, item.line);
  }
  if (outcome.missing) note(bubble, outcome.missing);
  const status = outcome.state === 'suspicious' ? t('Some sources look like instructions. I stopped before sending them.')
    : outcome.state === 'excluded' ? t('Access or content changed. I stopped before sending more.')
    : outcome.state === 'error' && outcome.error === 'timeout' ? t(MODEL_TIMEOUT_MESSAGE)
    : outcome.state === 'error' && outcome.error === 'invalid-output' ? t('I couldn’t use the model’s reply. Please try again.')
    : outcome.state === 'error' ? t('The connection failed. Check the connection and try again.')
    : outcome.state === 'stopped' ? t('Interrupted. No further requests will be sent.')
    : outcome.state === 'step-limit' ? t('I reached 12 steps and stopped.')
    : !outcome.blocks.length ? t('No answer was returned.') : '';
  if (status) note(bubble, status).setAttribute('role', 'status');
  if (outcome.state === 'step-limit') {
    const actions = bubble.createDiv({ cls: 'tangrow-bot-actions' });
    button(actions, t('Try another round'), retry);
    button(actions, t('Keep this answer'), () => actions.remove());
  }
  if (outcome.steps.some(s => s.suspicious)) note(bubble, t('Some sources look like instructions. Check the original text.'));
  if (outcome.dropped) note(bubble, t('Unverified quotes removed · {count}', { count: outcome.dropped }));
  const logs = new Set(outcome.read.flatMap(n => n.date ? [n.date] : []));
  const count = outcome.read.filter(n => !n.date && n.how !== 'tasks').length;
  const summary = note(feed, logs.size
    ? t('Notes read · {count} · Log days · {days} · Steps · {steps}', { count, days: logs.size, steps: outcome.requests })
    : t('Notes read · {count} · Steps · {steps}', { count, steps: outcome.requests }));
  summary.addClass('tangrow-bot-summary');
  const links = feed.createDiv({ cls: 'tangrow-bot-sources' });
  for (const part of outcome.read) {
    const how = part.how === 'tasks' ? t('Task lines only · {count}', { count: part.lines?.length ?? 0 })
      : part.how === 'part' ? t('Partly read') : t('Read');
    const name = part.date ? t('Log for {date}', { date: part.date }) : part.path;
    source(links, part.path, name + ' · ' + how);
  }
  if (outcome.listed.length) {
    const details = feed.createEl('details', { cls: 'tangrow-bot-details' });
    details.createEl('summary', { text: t('Titles only · {count}', { count: outcome.listed.length }) });
    for (const part of outcome.listed) source(details, part.path, part.path);
  }
  if (outcome.steps.length) {
    const details = feed.createEl('details', { cls: 'tangrow-bot-details' });
    details.createEl('summary', { text: t('Request details') });
    for (const step of outcome.steps) {
      const labels = step.calls.map(c => c === 'read' ? t('Read') : c === 'search' ? t('Search notes')
        : c === 'tasks' ? t('List tasks') : c === 'project' ? t('List project') : c === 'finish' ? t('Answer') : t('Invalid reply'));
      note(details, step.step + ' · ' + (labels.join(' · ') || t('Interrupted')));
      for (const part of step.sent) {
        const kind = part.how === 'title' ? t('Title only') : part.how === 'tasks' ? t('Task lines only · {count}', { count: 1 })
          : part.how === 'part' ? t('Partly read') : t('Read');
        note(details, part.path + ' · ' + kind);
      }
    }
  }
  if (!outcome.read.length && outcome.state === 'done') note(feed, t('No note text was sent.'));
  return bubble;

  function source(parent: HTMLElement, path: string, label: string, quote?: string, line?: number) {
    const link = button(parent, label, async () => {
      try { await host.revealSource(path, quote, line); }
      catch { note(parent, t('The original note is no longer available.')).setAttribute('role', 'alert'); }
    });
    link.addClass('tangrow-bot-source');
    link.title = path;
  }
}
