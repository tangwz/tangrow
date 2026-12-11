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
  return trusted && previewed && !preview.notes.some((note) => note.suspicious) && !preview.blocks.some((block) => block.suspicious);
}

/**
 * Whether a selection made after unchecking sends nothing the user has not already seen and approved:
 * every sent note, and every note quoted in a data block (task lines), was shown before and is still checked.
 * Notes that only now fit the budget or the block need a new preview.
 */
export function withinApproved(approved: ContextPreview, omit: ReadonlySet<string>, next: ContextPreview): boolean {
  const quoted = (preview: ContextPreview): string[] => preview.blocks.flatMap((block) => (block.sources ?? []).map((source) => source.path));
  const allowedNotes = new Set(approved.notes.map((note) => note.path).filter((path) => !omit.has(path)));
  const allowedQuoted = new Set([...allowedNotes, ...quoted(approved).filter((path) => !omit.has(path))]);
  return next.notes.every((note) => allowedNotes.has(note.path)) && quoted(next).every((path) => allowedQuoted.has(path))
    && !next.blocks.some((block) => block.suspicious && !approved.blocks.some((seen) => seen.id === block.id && seen.suspicious));
}

function same(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((path) => right.has(path));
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
    if (same(answer.omit, omit)) return selection;
    const approved = selection.preview;
    omit = answer.omit;
    selection = await deps.select(omit);
    if (withinApproved(approved, omit, selection.preview)) return selection;
    // The new selection would send something not shown before: show it again.
  }
}
