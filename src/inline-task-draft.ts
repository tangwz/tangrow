import type { SidebarHost } from './types';

/** Transfers an inline task to recovery if its editor loses access. */
export class InlineTaskDraft {
  text = '';
  saving = false;
  private recoveryId?: string;

  constructor(private readonly host: Pick<SidebarHost, 'preserveRecoveryDraft'>) {}

  protect(): void {
    if (!this.text || this.recoveryId) return;
    const id = crypto.randomUUID();
    const text = this.text;
    if (this.saving) this.recoveryId = id;
    else this.text = '';
    void this.host.preserveRecoveryDraft(id, 'New task', text, this.saving);
  }

  async save(write: (text: string) => Promise<unknown>): Promise<void> {
    this.saving = true;
    try {
      await write(this.text.trim());
      this.text = '';
    } finally {
      this.saving = false;
      const id = this.recoveryId;
      if (id) {
        const text = this.text;
        this.text = '';
        this.recoveryId = undefined;
        await this.host.preserveRecoveryDraft(id, 'New task', text);
      }
    }
  }
}
