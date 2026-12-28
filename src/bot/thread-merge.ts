import type { Thread, Turn } from './thread-session';

const progress = (turn: Turn) => turn.outcome ? Infinity : turn.progress?.step ?? 0;

/** Adds the turns of `later` by time and keeps the order within each list. A copy of a saved turn is not repeated. */
function joinTurns(saved: Turn[], later: Turn[]) {
  const kept = saved.slice();
  const added = later.filter(turn => {
    const index = kept.findIndex(item => item.at === turn.at && item.question === turn.question);
    const same = kept[index];
    if (!same) return true;
    // One record may hold the question while it was still running. Two different answers both stay.
    if (progress(turn) > progress(same)) kept[index] = turn;
    else if (progress(turn) === progress(same)) return JSON.stringify(turn) !== JSON.stringify(same);
    return false;
  });
  const turns: Turn[] = [];
  let next = 0;
  for (const turn of kept) {
    while (next < added.length && added[next]!.at < turn.at) turns.push(added[next++]!);
    turns.push(turn);
  }
  return turns.concat(added.slice(next));
}

/**
 * Joins the main conversation an older build started next to the upgraded one. Nothing is dropped: two different
 * drafts are put one after the other, and the sources of both stay selected.
 */
export function joinThreads(saved: Thread, later: Thread): Thread {
  const turns = joinTurns(saved.turns, later.turns);
  const draft = saved.draft.includes(later.draft) ? saved.draft
    : later.draft.includes(saved.draft) ? later.draft : saved.draft + '\n\n' + later.draft;
  const selected = [...new Set([...saved.selected, ...later.selected])];
  // Without a draft, the record with the last question decides whether that question may return to the composer.
  const last = later.turns.length > 0 && turns.at(-1) === later.turns.at(-1) ? later : saved;
  return { draft, selected, edited: !!draft || selected.length > 0 || last.edited, turns };
}
