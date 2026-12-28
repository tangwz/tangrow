import { DraftComposition, tracksComposition } from '../../draft-composition';

/** One tracker per field. A late IME end in a previous row must never settle the active row. */
export function trackPileInput(input: HTMLTextAreaElement, save: (text: string) => void) {
  let pending: DraftComposition | undefined;
  let cancelled: DraftComposition | undefined;
  let saved = input.value;
  let disposed = false;
  function commit() {
    saved = input.value;
    save(saved);
  }
  input.addEventListener('compositionstart', () => {
    if (disposed || input.disabled || !tracksComposition()) return;
    pending?.flush();
    pending?.dispose();
    cancelled = undefined;
    pending = new DraftComposition(input);
  });
  input.addEventListener('keydown', event => pending?.keyDown(event));
  input.addEventListener('input', event => {
    if (!disposed && !pending && (!tracksComposition() || !(event as InputEvent).isComposing)) commit();
  });
  input.addEventListener('compositionend', () => {
    if (disposed) return;
    const current = pending;
    if (!current) {
      if (cancelled) cancelled.revertLateEnd(saved);
      else if (!tracksComposition()) commit();
      return;
    }
    current.settle(confirmed => {
      if (pending !== current || disposed) return;
      pending = undefined;
      current.dispose();
      if (confirmed) commit();
      else {
        current.restore();
        cancelled = current;
      }
    });
  });
  return {
    get composing() { return !!pending; },
    dispose() {
      pending?.flush();
      disposed = true;
      pending?.dispose();
      pending = undefined;
    }
  };
}
