import type { MetadataCache, TFile } from 'obsidian';
import { hasValidSupportFolder } from './folders';
import { resolvePropertyLink } from './knowledge-index';
import { readMarkdownLinkTarget } from './markdown-links';
import { inFolder } from './model';
import type { Settings } from './types';

export function isStandaloneAreaMember(path: string, fields: Record<string, unknown> | undefined, areaFolder: string): boolean {
  return path.slice(0, path.lastIndexOf('/')) === areaFolder && fields?.tangrow_kind === 'note'
    && typeof fields.tangrow_area_member === 'string' && !!readMarkdownLinkTarget(fields.tangrow_area_member.trim());
}

export function resolveParaPropertyPath(metadata: MetadataCache, file: TFile, value: unknown): string | undefined {
  return typeof value === 'string' ? resolvePropertyLink(metadata, file, value)?.path ?? undefined : undefined;
}

export function workbenchPathIncluded(settings: Settings): (path: string) => boolean {
  const excludeSupport = hasValidSupportFolder(settings);
  return (path) => path !== settings.archiveFolder && !inFolder(path, settings.archiveFolder)
    && (!excludeSupport || (path !== settings.supportFolder && !inFolder(path, settings.supportFolder)));
}

export function entityForNote<T>(root: string, entities: ReadonlyMap<string, T>, path: string): T | undefined {
  if (!inFolder(path, root)) return undefined;
  const first = path.slice(root.length + 1).split('/', 1)[0];
  return entities.get(`${root}/${first}`);
}

export function projectForNote<T>(
  root: string, projects: ReadonlyMap<string, T>, notes: Pick<ReadonlySet<string>, 'has'>, path: string | undefined
): T | undefined {
  return path && notes.has(path) ? entityForNote(root, projects, path) : undefined;
}
