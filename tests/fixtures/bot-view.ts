interface Options {
  text?: string;
  cls?: string;
  attr?: Record<string, string>;
}

export class ViewElement extends EventTarget {
  children: ViewElement[] = [];
  attributes: Record<string, string>;
  textContent: string;
  value = '';
  disabled = false;

  constructor(readonly tag = 'div', options: Options = {}) {
    super();
    this.attributes = { class: options.cls ?? '', ...options.attr };
    this.textContent = options.text ?? '';
  }

  createEl(tag: string, options?: Options) {
    const child = new ViewElement(tag, options);
    this.children.push(child);
    return child;
  }

  createDiv(options?: Options) { return this.createEl('div', options); }
  createSpan(options?: Options) { return this.createEl('span', options); }
  setAttribute(key: string, value: string) { this.attributes[key] = value; }
  addClass(name: string) { this.attributes.class += ' ' + name; }
  empty() { this.children = []; this.textContent = ''; }
  focus() {}
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
  all(): ViewElement[] { return [this, ...this.children.flatMap(child => child.all())]; }
  get text(): string { return this.textContent + this.children.map(child => child.text).join(''); }
}
