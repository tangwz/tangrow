import { translate } from '../i18n';
import { JOURNAL_LABELS, JOURNAL_PERIODS } from '../periodic-notes';
import type { Locale } from '../types';

export const GROUPS = {
  general: 'General',
  workbench: 'Workbench',
  data: 'Data and help'
} as const;

type Group = keyof typeof GROUPS;

export const SECTIONS = {
  welcome: { group: 'general', name: 'Welcome guide', description: 'Set up your vault, choose a daily review preference, and capture a thought.' },
  activation: { group: 'general', name: 'Activation and updates', description: 'Trial, redemption code, devices, and plugin version.' },
  defaults: { group: 'general', name: 'Language and startup', description: 'Interface language and opening the workbench on startup.' },
  folders: { group: 'workbench', name: 'Vault structure', description: 'PARA folders, cards, and the task overview note.' },
  periodic: { group: 'workbench', name: 'Periodic notes', description: 'Journal folder, formats and templates for all five periods.' },
  sidebar: { group: 'workbench', name: 'Sidebar modules', description: 'Knowledge, default focus duration, note width, and external capture.' },
  ai: { group: 'workbench', name: 'AI', description: 'Connect a model service, choose models, and limit what AI may read.' },
  flomo: { group: 'workbench', name: 'flomo sync', description: 'Bring memos from flomo into your inbox as captures.' },
  reports: { group: 'data', name: 'Report settings', description: 'Editing activity, daily targets, and exclusions.' },
  maintenance: { group: 'data', name: 'Maintenance', description: 'Companion Bases, folder migration, and the agent guide.' },
  guide: { group: 'data', name: 'Guide and purchase', description: 'The user guide, purchase channels, and changing devices.' }
} as const satisfies Record<string, { group: Group; name: string; description: string }>;

export type SectionId = keyof typeof SECTIONS;
export const SECTION_IDS = Object.keys(SECTIONS) as SectionId[];
export const TEMPLATES = 'Periodic note templates';
export const AI_CONNECTION = 'Connection';
export const AI_MODELS = 'Models';
export const AI_SCOPE = 'Privacy and scope';
export const AI_ADVANCED = 'Advanced';
export const PERIODIC_NOTES = 'Periodic notes';
const folderDescription = 'Existing vault-relative folder. No files are moved.';
const formatDescription = 'Moment format, including literal folder names in brackets.';
const templateDescription = 'Optional Markdown path. Supports {{title}}, {{date}}, {{start}}, {{end}}, {{period}}, {{year}}, {{week}} and {{quarter}}. Existing notes are preserved.';

export interface SettingItem {
  id: string;
  section: SectionId;
  name: string;
  description: string;
  group?: string;
}

export const ITEMS: readonly SettingItem[] = [
  { id: 'welcome', section: 'welcome', name: 'Welcome guide', description: SECTIONS.welcome.description },
  { id: 'language', section: 'defaults', name: 'Interface language', description: 'Chinese is the default. Change the language without renaming notes or database files.' },
  { id: 'autoOpen', section: 'defaults', name: 'Open companion on startup', description: '' },
  { id: 'journalFolder', section: 'periodic', name: 'Journal folder', description: folderDescription, group: PERIODIC_NOTES },
  ...JOURNAL_PERIODS.map((period): SettingItem => ({
    id: `format-${period}`, section: 'periodic', name: `${JOURNAL_LABELS[period]} format`, description: formatDescription, group: PERIODIC_NOTES
  })),
  ...JOURNAL_PERIODS.map((period): SettingItem => ({
    id: `template-${period}`, section: 'periodic', name: `${JOURNAL_LABELS[period]} template`, description: templateDescription, group: TEMPLATES
  })),
  { id: 'inboxFolder', section: 'folders', name: 'Inbox', description: folderDescription },
  { id: 'projectFolder', section: 'folders', name: 'Projects', description: folderDescription },
  { id: 'areaFolder', section: 'folders', name: 'Areas', description: folderDescription },
  { id: 'resourcesFolder', section: 'folders', name: 'Resources', description: folderDescription },
  { id: 'wikiFolder', section: 'folders', name: 'Wiki subfolder', description: 'Path relative to Resources. Leave blank to use Wiki. Existing notes stay in place.' },
  { id: 'archiveFolder', section: 'folders', name: 'Archive', description: folderDescription },
  { id: 'cardFolder', section: 'folders', name: 'Card folder', description: folderDescription },
  { id: 'supportFolder', section: 'folders', name: 'Companion folder', description: 'New Bases and focus/habit records only. Changing this path does not move existing files.' },
  { id: 'taskOverviewPath', section: 'folders', name: 'Task overview note', description: 'Existing Tasks note path. Tangrow opens it without changing its queries.' },
  { id: 'focusMinutes', section: 'sidebar', name: 'Default focus duration', description: 'Minutes, from 1 to 240.' },
  { id: 'aiEnabled', section: 'ai', name: 'AI features', description: 'Off by default. Quick add, capture processing and organizing tasks use your selected connection. Organizing tasks show what they send unless you trust the task. Claudian workflows use a separate connection.' },
  { id: 'aiProvider', section: 'ai', name: 'Model service', description: 'Anthropic or a hosted OpenAI-compatible service. Each service keeps its own key and models.', group: AI_CONNECTION },
  { id: 'aiCustomBaseUrl', section: 'ai', name: 'Address', description: 'Base URL of a hosted OpenAI-compatible service. It must use https://; models on this device or the local network are not supported.', group: AI_CONNECTION },
  { id: 'aiApiKey', section: 'ai', name: 'API key', description: 'Save, replace, or remove the key for the selected service. Each service keeps its own key.', group: AI_CONNECTION },
  { id: 'aiConnectionTest', section: 'ai', name: 'Test connection', description: 'Sends a short test message to each selected model. This may use your quota. No note content is sent.', group: AI_CONNECTION },
  { id: 'aiFastModels', section: 'ai', name: 'Fast model', description: 'Used for quick judgments: instant suggestions and filing captures.', group: AI_MODELS },
  { id: 'aiModel', section: 'ai', name: 'Strong model', description: 'Used for writing: drafting cards and, later, reviews.', group: AI_MODELS },
  { id: 'aiModelWindows', section: 'ai', name: 'Context window', description: 'For models without published limits, in tokens. With it, the AI panel shows how much of the window a turn fills; leave it empty to see only the estimate.', group: AI_MODELS },
  { id: 'aiExcludedFolders', section: 'ai', name: 'Folders excluded from AI, one per line', description: 'Notes in these folders are never sent to the model; it sees their titles only, like notes with tangrow_ai: false.', group: AI_SCOPE },
  { id: 'engineTrustedRuns', section: 'ai', name: 'Run trusted tasks directly', description: 'Skip the send preview for organizing tasks you have already previewed once. Every task still shows its preview the first time, and a run with a source that looks like instructions always shows it.', group: AI_SCOPE },
  { id: 'prepareDailyReview', section: 'ai', name: 'Prepare the daily review', description: 'On the first start each day, AI drafts today\'s review for you to confirm. The send preview still shows unless you trust the task.', group: AI_ADVANCED },
  { id: 'showComingSoon', section: 'ai', name: 'Show “Coming soon” hints', description: 'Show upcoming organizing features in the workbench.', group: AI_ADVANCED },
  { id: 'claudian', section: 'ai', name: 'Claudian status', description: 'Optional. Run Claudian workflows from the workbench.', group: AI_ADVANCED },
  { id: 'aiUsage', section: 'ai', name: 'AI usage history', description: 'Usage records for organizing tasks are stored locally in this vault.' },
  { id: 'flomoToken', section: 'flomo', name: 'flomo token', description: 'Requires flomo PRO or MAX. In flomo, open Settings → MCP / API → MCP → Add other apps → Token connection, create a token named Tangrow, and paste it here.' },
  { id: 'flomoConnectionTest', section: 'flomo', name: 'Test connection', description: 'Checks the token with flomo. No memo is read.' },
  { id: 'flomoStartDate', section: 'flomo', name: 'Sync memos created since', description: 'YYYY-MM-DD. Set to the day you saved the token; choose an earlier day to bring in older memos.' },
  { id: 'flomoAutoSync', section: 'flomo', name: 'Sync automatically', description: 'On startup and every 30 minutes, on devices where a token is saved. Save the token on one device only to avoid duplicate captures before your vault syncs.' },
  { id: 'flomoSync', section: 'flomo', name: 'Sync now', description: 'New memos become captures in your inbox. Edits to memos created in the past week update notes you have not changed or processed; other notes are only marked. Nothing is deleted.' },
  { id: 'flomoTokenRemove', section: 'flomo', name: 'Remove flomo token', description: 'Deletes the token saved on this device. Available even when Tangrow is not activated. To revoke it everywhere, delete it in flomo too.' },
  { id: 'flomoFullCheck', section: 'flomo', name: 'Full check', description: 'Scans every memo since the start date: brings in anything missed, applies older edits, and marks notes whose memo was deleted in flomo. Files are never deleted.' },
  { id: 'laterTag', section: 'sidebar', name: 'Later tag', description: 'Tasks with this tag go to Later. Changing it does not rewrite existing tasks.' },
  { id: 'wideByDefault', section: 'sidebar', name: 'Widen notes by default', description: 'Apply the default width and clear per-note width overrides.' },
  { id: 'externalCapture', section: 'sidebar', name: 'Allow captures from system links', description: 'Off by default. When on, any app or web page can open obsidian://tangrow-capture to add a new capture to your inbox. It cannot read, open, or change existing notes.' },
  { id: 'externalCaptureSteps', section: 'sidebar', name: 'Shortcut setup steps', description: 'Ask for Input, URL Encode, then Open URLs with obsidian://tangrow-capture.' },
  { id: 'knowledgeEnabled', section: 'sidebar', name: 'Enable knowledge features', description: 'Show knowledge navigation, card review, and card reports.' },
  { id: 'trackEditingActivity', section: 'reports', name: 'Enable local editing activity', description: 'Only editing event times are counted. Note text and keyboard contents are not stored.' },
  { id: 'activityGoalMinutes', section: 'reports', name: 'Daily activity target', description: 'Use an activity goal from 1 to 1440 whole minutes.' },
  { id: 'reportExcludedFolders', section: 'reports', name: 'Excluded folders, one per line', description: 'Use at most 100 relative folder exclusions.' },
  { id: 'setup', section: 'maintenance', name: 'Set up companion Bases', description: 'Create missing files only. Existing Bases and notes are never overwritten.' },
  { id: 'migration', section: 'maintenance', name: 'Move companion folder', description: 'Move the current companion folder to 99-Tangrow at the vault root. Existing destinations are never merged; customized files are preserved.' },
  { id: 'agentGuide', section: 'maintenance', name: 'Agent guide', description: 'Creates AGENTS.md in the companion folder: a plain description of your folders and Tangrow properties for Claudian and other agents. An existing file is opened, not overwritten.' },
  { id: 'redemption', section: 'activation', name: 'Redemption code', description: 'Enter your code to activate this device online.' },
  { id: 'trial', section: 'activation', name: 'Start 24-hour trial', description: 'The trial begins when you select this button.' },
  { id: 'entitlement', section: 'activation', name: 'This device’s access', description: 'See the current activation or trial status.' },
  { id: 'devices', section: 'activation', name: 'Linked devices', description: 'View device slots or release this device.' },
  { id: 'version', section: 'activation', name: 'Check for updates', description: 'Open the latest releases on GitHub.' },
  { id: 'tutorial', section: 'guide', name: 'Read the Tangrow guide on GitHub', description: 'Find installation and usage instructions.' },
  { id: 'lifetime', section: 'guide', name: 'Lifetime purchase', description: 'One purchase includes free updates to local features. Model service API fees and Claudian are separate.' },
  { id: 'channels', section: 'guide', name: 'Purchase channels', description: 'Purchase from the Xiaohongshu or Douyin store. Contact the seller through your order for support.' },
  { id: 'requirements', section: 'guide', name: 'Device limit and internet access', description: 'A code covers up to 3 devices. Go online to activate and at least once every 30 days to renew.' },
  { id: 'replacement', section: 'guide', name: 'Changing devices', description: 'Release an old device, wait 45 days after its last renewal, or contact the seller. Reinstalling or clearing local data may reset your trial and cause reactivation to use a new slot.' }
];

export function searchSettings(query: string, locale: Locale): SettingItem[] {
  const term = query.trim().toLowerCase();
  if (!term) return [];
  // English and Simplified Chinese are searchable from either interface language.
  const languages = new Set<Locale>([locale, 'en', 'zh-CN']);
  const texts = (sources: string[]) => [...languages].flatMap((language) =>
    sources.map((source) => translate(language, source).toLowerCase()));
  return ITEMS.flatMap((item) => {
    const section = SECTIONS[item.section];
    const names = texts([item.name]);
    const context = [item.description, section.name, GROUPS[section.group], item.group ?? ''];
    const rank = names.some((name) => name.startsWith(term)) ? 0
      : names.some((name) => name.includes(term)) ? 1
      : texts(context).some((value) => value.includes(term)) ? 2 : -1;
    return rank < 0 ? [] : [{ item, rank }];
  }).sort((a, b) => a.rank - b.rank).map(({ item }) => item);
}
