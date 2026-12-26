import type { Locale } from '../types';
import type { ContextDeps, ContextSelection } from './context';
import { distillCardsContext, paraFileContext, type ParaFileInput } from './context-rules';
import type { TaskSpec } from './registry';
import { createDistillCardsTask, DISTILL_CARDS_BUDGET, DISTILL_CARDS_VERSION } from './tasks/distill-cards';
import { createParaFileTask, PARA_FILE_BUDGET, PARA_FILE_VERSION } from './tasks/para-file';
import { focusHintBlock } from './tasks/wiki-compile';

export interface PreparedRun {
  select(deps: Omit<ContextDeps, 'budget'>): Promise<ContextSelection>;
  task(common: { selection: ContextSelection; locale: Locale; now: string; id(): string; exists(path: string): boolean }): TaskSpec;
  todayJournal?: string;
  /** The inbox notes the run would sort; those still in the confirmed selection name it "Sort the inbox · 12 items". */
  items?: readonly string[];
}

type Filing = Omit<ParaFileInput, 'taskVersion'> & { avoidNames(folder: string): readonly string[] };

export function prepareFiling(input: Filing): PreparedRun {
  const { items, destinations, taskOverviewPath, avoidNames } = input;
  return {
    items: [...items],
    select: deps => paraFileContext({ ...input, taskVersion: PARA_FILE_VERSION }, { ...deps, budget: PARA_FILE_BUDGET }),
    task: common => createParaFileTask({ ...common, items, destinations, taskOverviewPath: taskOverviewPath ?? '', avoidNames }) as TaskSpec
  };
}

interface Focus {
  section?: string;
  focus?: string;
  hint?: string;
  hintPaths?: () => readonly string[];
}

// Keep the live file path and hint sources across foreground preview rounds.
export function prepareDistill(path: () => string, cardFolder: string, focus: Focus, language: () => Locale): PreparedRun {
  const passage = focus.focus?.trim();
  return {
    select: (deps) => distillCardsContext({
      taskVersion: DISTILL_CARDS_VERSION, path: path(), cardFolder,
      ...(focus.section ? { section: focus.section } : {}), ...(passage ? { focus: passage } : {}),
      // A note the answer drew on that the user left out of the preview takes the answer (the hint) with it.
      ...(focus.hint ? { hint: focusHintBlock(focus.hint, language()), hintSources: focus.hintPaths?.() ?? [] } : {})
    }, { ...deps, budget: DISTILL_CARDS_BUDGET }),
    task: (common) => createDistillCardsTask({ ...common, source: path(), cardFolder }) as TaskSpec
  };
}
