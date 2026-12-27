import { attribution, memoryText, projectName } from '../../memory-format';
import { previousDayKey } from '../../model';
import type { Bot } from '../entry';
import type { ViewHost } from '../host';
import { button, check, note, type Action } from './controls';
import type { Translate } from './labels';

type Row = { raw: string; at: number };
type Source = 'memory' | 'log';
type State = Awaited<ReturnType<Bot['memory']['read']>>;

export class MemoryView {
  constructor(readonly bot: Bot, readonly host: ViewHost, readonly t: Translate,
    readonly open: Action, readonly settings: Action, readonly consent: Action, readonly main: Action,
    private readonly editorsChanged?: (active: boolean) => void) {}

  error(parent: HTMLElement) {
    note(parent, this.t('Could not update memory. Finish editing the original note and check the file and access.')).setAttribute('role', 'alert');
  }

  private saving?: { draft: object; card: HTMLElement };

  private action(parent: HTMLElement, label: string, run: Action, primary = false, form?: HTMLElement, editor?: HTMLTextAreaElement) {
    const vault = this.bot.vaultId;
    const el = button(parent, label, async () => {
      if (el.disabled || !el.isConnected || vault !== this.bot.vaultId || !this.bot.established) return;
      const controls = form ? Array.from(form.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>('button, textarea'))
        .filter(control => !control.disabled) : [el];
      form?.setAttribute('aria-busy', 'true');
      for (const control of controls) control.disabled = true;
      let failed = false;
      try { await run(); }
      catch {
        failed = true;
        if (el.isConnected && vault === this.bot.vaultId) this.error(parent);
      } finally {
        form?.setAttribute('aria-busy', 'false');
        for (const control of controls) control.disabled = false;
        if (failed && el.isConnected && form) (editor ?? controls.find(control => control.tagName === 'TEXTAREA') ?? el).focus();
      }
    }, primary);
    return el;
  }

  async entry(parent: HTMLElement) {
    const row = this.action(parent, this.t('Memory'), this.open);
    try {
      const { sections, names, rows } = await this.bot.memory.read();
      const rules = rows(names.rules).length;
      const count = [...sections].reduce((n, [key, section]) =>
        n + (key === names.about || projectName(key) ? section.rows.length : 0), 0);
      row.createSpan({ cls: 'tangrow-bot-memory-count', text: this.t('Your rules · {rules}   I recorded · {count}', { rules, count }) });
    } catch { row.title = this.t('Open memory'); }
  }

  async page(parent: HTMLElement, day?: string, title?: string) {
    const { bot, t } = this;
    const memory = bot.memory;
    parent.addClass('tangrow-bot-memory');
    if (day) note(parent, day === previousDayKey(memory.today()) ? t('I recorded these yesterday. Please check them.')
      : t('I recorded these on {date}. Please check them.', { date: day }));
    parent.createEl('h3', { text: title ?? t('Memory') });
    note(parent, day ? t('Edit and Delete change only that line in Bot memory.') : t('Choose an entry to edit it, delete it or check its source.'));
    try {
      const state = await memory.read();
      if (day && (!state.history || !bot.grants?.log)) throw Error('Access changed');
      if (!memory.settings) this.action(parent, t('Review writing access'), this.consent);
      if (!day && state.size > 2000) this.limit(parent, state.size);
      let history: HTMLElement | undefined;
      const reviewActions: HTMLButtonElement[] = [];
      const refresh = () => {
        const editing = !!parent.querySelectorAll('textarea').length;
        if (parent.isConnected) this.editorsChanged?.(editing);
        for (const control of reviewActions) control.disabled = editing;
        if (!history || !history.isConnected) return;
        history.empty();
        this.history(history, state, parent);
      };
      for (const heading of [state.names.rules, state.names.about, ...[...state.sections.keys()].filter(projectName)]) {
        const rows = state.rows(heading).filter(row => !day || attribution(row.raw)?.day === day);
        if (day && !rows.length) continue;
        const name = projectName(heading);
        let group = parent;
        if (!day && name) {
          const disclosure = parent.createEl('details', { cls: 'tangrow-bot-memory-project' });
          disclosure.createEl('summary', { text: rows.length === 1
            ? t('{name} · 1 entry', { name }) : t('{name} · {count} entries', { name, count: rows.length }) });
          group = disclosure;
        } else if (!day) {
          parent.createEl('h4', { text: heading === state.names.rules ? t('Your rules') : t('About you') });
          if (!rows.length) note(parent, t('No entries yet.'));
        }
        for (const row of rows) this.entryRow(group, state, heading, row, !!day, refresh, parent);
      }
      if (!day && state.history) {
        history = parent.createDiv();
        this.history(history, state, parent);
      }
      const links = parent.createDiv({ cls: 'tangrow-bot-actions' });
      if (day) {
        reviewActions.push(this.action(links, t('Open memory'), this.open), this.action(links, t('Looks good'), this.main, true));
      } else {
        this.action(links, t('Open Bot memory note'), () => this.host.revealSource(state.path)).disabled = !state.exists;
        this.action(links, t('Open log folder'), () => memory.folder()).disabled = !memory.hasFolder();
      }
    } catch { this.error(parent); }
  }

  private history(parent: HTMLElement, state: State, page: HTMLElement) {
    const { t, bot: { memory } } = this;
    const items = memory.receipts.filter(({ record, undoable, retryable }) =>
      (undoable || retryable) && record.changes[0]?.target === state.path);
    if (!items.length) return;
    const group = parent.createEl('details', { cls: 'tangrow-bot-memory-project tangrow-bot-memory-history' });
    group.createEl('summary', { text: t('Memory changes · {count}', { count: items.length }) });
    const editing = !!page.querySelectorAll('textarea').length;
    if (editing) note(group, t('Save or cancel your edits before undoing or retrying changes.'));
    for (const { record, undoable, retryable } of items) {
      const change = record.changes[0];
      if (change?.kind !== 'update-bot-memory' || change.edit.type === 'log') continue;
      const { edit } = change;
      const box = group.createDiv({ cls: 'tangrow-bot-memory-change' });
      const title = edit.type === 'rules' ? t('Your rules')
        : edit.type === 'rename' ? t('Renamed project') : edit.heading;
      const date = new Date(record.appliedAt).toLocaleDateString(this.host.language());
      box.createEl('strong', { text: title + ' · ' + date });
      if (edit.type === 'rename') note(box, edit.from + ' → ' + edit.to);
      else if (edit.type === 'rules') for (const line of edit.lines) note(box, '+ ' + memoryText(line));
      else {
        if (edit.type === 'learn' && edit.merged) note(box, t('Merged entries'));
        for (const row of edit.type === 'manual' ? [edit.row] : edit.rows) {
          if (row.before) note(box, '− ' + memoryText(row.before));
          if (row.after) note(box, '+ ' + memoryText(row.after));
        }
      }
      const actions = box.createDiv({ cls: 'tangrow-bot-actions' });
      const apply = async (undo: boolean) => {
        if (!this.bot.grants?.memory || !await (undo ? memory.undo(record.id) : memory.retry(record.id))) throw Error();
        if (box.isConnected) this.open();
      };
      if (undoable) this.action(actions, t('Undo'), () => apply(true), false, page).disabled = editing;
      if (retryable) this.action(actions, t('Retry failed changes'), () => apply(false), false, page).disabled = editing;
    }
  }

  private entryRow(parent: HTMLElement, state: State, heading: string, original: Row, review: boolean, refresh: () => void, page: HTMLElement) {
    const { t, bot: { memory } } = this;
    const box = parent.createDiv({ cls: 'tangrow-bot-memory-row' });
    let row = original;
    let deleted: string | undefined;
    let expanded = review;
    const draw = (focus = true) => {
      box.empty();
      if (focus) refresh();
      box.toggleClass('is-deleted', !!deleted);
      const info = heading === state.names.rules ? undefined : attribution(row.raw);
      const text = info?.text ?? memoryText(row.raw);
      const toggle = this.action(box, text, () => { expanded = !expanded; draw(); });
      toggle.addClass('tangrow-bot-memory-text');
      toggle.setAttribute('aria-expanded', String(expanded));
      if (focus) toggle.focus({ preventScroll: true });
      if (!expanded) return;
      if (info) {
        const origin = info.count ? t('I noticed · seen {count} times', { count: info.count }) : t('You said');
        note(box, origin + ' · ' + info.day);
      }
      const controls = box.createDiv({ cls: 'tangrow-bot-actions' });
      if (deleted) {
        const restore = this.action(controls, t('Put back'), async () => {
          if (!deleted || !await memory.undo(deleted)) throw Error();
          deleted = undefined;
          if (box.isConnected) draw();
        }, false, page);
        if (focus) restore.focus();
        return;
      }
      if (memory.settings) {
        this.action(controls, t('Edit memory'), () => {
          box.empty();
          const input = box.createEl('textarea', { attr: { 'aria-label': t('Edit entry'), rows: '3' } });
          input.value = text;
          refresh();
          const actions = box.createDiv({ cls: 'tangrow-bot-actions' });
          this.action(actions, t('Cancel'), () => draw());
          this.action(actions, t('Save edit'), async () => {
            const value = input.value.trim();
            if (value !== text) {
              await memory.edit(state.path, heading, row, value);
              if (!input.isConnected) return;
              row = { ...row, raw: '- ' + value };
            }
            draw();
          }, true, page, input);
          input.addEventListener('keydown', e => {
            if (e.key === 'Escape' && !e.isComposing) {
              e.stopPropagation();
              if (!input.disabled && input.isConnected) draw();
            }
          });
          input.focus();
        });
        const undo = memory.receipts.find(({ record, undoable }) => {
          const change = record.changes[0];
          return undoable && change?.kind === 'update-bot-memory' && change.target === state.path
            && change.edit.type === 'manual' && change.edit.heading === heading && change.edit.row.after === row.raw;
        });
        if (undo) this.action(controls, t('Undo edit'), async () => {
          const change = undo.record.changes[0];
          if (change?.kind !== 'update-bot-memory' || change.edit.type !== 'manual' || !change.edit.row.before
            || !await memory.undo(undo.record.id)) throw Error();
          row = { ...row, raw: change.edit.row.before };
          if (box.isConnected) draw();
        }, false, page);
        this.action(controls, t('Delete'), async () => {
          deleted = await memory.edit(state.path, heading, row, null) ?? undefined;
          if (box.isConnected) draw();
        }, false, page);
      }
      if (info) this.action(controls, t('See the log for that day'), () => this.host.revealSource(memory.paths(info.day).log));
    };
    draw(false);
  }

  async footer(parent: HTMLElement, review: (day: string, title: string) => void) {
    const { bot, t } = this;
    const previous = await bot.memory.previous().catch(() => undefined);
    if (!previous || !parent.isConnected || !bot.grants?.log) return;
    const { day, path, count } = previous;
    const yesterday = day === previousDayKey(bot.memory.today());
    const title = count ? yesterday ? t('Recorded yesterday · {count}', { count })
      : t('Last recorded · {count} · {date}', { count, date: day.slice(5) })
      : yesterday ? t('Yesterday’s log') : t('Previous log · {date}', { date: day.slice(5) });
    const row = parent.createDiv({ cls: 'tangrow-bot-memory-footer' });
    row.createSpan({ text: title });
    this.action(row, count ? t('Take a look') : t('Open note'), async () => {
      if (count) review(day, title);
      else await this.host.revealSource(path);
    });
  }

  preferences(parent: HTMLElement) {
    const { bot, t } = this;
    const memory = bot.memory;
    if (!memory.settings) {
      note(parent, t('Automatic writing is off. Your earlier access did not include it.'));
      this.action(parent, t('Review writing access'), this.consent);
    }
    let activePreview: HTMLElement | undefined;
    for (const source of ['memory', 'log'] as const) {
      const card = parent.createDiv({ cls: 'tangrow-bot-card' });
      card.createEl('h4', { text: source === 'memory' ? t('Memory') : t('Daily logs') });
      note(card, source === 'memory' ? t('Remember decisions and habits you mention.')
        : t('Write a daily log of what Bot did. Turning this off also stops automatic memory. You can still add your own rules.'));
      if (memory.settings) {
        const toggle = check(card, source === 'memory' ? t('Remember automatically') : t('Write daily logs'), memory.settings[source], enabled => {
          try {
            const panel = parent.closest('.tangrow-bot-view');
            memory.update(source, enabled);
            this.settings();
            panel?.querySelector<HTMLInputElement>('input[data-bot-writing="' + source + '"]')?.focus();
          }
          catch { toggle.checked = !enabled; this.error(card); }
        });
        toggle.setAttribute('data-bot-writing', source);
        if (source === 'memory' && !memory.settings.log) note(card, t('Automatic memory is paused while daily logs are off.'));
      }
      note(card, bot.grants?.[source] ? t('Reading allowed') : t('Excluded from AI requests'));
      const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
      if (source === 'memory') this.action(actions, t('Open memory'), this.open);
      else this.action(actions, t('Open today’s log'), () => this.host.revealSource(memory.paths().log)).disabled = !memory.hasLog();
      const detail = card.createDiv();
      this.action(actions, source === 'memory' ? t('Preview memory') : t('Preview log facts'), () => {
        activePreview?.empty();
        activePreview = detail;
        return this.preview(detail.createDiv(), source);
      });
    }
    this.status(parent.createDiv());
  }

  private async preview(parent: HTMLElement, source: Source) {
    const { bot, t } = this;
    const review = await bot.review();
    const previous = bot.reviewed(review)?.grants;
    parent.empty();
    if (!previous || review.loading || !bot.authorized()) {
      this.action(parent, t('Manage read access'), this.consent);
      return;
    }
    const lines = review[source];
    if (source === 'log' && review.logDate) note(parent, review.logDate);
    if (!lines.length) note(parent, source === 'log' ? t('No recent log facts.') : t('No existing memory.'));
    else {
      const list = parent.createEl('ul', { cls: 'tangrow-bot-memory-preview' });
      for (const text of lines) list.createEl('li', { text });
    }
    note(parent, t('This changes what Bot may send. It leaves your notes and automatic writing settings untouched.'));
    this.action(parent, previous[source] ? t('Exclude this source') : t('Allow again'), async () => {
      if (!bot.authorized() || !await bot.confirm(review, { ...previous, [source]: !previous[source] })) {
        note(parent, t('Sources or connection changed. Review them before confirming.')).setAttribute('role', 'alert');
        return;
      }
      this.settings();
    });
  }

  private status(parent: HTMLElement) {
    const { bot: { memory }, t } = this;
    if (memory.failed) note(parent, t('Memory could not be updated. Check the note, access and unsaved edits.')).setAttribute('role', 'alert');
    if (memory.journal.failed) {
      note(parent, t('Some log entries are waiting on this device. Keep the vault open, check for a conflicting file or unsaved changes and retry.')).setAttribute('role', 'alert');
      this.action(parent, t('Retry log'), async () => {
        if (!await memory.journal.flush()) throw Error();
        parent.empty();
        this.status(parent);
      });
    }
  }

  private limit(parent: HTMLElement, size: number) {
    const { t, bot: { memory } } = this;
    const box = parent.createDiv({ cls: 'tangrow-bot-card' });
    box.createEl('h4', { text: t('Your rules') });
    note(box, t('The “Your rules” section contains {count} characters. The limit is 2,000. I still send the full text when allowed. Shorten it before adding more.', { count: size }));
    if (memory.pending) {
      note(box, t('Waiting to add · {text}', { text: memory.pending }));
      note(box, t('After shortening it, reply “Remember” to add the waiting entry.'));
    }
    this.action(box, t('Maybe later'), () => box.remove());
    this.action(box, t('Open memory'), this.open);
  }

  private first(parent: HTMLElement, updated: Action) {
    const { bot, t } = this;
    const { projects, tasks, draft, editFocus } = bot.memory.initial();
    if (this.saving?.draft === draft) {
      parent.appendChild(this.saving.card);
      return;
    }
    const card = parent.createDiv({ cls: 'tangrow-bot-card tangrow-bot-memory' });
    const field = (key: 'about' | 'focus', label: string, value: string) => {
      const wrapper = card.createEl('label');
      wrapper.createEl('strong', { text: label });
      const input = wrapper.createEl('textarea', { attr: { rows: '3', 'aria-label': label } });
      input.value = draft[key] ?? value;
      input.addEventListener('input', () => {
        if (key === 'focus') editFocus(input.value);
        else draft.about = input.value;
      });
      return input;
    };
    const about = field('about', t('What I know about you'), projects.map(name => t('You are working on {name}.', { name })).join('\n'));
    const focus = field('focus', t('Your recent priorities'), tasks.join('\n'));
    note(card, t('I’ll add only the first part to Your rules. Your priorities are used for the first brief only.'));
    const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
    const finish = async (save: boolean) => {
      if (bot.memory.initial().draft !== draft) throw Error('Access changed');
      this.saving = { draft, card };
      let result;
      try { result = save ? await bot.memory.first(about.value, focus.value) : await bot.memory.first(); }
      finally { if (this.saving?.card === card) this.saving = undefined; }
      if (result !== 'saved') {
        if (result === 'long') this.limit(card, (await bot.memory.read()).size);
        else this.error(card);
        return;
      }
      bot.briefs.resume();
      if (card.isConnected) updated();
    };
    this.action(actions, t('Skip'), () => finish(false), false, card);
    this.action(actions, t('That’s right'), () => finish(true), true, card);
    note(card, t('Choose “That’s right” to add these lines to Your rules. Nothing else changes.'));
  }

  feed(parent: HTMLElement, updated: Action = this.main) {
    const { bot: { memory }, t } = this;
    if (!memory) return;
    if (memory.settings?.first) this.first(parent, updated);
    this.status(parent.createDiv());
    if (this.bot.grants?.memory) {
      const warning = parent.createDiv();
      void memory.read().then(state => {
        if (warning.isConnected && state.size > 2000) this.limit(warning, state.size);
      }).catch(() => {});
    }
    const receipt = memory.receipts.find(({ record }) => {
      const change = record.changes[0];
      return change?.kind === 'update-bot-memory' && (change.edit.type === 'rules'
        || change.edit.type === 'learn' && change.edit.proof.path === memory.paths().log);
    });
    const change = receipt?.record.changes[0];
    if (!receipt || change?.kind !== 'update-bot-memory') return;
    const { edit } = change;
    const box = parent.createDiv({ cls: 'tangrow-bot-memory-receipt' });
    const row = edit.type === 'learn' && edit.rows.find(item => item.after);
    const current = row && row.after && attribution(row.after)?.text;
    const previous = row && row.before && attribution(row.before)?.text;
    const item = receipt.record.items[change.id];
    const text = item?.undo === 'done' ? t('Undone') : item?.status !== 'done' ? t('Memory was not updated.')
      : edit.type === 'rules' ? t('Added to Your rules · {text}', { text: edit.lines.map(memoryText).join(' · ') })
        : previous && current ? t('Memory updated · {text} (previously {old})', { text: current, old: previous })
          : t('Recorded · {text}', { text: current || '' });
    note(box, text).setAttribute('role', 'status');
    this.action(box, t('Open note'), this.open);
    if (receipt.undoable) this.action(box, t('Undo'), async () => {
      if (!await memory.undo(receipt.record.id)) throw Error();
      updated();
    });
    if (receipt.retryable) this.action(box, t('Retry failed changes'), async () => {
      if (!await memory.retry(receipt.record.id)) throw Error();
      updated();
    });
  }

  async command(parent: HTMLElement, draft: string, current: () => boolean, clear: () => void, previous?: string,
    updated: Action = this.main) {
    const { bot: { memory }, t } = this;
    const result = await memory.command(draft, previous);
    if (!current()) {
      if (result === 'offer' || result === 'repeat') memory.pending = undefined;
      return false;
    }
    if (!result) return false;
    if (result === 'saved') { clear(); updated(); return true; }
    if (result === 'consent') {
      this.action(parent, t('Review writing access'), this.consent);
      return true;
    }
    if (result === 'invalid') {
      note(parent, /^(?:记住|remember)$/iu.test(draft.trim()) ? t('Use /remember followed by exactly what you want me to remember.')
        : t('Enter a preference in plain text. Change your brief schedule and limits in settings.')).setAttribute('role', 'alert');
      return true;
    }
    if (result === 'long') {
      this.limit(parent, (await memory.read()).size);
      return true;
    }
    const text = memory.pending!;
    clear();
    const card = parent.createDiv({ cls: 'tangrow-bot-card' });
    note(card, result === 'repeat' ? t('You mentioned this twice this week. Remember it?') : t('Should I remember this?'));
    card.createEl('strong', { text });
    const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
    this.action(actions, t('No thanks'), () => { memory.pending = undefined; card.remove(); });
    const accept = this.action(actions, t('Remember'), async () => {
      const saved = await memory.remember(text);
      if (!card.isConnected) return;
      if (saved === 'saved') { updated(); return; }
      if (saved === 'long') { card.empty(); this.limit(card, (await memory.read()).size); }
      else this.error(card);
    }, true, card);
    note(card, t('Remember adds one line at the end of Your rules. Nothing else changes.'));
    accept.focus();
    return true;
  }
}
