interface Options {
  text?: string;
  cls?: string;
  attr?: Record<string, string>;
}

export class ViewElement extends EventTarget {
  children: ViewElement[] = [];
  parent?: ViewElement;
  attributes: Record<string, string>;
  textContent: string;
  value = '';
  disabled = false;
  scrolled?: ScrollIntoViewOptions;

  constructor(readonly tag = 'div', options: Options = {}) {
    super();
    this.attributes = { class: options.cls ?? '', ...options.attr };
    this.textContent = options.text ?? '';
  }

  createEl(tag: string, options?: Options) {
    const child = new ViewElement(tag, options);
    child.parent = this;
    this.children.push(child);
    return child;
  }

  createDiv(options?: Options) { return this.createEl('div', options); }
  createSpan(options?: Options) { return this.createEl('span', options); }
  setAttribute(key: string, value: string) { this.attributes[key] = value; }
  addClass(name: string) { this.attributes.class += ' ' + name; }
  toggleClass(name: string, on: boolean) {
    const rest = this.attributes.class!.split(' ').filter(item => item && item !== name);
    this.attributes.class = (on ? [...rest, name] : rest).join(' ');
  }
  empty() { this.children = []; this.textContent = ''; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(item => item !== this); }
  insertAdjacentElement(where: InsertPosition, element: ViewElement) {
    const parent = this.parent;
    if (where !== 'afterend' || !parent) throw new Error(`insertAdjacentElement(${where}) is not mocked`);
    element.remove();
    parent.children.splice(parent.children.indexOf(this) + 1, 0, element);
    element.parent = parent;
    return element;
  }
  focus() {}
  scrollIntoView(options?: ScrollIntoViewOptions) { this.scrolled = options; }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
  all(): ViewElement[] { return [this, ...this.children.flatMap(child => child.all())]; }
  get childElementCount() { return this.children.length; }
  get tagName() { return this.tag.toUpperCase(); }
  querySelectorAll(selector: string) {
    const match = selector.split(', ');
    return this.all().slice(1).filter(el => match.includes(el.tag) || match.includes('.' + el.attributes.class));
  }
  get text(): string { return this.textContent + this.children.map(child => child.text).join(''); }
}
