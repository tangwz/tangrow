export const DEFAULT_WIKI_SUBFOLDER = 'Wiki';

/** The setting is relative to Resources, including when the user moves Resources. */
export function wikiFolderPath(resourcesFolder: string, subfolder = DEFAULT_WIKI_SUBFOLDER): string {
  return `${resourcesFolder}/${subfolder || DEFAULT_WIKI_SUBFOLDER}`;
}
