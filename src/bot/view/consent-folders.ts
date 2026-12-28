import type { Review } from '../setup';
import { covers, distinctFolders, type Grants } from '../store';
import { check, note } from './controls';
import type { Translate } from './labels';

function intersection(one: string[], other: string[]) {
  return distinctFolders([...one.filter(p => covers(other, p)), ...other.filter(p => covers(one, p))]);
}

export function consentFolders(scope: HTMLElement, adjustments: HTMLElement, t: Translate,
  review: Review, saved: Grants | null, choice: Grants, changed: () => void) {
  const summary = scope.createEl('summary', { attr: { 'aria-live': 'polite' } });
  const sharedCount = note(scope, '');
  note(scope, saved
    ? t('New folders are for questions and assignments. Allow background reading separately under Adjust individually.')
    : t('Selected folders can be used for questions, assignments and approved brief or background work. You can narrow this below.'));
  const list = scope.createDiv({ cls: 'tangrow-bot-folders' });
  note(scope, t('Archived and excluded notes and notes that opt out of AI stay excluded.'));
  const ordinary = new Map<string, HTMLInputElement>();
  const automatic = new Map<string, HTMLInputElement>();
  const section = adjustments.createEl('details', { cls: 'tangrow-bot-details' });
  const shared = section.createEl('summary');
  const background = section.createDiv({ cls: 'tangrow-bot-folders' });
  // Some upgraded users authorized organizing only a subset of their folders.
  const offered = new Set(review.folders.map(folder => folder.path));
  const prior = saved?.organizingFolders?.filter(path => offered.has(path));
  const widen = prior && check(section, t('Also organize all approved background folders'), false, refresh);
  const restricted = prior && note(section, '');

  let customized = !!saved;
  let roots = intersection(saved?.backgroundFolders?.filter(path => offered.has(path)) ?? choice.folders, choice.folders);
  for (const folder of review.folders) {
    const path = folder.path;
    ordinary.set(path, check(list, t('{folder} · Notes ({count})', { folder: path, count: folder.count }), false, enabled => {
      choice.folders = distinctFolders(enabled ? [...choice.folders, path] : choice.folders.filter(p => p !== path));
      roots = enabled && !customized ? distinctFolders([...roots, path]) : intersection(roots, choice.folders);
      refresh();
    }));
    automatic.set(path, check(background, t('Background · {folder}', { folder: path }), false, enabled => {
      if (!covers(choice.folders, path)) return;
      customized = true;
      roots = distinctFolders(enabled ? [...roots, path] : roots.filter(p => p !== path));
      refresh();
    }));
  }

  function refresh() {
    const folders = choice.folders;
    for (const [path, input] of ordinary) {
      input.checked = covers(folders, path);
      input.disabled = input.checked && !folders.includes(path);
      const extra = automatic.get(path)!;
      extra.checked = covers(roots, path);
      extra.disabled = !input.checked || (extra.checked && !roots.includes(path));
      if (extra.parentElement) extra.parentElement.hidden = !input.checked;
    }
    const count = review.folders.reduce((n, f) => n + (folders.includes(f.path) ? f.count : 0), 0);
    summary.textContent = folders.length ? t('Note folders · {folders} · {count} notes', { folders: folders.length, count })
      : t('0 folders. Ordinary note text stays private.');
    shared.textContent = t('Briefs and background work · {folders}', { folders: roots.length });
    sharedCount.textContent = t('Briefs and background work · {folders}', {
      folders: roots.join(' · ') || t('0 folders. Ordinary note text stays private.')
    });
    section.hidden = !folders.length;
    choice.backgroundFolders = roots;
    if (prior && restricted) {
      choice.organizingFolders = widen?.checked ? roots : intersection(prior, roots);
      restricted.textContent = t('Organizing only · {folders}', {
        folders: choice.organizingFolders.join(' · ') || t('0 folders. Ordinary note text stays private.')
      });
    }
    changed();
  }
  refresh();
}
