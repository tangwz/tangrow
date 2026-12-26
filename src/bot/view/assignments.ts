import { collected, type Row } from '../../engine/assignment';
import type { Draft } from '../drafts';
import type { Bot } from '../entry';
import type { LoopOutcome } from '../loop';
import { button, check, disclosure, note } from './controls';
import type { Translate } from './labels';
import type { ViewHost } from '../host';

export function assignments(parent: HTMLElement, bot: Bot, host: ViewHost, t: Translate,
  seed = '', selected?: Row, showResults = false, kind?: 'relay' | 'proactive', draft?: string) {
  parent.addClass('tangrow-bot-assignments');
  const service = bot.delegate;
  let revision = 0;
  const reset = () => { parent.empty(); return ++revision; };
  const fail = () => note(parent, t('Check the task, access and destination again. A created note may remain.')).setAttribute('role', 'alert');
  const show = (result: LoopOutcome) => {
    for (const block of result.blocks) {
      parent.createEl('p', { text: block.text });
      for (const { path, quote, line } of block.evidence)
        button(parent, path, () => host.revealSource(path, quote, line));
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
    for (const row of service.candidates(goal)) {
      button(parent, row.path + ' · ' + (row.line + 1) + '\n' + row.original, () => card(field.value.trim() || row.original, row));
    }
    button(parent, t('None of these · Add a new task'), () => card(field.value));
    button(parent, t('Cancel'), list);
  }
  async function card(goal: string, row?: Row, resume?: Draft) {
    const ticket = reset();
    button(parent, t('Cancel'), list);
    if (!resume) button(parent, t('Choose another task'), () => choose(goal === row?.original ? '' : goal));
    try {
      const plan = await service.preview(goal, row, resume, selected === row ? kind : undefined);
      if (ticket !== revision) return;
      const { patch, folders, allowed, connection } = plan;
      parent.createEl('h4', { text: goal });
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
        radio.addEventListener('change', () => { if (radio.checked) always = save; });
        label.createSpan({ text });
      }
      note(term, t('Always allow changes read access for future questions, briefs and organizing. You can change it back.'));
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
      const submit = async (lookup: boolean) => {
        if (ticket !== revision || start.disabled) return;
        start.disabled = find.disabled = true;
        const waiting = reset();
        note(parent, t('Working')).setAttribute('role', 'status');
        button(parent, t('Stop'), () => { service.cancel(); list(); });
        try {
          const result = await plan.decide(lookup ? 'lookup' : always ? 'always' : 'once', [...extra], includeDraft);
          if (draft && (result.draft || result.answer?.blocks.length) && bot.established) {
            const original = draft;
            draft = undefined;
            void bot.questions.load('main').then(thread => {
              if (bot.established && thread.draft === original) bot.questions.draft('main', '', []);
            }).catch(() => {});
          }
          if (waiting !== revision) return;
          if (result.draft) detail(result.draft);
          else if (result.answer) { reset(); show(result.answer); button(parent, t('Assignments'), list); }
        } catch {
          if (waiting === revision) { reset(); fail(); button(parent, t('Assignments'), list); }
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
    return item.state === 'working' ? t('Working') : item.state === 'decision' ? t('Waiting for you')
      : item.state === 'returned' ? t('Draft ready · Please review') : t('Saved to vault');
  }
  async function write(operation: () => Promise<void>) {
    const ticket = reset();
    note(parent, t('Working')).setAttribute('role', 'status');
    button(parent, t('Stop'), () => { service.cancel(); list(); });
    try { await operation(); if (ticket === revision) list(); }
    catch { if (ticket === revision) { reset(); fail(); button(parent, t('Assignments'), list); } }
  }
  function detail(item: Draft) {
    reset();
    button(parent, t('Assignments'), list);
    parent.createEl('h4', { text: status(item) });
    note(parent, item.patch.path);
    if (item.patch.original) parent.createEl('pre', { text: item.patch.original });
    parent.createEl('pre', { text: item.patch.after });
    if (item.outcome) show(item.outcome);
    disclosure(parent, t('Decisions and updates'), item.changes, t('No results yet.'));
    if (item.filed) {
      button(parent, item.filed, () => host.revealSource(item.filed!));
      if (item.collected && service.canUndo(item)) button(parent, t('Review undo'), () => {
        reset();
        note(parent, t('Restore the task and move the unchanged result to trash. The draft stays here.'));
        note(parent, item.filed!);
        parent.createEl('pre', { text: collected(item.patch, item.collected!) });
        parent.createEl('pre', { text: item.patch.after });
        button(parent, t('Cancel'), () => detail(item));
        button(parent, t('Undo collection'), () => write(() => service.unfile(item)));
      });
      return;
    }
    if (service.busy) {
      button(parent, t('Stop'), () => { service.cancel(); list(); });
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
          await write(approve);
        }, true);
      } catch { fail(); }
    }, true);
    if (item.state === 'decision' && item.outcome?.blocks.length) button(parent, t('Use what is ready'), async () => {
      try { await service.acceptPartial(item); list(); } catch { fail(); }
    });
    const field = input('');
    button(parent, t('Continue with fresh access'), () => card(item.goal + ' ' + field.value, undefined, item));
    if (item.patch.original !== item.patch.after && service.canUndo(item)) button(parent, t('Undo'), async () => {
      await write(() => service.undo(item));
    });
  }
  function list() {
    reset();
    parent.createEl('h3', { text: showResults ? t('Assignment drafts') : t('Assignments') });
    if (!showResults) button(parent, t('Assign to Bot…'), () => choose(''));
    const items = service.list.filter(item => !showResults || item.state === 'returned');
    if (!items.length && !showResults) note(parent, t('No assignments yet.'));
    for (const item of items) {
      const el = button(parent, item.goal + ' · ' + status(item), () => detail(item));
      if (item.state === 'returned') host.setIcon(el.createSpan({ attr: { 'aria-hidden': 'true' } }), 'file-text');
    }
  }
  const active = selected && service.list.find(d => !d.starting && d.patch.tag === service.tag && d.patch.path === selected.path && d.patch.line === selected.line
    && d.patch.after === selected.original && d.state !== 'filed');
  if (active && !kind) detail(active);
  else if (selected) void card(seed || selected.original, selected);
  else if (seed) choose(seed);
  else {
    list();
    const ticket = revision;
    void service.restore().then(() => { if (ticket === revision) list(); }).catch(fail);
  }
}
