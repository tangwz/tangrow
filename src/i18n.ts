import accessGate from './locales/access-gate.zh-CN.json';
import core from './locales/core.zh-CN.json';
import sidebar from './locales/sidebar.zh-CN.json';
import bases from './locales/bases.zh-CN.json';
import report from './locales/report.zh-CN.json';
import capture from './locales/capture.zh-CN.json';
import expanded from './locales/report-expanded.zh-CN.json';
import reportSettings from './locales/report-settings.zh-CN.json';
import activity from './locales/activity.zh-CN.json';
import periodic from './locales/periodic.zh-CN.json';
import assistant from './locales/assistant.zh-CN.json';
import reportKnowledge from './locales/report-knowledge.zh-CN.json';
import workbench from './locales/workbench.zh-CN.json';
import projects from './locales/project-workbench.zh-CN.json';
import settingsCenter from './locales/settings-center.zh-CN.json';
import onboarding from './locales/onboarding.zh-CN.json';
import tasks from './locales/tasks.zh-CN.json';
import engine from './locales/engine.zh-CN.json';
import wiki from './locales/wiki.zh-CN.json';
import flomo from './locales/flomo.zh-CN.json';
import chat from './locales/chat.zh-CN.json';
import type { Locale } from './types';

export type TranslationValues = Record<string, string | number>;
const chinese: Record<string, string> = { ...accessGate, ...core, ...sidebar, ...bases, ...report, ...capture, ...expanded, ...reportSettings, ...activity, ...periodic, ...assistant, ...workbench, ...projects, ...reportKnowledge, ...settingsCenter, ...onboarding, ...tasks, ...engine, ...wiki, ...flomo, ...chat };

/** Adds strings for features bundled only in some builds (local agents in the owner build). */
export function addTranslations(entries: Readonly<Record<string, string>>): void {
  for (const [source, translated] of Object.entries(entries)) chinese[source] ??= translated;
}

export function translate(language: Locale, source: string, values: TranslationValues = {}): string {
  const template = language === 'zh-CN' ? chinese[source] ?? source : source;
  return template.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (placeholder, key: string) => Object.hasOwn(values, key) ? String(values[key]) : placeholder);
}

export function describeError(language: Locale, error: unknown): string {
  return translate(language, error instanceof Error ? error.message : String(error));
}
