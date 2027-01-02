import { TFile, TFolder, parseYaml, type App } from 'obsidian';
import { baseDefinitions, legacySetupReadmes, matchingGeneratedVersion, setupReadme, type ManagedFileTranslation } from './bases';
import { validateFolderSettings } from './folders';
import { matchesGeneratedContent } from './managed-files';
import { safeFolder } from './model';
import type { Settings } from './types';

export interface SupportMigrationResult {
  moved: boolean;
  preservedFiles: string[];
}

/** Known generated versions of every managed file, current first, then earlier releases. */
function managedVersions(settings: Settings): Map<string, string[]> {
  return new Map<string, string[]>([
    ...baseDefinitions(settings).map((definition): [string, string[]] => [definition.filename, [definition.content, ...definition.legacyContents]]),
    ['README.md', [setupReadme(settings), ...legacySetupReadmes(settings)]]
  ]);
}

function managedContents(settings: Settings): Map<string, string> {
  return new Map([...managedVersions(settings)].map(([filename, versions]) => [filename, versions[0]!]));
}

function normalizeReadmeLinks(content: string, filenames: ReadonlySet<string>, folders: readonly string[]) {
  const targets = new Map<string, string>();
  const normalized = content.replace(/\[\[([^\]|\n]+)(\|[^\]\n]*)?\]\]/g, (link: string, target: string, alias = '') => {
    const filename = [...filenames].find((name) => target === name || folders.some((folder) => target === `${folder}/${name}`));
    if (filename && target !== filename) targets.set(filename, target);
    return filename ? `[[${filename}${alias}]]` : link;
  });
  return { normalized, targets };
}

export function translatedManagedContent(change: ManagedFileTranslation, content: string, filenames: ReadonlySet<string>, folder: string): string | undefined {
  const known = [change.previous, ...change.legacy];
  if (change.filename !== 'README.md') {
    return matchingGeneratedVersion(change.filename, content, known, parseYaml) === undefined ? undefined : change.next;
  }
  // Only the host-qualified target may differ. Aliases and prose must still match exactly.
  const { normalized, targets } = normalizeReadmeLinks(content, filenames, [folder]);
  if (!known.includes(normalized)) return undefined;
  let translated = change.next;
  for (const [filename, target] of targets) {
    translated = translated.replace(`[[${filename}|`, () => `[[${target}|`);
  }
  return translated;
}

function rewriteGeneratedContent(filename: string, content: string, from: string, to: string, filenames: ReadonlySet<string>, folders: readonly string[]): string | undefined {
  if (filename !== 'README.md') return matchesGeneratedContent(filename, content, from, parseYaml) ? to : undefined;
  if (normalizeReadmeLinks(content, filenames, folders).normalized !== from) return undefined;
  const before = from.split('\n');
  const existing = content.split('\n');
  // The new guide may be longer or shorter. Keep host links on unchanged lines.
  return to.split('\n').map((line, index) => before[index] === line ? existing[index] : line).join('\n');
}

export async function moveSupportFolder(app: App, settings: Settings, destination: string, persist: () => Promise<void>): Promise<SupportMigrationResult> {
  const previous = settings.supportFolder;
  const target = safeFolder(destination);
  validateFolderSettings(settings);
  validateFolderSettings({ ...settings, supportFolder: target });
  if (target === previous) return { moved: false, preservedFiles: [] };
  if (target.startsWith(`${previous}/`) || previous.startsWith(`${target}/`)) {
    throw new Error('The new companion folder must not contain or be inside the current companion folder.');
  }
  if (app.vault.getAbstractFileByPath(target)) throw new Error('The new companion folder already exists. No files were moved.');
  const source = app.vault.getAbstractFileByPath(previous);
  if (source && !(source instanceof TFolder)) throw new Error('The current companion path is not a folder.');
  const oldVersions = managedVersions(settings);
  const nextContents = managedContents({ ...settings, supportFolder: target });
  const filenames = new Set(oldVersions.keys());
  const folders = [previous, target];
  const plans: Array<{ file: TFile; filename: string; original: string; before: string; after: string }> = [];
  const preservedFiles = new Set<string>();
  for (const [filename, versions] of oldVersions) {
    const file = app.vault.getAbstractFileByPath(`${previous}/${filename}`);
    if (!(file instanceof TFile)) continue;
    const original = await app.vault.cachedRead(file);
    // An untouched earlier release is still generated output; it moves to the current version for the new folder.
    const before = versions.find((expected) => original === expected)
      ?? versions.find((expected) => rewriteGeneratedContent(filename, original, expected, expected, filenames, folders) !== undefined);
    if (before === undefined) preservedFiles.add(filename);
    else plans.push({ file, filename, original, before, after: nextContents.get(filename)! });
  }
  let moved = false;
  let configurationChanged = false;
  try {
    if (source) {
      await app.fileManager.renameFile(source, target);
      moved = true;
      for (const plan of plans) {
        await app.vault.process(plan.file, (content) => {
          const next = rewriteGeneratedContent(plan.filename, content, plan.before, plan.after, filenames, folders);
          if (next === undefined) preservedFiles.add(plan.filename);
          return next ?? content;
        });
      }
    }
    configurationChanged = true;
    settings.supportFolder = target;
    await persist();
    return { moved, preservedFiles: [...preservedFiles] };
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    // renameFile can move the directory before its link-update phase rejects.
    if (source && (source.path === target || app.vault.getAbstractFileByPath(target) === source)) {
      try {
        const occupied = app.vault.getAbstractFileByPath(previous);
        if (occupied && occupied !== source) throw new Error('The original companion path is now occupied. Existing files were preserved.');
        await app.fileManager.renameFile(source, previous);
      } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    }
    settings.supportFolder = source?.path ?? previous;
    const finalContents = managedContents(settings);
    for (const plan of plans) {
      try {
        await app.vault.process(plan.file, (content) => {
          const desired = settings.supportFolder === previous && plan.filename !== 'README.md' ? plan.original : finalContents.get(plan.filename)!;
          // Concurrent user changes remain untouched at either final location.
          return rewriteGeneratedContent(plan.filename, content, plan.after, desired, filenames, [...folders, settings.supportFolder])
            ?? rewriteGeneratedContent(plan.filename, content, plan.before, desired, filenames, [...folders, settings.supportFolder])
            ?? content;
        });
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (configurationChanged || settings.supportFolder !== previous) {
      try { await persist(); } catch (persistError) { rollbackErrors.push(persistError); }
    }
    if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], 'The companion folder migration failed and could not be fully rolled back. Check the folder paths before retrying.');
    throw error;
  }
}
