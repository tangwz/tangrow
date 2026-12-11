// Host side of the queryable knowledge index (docs/AI-ENGINE.md section 4): keeps a `KnowledgeIndex` in step
// with the Obsidian metadata cache. Runs are user-triggered and rare, so the index is rebuilt lazily from the
// metadata cache when a run needs it and anything changed since the last build; no file content is read here.

import type { App, TFile } from 'obsidian';
import { KnowledgeIndex, noteSnapshot } from './knowledge-query';

export class ObsidianKnowledgeIndex {
  readonly index = new KnowledgeIndex();
  private dirty = true;

  constructor(private readonly app: App) {}

  /** Marks the index stale; the next `ready()` rebuilds it. Wire to metadata `changed`/`resolved` and vault `delete`/`rename`. */
  invalidate(): void {
    this.dirty = true;
  }

  /** Returns an up-to-date, ready index. */
  ready(): KnowledgeIndex {
    if (!this.dirty && this.index.ready) return this.index;
    const metadata = this.app.metadataCache;
    const files: TFile[] = this.app.vault.getMarkdownFiles();
    this.index.build(files.map((file) => noteSnapshot(metadata, file, metadata.getFileCache(file))));
    this.dirty = false;
    return this.index;
  }
}
