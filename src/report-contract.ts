import type { HabitProgress } from './habits';
import type { HabitPeriod } from './types';
import type { ActivitySummary, EditingActivityState } from './activity';
import type { CardDateRange, CardFilter, CardReport } from './card-report-data';
import type { KnowledgeRecord } from './knowledge-index';

export type ReportRange = 1 | 7 | 30 | 90 | 180 | 365;
export type ReportPage = 'overview' | 'actions' | 'tasks' | 'projects' | 'notes' | 'resources' | 'areas' | 'time';
export type ReportDestination = { page: 'overview' } | { page: 'cards'; filter?: CardFilter; dates?: CardDateRange };
export type ReportStatus = 'open' | 'done' | 'archived' | 'unknown';
export type EditableReportStatus = Exclude<ReportStatus, 'unknown'>;
export type ReportTaskStatus = ' ' | '/' | 'x' | '-';

export interface ReportStatusSource { path: string; revision: string }
export type ReportStatusChange =
  | { kind: 'note'; source: ReportStatusSource; status: EditableReportStatus }
  | { kind: 'entity'; collection: 'projects' | 'areas'; path: string; sources: ReportStatusSource[]; status: EditableReportStatus }
  | { kind: 'task'; task: ReportTask; status: ReportTaskStatus };

export interface ReportPreferences {
  reportExcludedFolders: string[];
  trackEditingActivity: boolean;
  activityGoalMinutes: number;
}

export interface ReportTask {
  path: string;
  name: string;
  line: number;
  text: string;
  status: string;
}

export interface ReportRecord {
  path: string;
  name: string;
  created: number;
  modified: number;
  frontmatter?: Record<string, unknown>;
  linkedProjectPath?: string;
  areaMemberOf?: string;
  tasks?: string[];
  taskItems?: ReportTask[];
  wordCount?: number;
  characterCount?: number;
  links?: string[];
  tags?: string[];
  knowledge?: KnowledgeRecord;
  captureTaskSources?: string[];
}

export interface ReportEntity {
  path: string;
  name: string;
  notePath: string | null;
  noteCount: number;
  created: number | null;
  status: ReportStatus;
}

export type ReportProjectNoteSource = 'folder' | 'linked';

export interface ReportProject extends ReportEntity {
  noteSources: ReadonlyMap<string, ReportProjectNoteSource>;
}

export interface ReportArea extends ReportEntity {
  linkedNotes: ReadonlySet<string>;
}

export interface ReportResource {
  path: string;
  name: string;
  notePath: string | null;
  noteCount: number;
  created: number | null;
  modified: number | null;
}

export interface CompletionSummary {
  open: number;
  done: number;
  archived: number;
  unknown: number;
  cancelled: number;
  total: number;
  denominator: number;
  rate: number | null;
}

export interface StreakSummary {
  current: number;
  longest: number;
  days: Array<{ day: string; count: number }>;
}

export interface DailyTrend {
  day: string;
  notes: number;
  tasks: number;
  projects: number;
  captures: number;
  clips: number;
}

export interface ReportData {
  counts: {
    notes: number;
    projectNotes: number;
    areaNotes: number;
    resourceNotes: number;
    sourceNotes: number;
    captures: number;
    pins: number;
    drafts: number;
    openTasks: number;
    completedTasks: number;
    cancelledTasks: number;
    focusMinutes: number;
    habitCheckinsToday: number;
    tasks: number;
    projects: number;
    areas: number;
    clips: number;
    words: number;
    characters: number;
    orphans: number;
  };
  days: Array<{ day: string; count: number }>;
  recent: ReportRecord[];
  notes: ReportRecord[];
  projects: ReportProject[];
  areas: ReportArea[];
  resources: ReportResource[];
  clips: ReportRecord[];
  taskItems: ReportTask[];
  focusSessions: Array<{ note: ReportRecord; minutes: number }>;
  orphanNotes: ReportRecord[];
  trends: DailyTrend[];
  gains90: { notes: number; projects: number; areas: number; resourceNotes: number; clips: number; captures: number };
  completion: { tasks: CompletionSummary; projects: CompletionSummary; areas: CompletionSummary; clips: CompletionSummary };
  streaks: { journal: StreakSummary; captures: StreakSummary };
  habits: {
    todayCompleted: number;
    target: number;
    days: Array<{ day: string; completed: number; target: number }>;
    /** Habits with a weekly, monthly or yearly goal; they are not part of the daily numbers above. */
    goals: Array<HabitProgress & { id: string; period: HabitPeriod }>;
  };
}

export interface AggregateReportOptions {
  range?: ReportRange;
  folders?: readonly string[];
}

export interface ReportSnapshot {
  data: ReportData;
  records: ReportRecord[];
  activity: ActivitySummary;
  generatedAt: number;
  quality: { unreadable: number; linksReady: boolean };
  cards?: CardReport;
}

export interface ReportState {
  activity: EditingActivityState;
}
