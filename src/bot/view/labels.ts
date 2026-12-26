import { addTranslations, translate, type TranslationValues } from '../../i18n';
import type { Locale } from '../../types';
import labels from '../../locales/bot.zh-CN.json';

export function registerLabels() { addTranslations(labels); }

export function translator(language: () => Locale) {
  return (key: keyof typeof labels, values?: TranslationValues) => translate(language(), key, values);
}

export type Translate = ReturnType<typeof translator>;
