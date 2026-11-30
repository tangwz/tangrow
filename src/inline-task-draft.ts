import type { SidebarHost } from './types';

/** Transfers an inline task to recovery if its editor loses access. */
export class InlineTaskDraft {
  text = '';
  private pending?: Promise<unknown>;

  constructor(private readonly host: Pick<SidebarHost, 'preserveInlineTaskDraft'>) {}

  get saving(): boolean { return this.pending !== undefined; }

  protect(): void {
    if (!this.text) return;
    const text = this.text;
    this.text = '';
    this.host.preserveInlineTaskDraft(text, this.pending);
  }

  async save(write: (text: string) => Promise<unknown>): Promise<void> {
    const text = this.text.trim();
    this.pending = Promise.resolve().then(() => write(text));
    try {
      await this.pending;
      this.text = '';
    } finally {
      this.pending = undefined;
    }
  }
}
