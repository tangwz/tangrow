import { TFile, TFolder, type Vault } from 'obsidian';
import { MAX_EXTERNAL_PROPOSAL_SIZE, externalDigest, isExternalProposalPath, type ExternalOutcome, type ExternalSubmission } from './external-inbox';
import { isSafeId } from './validate';

export class ObsidianExternalProposalFiles {
  constructor(private readonly vault: Vault, private readonly folder: () => string | null,
    private readonly ensureFolder: (path: string) => Promise<void>) {}

  async list(directory: string): Promise<string[]> {
    if (directory !== this.folder()) return [];
    const entry = this.vault.getAbstractFileByPath(directory);
    return entry instanceof TFolder ? entry.children.filter((file) => file instanceof TFile).map(({ path }) => path) : [];
  }

  async read(path: string): Promise<string | null> {
    const file = this.vault.getAbstractFileByPath(path);
    return file instanceof TFile && file.stat.size <= MAX_EXTERNAL_PROPOSAL_SIZE ? this.vault.read(file) : null;
  }

  /** Archives the submitted snapshot and writes a separate result. The operation can safely resume after either write. */
  async archive(submission: ExternalSubmission, outcome: ExternalOutcome): Promise<boolean> {
    const directory = this.folder();
    if (!directory || !isSafeId(submission.proposalId) || !isExternalProposalPath(directory, submission.path)) return false;
    const done = `${directory}/done`;
    const target = `${done}/${submission.proposalId}.json`;
    const result = `${done}/${submission.proposalId}.result.json`;
    const output = (archived: boolean) => `${JSON.stringify({ ...outcome, digest: submission.digest, archived }, null, 2)}\n`;
    const already = await this.read(result);
    if (already !== null) return already === output(true) || already === output(false);
    if (this.folder() !== directory) return false;
    await this.ensureFolder(done);

    const destination = await this.read(target);
    if (this.folder() !== directory || (destination !== null && externalDigest(destination) !== submission.digest)) return false;
    let archived = destination !== null;
    if (!archived) {
      const file = this.vault.getAbstractFileByPath(submission.path);
      if (file instanceof TFile && file.stat.size <= MAX_EXTERNAL_PROPOSAL_SIZE && externalDigest(await this.vault.read(file)) === submission.digest) {
        if (this.folder() !== directory || file.path !== submission.path || this.vault.getAbstractFileByPath(submission.path) !== file
          || this.vault.getAbstractFileByPath(target)) return false;
        await this.vault.rename(file, target);
        archived = externalDigest(await this.vault.read(file)) === submission.digest;
        if (!archived) {
          // A writer replaced the file during the move. Finish restoring it even if the plugin just unloaded.
          const restore = this.vault.getAbstractFileByPath(submission.path) ? `${directory}/recovered-${submission.proposalId}.json` : submission.path;
          if (file.path !== target || this.vault.getAbstractFileByPath(target) !== file || this.vault.getAbstractFileByPath(restore)) return false;
          await this.vault.rename(file, restore);
        }
      }
    }
    if (this.folder() !== directory || this.vault.getAbstractFileByPath(result)) return false;
    await this.vault.create(result, output(archived));
    return true;
  }
}
