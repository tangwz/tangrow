import { ItemView, Notice, Platform, setIcon, type WorkspaceLeaf } from 'obsidian';
import { describeError, translate, type TranslationValues } from './i18n';
import { dayKey } from './model';
import { tagMatches } from './tag-index';
import { TagSuggest } from './tag-suggest';
import { calendarDay, parseTaskDisplay, taskDueLabel } from './task-display';
import { renderTaskActions } from './task-row';
import type { TaskEdit } from './task-edit';
import {
  DATE_INPUT_MAX, DATE_INPUT_MIN, dateInputValue, dragPlanDays, filterByTag, groupAreaTasks, groupProjectTasks, groupTaskList, isLater, planDateOfGroup, quickPlanDays,
  taskList, taskNavCounts, taskTagFacets, TASK_LISTS, type TaskGroup, type TaskItem, type TaskListId
} from './task-lists';
import { SidebarUI, icon } from './ui';
import type { SidebarHost, TaskViewData } from './types';

export const TASKS_VIEW_TYPE = 'tangrow-tasks';
/** A private type, so a task dropped into an editor or another app inserts nothing. */
const DRAG_TYPE = 'application/x-tangrow-task';

const LIST_LABELS: Record<TaskListId, string> = { unsorted: 'To sort', today: 'Today', upcoming: 'Coming up', ready: 'Ready', later: 'Later' };
const LIST_ICONS: Record<TaskListId, string> = { unsorted: 'circle-dashed', today: 'star', upcoming: 'calendar-range', ready: 'layers', later: 'moon' };
const LIST_EMPTY: Record<TaskListId, string> = {
  unsorted: 'Nothing to sort. New tasks without a date or a project appear here.',
  today: 'Nothing planned or due today.',
  upcoming: 'Nothing planned ahead.',
  ready: 'No tasks left to pick up.',
  later: 'Nothing set aside for later.'
};
/** Lists that show a count, as in the design: Coming up shows none. */
const COUNTED: ReadonlySet<string> = new Set(['unsorted', 'today', 'ready', 'later']);

interface Placement { item: TaskItem; group: string; title: TaskGroup['title']; index: number }

function isList(value: string): value is TaskListId {
  return (TASK_LISTS as readonly string[]).includes(value);
}

export class TangrowTasks extends ItemView {
  private readonly ui: SidebarUI;
  private selection: string;
  private collapsed: Set<string>;
  private tagFilter: string | null = null;
  private expanded: string | null = null;
  /** Rows changed here stay where they were until the list changes, so a mistaken click can be undone in place. */
  private readonly touched = new Map<string, Placement>();
  /** The last fully read version of each row, shown while its note is being read again after a write. */
  private readonly lastKnown = new Map<string, TaskItem>();
  private placements = new Map<string, Placement>();
  /** Each drawn row by task key, so opening or closing details touches two rows instead of redrawing the list (#324). */
  private rowEls = new Map<string, { row: HTMLElement; text: HTMLElement; group: TaskGroup }>();
  /** The detail panel drawn last, removed when another row opens in place. */
  private detailEl: HTMLElement | null = null;
  private readonly writes = new Map<string, Promise<boolean>>();
  /**
   * Per row, the states (status and label) this view's own writes moved its task through, the version the last one
   * left, and the write count when it finished. Only these advance an edit issued from an older row: a different
   * task read at the same line never does.
   */
  private readonly written = new Map<string, { states: Set<string>; item: TaskItem; at: number }>();
  /** The write count when each row object was first rendered, so a row read after a write is taken as it is. */
  private readonly seen = new WeakMap<TaskItem, number>();
  private writeCount = 0;
  /** Bumped on every list change, so a write that finishes later never restores a row into another list. */
  private generation = 0;
  private focusKey: string | null = null;
  private unsubscribe?: () => void;
  private unsubscribeAccess?: () => void;
  private refreshTimer?: number;
  private deferred = false;
  /** The task being dragged to another day. The list is not redrawn until the drag ends, or the browser would lose it. */
  private dragged: TaskItem | null = null;
  /** Offers to undo the last drop, while this view is open. */
  private dropNotice?: Notice;
  private suggest?: TagSuggest;
  private mounted = false;

  constructor(leaf: WorkspaceLeaf, private readonly host: SidebarHost) {
    super(leaf);
    this.ui = new SidebarUI(() => host.settings.language, () => host.settings.showComingSoon);
    const state = host.loadTaskViewState();
    this.selection = state.list;
    this.collapsed = new Set(state.collapsed);
  }

  getViewType(): string { return TASKS_VIEW_TYPE; }
  getDisplayText(): string { return this.t('Tasks'); }
  getIcon(): string { return 'list-checks'; }

  async onOpen(): Promise<void> {
    this.mounted = true;
    this.contentEl.addClass('tangrow-tasks');
    this.unsubscribe = this.host.subscribe(() => this.scheduleRender());
    this.unsubscribeAccess = this.host.access.subscribe(() => this.scheduleRender());
    this.contentEl.addEventListener('focusout', () => {
      if (!this.deferred) return;
      this.contentEl.ownerDocument.defaultView?.setTimeout(() => { if (!this.editing()) this.render(); }, 0);
    });
    this.render();
  }

  async onClose(): Promise<void> {
    this.mounted = false;
    this.unsubscribe?.();
    this.unsubscribeAccess?.();
    this.suggest?.dispose();
    window.clearTimeout(this.refreshTimer);
    // The tag filter lasts only while the view is open.
    this.tagFilter = null;
    this.touched.clear();
    this.generation++;
    this.writes.clear();
    this.dragged = null;
    this.dropNotice?.hide();
    this.contentEl.empty();
  }

  refreshLanguage(): void { this.render(); }

  filterTag(tag: string): void {
    this.tagFilter = tag.replace(/^#/, '') || null;
    this.render();
  }

  private t(source: string, values?: TranslationValues): string { return translate(this.host.settings.language, source, values); }
  private canWrite(): boolean { return this.host.access.canUse(); }

  private editing(): boolean {
    const active = this.contentEl.ownerDocument.activeElement;
    return Boolean(active && this.contentEl.contains(active) && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT'));
  }

  private scheduleRender(): void {
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => this.render(), 120);
  }

  private select(selection: string): void {
    if (selection === this.selection) return;
    this.selection = selection;
    this.expanded = null;
    // Switching lists is when changed rows move to where they now belong.
    this.touched.clear();
    this.generation++;
    this.saveState();
    this.render();
    this.contentEl.querySelector<HTMLElement>('.tangrow-tasks-row')?.focus({ preventScroll: true });
  }

  private saveState(): void {
    this.host.saveTaskViewState({ list: this.selection, collapsed: [...this.collapsed] });
  }

  private toggleCollapsed(id: string): void {
    if (this.collapsed.has(id)) this.collapsed.delete(id);
    else this.collapsed.add(id);
    this.saveState();
    this.render();
  }

  /** Stable rows: a note being read again keeps showing its last known text instead of flickering. */
  private items(data: TaskViewData): TaskItem[] {
    return data.items.map((item) => {
      const row = item.pending ? this.lastKnown.get(item.key) ?? item : item;
      if (!item.pending) this.lastKnown.set(item.key, item);
      if (!this.seen.has(row)) this.seen.set(row, this.writeCount);
      return row;
    });
  }

  private groups(items: TaskItem[], data: TaskViewData, today: Date): { groups: TaskGroup[]; scope: TaskItem[] } {
    const selection = this.selection;
    let scope: TaskItem[];
    let groups: TaskGroup[];
    if (selection.startsWith('project:')) {
      const path = selection.slice('project:'.length);
      scope = items.filter((item) => item.projects.some((owner) => owner.path === path));
      groups = groupProjectTasks(filterByTag(scope, this.tagFilter));
    } else if (selection.startsWith('area:')) {
      const path = selection.slice('area:'.length);
      const area = data.areas.find((entry) => entry.path === path);
      const projects = new Set(area?.projects.map((project) => project.path));
      scope = items.filter((item) => item.areas.some((owner) => owner.path === path) || item.projects.some((owner) => projects.has(owner.path)));
      groups = area ? groupAreaTasks(area, filterByTag(scope, this.tagFilter), area.projects) : [];
    } else {
      const list = isList(selection) ? selection : 'today';
      scope = items.filter((item) => !item.pending && taskList(item, today, this.host.settings.laterTag) === list);
      groups = groupTaskList(list, filterByTag(scope, this.tagFilter), today);
    }
    // Put changed rows back where the user last saw them.
    for (const placement of this.touched.values()) {
      const fresh = items.find((item) => item.key === placement.item.key);
      const item = fresh && !fresh.pending ? fresh : placement.item;
      for (const group of groups) group.items = group.items.filter((entry) => entry.key !== item.key);
      // Stable placement never overrides the tag the user is filtering by.
      if (this.tagFilter && !tagMatches(item.display.tags, this.tagFilter)) continue;
      let group = groups.find((entry) => entry.id === placement.group);
      if (!group) {
        group = { id: placement.group, title: placement.title, items: [] };
        groups.push(group);
      }
      group.items.splice(Math.min(placement.index, group.items.length), 0, item);
    }
    return { groups: groups.filter((group) => group.items.length), scope };
  }

  private render(): void {
    if (!this.mounted) return;
    if (this.dragged || this.editing()) { this.deferred = true; return; }
    this.deferred = false;
    const root = this.contentEl;
    // A popout window has its own HTMLElement constructor, so check containment rather than instanceof.
    const active = root.ownerDocument.activeElement;
    // A detail panel sits beside its row, so it carries the row's key too; its focused control is found again by label.
    const anchor = active && root.contains(active) ? active.closest<HTMLElement>('[data-task-key], [data-detail-key]') : null;
    const focused = anchor ? anchor.dataset.taskKey ?? anchor.dataset.detailKey ?? null : null;
    const control = anchor?.dataset.detailKey !== undefined && active ? controlName(active) : null;
    if (focused) this.focusKey = focused;
    const scroll = root.querySelector('.tangrow-tasks-main')?.scrollTop ?? 0;
    this.suggest?.dispose();
    this.suggest = undefined;
    root.empty();
    const data = this.host.taskViewData();
    ownerBot: this.taskHints = this.host.assistantEntry?.()?.taskHints?.(
      this.expanded ? data.items.find(item => item.key === this.expanded) : undefined);
    const today = new Date();
    const items = this.items(data);
    const laterTag = this.host.settings.laterTag;
    if (!isList(this.selection) && !data.areas.some((area) => `area:${area.path}` === this.selection)
      && !items.some((item) => item.projects.some((owner) => `project:${owner.path}` === this.selection))
      && !data.projects.some((project) => `project:${project.path}` === this.selection)
      && !data.areas.some((area) => area.projects.some((project) => `project:${project.path}` === this.selection))) {
      this.selection = 'today';
    }
    if (!this.canWrite()) this.renderReadOnly(root);
    const body = root.createDiv({ cls: 'tangrow-tasks-body' });
    const counts = taskNavCounts(items, data.areas, today, laterTag);
    this.renderNav(body, data, counts);
    const main = body.createDiv({ cls: 'tangrow-tasks-main' });
    this.renderPicker(main, data);
    const { groups, scope } = this.groups(items, data, today);
    this.renderHeader(main, data, today);
    this.renderTagBar(main, scope);
    const listEl = main.createDiv({ cls: 'tangrow-tasks-list', attr: { role: 'list', 'aria-label': this.title(data) } });
    listEl.addEventListener('keydown', (event) => this.keydown(event, listEl));
    this.placements = new Map();
    this.rowEls = new Map();
    if (!groups.length) this.renderEmpty(listEl, scope.length > 0);
    for (const group of groups) this.renderGroup(listEl, group, today);
    if (groups.length && this.canDrag()) this.renderDayStrip(main, today);
    main.createDiv({ cls: 'tangrow-tasks-keys', text: this.t('↑↓ move · Space complete · Enter details · T today · L later · N new') });
    main.scrollTop = scroll;
    const rows = Array.from(listEl.querySelectorAll<HTMLElement>('[data-task-key]'));
    const target = rows.find((row) => row.dataset.taskKey === this.focusKey) ?? rows[0];
    if (target) target.tabIndex = 0;
    if (focused && target) {
      const detail = control && target.dataset.taskKey === focused
        ? Array.from(listEl.querySelectorAll<HTMLElement>('[data-detail-key]')).find((panel) => panel.dataset.detailKey === focused)
        : undefined;
      const same = detail ? Array.from(detail.querySelectorAll<HTMLElement>('button, input, select')).find((el) => controlName(el) === control) : undefined;
      (same ?? target).focus({ preventScroll: true });
    }
  }

  private renderReadOnly(root: HTMLElement): void {
    const { state } = this.host.access.snapshot();
    const banner = root.createDiv({ cls: 'tangrow-tasks-banner', attr: { role: 'status' } });
    const heading = state === 'expired' ? 'Your trial has ended' : state === 'needs_network' ? 'Connect to renew access' : 'Activate Tangrow';
    banner.createSpan({ text: `${this.t(heading)} · ${this.t('You can browse, but tasks cannot be changed.')}` });
    // The gate's own page handles activation; this only opens it.
    const open = this.ui.button(banner, 'Activate Tangrow', () => this.host.openActivationSettings(), { level: 'primary' });
    open.dataset.tangrowAccess = 'open';
  }

  private navButton(parent: HTMLElement, id: string, label: string, iconName: string, count: number | undefined, indent = false): HTMLButtonElement {
    const button = parent.createEl('button', { cls: `tangrow-tasks-nav-item${indent ? ' is-nested' : ''}`, attr: { type: 'button' } });
    if (this.selection === id) button.setAttribute('aria-current', 'true');
    icon(button, iconName).setAttribute('aria-hidden', 'true');
    button.createSpan({ cls: 'tangrow-tasks-nav-label', text: label });
    if (count) button.createSpan({ cls: 'tangrow-tasks-count', text: this.ui.number(count) });
    button.addEventListener('click', () => this.select(id));
    this.acceptDrop(button, planDateOfGroup(id, null, new Date()));
    return button;
  }

  private renderNav(body: HTMLElement, data: TaskViewData, counts: Map<string, number>): void {
    const nav = body.createEl('nav', { cls: 'tangrow-tasks-nav', attr: { 'aria-label': this.t('Lists') } });
    for (const list of TASK_LISTS) {
      this.navButton(nav, list, this.t(LIST_LABELS[list]), LIST_ICONS[list], COUNTED.has(list) ? counts.get(list) : undefined);
    }
    if (data.areas.length) {
      nav.createDiv({ cls: 'tangrow-tasks-nav-heading', text: this.t('Areas') });
      for (const area of data.areas) {
        const id = `area:${area.path}`;
        const wrap = nav.createDiv({ cls: 'tangrow-tasks-nav-group' });
        const open = !this.collapsed.has(`nav:${id}`);
        if (area.projects.length) {
          const toggle = wrap.createEl('button', { cls: 'tangrow-tasks-nav-toggle', attr: { type: 'button', 'aria-expanded': String(open), 'aria-label': this.t(open ? 'Collapse {name}' : 'Expand {name}', { name: area.name }) } });
          setIcon(toggle, open ? 'chevron-down' : 'chevron-right');
          toggle.addEventListener('click', () => this.toggleCollapsed(`nav:${id}`));
        }
        this.navButton(wrap, id, area.name, 'layers', counts.get(id));
        if (open) for (const project of area.projects) this.navButton(nav, `project:${project.path}`, project.name, 'folder-kanban', counts.get(`project:${project.path}`), true);
      }
    }
    if (data.projects.length) {
      nav.createDiv({ cls: 'tangrow-tasks-nav-heading', text: this.t('Projects without an area') });
      for (const project of data.projects) this.navButton(nav, `project:${project.path}`, project.name, 'folder-kanban', counts.get(`project:${project.path}`));
    }
    if (data.pending) nav.createDiv({ cls: 'tangrow-tasks-progress', attr: { role: 'status' }, text: this.t('Reading tasks… {count} left', { count: this.ui.number(data.pending) }) });
  }

  /** At narrow widths the list column folds into this picker; CSS decides which one shows. */
  private renderPicker(main: HTMLElement, data: TaskViewData): void {
    const picker = main.createEl('select', { cls: 'tangrow-tasks-picker dropdown', attr: { 'aria-label': this.t('Lists') } });
    for (const list of TASK_LISTS) picker.createEl('option', { value: list, text: this.t(LIST_LABELS[list]) });
    for (const area of data.areas) {
      picker.createEl('option', { value: `area:${area.path}`, text: `${this.t('Area')} · ${area.name}` });
      for (const project of area.projects) picker.createEl('option', { value: `project:${project.path}`, text: `${this.t('Project')} · ${project.name}` });
    }
    for (const project of data.projects) picker.createEl('option', { value: `project:${project.path}`, text: `${this.t('Project')} · ${project.name}` });
    picker.value = this.selection;
    picker.addEventListener('change', () => { picker.blur(); this.select(picker.value); });
  }

  private title(data: TaskViewData): string {
    if (isList(this.selection)) return this.t(LIST_LABELS[this.selection]);
    const path = this.selection.slice(this.selection.indexOf(':') + 1);
    const owners = [...data.areas, ...data.projects, ...data.areas.flatMap((area) => area.projects)];
    return owners.find((owner) => owner.path === path)?.name ?? this.t('Tasks');
  }

  private renderHeader(main: HTMLElement, data: TaskViewData, today: Date): void {
    const header = main.createDiv({ cls: 'tangrow-tasks-header' });
    const heading = header.createDiv({ cls: 'tangrow-tasks-heading' });
    heading.createEl('h2', { text: this.title(data) });
    if (this.selection === 'today') heading.createSpan({ cls: 'tangrow-muted', text: today.toLocaleDateString(this.host.settings.language, { month: 'long', day: 'numeric', weekday: 'short' }) });
    const add = this.ui.button(header, 'New task', () => this.host.openQuickAdd('task'), { icon: 'plus', cls: 'tangrow-tasks-add', disabled: !this.canWrite() });
    add.dataset.tangrowAction = 'tasks-new';
  }

  private renderTagBar(main: HTMLElement, scope: TaskItem[]): void {
    const laterTag = this.host.settings.laterTag;
    const top = taskTagFacets(scope, null, laterTag, this.host.assignmentTag?.());
    if (!top.length && !this.tagFilter) return;
    const bar = main.createDiv({ cls: 'tangrow-tasks-tags', attr: { role: 'group', 'aria-label': this.t('Tag filter') } });
    const chip = (label: string, pressed: boolean, onClick: () => void, count?: number) => {
      const button = bar.createEl('button', { cls: 'tangrow-chip', attr: { type: 'button', 'aria-pressed': String(pressed) } });
      button.createSpan({ text: label });
      if (count !== undefined) button.createSpan({ cls: 'tangrow-muted', text: this.ui.number(count) });
      button.addEventListener('click', onClick);
    };
    chip(this.t('All tags'), this.tagFilter === null, () => { this.tagFilter = null; this.render(); });
    const filter = this.tagFilter?.normalize('NFC').toLowerCase() ?? '';
    const chain = filter ? filter.split('/').map((_, index, parts) => parts.slice(0, index + 1).join('/')) : [];
    const levels = [top, ...chain.map((tag) => taskTagFacets(scope, tag, laterTag, this.host.assignmentTag?.()))];
    levels.forEach((facets, depth) => {
      for (const facet of facets) {
        const key = facet.tag.normalize('NFC').toLowerCase();
        chip(`#${facet.tag}${facet.hasChildren ? ' ▸' : ''}`, chain[depth] === key, () => { this.tagFilter = facet.tag; this.render(); }, facet.count);
      }
    });
    if (this.tagFilter && !chain.some((_, depth) => levels[depth]?.some((facet) => facet.tag.normalize('NFC').toLowerCase() === chain[depth]))) {
      chip(`#${this.tagFilter}`, true, () => { this.tagFilter = null; this.render(); }, 0);
    }
  }

  private renderEmpty(list: HTMLElement, filtered: boolean): void {
    const source = filtered || this.tagFilter ? 'No tasks with this tag here.'
      : isList(this.selection) ? LIST_EMPTY[this.selection] : 'No open tasks.';
    this.ui.empty(list, 'Nothing here', source, 'list-checks');
  }

  private groupTitle(title: TaskGroup['title']): string {
    const language = this.host.settings.language;
    if ('source' in title) return this.t(title.source);
    if ('name' in title) return title.name;
    if ('day' in title) return new Date(`${title.day}T00:00:00Z`).toLocaleDateString(language, { month: 'short', day: 'numeric', weekday: 'short', timeZone: 'UTC' });
    return new Date(`${title.month}-01T00:00:00Z`).toLocaleDateString(language, { year: 'numeric', month: 'long', timeZone: 'UTC' });
  }

  private renderGroup(parent: HTMLElement, group: TaskGroup, today: Date): void {
    const section = parent.createEl('section', { cls: 'tangrow-tasks-group' });
    const id = `group:${this.selection}:${group.id}`;
    this.acceptDrop(section, planDateOfGroup(this.selection, group.id, today));
    const collapsed = group.collapsed ? !this.collapsed.has(`open:${id}`) : this.collapsed.has(id);
    const heading = section.createEl('h3', { cls: `tangrow-tasks-group-title${group.kind === 'overdue' ? ' is-overdue' : ''}` });
    const toggle = heading.createEl('button', { attr: { type: 'button', 'aria-expanded': String(!collapsed) } });
    setIcon(toggle.createSpan({ cls: 'tangrow-icon', attr: { 'aria-hidden': 'true' } }), collapsed ? 'chevron-right' : 'chevron-down');
    toggle.createSpan({ text: this.groupTitle(group.title) });
    toggle.createSpan({ cls: 'tangrow-tasks-count', text: this.ui.number(group.items.length) });
    toggle.addEventListener('click', () => this.toggleCollapsed(group.collapsed ? `open:${id}` : id));
    group.items.forEach((item, index) => this.placements.set(item.key, { item, group: group.id, title: group.title, index }));
    if (collapsed) return;
    for (const item of group.items) this.renderRow(section, item, group, today);
  }

  private planLabel(date: Date, today: Date): { text: string; late: boolean } {
    const language = this.host.settings.language;
    if (date.getTime() < calendarDay(today)) {
      const day = date.toLocaleDateString(language, { month: 'short', day: 'numeric', timeZone: 'UTC' });
      return { text: this.t('{date} (planned)', { date: day }), late: true };
    }
    return { text: taskDueLabel(date, today, language).text, late: false };
  }

  private taskHints?: Map<string, string>;
  private renderRow(parent: HTMLElement, item: TaskItem, group: TaskGroup, today: Date): void {
    const done = item.status === 'x' || item.status === 'X';
    const row = parent.createDiv({ cls: 'tangrow-tasks-row', attr: { role: 'listitem', tabindex: '-1' } });
    row.dataset.taskKey = item.key;
    if (done) row.addClass('is-done');
    if (item.status === '/') row.addClass('is-doing');
    const title = item.display.title || (item.pending ? this.t('Reading task…') : this.t('Untitled task'));
    const check = row.createEl('button', { cls: 'tangrow-task-check', attr: { type: 'button', 'aria-pressed': String(done) } });
    check.setAttribute('aria-label', this.t(done ? 'Reopen: {task}' : 'Complete: {task}', { task: title }));
    check.disabled = item.pending || !this.canWrite();
    check.addEventListener('click', () => { void this.write(item, { kind: 'status', done: !done }); });
    const text = row.createEl('button', { cls: 'tangrow-tasks-text', attr: { type: 'button', 'aria-expanded': String(this.expanded === item.key) } });
    text.createSpan({ cls: 'tangrow-tasks-title', text: title });
    ownerBot: {
      const hint = !done && !item.pending && this.taskHints?.get(JSON.stringify([item.path, item.line]));
      if (hint) text.createSpan({ cls: 'tangrow-task-meta', text: hint });
    }
    this.renderMeta(text, item, group, today);
    text.addEventListener('click', () => this.toggleDetail(item));
    this.rowEls.set(item.key, { row, text, group });
    if (this.canDrag() && !done && !item.pending && !isLater(item, this.host.settings.laterTag)) this.makeDraggable(row, item);
    const source = row.createEl('button', { cls: 'tangrow-tasks-source', text: item.noteName, attr: { type: 'button', 'aria-label': this.t('Open {name} at this task', { name: item.noteName }) } });
    source.addEventListener('click', () => { void this.host.openNote(item.path, item.line).catch((error: unknown) => new Notice(describeError(this.host.settings.language, error))); });
    if (this.expanded === item.key) this.renderDetail(parent, item, done, today);
  }

  /** Opens or closes one row's details; the list is only redrawn when that cannot be done in place. */
  private toggleDetail(item: TaskItem): void {
    const next = this.expanded === item.key ? null : item.key;
    this.focusKey = item.key;
    if (this.patchDetail(next)) return;
    this.expanded = next;
    this.render();
  }

  /**
   * Swaps the open detail panel without rebuilding every row: with 10,000 rows a full render took over a second per
   * Enter (#324). Falls back to a full render while a field is being edited, or when a row hint would change.
   */
  private patchDetail(next: string | null): boolean {
    if (!this.mounted || this.editing()) return false;
    const target = next === null ? undefined : this.rowEls.get(next);
    if (next !== null && (!target || !this.placements.has(next))) return false;
    ownerBot: {
      const placement = next === null ? undefined : this.placements.get(next);
      const hints = this.host.assistantEntry?.()?.taskHints?.(placement?.item);
      const before = this.taskHints;
      if ((hints?.size ?? 0) !== (before?.size ?? 0) || [...(hints ?? [])].some(([key, value]) => before?.get(key) !== value)) return false;
    }
    const previous = this.expanded === null ? undefined : this.rowEls.get(this.expanded);
    this.suggest?.dispose();
    this.suggest = undefined;
    this.detailEl?.remove();
    this.detailEl = null;
    previous?.text.setAttribute('aria-expanded', 'false');
    this.expanded = next;
    if (next !== null && target) {
      const item = this.placements.get(next)!.item;
      const section = target.row.parentElement;
      if (!section) { this.render(); return true; }
      target.row.insertAdjacentElement('afterend', this.renderDetail(section, item, item.status === 'x' || item.status === 'X', new Date()));
      target.text.setAttribute('aria-expanded', 'true');
    }
    const focus = next === null ? previous?.row : target?.row;
    if (focus) {
      // Only one row is in the tab order; moving it does not need a pass over every row.
      const tabbable = this.contentEl.querySelector<HTMLElement>('[data-task-key][tabindex="0"]');
      if (tabbable && tabbable !== focus) tabbable.tabIndex = -1;
      focus.tabIndex = 0;
      focus.focus({ preventScroll: true });
    }
    return true;
  }

  private renderMeta(parent: HTMLElement, item: TaskItem, group: TaskGroup, today: Date): void {
    const meta = parent.createSpan({ cls: 'tangrow-task-meta' });
    const add = (text: string, iconName?: string, cls?: string) => {
      const span = meta.createSpan({ cls });
      if (iconName) icon(span, iconName).setAttribute('aria-hidden', 'true');
      span.createSpan({ text });
    };
    const language = this.host.settings.language;
    const day = calendarDay(today);
    const { scheduled, due, start, priority, recurrence, tags } = item.display;
    if (item.status === '/') add(this.t('In progress'), 'loader');
    if (scheduled) {
      const plan = this.planLabel(scheduled, today);
      add(plan.text, 'calendar-clock', plan.late ? 'is-late' : undefined);
    }
    // Ready shows a deadline only when it is within a week, so the list stays calm.
    if (due && (this.selection !== 'ready' || due.getTime() - day <= 7 * 86_400_000)) {
      const label = taskDueLabel(due, today, language);
      add(label.text, 'calendar-days', label.overdue ? 'is-overdue' : undefined);
    }
    if (start && start.getTime() > day) add(taskDueLabel(start, today, language).text, 'play');
    if (priority === 'highest') add(this.t('Highest'), 'flag', 'is-highest');
    if (priority === 'high') add(this.t('High'), 'flag');
    if (recurrence) add(this.t(recurrence.toLowerCase() === 'every week' ? 'Weekly' : 'Repeats'), 'repeat');
    for (const owner of item.projects) if (`project:${owner.path}` !== this.selection && group.id !== `project:${owner.path}`) add(owner.name, 'folder-kanban');
    for (const owner of item.areas) if (`area:${owner.path}` !== this.selection && group.id !== `area:${owner.path}`) add(owner.name, 'layers');
    const later = this.host.settings.laterTag.normalize('NFC').toLowerCase();
    for (const tag of tags) add(tag, undefined, tag.slice(1).normalize('NFC').toLowerCase() === later ? 'is-later' : 'is-tag');
    if (!meta.childElementCount) meta.remove();
  }

  private renderDetail(parent: HTMLElement, item: TaskItem, done: boolean, today: Date): HTMLElement {
    const detail = parent.createDiv({ cls: 'tangrow-tasks-detail' });
    detail.dataset.detailKey = item.key;
    this.detailEl = detail;
    const writable = this.canWrite() && !item.pending && !done;
    const field = (label: string) => {
      const row = detail.createDiv({ cls: 'tangrow-tasks-field' });
      row.createSpan({ cls: 'tangrow-tasks-field-label', text: this.t(label) });
      return row.createDiv({ cls: 'tangrow-chips' });
    };
    const date = (parentEl: HTMLElement, marker: '⏳' | '📅', current: Date | null, label: string) => {
      const input = parentEl.createEl('input', { type: 'date', cls: 'tangrow-tasks-date', attr: { 'aria-label': this.t(label) } });
      input.value = current ? current.toISOString().slice(0, 10) : '';
      input.min = DATE_INPUT_MIN;
      input.max = DATE_INPUT_MAX;
      input.disabled = !writable;
      // Chromium fires `change` after every keyboard edit that leaves a complete date, so typing a year digit by
      // digit passes through 0002, 0020 and 0202. Write once the value settles, on blur or on Enter, and never
      // write a date outside the input's range. Clearing the picker removes the date, as the Clear button does.
      const win = input.ownerDocument.defaultView ?? window;
      let written = input.value;
      let timer: number | undefined;
      const commit = (restoreInvalid = false) => {
        win.clearTimeout(timer);
        timer = undefined;
        const date = dateInputValue(input.value, input.validity?.badInput ?? false);
        if (date === undefined) {
          // Chromium can still show partial segments when both value and written are empty.
          if (restoreInvalid) input.value = written;
          return;
        }
        if (input.value === written) return;
        written = input.value;
        void this.write(item, { kind: 'date', marker, date });
      };
      input.addEventListener('change', () => {
        win.clearTimeout(timer);
        timer = win.setTimeout(commit, 800);
      });
      input.addEventListener('blur', () => commit(true));
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        commit();
      });
      if (current) this.ui.button(parentEl, 'Clear', () => this.write(item, { kind: 'date', marker, date: null }), { cls: 'tangrow-chip', disabled: !writable });
    };
    const quick = quickPlanDays(today);
    const plan = field('Plan');
    for (const [label, value] of [['Today', quick.today], ['Tomorrow', quick.tomorrow], ['This weekend', quick.weekend], ['Next week', quick.nextWeek]] as const) {
      const button = this.ui.button(plan, label, () => this.write(item, { kind: 'date', marker: '⏳', date: value }), { cls: 'tangrow-chip', disabled: !writable });
      button.setAttribute('aria-pressed', String(item.display.scheduled?.toISOString().slice(0, 10) === value));
    }
    date(plan, '⏳', item.display.scheduled, 'Pick a plan date');
    date(field('Due'), '📅', item.display.due, 'Pick a due date');
    const laterTag = this.host.settings.laterTag;
    const later = isLater(item, laterTag);
    const actions = detail.createDiv({ cls: 'tangrow-tasks-field' });
    this.ui.button(actions, later ? 'Bring back from Later' : 'Move to Later', () => this.write(item, { kind: 'tag', tag: laterTag, present: !later }),
      { icon: later ? 'sun' : 'moon', disabled: !writable || !laterTag });
    this.ui.button(actions, 'Open in note', () => this.host.openNote(item.path, item.line), { icon: 'file-text', level: 'text' });
    if (writable) renderTaskActions(detail, this.host, item);
    const tags = field('Tags');
    const laterKey = laterTag.normalize('NFC').toLowerCase();
    for (const tag of item.display.tags) {
      if (tag.slice(1).normalize('NFC').toLowerCase() === laterKey) continue;
      const chip = this.ui.userButton(tags, `${tag} ×`, () => this.write(item, { kind: 'tag', tag, present: false }), { cls: 'tangrow-chip', disabled: !writable });
      chip.setAttribute('aria-label', this.t('Remove tag {tag}', { tag }));
    }
    const wrap = tags.createDiv({ cls: 'tangrow-tasks-tag-input' });
    const input = wrap.createEl('input', { type: 'text', attr: { placeholder: this.t('Add a tag'), 'aria-label': this.t('Add a tag'), maxlength: '120' } });
    input.disabled = !writable;
    const addTag = (value: string) => {
      const tag = value.trim();
      if (!tag) return;
      input.value = '';
      input.blur();
      void this.write(item, { kind: 'tag', tag, present: true });
    };
    this.suggest = new TagSuggest(input, () => this.host.tagTree('all'), this.ui, 'value', addTag);
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || this.suggest?.open) return;
      event.preventDefault();
      addTag(input.value);
    });
    return detail;
  }

  /** Touch has no drag and drop here; phones and tablets replan from the row's details. */
  private canDrag(): boolean { return Platform.isDesktopApp && this.canWrite(); }

  private makeDraggable(row: HTMLElement, item: TaskItem): void {
    row.draggable = true;
    row.addEventListener('dragstart', (event) => {
      if (!event.dataTransfer) return;
      event.dataTransfer.setData(DRAG_TYPE, '');
      event.dataTransfer.effectAllowed = 'move';
      this.dragged = item;
      row.addClass('is-dragging');
      // Changing the layout inside `dragstart` cancels the drag in Chromium.
      row.ownerDocument.defaultView?.setTimeout(() => { if (this.dragged === item) this.contentEl.addClass('is-dragging-task'); }, 0);
    });
    row.addEventListener('dragend', () => {
      row.removeClass('is-dragging');
      this.endDrag();
    });
  }

  private endDrag(): void {
    this.dragged = null;
    this.contentEl.removeClass('is-dragging-task');
    if (this.deferred) this.render();
  }

  /** Makes an element a day to drop a task on. Without a day it accepts nothing, and the pointer shows that. */
  private acceptDrop(target: HTMLElement, date: string | null): void {
    if (!date || !this.canDrag()) return;
    const accepts = (event: DragEvent): TaskItem | null => {
      const item = this.dragged;
      if (!item || item.display.scheduled?.toISOString().slice(0, 10) === date) return null;
      event.preventDefault();
      return item;
    };
    target.addEventListener('dragover', (event) => {
      if (!accepts(event)) return;
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      target.addClass('is-drop-target');
    });
    target.addEventListener('dragleave', (event) => {
      if (!target.contains(event.relatedTarget as Node | null)) target.removeClass('is-drop-target');
    });
    target.addEventListener('drop', (event) => {
      const item = accepts(event);
      target.removeClass('is-drop-target');
      if (!item) return;
      this.endDrag();
      void this.replan(item, date);
    });
  }

  /** Shown only while dragging, so a day without tasks can be chosen too. The row's details offer the same by keyboard. */
  private renderDayStrip(main: HTMLElement, today: Date): void {
    const strip = main.createDiv({ cls: 'tangrow-tasks-days', attr: { 'aria-hidden': 'true' } });
    strip.createSpan({ cls: 'tangrow-muted', text: this.t('Plan for') });
    for (const day of dragPlanDays(today)) {
      const label = taskDueLabel(new Date(`${day}T00:00:00Z`), today, this.host.settings.language).text;
      this.acceptDrop(strip.createDiv({ cls: 'tangrow-tasks-day', text: label }), day);
    }
  }

  /** The same guarded edit as the detail's plan buttons; the row then moves to its new group, as the drop suggests. */
  private async replan(item: TaskItem, date: string): Promise<void> {
    const before = item.display.scheduled?.toISOString().slice(0, 10) ?? null;
    if (!await this.queueWrite(item, { kind: 'date', marker: '⏳', date }, true)) return;
    const day = new Date(`${date}T00:00:00Z`).toLocaleDateString(this.host.settings.language, { month: 'short', day: 'numeric', weekday: 'short', timeZone: 'UTC' });
    if (!this.mounted) return;
    this.dropNotice?.hide();
    const notice = this.dropNotice = new Notice(this.t('Planned for {date}.', { date: day }), 8000);
    const undo = notice.messageEl?.createEl('button', { text: this.t('Undo'), cls: 'tangrow-notice-action' });
    undo?.addEventListener('click', () => {
      notice.hide();
      // Only the plan this drop wrote is taken back, never one chosen since.
      const current = this.written.get(item.key)?.item.display.scheduled?.toISOString().slice(0, 10);
      if (current !== date) { new Notice(this.t('This task changed in its note. Open the note to review it.')); return; }
      void this.queueWrite(item, { kind: 'date', marker: '⏳', date: before }, true);
    });
  }

  /** Edits to one task run one after another, so each starts from the line the previous one wrote. */
  private async write(shown: TaskItem, edit: TaskEdit): Promise<void> { await this.queueWrite(shown, edit, false); }
  /** `move` lets the row leave for its new group at once instead of keeping its place. Resolves to whether it was written. */
  private queueWrite(shown: TaskItem, edit: TaskEdit, move: boolean): Promise<boolean> {
    const previous = this.writes.get(shown.key) ?? Promise.resolve(false);
    const next = previous.then(() => this.writeNow(shown, edit, move));
    this.writes.set(shown.key, next);
    void next.finally(() => { if (this.writes.get(shown.key) === next) this.writes.delete(shown.key); });
    return next;
  }

  private async writeNow(shown: TaskItem, edit: TaskEdit, move: boolean): Promise<boolean> {
    if (!this.mounted) return false;
    if (!this.canWrite()) { this.host.requireAccess(); return false; }
    // Controls kept on screen while an input has focus, and edits queued behind another, still hold the row as
    // rendered before the last write; verify against the version this view's own writes left from it, so consecutive
    // edits each pass the check. A version merely read at the same line may be another task moved there, so it never
    // stands in: the edit then checks the shown task and is refused if that task changed or moved.
    const lineage = this.written.get(shown.key);
    const advance = lineage && (this.seen.get(shown) ?? 0) < lineage.at && lineage.states.has(taskState(shown));
    const item = advance ? lineage.item : shown;
    if (item.pending) return false;
    let saved = false;
    const generation = this.generation;
    const placement = move ? undefined : this.placements.get(item.key) ?? this.touched.get(item.key);
    if (placement) this.touched.set(item.key, { ...placement, item });
    this.focusKey = item.key;
    try {
      const result = await this.host.editTask(item.path, { line: item.line, status: item.status, label: item.label }, edit);
      const updated: TaskItem = { ...item, status: result.status, label: result.label, display: parseTaskDisplay(result.label) };
      const states = item === lineage?.item ? lineage.states : new Set([taskState(item)]);
      states.add(taskState(updated));
      this.written.set(item.key, { states, item: updated, at: ++this.writeCount });
      this.lastKnown.set(item.key, updated);
      if (placement && generation === this.generation) this.touched.set(item.key, { ...placement, item: updated });
      if (move) this.touched.delete(item.key);
      saved = true;
      if (edit.kind === 'status' && edit.done && updated.display.recurrence) new Notice(this.t('Done. Add the next occurrence in the note.'));
    } catch (error) {
      // The task this lineage followed is no longer where it was; later edits start from what is shown again.
      if (this.written.get(item.key)?.item === item) this.written.delete(item.key);
      new Notice(describeError(this.host.settings.language, error));
    }
    this.render();
    return saved;
  }

  private keydown(event: KeyboardEvent, list: HTMLElement): void {
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, select, .tangrow-tasks-detail')) return;
    const row = target.closest<HTMLElement>('[data-task-key]');
    const rows = Array.from(list.querySelectorAll<HTMLElement>('[data-task-key]'));
    const key = event.key.toLowerCase();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const index = row ? rows.indexOf(row) : -1;
      const next = rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
      if (next) {
        for (const entry of rows) entry.tabIndex = -1;
        next.tabIndex = 0;
        next.focus();
        this.focusKey = next.dataset.taskKey ?? null;
      }
      return;
    }
    if (key === 'n') {
      event.preventDefault();
      if (this.canWrite()) this.host.openQuickAdd('task');
      else this.host.requireAccess();
      return;
    }
    // Buttons inside a row keep their own Space and Enter; shortcuts act only when the row itself has focus.
    if (!row || target !== row) return;
    const item = this.placements.get(row.dataset.taskKey ?? '')?.item;
    if (!item) return;
    if (event.key === ' ') {
      event.preventDefault();
      void this.write(item, { kind: 'status', done: !(item.status === 'x' || item.status === 'X') });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      this.toggleDetail(item);
    } else if (key === 't') {
      event.preventDefault();
      void this.write(item, { kind: 'date', marker: '⏳', date: dayKey() });
    } else if (key === 'l') {
      event.preventDefault();
      const laterTag = this.host.settings.laterTag;
      if (laterTag) void this.write(item, { kind: 'tag', tag: laterTag, present: !isLater(item, laterTag) });
    }
  }
}

/** What a write guard checks on a task line, besides its position. */
function taskState(item: Pick<TaskItem, 'status' | 'label'>): string {
  return `${item.status}\u0000${item.label}`;
}

/** How a detail control is recognised across a re-render: its accessible label, else its text. */
function controlName(el: Element): string | null {
  return el.getAttribute('aria-label') ?? (el.textContent?.trim() || null);
}
