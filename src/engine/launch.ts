// Before a run (docs/AI-ENGINE.md section 9.1): select the context, show the send preview, and select again
// without the notes the user unchecked. "Run trusted tasks directly" skips the preview only after the task's
// preview was shown once, and never for a run with a source flagged as containing instruction-like text (6.9).

import type { ContextPreview, ContextSelection } from './context';
import type { PreviewAnswer } from './send-preview';

export interface LaunchDeps {
  /** Selects the context, leaving out the given non-required notes. */
  select(omit: ReadonlySet<string>): Promise<ContextSelection>;
  /** Shows the send preview. */
  preview(preview: ContextPreview): Promise<PreviewAnswer>;
  /** "Run trusted tasks directly" is on. */
  trusted: boolean;
  /** This task's preview has been shown (and sent) before; persisted by the host. */
  previewed: boolean;
  /** Records that this task's preview was shown and the user chose to send. */
  markPreviewed(): Promise<void>;
}

/** Whether the run may skip the preview. */
export function canSkipPreview(preview: ContextPreview, trusted: boolean, previewed: boolean): boolean {
  return trusted && previewed && !preview.notes.some((note) => note.suspicious)
    && !preview.blocks.some((block) => block.sources?.some((source) => source.suspicious));
}

/**
 * Whether a selection made after unchecking sends nothing the user has not already seen and approved:
 * every sent note was sent before and is still checked, and every note quoted in a block (due tasks) was quoted
 * before. Notes that only now fit the budget, or tasks that only now fit the block, need a new preview. So does a
 * note or quoted task flagged as instruction-like only now (its text changed while the preview was open): the
 * warning the user accepted must be the one the final selection carries (6.9).
 */
export function withinApproved(approved: ContextPreview, omit: ReadonlySet<string>, next: ContextPreview): boolean {
  const allowed = new Set(approved.notes.map((note) => note.path).filter((path) => !omit.has(path)));
  const quotedBefore = (preview: ContextPreview): Map<string, Set<string>> =>
    new Map(preview.blocks.map((block) => [block.id, new Set((block.sources ?? []).map((source) => source.path))]));
  const quoted = quotedBefore(approved);
  const flagged = new Set([...approved.notes.filter((note) => note.suspicious).map((note) => note.path),
    ...approved.blocks.flatMap((block) => (block.sources ?? []).filter((source) => source.suspicious).map((source) => `${block.id}\n${source.path}`))]);
  return next.notes.every((note) => allowed.has(note.path) && (!note.suspicious || flagged.has(note.path)))
    && next.blocks.every((block) => (block.sources ?? []).every((source) => !omit.has(source.path) && !!quoted.get(block.id)?.has(source.path)
      && (!source.suspicious || flagged.has(`${block.id}\n${source.path}`))));
}

/** Returns the context to send, or null when the user cancelled. Context errors propagate to the caller. */
export async function confirmContext(deps: LaunchDeps): Promise<ContextSelection | null> {
  let omit: ReadonlySet<string> = new Set();
  let selection = await deps.select(omit);
  if (canSkipPreview(selection.preview, deps.trusted, deps.previewed)) return selection;
  for (;;) {
    const answer = await deps.preview(selection.preview);
    if (!answer.send) return null;
    await deps.markPreviewed();
    // Select again even when nothing was unchecked: exclusions, `tangrow_ai` and note text may have changed while
    // the preview was open, and what is sent must follow the settings at send time.
    const approved = selection.preview;
    omit = answer.omit;
    selection = await deps.select(omit);
    if (withinApproved(approved, omit, selection.preview)) return selection;
    // The new selection would send something not shown before: show it again.
  }
}
