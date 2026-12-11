import { suggestTags, tagQueryAt, type TagNode } from './tag-index';
import type { SidebarUI } from './ui';

type Field = HTMLTextAreaElement | HTMLInputElement;
const CARET_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);

/**
 * Nested tag completion for a text field. While an input method is composing, the list neither opens nor
 * refreshes, and the keys that confirm a composition are left to the input method.
 */
export class TagSuggest {
  private readonly id = `tangrow-tag-suggest-${crypto.randomUUID()}`;
  private list?: HTMLElement;
  private items: TagNode[] = [];
  private active = 0;
  private composing = false;
  /** Set while a pick reports its own edit, so that edit does not reopen the list it just closed. */
  private picking = false;
  private range: { start: number; end: number } | null = null;
  private readonly cleanups: Array<() => void> = [];

  /**
   * `inline` completes the `#tag` before the caret inside free text. `value` treats the whole field as one tag.
   */
  constructor(
    private readonly field: Field,
    private readonly source: () => TagNode[],
    private readonly ui: SidebarUI,
    private readonly mode: 'inline' | 'value' = 'inline',
    private readonly onPick?: (tag: string) => void
  ) {
    field.setAttribute('aria-autocomplete', 'list');
    const on = <K extends keyof HTMLElementEventMap>(type: K, listener: (event: HTMLElementEventMap[K]) => void) => {
      field.addEventListener(type, listener as EventListener);
      this.cleanups.push(() => field.removeEventListener(type, listener as EventListener));
    };
    on('compositionstart', () => { this.composing = true; this.hide(); });
    on('compositionend', () => {
      this.composing = false;
      // Hosts that write the confirmed text after compositionend send an ordinary input event, which updates again.
      queueMicrotask(() => this.update());
    });
    on('input', (event) => { if (!this.picking && !this.composing && !(event as InputEvent).isComposing) this.update(); });
    on('click', () => this.update());
    // Moving the caret with the keyboard changes which tag, if any, is being completed.
    on('keyup', (event) => {
      if (this.list && !this.composing && CARET_KEYS.has(event.key)) this.update();
    });
    on('keydown', (event) => this.keydown(event));
    // Options take the pointer on mousedown without taking focus, so a blur always means the user left the field.
    on('blur', () => { if (this.list) this.hide(); });
  }

  dispose(): void {
    this.hide();
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }

  get open(): boolean { return Boolean(this.list); }

  private keydown(event: KeyboardEvent): void {
    if (!this.list || this.composing || event.isComposing || event.keyCode === 229) return;
    // Mod+Enter and other shortcuts belong to the field's owner.
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const count = this.items.length;
      if (count) this.active = (this.active + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
      this.render();
    } else if ((event.key === 'Enter' || event.key === 'Tab') && this.items[this.active]) {
      // The caret may have moved since the list opened; then the key keeps its ordinary meaning.
      if (!this.caretInRange()) { this.hide(); return; }
      event.preventDefault();
      event.stopImmediatePropagation();
      this.pick(this.items[this.active]!);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.hide();
    }
  }

  private caretInRange(): boolean {
    if (this.mode === 'value') return true;
    const caret = this.field.selectionStart ?? this.field.value.length;
    const found = tagQueryAt(this.field.value, caret);
    return Boolean(found && this.range && found.start === this.range.start && found.end === this.range.end);
  }

  private update(): void {
    if (this.composing || this.field.readOnly || this.field.disabled) { if (this.list) this.hide(); return; }
    const caret = this.field.selectionStart ?? this.field.value.length;
    let query: string;
    if (this.mode === 'inline') {
      const found = tagQueryAt(this.field.value, caret);
      if (!found) return this.hide();
      // Picking inside an existing tag replaces all of it, not just the part before the caret.
      this.range = { start: found.start, end: found.end };
      query = found.query;
    } else {
      this.range = { start: 0, end: this.field.value.length };
      query = this.field.value.trim().replace(/^#/, '');
    }
    this.items = suggestTags(this.source(), query);
    this.active = 0;
    if (!this.items.length && !query.endsWith('/')) return this.hide();
    this.render(query.endsWith('/'));
  }

  private render(continuing = false): void {
    if (!this.list) {
      const parent = this.field.parentElement;
      if (!parent) return;
      this.list = parent.createDiv({ cls: 'tangrow-tag-suggest', attr: { id: this.id, role: 'listbox', 'aria-label': this.ui.t('Tag suggestions') } });
      this.field.setAttribute('aria-controls', this.id);
      this.field.setAttribute('aria-expanded', 'true');
    }
    this.list.empty();
    this.items.forEach((node, index) => {
      const option = this.list!.createDiv({ cls: 'tangrow-tag-suggest-item', attr: { id: `${this.id}-${index}`, role: 'option', 'aria-selected': String(index === this.active) } });
      option.createSpan({ text: `#${node.name}` });
      option.createSpan({ cls: 'tangrow-muted', text: this.ui.number(node.count) });
      // Keep focus in the field so the caret and any composition stay where they are.
      option.addEventListener('mousedown', (event) => { event.preventDefault(); this.pick(node); });
    });
    if (continuing || this.items.length === 0) this.list.createDiv({ cls: 'tangrow-tag-suggest-hint', text: this.ui.t('Keep typing to add a new level…') });
    if (this.items[this.active]) this.field.setAttribute('aria-activedescendant', `${this.id}-${this.active}`);
    else this.field.removeAttribute('aria-activedescendant');
  }

  private pick(node: TagNode): void {
    const range = this.range;
    this.hide();
    if (this.mode === 'value') {
      this.field.value = node.name;
      this.onPick?.(node.name);
      return;
    }
    if (!range) return;
    const value = this.field.value;
    const after = value.slice(range.end);
    const insert = `#${node.name}${/^\s/.test(after) ? '' : ' '}`;
    this.field.value = value.slice(0, range.start) + insert + after;
    const caret = range.start + insert.length;
    this.field.setSelectionRange(caret, caret);
    // Let the field's own listener save the draft exactly as after typing. When a space already followed the
    // query the caret now sits right after the new tag, and reopening there would let the next Enter pick a child.
    this.picking = true;
    try { this.field.dispatchEvent(new Event('input', { bubbles: true })); } finally { this.picking = false; }
    this.onPick?.(node.name);
  }

  hide(): void {
    this.list?.remove();
    this.list = undefined;
    this.range = null;
    this.field.removeAttribute('aria-expanded');
    this.field.removeAttribute('aria-activedescendant');
    this.field.removeAttribute('aria-controls');
  }
}
