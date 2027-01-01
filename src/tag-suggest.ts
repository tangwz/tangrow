import { findTag, suggestTags, tagQueryAt, type TagNode } from './tag-index';
import type { SidebarUI } from './ui';

type Field = HTMLTextAreaElement | HTMLInputElement;
const CARET_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);

/** Measure in a hidden copy because a textarea has no text node for a DOM Range. Include the suffix for wrapping. */
function measureCaret(field: Field, style: CSSStyleDeclaration): DOMRect {
  const doc = field.ownerDocument;
  const mirror = doc.createElement('div');
  mirror.className = 'tangrow-tag-caret-mirror';
  mirror.setAttribute('aria-hidden', 'true');
  mirror.style.width = `${field.clientWidth}px`;
  for (const key of ['padding', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing',
    'wordSpacing', 'tabSize', 'textIndent', 'textAlign', 'direction', 'whiteSpace', 'wordBreak', 'overflowWrap'] as const) {
    mirror.style[key] = style[key];
  }
  const text = mirror.appendChild(doc.createTextNode(field.value));
  const range = doc.createRange();
  range.setStart(text, field.selectionStart ?? field.value.length);
  range.collapse(true);
  // Fixed at the viewport origin, so these are unscrolled coordinates inside the textarea's padding box.
  doc.body.appendChild(mirror);
  try { return range.getBoundingClientRect(); }
  finally { mirror.remove(); }
}

function trackCaret(field: Field, list: HTMLElement) {
  const win = field.ownerDocument.defaultView;
  const parent = field.parentElement;
  if (!win || !parent) return;
  const pane = field.closest<HTMLElement>('.tangrow-sidebar, .tangrow-capture-window, .modal-content');
  let caret: DOMRect;
  const place = () => {
    if (!caret?.height || !list.isConnected) return;
    const x = field.clientLeft + caret.left - field.scrollLeft;
    const y = field.clientTop + caret.top - field.scrollTop;
    const screenY = field.getBoundingClientRect().top + y;
    const viewport = pane?.getBoundingClientRect();
    const start = Math.max(0, viewport?.top ?? 0);
    const end = Math.min(win.innerHeight, viewport?.bottom ?? win.innerHeight);
    // Input can precede the textarea's automatic scroll. Keep tracking until the caret comes into view.
    list.hidden = y + caret.height <= field.clientTop || y >= field.clientTop + field.clientHeight ||
      screenY + caret.height <= start || screenY >= end;
    field.setAttribute('aria-expanded', String(!list.hidden));
    if (list.hidden) return;

    const gap = 4;
    const above = screenY - start - gap;
    const below = end - screenY - caret.height - gap;
    list.style.maxHeight = '';
    const flip = list.offsetHeight > below && above > below;
    const available = Math.max(0, flip ? above : below);
    if (list.offsetHeight > available) list.style.maxHeight = `${available}px`;
    const left = Math.max(0, Math.min(field.offsetLeft + x, parent.clientWidth - list.offsetWidth));
    const top = field.offsetTop + y + (flip ? -gap - list.offsetHeight : caret.height + gap);
    list.style.left = `${left}px`;
    list.style.top = `${top}px`;
    const option = list.querySelector<HTMLElement>('[aria-selected="true"]');
    if (option && option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop;
    else if (option && option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight;
    }
  };
  const measure = () => {
    if (!list.isConnected || !field.clientWidth) return;
    caret = measureCaret(field, win.getComputedStyle(field));
    place();
  };
  // Typing, clicks, caret keys and window resizes measure again. Closing on resize lost a list opened while the
  // window was still settling after a zoom (#133).
  win.addEventListener('resize', measure);
  field.addEventListener('scroll', place);
  pane?.addEventListener('scroll', place);
  return {
    measure,
    dispose() {
      win.removeEventListener('resize', measure);
      field.removeEventListener('scroll', place);
      pane?.removeEventListener('scroll', place);
    }
  };
}

/**
 * Nested tag completion for a text field. While an input method is composing, the list neither opens nor
 * refreshes, and the keys that confirm a composition are left to the input method.
 */
export class TagSuggest {
  private readonly id = `tangrow-tag-suggest-${crypto.randomUUID()}`;
  private list?: HTMLElement;
  private anchor?: ReturnType<typeof trackCaret>;
  private items: TagNode[] = [];
  private active = 0;
  private exact: TagNode | undefined;
  private composing = false;
  /** Set while a pick reports its own edit, so that edit does not reopen the list it just closed. */
  private picking = false;
  private range: { start: number; end: number } | null = null;
  /** The field's text when the options were built. A pick against any other text would write a stale tag. */
  private basis: string | null = null;
  private readonly cleanups: Array<() => void> = [];

  /**
   * `inline` completes the `#tag` before the caret inside free text. `value` treats the whole field as one tag.
   * `settling` reports an ended composition whose owner has not yet kept or cancelled it; call `refresh` once it has.
   */
  constructor(
    private readonly field: Field,
    private readonly source: () => TagNode[],
    private readonly ui: SidebarUI,
    private readonly mode: 'inline' | 'value' = 'inline',
    private readonly onPick?: (tag: string) => void,
    private readonly settling: () => boolean = () => false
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
      queueMicrotask(() => { if (this.cleanups.length) this.update(); });
    });
    on('input', (event) => { if (!this.picking && !this.composing && !(event as InputEvent).isComposing) this.update(); });
    on('click', () => this.update());
    // Moving the caret with the keyboard changes which tag, if any, is being completed.
    on('keyup', (event) => {
      if (this.list && !this.composing && CARET_KEYS.has(event.key)) this.update();
    });
    on('keydown', (event) => this.keydown(event));
    // Selecting text, as Mod+A does, leaves no single tag to complete (#134).
    on('select', () => { if (this.list && !this.collapsed()) this.hide(); });
    // Options take the pointer on mousedown without taking focus, so a blur always means the user left the field.
    on('blur', () => { if (this.list) this.hide(); });
  }

  dispose(): void {
    this.hide();
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }

  get open(): boolean { return Boolean(this.list && !this.list.hidden); }

  /** Builds the list for the field as it is now, for example once a composition has settled. */
  refresh(): void { this.update(); }

  /** Places an open list at the caret again after the field changed size. */
  reposition(): void { this.anchor?.measure(); }

  private keydown(event: KeyboardEvent): void {
    if (!this.list || this.composing || event.isComposing || event.keyCode === 229) return;
    if (this.list.hidden) { this.hide(); return; }
    // Mod+Enter and other shortcuts belong to the field's owner.
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const count = this.items.length;
      if (count) this.active = this.active < 0 ? (event.key === 'ArrowDown' ? 0 : count - 1) : (this.active + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
      this.render();
    } else if ((event.key === 'Enter' || event.key === 'Tab') && (this.items[this.active] ?? this.exact)) {
      // The caret may have moved or selected text since the list opened; then the key keeps its ordinary meaning.
      if (!this.caretInRange()) { this.hide(); return; }
      event.preventDefault();
      event.stopImmediatePropagation();
      this.pick((this.items[this.active] ?? this.exact)!);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.hide();
    }
  }

  private collapsed(): boolean {
    const start = this.field.selectionStart;
    return start === null || (this.field.selectionEnd ?? start) === start;
  }

  private caretInRange(): boolean {
    if (this.mode === 'value') return true;
    if (!this.collapsed()) return false;
    const caret = this.field.selectionStart ?? this.field.value.length;
    const found = tagQueryAt(this.field.value, caret);
    return Boolean(found && this.range && found.start === this.range.start && found.end === this.range.end);
  }

  private update(): void {
    // A blur can land between compositionend and the updates that follow it; a field that lost focus stays closed (#130).
    // When its whole window loses focus the field stays the document's active element (#135).
    const doc = this.field.ownerDocument;
    const unfocused = doc.activeElement !== this.field || doc.hasFocus?.() === false;
    // Until an ended composition is kept or cancelled, the text may still revert. A list opened in that gap would take
    // the next Enter or Tab for a tag the cancel then removes (#135).
    if (this.composing || this.settling() || unfocused || this.field.readOnly || this.field.disabled) {
      if (this.list) this.hide();
      return;
    }
    const caret = this.field.selectionStart ?? this.field.value.length;
    let query: string;
    if (this.mode === 'inline') {
      const found = this.collapsed() ? tagQueryAt(this.field.value, caret) : null;
      if (!found) return this.hide();
      // Picking inside an existing tag replaces all of it, not just the part before the caret.
      this.range = { start: found.start, end: found.end };
      query = found.query;
    } else {
      this.range = { start: 0, end: this.field.value.length };
      query = this.field.value.trim().replace(/^#/, '');
    }
    this.basis = this.field.value;
    const nodes = this.source();
    this.items = suggestTags(nodes, query);
    const whole = this.mode === 'value' || this.range.end === caret;
    this.exact = whole && query && !query.endsWith('/') ? findTag(nodes, query) : undefined;
    this.active = this.exact ? -1 : 0;
    if (!this.items.length && !query.endsWith('/')) return this.hide();
    this.render(query.endsWith('/'));
  }

  private render(continuing = false): void {
    if (!this.list) {
      const parent = this.field.parentElement;
      if (!parent) return;
      this.list = parent.createDiv({ cls: 'tangrow-tag-suggest', attr: { id: this.id, role: 'listbox', 'aria-label': this.ui.t('Tag suggestions') } });
      if (this.mode === 'inline') this.anchor = trackCaret(this.field, this.list);
      this.field.setAttribute('aria-controls', this.id);
      this.field.setAttribute('aria-expanded', 'true');
    }
    this.list.empty();
    this.items.forEach((node, index) => {
      const option = this.list!.createDiv({ cls: 'tangrow-tag-suggest-item', attr: { id: `${this.id}-${index}`, role: 'option', 'aria-selected': String(index === this.active) } });
      option.createSpan({ text: `#${node.name}` });
      option.createSpan({ cls: 'tangrow-muted', text: this.ui.number(node.count) });
      // Keep focus in the field so the caret and any composition stay where they are.
      option.addEventListener('mousedown', (event) => {
        event.preventDefault();
        // An option from a list that has since been redrawn or replaced belongs to other text (#136).
        if (option.parentElement === this.list) this.pick(node);
      });
    });
    if (continuing || this.items.length === 0) this.list.createDiv({ cls: 'tangrow-tag-suggest-hint', text: this.ui.t('Keep typing to add a new level…') });
    if (this.items[this.active]) this.field.setAttribute('aria-activedescendant', `${this.id}-${this.active}`);
    else this.field.removeAttribute('aria-activedescendant');
    this.anchor?.measure();
  }

  private pick(node: TagNode): void {
    const range = this.range;
    // The owner may have replaced the text without an input event, as a save that clears the composer does (#131).
    // A click gets the same caret check as Enter and Tab, so a selection made after the list opened is not overwritten (#134).
    const stale = this.field.value !== this.basis || !this.caretInRange();
    this.hide();
    if (stale) return;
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
    this.anchor?.dispose();
    this.anchor = undefined;
    this.list?.remove();
    this.list = undefined;
    this.range = null;
    this.basis = null;
    this.field.removeAttribute('aria-expanded');
    this.field.removeAttribute('aria-activedescendant');
    this.field.removeAttribute('aria-controls');
  }
}
