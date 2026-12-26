import { looksLikeInstructions } from '../engine/injection';
import { indexedTaskLabel } from '../task-tools';

// A checkbox or list prefix can hide a role marker anchored at the start
// of a line. Inspect both the exact input and its label without editing it.
export function suspiciousTask(text: string) {
  return looksLikeInstructions(text) || text.split(/\r?\n/u).some(line =>
    looksLikeInstructions(indexedTaskLabel(line) ?? line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, '')));
}
