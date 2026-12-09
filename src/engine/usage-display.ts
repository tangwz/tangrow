import { translate, type TranslationValues } from '../i18n';
import type { Locale } from '../types';
import type { ProviderUsage } from './providers/types';
import type { UsageTotals } from './usage';

type Translate = (source: string, values?: TranslationValues) => string;
type NumberLabel = (value: number) => string;

export function usageCounts(input: number | null, output: number | null, t: Translate, number: NumberLabel): TranslationValues {
  return {
    input: input === null ? t('Unknown') : number(input),
    output: output === null ? t('Unknown') : number(output)
  };
}

export function runUsageLabel(usage: ProviderUsage | null, t: Translate, number: NumberLabel): string {
  const input = !usage || usage.inputReported === false ? null : usage.input;
  const output = !usage || usage.outputReported === false ? null : usage.output;
  return input === null && output === null ? t('This run · Unknown usage')
    : t('This run · {input} in, {output} out tokens', usageCounts(input, output, t, number));
}

export function monthlyUsageLabel(usage: UsageTotals, t: Translate, number: NumberLabel, compact: NumberLabel = number): string {
  if (usage.input === null && usage.output === null) {
    return t(usage.runs ? 'This month · Unknown usage' : 'This month · No runs');
  }
  const total = (usage.input ?? 0) + (usage.output ?? 0);
  if (usage.unknownRuns || usage.legacyPartial) return t('This month · {total}+ tokens', { total: number(total) });
  return t('This month · {total} tokens', { total: compact(total) });
}

export function reportedCostLabel(cost: number, language: Locale): string {
  const amount = new Intl.NumberFormat(language, {
    style: 'currency', currency: 'USD', currencyDisplay: 'code', maximumFractionDigits: 8
  }).format(cost);
  return translate(language, 'Reported cost · {cost}', { cost: amount });
}
