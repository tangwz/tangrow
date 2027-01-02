import { translate } from './i18n';
import { matchesGeneratedContent } from './managed-files';
import type { BaseId, Locale, Settings } from './types';

export interface BaseDefinition {
  id: BaseId;
  name: string;
  filename: string;
  description: string;
  content: string;
  /**
   * Earlier generated contents for the same settings and language, newest first.
   * A file that still matches one of them is untouched generated output, never a customization.
   */
  legacyContents: string[];
}

interface ViewSpec {
  name: string;
  /** View filters, combined with the Base filters. */
  filters?: string[];
  columns?: string[];
}

interface BaseSpec {
  id: BaseId;
  name: string;
  description: string;
  filters: string[];
  columns?: string[];
  /** Table views after the first one, which is named after the Base. */
  views?: ViewSpec[];
  /**
   * Earlier generated versions, newest first, each written as the fields that differed.
   * Keep every released version here so upgrades and language switches still recognize it.
   */
  legacy?: Array<Partial<Pick<BaseSpec, 'filters' | 'columns' | 'views'>>>;
}

const DEFAULT_COLUMNS = ['file.name', 'file.folder', 'file.mtime'];
const CAPTURE_COLUMNS = ['file.name', 'file.ctime', 'note.tangrow_source', 'file.folder'];
const PROPERTY_LABELS: Record<string, string> = {
  'file.name': 'Note',
  'file.folder': 'Folder',
  'file.mtime': 'Modified',
  'file.ctime': 'Created',
  'note.source': 'Source',
  'note.tangrow_kind': 'Kind',
  'note.tangrow_status': 'Status',
  'note.tangrow_day': 'Day',
  'note.tangrow_minutes': 'Minutes',
  'note.tangrow_habit': 'Habit',
  'note.tangrow_source': 'Related note',
  'note.tangrow_pin': 'Pinned'
};

// JSON strings are valid YAML scalars and safely preserve nested expression quotes.
function quote(value: string): string {
  return JSON.stringify(value);
}

function inFolder(folder: string): string {
  return `file.inFolder(${quote(folder)})`;
}

function renderBase(spec: BaseSpec, language: Locale): string {
  const views: ViewSpec[] = [{ name: spec.name, columns: spec.columns }, ...(spec.views ?? [])];
  const columns = [...new Set(views.flatMap((view) => view.columns ?? DEFAULT_COLUMNS))];
  const properties = columns.flatMap((column) => [
    `  ${quote(column)}:`,
    `    displayName: ${quote(translate(language, PROPERTY_LABELS[column] ?? column))}`
  ]);
  return [
    'filters:',
    '  and:',
    ...['file.ext == "md"', ...spec.filters].map((filter) => `    - ${quote(filter)}`),
    'properties:',
    ...properties,
    'views:',
    ...views.flatMap((view) => [
      '  - type: table',
      `    name: ${quote(translate(language, view.name))}`,
      ...(view.filters?.length ? ['    filters:', '      and:', ...view.filters.map((filter) => `        - ${quote(filter)}`)] : []),
      '    order:',
      ...(view.columns ?? DEFAULT_COLUMNS).map((column) => `      - ${quote(column)}`)
    ]),
    ''
  ].join('\n');
}

export function baseDefinitions(settings: Settings): BaseDefinition[] {
  const userNotes = `!${inFolder(settings.supportFolder)}`;
  const kind = (value: string): string => `note.tangrow_kind == ${quote(value)}`;
  const specs: BaseSpec[] = [
    {
      id: 'notes', name: 'Notes',
      description: 'All existing Markdown notes, without Tangrow support records.',
      filters: [userNotes]
    },
    {
      id: 'recent', name: 'Recent',
      description: 'Existing notes modified during the last seven days.',
      filters: [userNotes, 'file.mtime > now() - "7d"']
    },
    {
      id: 'projects', name: 'Projects',
      description: 'Notes in the existing project directory; no project taxonomy is imposed.',
      filters: [inFolder(settings.projectFolder), userNotes]
    },
    {
      id: 'areas', name: 'Areas',
      description: 'Notes in the existing area directory.',
      filters: [inFolder(settings.areaFolder), userNotes]
    },
    {
      id: 'resources', name: 'Resources',
      description: 'Notes in the existing resources directory.',
      filters: [inFolder(settings.resourcesFolder), userNotes]
    },
    {
      id: 'inbox', name: 'Inbox',
      description: 'Notes in the existing inbox directory.',
      filters: [inFolder(settings.inboxFolder), userNotes],
      // Processing keeps a capture in the inbox, so only tangrow_processed_at tells pending from processed.
      views: [{
        name: 'Captures to process',
        filters: [kind('capture'), '(note.tangrow_processed_at == null || note.tangrow_processed_at == "")'],
        columns: CAPTURE_COLUMNS
      }],
      legacy: [{ views: [] }]
    },
    {
      id: 'sources', name: 'Sources',
      description: 'Notes with an existing source property or a Tangrow related-note property.',
      filters: [userNotes, '(note.source != null && note.source != "") || (note.tangrow_source != null && note.tangrow_source != "")'],
      columns: ['file.name', 'note.source', 'note.tangrow_source', 'file.folder', 'file.mtime']
    },
    {
      id: 'captures', name: 'Captures',
      description: 'Quick captures created by Tangrow in the configured inbox.',
      filters: [kind('capture')],
      columns: CAPTURE_COLUMNS
    },
    {
      id: 'pins', name: 'Pins',
      description: 'Notes explicitly pinned using the Tangrow sidebar.',
      filters: ['note.tangrow_pin == true'],
      columns: ['file.name', 'file.folder', 'file.mtime', 'note.tangrow_pin']
    },
    {
      id: 'drafts', name: 'Drafts',
      description: 'Writing drafts saved from the Tangrow studio.',
      filters: [kind('draft')],
      columns: ['file.name', 'note.tangrow_status', 'file.folder', 'file.mtime']
    },
    {
      id: 'focus', name: 'Focus',
      description: 'Completed focus sessions stored as local Markdown records.',
      filters: [kind('focus')],
      columns: ['file.name', 'note.tangrow_day', 'note.tangrow_minutes', 'note.tangrow_source']
    },
    {
      id: 'habits', name: 'Habits',
      description: 'Daily habit check-ins stored as local Markdown records.',
      filters: [kind('habit')],
      columns: ['file.name', 'note.tangrow_habit', 'note.tangrow_day']
    },
    {
      id: 'tasks', name: 'Task notes',
      description: 'Notes tagged task or explicitly marked tangrow_kind: task. Body checkboxes remain in the sidebar task index and the existing Tasks plugin.',
      filters: [userNotes, '(file.hasTag("task") || note.tangrow_kind == "task")'],
      columns: ['file.name', 'note.tangrow_status', 'file.folder', 'file.mtime']
    }
  ];
  return specs.map((spec) => ({
    id: spec.id,
    name: translate(settings.language, spec.name),
    filename: `Tangrow ${spec.name}.base`,
    description: translate(settings.language, spec.description),
    content: renderBase(spec, settings.language),
    legacyContents: (spec.legacy ?? []).map((version) => renderBase({ ...spec, ...version }, settings.language))
  }));
}

/** Returns the known generated version a managed file still matches, trying exact text before parsed equality. */
export function matchingGeneratedVersion(filename: string, content: string, versions: readonly string[], parse: (text: string) => unknown): string | undefined {
  return versions.find((version) => content === version)
    ?? versions.find((version) => matchesGeneratedContent(filename, content, version, parse));
}

/**
 * Returns the current content when a Base file is untouched output of an earlier version.
 * Current, customized and unparseable files yield undefined and are left alone.
 */
export function upgradedBaseContent(definition: BaseDefinition, content: string, parse: (text: string) => unknown): string | undefined {
  const matched = matchingGeneratedVersion(definition.filename, content, [definition.content, ...definition.legacyContents], parse);
  return matched === undefined || matched === definition.content ? undefined : definition.content;
}

/** Keep released paragraphs intact for managed-file matching, newest first. */
const LEGACY_WORKING_LOCALLY = [
  'Tangrow needs no account, collects no analytics, and bundles no third-party artwork. The official build contacts the license service only to activate, renew, or release this device. It sends only the redemption code (when activating), a device digest, platform, plugin version, and lease, never note content. Note content leaves this device only through AI features you turn on, which send it to the connection you choose: an API service or a local AI tool. flomo sync only brings your flomo memos into the vault. Obsidian Sync or your configured vault sync may still synchronize vault files.',
  'Tangrow needs no account, collects no analytics, and bundles no third-party artwork. The official build contacts the license service only to activate, renew, or release this device, and never sends note content. Note text goes to the Claude API only when you turn on instant suggestions and click an AI button. Obsidian Sync or your configured vault sync may still synchronize vault files.'
] as const;

export function setupReadme(settings: Settings): string {
  return readme(settings, [
    'Tangrow needs no account, collects no analytics, and bundles no third-party artwork. AI features you enable send note content to the connection you choose: an API service or a local AI tool. flomo sync only brings your flomo memos into the vault. Obsidian Sync or your configured vault sync may still synchronize vault files.',
    '',
    '## Trial and purchase',
    '',
    'On each device, the free trial begins only when you select “Start 24-hour trial”.',
    '',
    'One purchase covers all local features, including future versions. AI usage is billed by the provider you connect, through an API key or a local AI tool. Claudian is a separate plugin.',
    '',
    'A code covers up to 3 devices. Go online to activate and at least once every 30 days to renew.',
    '',
    'For help with a purchase, see Tangrow settings → Guide and purchase → Purchase channels.',
    '',
    '## License service and privacy',
    '',
    'The official build contacts the license service only to activate, renew, or release this device. What does it send?',
    '',
    'Only the redemption code (when activating), a device digest, platform, plugin version, and lease. Never note content, file names, folders, tags, or usage statistics.',
    '',
    'During an outage, activated devices keep working until their lease expires. If the service shuts down for good, an official build that needs no activation will be published on GitHub Releases.'
  ]);
}

/** Earlier released versions of the generated guide, newest first. */
export function legacySetupReadmes(settings: Settings): string[] {
  return LEGACY_WORKING_LOCALLY.map((paragraph) => readme(settings, [paragraph]));
}

function readme(settings: Settings, guidance: string[]): string {
  const definitions = baseDefinitions(settings);
  const t = (source: string, values: Record<string, string> = {}): string => translate(settings.language, source, values);
  return [
    '# Tangrow',
    '',
    t('An additive companion for your existing Obsidian vault. Your notes keep their original locations.'),
    '',
    t('## Databases'),
    '',
    ...definitions.flatMap((definition) => [
      `- [[${definition.filename}|${definition.name}]]: ${definition.description}`
    ]),
    '',
    t('## Storage'),
    '',
    t('- New notes, captures and drafts use the configured inbox: {folder}.', { folder: settings.inboxFolder }),
    t('- Project notes use the existing project directory: {folder}.', { folder: settings.projectFolder }),
    t('- Bases and generated focus/habit records live beneath: {folder}.', { folder: settings.supportFolder }),
    t('- Pins and structured records use tangrow_ properties; existing type/status/source fields are preserved.'),
    t('- The Tasks plugin and body checkboxes remain independent. The Task notes base indexes whole notes, not individual checkboxes.'),
    t('- Focus records count elapsed timer time, not keyboard activity. Paused time is excluded.'),
    '',
    t('## Setup and removal'),
    '',
    t('Setup only creates missing Tangrow files. Existing files and customized Bases are never overwritten.'),
    t('Disable Tangrow to remove its sidebar. Existing notes and these plain-text files remain readable without the plugin.'),
    '',
    t('## Working locally'),
    '',
    ...guidance.map((line) => t(line)),
    ''
  ].join('\n');
}

export interface ManagedFileTranslation {
  filename: string;
  previous: string;
  /** Earlier generated versions in the previous language; a file matching one also moves to `next`. */
  legacy: string[];
  next: string;
}

export function managedFileTranslations(settings: Settings, previousLanguage: Locale): ManagedFileTranslation[] {
  const previousSettings = { ...settings, language: previousLanguage };
  const previousBases = new Map(baseDefinitions(previousSettings).map((definition) => [definition.filename, definition]));
  return [
    ...baseDefinitions(settings).map((definition) => ({
      filename: definition.filename,
      previous: previousBases.get(definition.filename)!.content,
      legacy: previousBases.get(definition.filename)!.legacyContents,
      next: definition.content
    })),
    { filename: 'README.md', previous: setupReadme(previousSettings), legacy: legacySetupReadmes(previousSettings), next: setupReadme(settings) }
  ];
}
