import { MODEL_TIMEOUT_MESSAGE } from '../../engine/providers/types';
import { typedReply, type Reply } from '../clarification';
import { openTaskLabel } from '../../task-tools';
import { factNotice } from './fact';
import { relayCard, stepLabel } from './relay';
import { collected, type Row } from '../../engine/assignment';
import type { Draft } from '../drafts';
import type { Bot } from '../entry';
import type { LoopOutcome } from '../loop';
import { button, check, disclosure, note, accessEffects, folderReceipt } from './controls';
import type { Translate } from './labels';
import type { ViewHost } from '../host';

export function assignments(parent: HTMLElement, bot: Bot, host: ViewHost, t: Translate,
  seed = '', target?: Row | Row[], showResults = false, kind?: 'relay' | 'proactive', draft?: string) {
  parent.addClass('tangrow-bot-assignments');
  const selected = Array.isArray(target) ? (target.length === 1 ? target[0] : undefined) : target;
  const service = bot.delegate;
  const listTitle = t(showResults ? 'Assignment drafts' : 'Tasks');
  let revision = 0;
  let indicators: (() => void)[] = [];
  let listing = false;
  let waiting: { id: string; heading: HTMLElement } | undefined;
  const reset = () => { indicators = []; waiting = undefined; listing = false; parent.empty(); return ++revision; };
  const fail = () => note(parent, t('Check the task, access and destination again. A created note may remain.')).setAttribute('role', 'alert');
  const show = (result: LoopOutcome, timedOut = result.error === 'timeout') => {
    for (const block of result.blocks) {
      parent.createEl('p', { text: block.text });
      for (const { path, quote, line } of block.evidence)
        button(parent, path, () => host.revealSource(path, quote, line));
    }
    if (timedOut) note(parent, t(MODEL_TIMEOUT_MESSAGE)).setAttribute('role', 'status');
    if (result.state === 'step-limit') {
      note(parent, t('Stopped after {steps} steps. Notes read: {count}.', {
        steps: result.requests, count: new Set(result.read.map(part => part.path)).size
      }));
      if (!result.missing) note(parent, t(result.blocks.length
        ? 'The draft is incomplete. No remaining steps were specified.'
        : 'No draft was returned. Review the scope before another round.'));
    }
    if (result.missing) note(parent, result.missing);
    disclosure(parent, t('Steps'), result.steps.map(s => s.step + ' · ' + s.calls.join(', ')), t('No results yet.'));
    const sources = new Map(result.read.map(part => [part.path, part.how]));
    if (sources.size) parent.createEl('h4', { text: t('Related sources · {count}', { count: sources.size }) });
    for (const [path, how] of sources) {
      button(parent, path, () => host.revealSource(path));
      note(parent, t(how === 'full' ? 'Read the whole note for this round.' : 'Used an excerpt for this round.'));
    }
    disclosure(parent, t('Task lines and titles'), result.listed.map(r => r.path), t('No results yet.'));
  };
  function input(value: string) {
    const el = parent.createEl('textarea', { attr: { rows: '2', 'aria-label': t('What should I prepare?') } });
    el.value = value;
    return el;
  }
  function choose(goal: string) {
    reset();
    const field = input(goal);
    button(parent, t('Find tasks'), () => choose(field.value));
    const options = Array.isArray(target) ? service.outlineMatches(goal) : service.candidates(goal);
    for (const row of options) {
      button(parent, row.path + ' · ' + (row.line + 1) + '\n' + row.original, () => card(field.value.trim() || row.original, row));
    }
    button(parent, t('None of these · Add a new task'), () => card(field.value));
    button(parent, t('Cancel'), list);
  }
  function replyLabel(reply: Reply) {
    if (reply.source === 'delegate') return t('Bot will choose and explain. This choice will not go into memory.');
    return reply.source === 'option' ? t('Your selection · {text}', { text: reply.text }) : t('Your answer · {text}', { text: reply.text });
  }
  const boundary = () => note(parent, t('I can only prepare content. I cannot use external services or send it for you.'));
  async function card(goal: string, row?: Row, resume?: Draft, reply?: Reply) {
    const ticket = reset();
    button(parent, t('Cancel'), list);
    if (!resume && !kind) button(parent, t('Choose another task'), () => choose(goal === row?.original ? '' : goal));
    try {
      if (Array.isArray(target) && row && !service.outlineMatches(goal)
        .some(match => match.path === row.path && match.line === row.line && match.original === row.original)) {
        fail();
        return;
      }
      const plan = await service.preview(goal, row, resume, !resume && selected === row ? kind : undefined, reply);
      if (ticket !== revision) return;
      const { patch, folders, allowed, connection } = plan;
      parent.createEl('h4', { text: plan.step?.text ?? goal });
      boundary();
      if (reply) {
        const question = resume && service.question(resume);
        if (question) {
          note(parent, question.question);
          if (reply.source === 'delegate') for (const option of question.options) note(parent, option);
        }
        note(parent, replyLabel(reply));
      }
      if (plan.requiredPaths.length) {
        note(parent, t('Check access again for these sources before starting.'));
        for (const path of plan.requiredPaths) note(parent, path);
      }
      note(parent, connection.label + ' · ' + t('Up to 12 steps'));
      if (bot.grants?.memory) note(parent, t('Approved memory'));
      if (bot.grants?.log) note(parent, t('Approved log facts'));
      const extra = new Set<string>();
      const counts = (f: { path: string; count: number }) => f.path + ' · ' + f.count;
      const suggested = (path: string) => plan.suggestions.includes(path);
      for (const folder of [...folders].sort((a, b) => Number(suggested(b.path)) - Number(suggested(a.path)))) {
        if (suggested(folder.path)) note(parent, t('Suggested by the project or task links.'));
        if (allowed.includes(folder)) note(parent, t('Always allowed · {folders}', { folders: counts(folder) }));
        else check(parent, counts(folder), false, on => {
          if (on) extra.add(folder.path);
          else extra.delete(folder.path);
          refresh();
        });
      }
      const hint = note(parent, t('Select a folder first.'));
      const term = parent.createDiv();
      const group = crypto.randomUUID();
      let always = false;
      for (const [text, save] of [[t('Just this once'), false], [t('Always allow'), true]] as const) {
        const label = term.createEl('label', { cls: 'tangrow-bot-check' });
        const radio = label.createEl('input', { attr: { type: 'radio', name: group } });
        radio.checked = !save;
        radio.addEventListener('change', () => {
          if (!radio.checked) return;
          always = save;
          if (!save && background.checked) background.click();
          background.disabled = !save;
        });
        label.createSpan({ text });
      }
      const background = accessEffects(term, bot, t);
      background.disabled = true;
      let includeDraft = false;
      if (plan.priorText) {
        disclosure(parent, t('Previous draft and sources'), [plan.priorText, ...plan.priorPaths], '');
        check(parent, t('Send this draft again after checking source access'), false, on => { includeDraft = on; });
      }
      const before = resume ? patch.after : patch.original;
      note(parent, patch.path + ' · ' + (patch.append && !resume ? t('End of task overview') : patch.line + 1));
      if (before) parent.createEl('pre', { text: before });
      if (before !== patch.after) parent.createEl('pre', { text: '+ ' + patch.after });
      else note(parent, t('Task line unchanged'));
      if (!patch.append && before !== patch.after) note(parent, t('Only add the tag. No new task.'));
      if (row && !resume && !kind && goal !== row.original) button(parent, t('Not this task'), () => card(goal));
      const submit = async (lookup: boolean) => {
        if (ticket !== revision || start.disabled) return;
        start.disabled = find.disabled = true;
        const waiting = reset();
        note(parent, t('Working')).setAttribute('role', 'status');
        button(parent, t('Stop'), () => { service.cancel(); list(); });
        try {
          const typedAnswer = reply?.source === 'typed' ? reply.text : undefined;
          const capture = !lookup && typedAnswer && resume ? bot.facts?.capture() : undefined;
          const result = await plan.decide(lookup ? 'lookup' : always ? 'always' : 'once', [...extra], includeDraft, always && background.checked);
          if (draft && (result.draft || result.answer?.blocks.length) && bot.established) {
            const original = draft;
            draft = undefined;
            void bot.questions.load('main').then(thread => {
              if (bot.established && thread.draft === original) bot.questions.draft('main', '', []);
            }).catch(() => {});
          }
          if (waiting !== revision) return;
          if (result.draft) {
            detail(result.draft);
            const current = revision;
            if (capture && typedAnswer && result.draft.state === 'returned' && result.draft.outcome?.state === 'done' && result.draft.outcome.requests) {
              const recorded = await capture(typedAnswer, { ...patch, original: patch.after }).catch(() => undefined);
              if (recorded && current === revision && service.list.includes(result.draft) && parent.isConnected) factNotice(parent, bot, t, recorded);
            }
          }
          else if (result.answer) { reset(); show(result.answer); button(parent, listTitle, list); }
        } catch {
          if (waiting === revision) { reset(); fail(); button(parent, listTitle, list); }
        }
      };
      const start = button(parent, before === patch.after ? t('Start') : patch.append ? t('Create and start') : t('Add tag and start'), () => submit(false), true);
      const find = button(parent, t('Research only · Once, no changes'), () => submit(true));
      function refresh() {
        hint.hidden = !!allowed.length || !!extra.size;
        term.hidden = !extra.size;
        start.disabled = find.disabled = !allowed.length && !extra.size;
      }
      refresh();
    } catch { if (ticket === revision) fail(); }
  }
  function status(item: Draft) {
    if (item.state === 'working' && item.preparation?.step) return t('Preparing draft · Step {step} of 6', { step: item.preparation.step });
    return item.state === 'working' ? t('Working') : item.state === 'decision' ? t('Waiting for you')
      : item.state === 'returned' ? t('Draft ready · Please review') : t('Saved to vault');
  }
  function liveRelay(item: Draft, detail: boolean) {
    const slot = parent.createDiv();
    let previous = '';
    const refresh = () => {
      const current = bot.relays.list.find(d => d.id === item.id);
      const next = current && bot.relays.displayStep(current);
      const visible = current && (detail || next && !current.relay?.hidden);
      const row = visible ? bot.relays.row(current) : undefined;
      const group = row && bot.splits.group(row);
      const key = visible ? JSON.stringify([current.relay, next, row, bot.relays.canSchedule(current), group?.id, group?.phase,
        group && bot.splits.progress(group)]) : '';
      if (previous === key) return;
      previous = key;
      slot.empty();
      if (visible) relayCard(slot, bot.relays, current, t, detail);
    };
    indicators.push(refresh);
    refresh();
  }
  function indicator(el: HTMLElement, item: Draft) {
    let previous = '';
    const refresh = () => {
      const done = bot.relays.completed(item);
      const current = service.list.find(d => d.id === item.id) ?? item;
      const next = current.state === 'filed' ? bot.relays.displayStep(current) : current.outcome?.next;
      const state = done ? t('Task completed') : status(item);
      const raw = item.patch.original || item.patch.after;
      const task = openTaskLabel(raw) || raw;
      const label = [task, item.goal !== raw && item.goal !== task && item.goal, state, done ? t('No next step') : next && stepLabel(t, next)].filter(Boolean).join(' · ');
      if (previous === label) return;
      previous = label;
      el.empty();
      el.setAttribute('aria-label', label);
      if (item.state === 'returned' || item.state === 'filed') {
        const icon = el.createSpan({ attr: { 'aria-hidden': 'true' } });
        if (done) icon.addClass('tangrow-bot-completed');
        host.setIcon(icon, done ? 'circle-check' : 'file-text');
      }
      el.createSpan({ text: label });
    };
    indicators.push(refresh);
    refresh();
  }
  async function write(operation: () => Promise<void>, filed?: string) {
    const ticket = reset();
    note(parent, t('Working')).setAttribute('role', 'status');
    button(parent, t('Stop'), () => { service.cancel(); list(); });
    try {
      await operation();
      if (ticket !== revision) return;
      const saved = filed && service.list.find(d => d.id === filed);
      if (saved) detail(saved);
      else list();
    }
    catch { if (ticket === revision) { reset(); fail(); button(parent, listTitle, list); } }
  }
  function detail(item: Draft) {
    reset();
    button(parent, listTitle, list);
    folderReceipt(parent, bot, t, () => detail(item));
    const heading = parent.createEl('h4', { text: status(item) });
    indicator(heading, item);
    if (item.preparation?.missing) note(parent, t('Choose folders before starting. No request has been sent.'));
    if (item.state === 'returned' && !item.opened) void service.mark(item).catch(fail);
    note(parent, item.patch.path);
    if (item.patch.original && item.patch.original !== item.patch.after) parent.createEl('pre', { text: item.patch.original });
    parent.createEl('pre', { text: item.patch.after });
    boundary();
    if (item.reply) note(parent, replyLabel(item.reply));
    if (item.outcome) show(item.outcome, item.state === 'decision' && item.lastAttemptTimedOut === true);
    disclosure(parent, t('Decisions and updates'), item.changes, t('No results yet.'));
    if (item.filed) {
      button(parent, item.filed, () => host.revealSource(item.filed!));
      liveRelay(item, true);
      if (!item.collected) return;
      const undo = button(parent, t('Review undo'), () => {
        reset();
        note(parent, t('Restore the task and move the unchanged result to trash. The draft stays here.'));
        note(parent, item.filed!);
        parent.createEl('pre', { text: collected(item.patch, item.collected!) });
        parent.createEl('pre', { text: item.patch.after });
        button(parent, t('Cancel'), () => detail(item));
        button(parent, t('Undo collection'), () => write(() => service.unfile(item)));
      });
      const updateUndo = () => { undo.hidden = !service.canUndo(item); };
      indicators.push(updateUndo);
      updateUndo();
      return;
    }

    if (service.busy) {
      waiting = { id: item.id, heading };
      if (item.state === 'working') button(parent, t('Stop'), () => { service.cancel(); list(); });
      return;
    }
    if (item.starting || item.undoing) {
      if (item.starting) note(parent, t('Start interrupted. Check the task line before trying again.'));
      button(parent, t('Discard local attempt · Leave notes unchanged'), async () => {
        try { await service.discardStart(item); list(); } catch { fail(); }
      });
      if (item.starting) return;
    }
    if (service.needsReview(item)) {
      note(parent, t('This draft is 30 days old. Keep it here?'));
      button(parent, t('Keep it'), () => write(() => service.reviewDraft(item, 'keep')));
      button(parent, t('Clear local draft'), () => {
        reset();
        note(parent, t('Remove this local draft? Your task and notes stay unchanged.'));
        button(parent, t('Cancel'), () => detail(item));
        button(parent, t('Clear local draft'), () => write(() => service.reviewDraft(item, 'clear')));
      });
    }
    if (item.state === 'returned') button(parent, t('Review before saving'), () => {
      try {
        const { output, approve, patch } = service.collection(item);
        reset();
        button(parent, t('Cancel'), () => detail(item));
        note(parent, output.path);
        parent.createEl('pre', { text: output.body });
        for (const source of output.sources) note(parent, source);
        note(parent, patch.path + ' · ' + (patch.line + 1));
        parent.createEl('pre', { text: patch.after });
        const diff = parent.createEl('pre');
        const render = () => { diff.textContent = collected(item.patch, output); };
        check(parent, t('Add result link'), true, on => { output.link = on; render(); });
        if (!item.patch.unchanged) check(parent, t('Remove assignment tag'), true, on => { output.remove = on; render(); });
        check(parent, t('Mark task complete'), false, on => { output.done = on; render(); });
        render();
        const accept = button(parent, t('Save to vault'), async () => {
          accept.disabled = true;
          await write(approve, item.id);
        }, true);
      } catch { fail(); }
    }, true);
    if (item.previous?.outcome) disclosure(parent, t('Previous draft and sources'), [
      ...item.previous.outcome.blocks.map(block => block.text),
      ...new Set([...item.previous.outcome.read, ...item.previous.outcome.listed].map(part => part.path))
    ], '');
    if (item.state === 'decision' && (item.previous ?? item).outcome?.blocks.length)
      button(parent, item.previous ? t('Use previous draft') : t('Use what is ready'), async () => {
        try { await service.acceptPartial(item); list(); } catch { fail(); }
      });
    const ticket = revision;
    const proceed = (reply?: Reply) => {
      if (ticket === revision) void card(item.goal, undefined, item, reply);
    };
    const question = item.outcome?.question && service.question(item);
    if (question) {
      for (const text of question.options)
        button(parent, t('Choose · {text}', { text }), () => proceed({ source: 'option', text }));
      button(parent, t('You choose'), () => proceed({ source: 'delegate' }));
    }
    const field = input('');
    const next = item.outcome?.state === 'step-limit' ? 'Review access for another round' : 'Continue with fresh access';
    button(parent, t(next), () => proceed(typedReply(field.value)));
    if (item.preparation) button(parent, t('Skip this task'), async () => {
      try { await service.mark(item, true); list(); } catch { fail(); }
    });
    if (item.patch.original !== item.patch.after && service.canUndo(item)) button(parent, t('Undo'), async () => {
      await write(() => service.undo(item));
    });
  }
  function list() {
    reset();
    listing = true;
    parent.createEl('h3', { text: listTitle });
    if (!showResults) button(parent, t('Assign to Bot…'), () => choose(''));
    if (showResults) for (const item of service.list) {
      if (item.relay) liveRelay(item, false);
    }
    const order = { decision: 0, working: 1, returned: 2, filed: 2 };
    const items = service.list.filter(item => !showResults || item.state === 'returned')
      .sort((a, b) => order[a.state] - order[b.state] || a.at - b.at);
    let group = -1;
    if (!items.length && !showResults) note(parent, t('No tasks for Bot yet.'));
    for (const item of items) {
      if (!showResults && group !== order[item.state]) {
        group = order[item.state];
        parent.createEl('h4', { text: group === 0 ? t('Waiting for you') : group === 1 ? t('Working') : t('Returned') });
      }
      const el = button(parent, '', () => detail(item));
      el.dataset.assignmentId = item.id;
      indicator(el, item);
    }
  }
  const active = selected && service.list.find(d => !d.starting && d.patch.tag === service.tag && d.patch.path === selected.path && d.patch.line === selected.line
    && d.patch.after === selected.original && d.state !== 'filed');
  const oldest = !selected && !seed && draft && service.list.find(d => d.id === draft);
  if (oldest) { draft = undefined; detail(oldest); }
  else if (active && !kind) detail(active);
  else if (selected) void card(seed || selected.original, selected);
  else if (seed) choose(seed);
  else {
    list();
    const ticket = revision;
    void service.restore().then(() => { if (ticket === revision) list(); }).catch(fail);
  }
  const changed = () => {
    if (!parent.isConnected) return;
    // Only the read-only waiting screen follows progress. Once the editor
    // or the approval form is open, unrelated updates cannot replace it.
    if (waiting) {
      const item = service.list.find(d => d.id === waiting?.id);
      if (!item) return list();
      if (service.busy) { waiting.heading.textContent = status(item); return; }
      const focused = parent.contains(parent.ownerDocument.activeElement);
      detail(item);
      if (focused) parent.querySelector('button')?.focus({ preventScroll: true });
      return;
    }
    if (!listing) return;
    const active = parent.ownerDocument.activeElement;
    const focus = active && parent.contains(active) ? active.closest('button') : null;
    const id = focus?.dataset.assignmentId;
    list();
    if (focus) {
      const buttons = Array.from(parent.querySelectorAll('button'));
      (buttons.find(el => el.dataset.assignmentId === id) ?? buttons[0])?.focus({ preventScroll: true });
    }
  };
  service.addEventListener('change', changed);
  return Object.assign(() => { revision++; service.removeEventListener('change', changed); }, { refresh: () => { for (const update of indicators) update(); } });
}
