import { changeSchedule, schedule, type Schedule } from './scheduler';
import { load } from './store';
import type { BotHost } from './host';

type Preference = 'time' | 'weekends';
export interface SettingReceipt {
  key: Preference;
  before: string | boolean;
  after: string | boolean;
  consent: string;
  epoch: string;
}

function parse(message: string) {
  const text = message.trim().replace(/[。.!！]$/u, '');
  if (/^(?:周末(?:不要|别)准备简报|skip weekend briefs)$/iu.test(text)) return { key: 'weekends', after: false } as const;
  if (/^(?:周末也准备简报|include weekend briefs)$/iu.test(text)) return { key: 'weekends', after: true } as const;
  const time = /^(?:把?简报(?:时间)?改(?:到|成)|(?:move|set) (?:the )?brief to)\s*([01]?\d|2[0-3])[ ]*(?:点(?:整|([0-5]\d)分?)?|[:：]([0-5]\d))$/iu.exec(text);
  if (time) return { key: 'time', after: time[1]!.padStart(2, '0') + ':' + (time[2] ?? time[3] ?? '00') } as const;
}

export function localSettings(host: BotHost, consent: () => string | undefined, changed: () => void) {
  function current() {
    const auth = load(host);
    return auth && auth !== 'removing' && auth.briefConsent === consent() ? auth.briefConsent : undefined;
  }
  function latest() {
    const { setting, briefEpoch, time, weekends } = schedule(host);
    if (setting?.consent && setting.consent === current() && setting.epoch === briefEpoch
      && (setting.key === 'time' ? setting.after === time && typeof setting.before === 'string'
        : setting.key === 'weekends' && setting.after === weekends && typeof setting.before === 'boolean')) return { ...setting };
  }
  function write(key: Preference, value: string | boolean, record?: Omit<SettingReceipt, 'epoch'>) {
    const patch: Partial<Schedule> = { [key]: value };
    changeSchedule(host, patch, { record });
    changed();
    return true;
  }
  return {
    latest,
    undo(expected?: SettingReceipt) {
      const last = latest();
      if (!last || (expected && expected.epoch !== last.epoch)) return false;
      return write(last.key, last.before);
    },
    propose(message: string) {
      const command = parse(message);
      if (!command) return;
      const settings = schedule(host);
      const token = current();
      const before = settings[command.key];
      const expires = Date.now() + 300000;
      return { ...command, before, confirm: () => {
        if (!token || token !== current() || Date.now() > expires || before === command.after
          || JSON.stringify(settings) !== JSON.stringify(schedule(host))) return false;
        return write(command.key, command.after, { ...command, before, consent: token });
      } };
    }
  };
}
