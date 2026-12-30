import { localBriefTool } from '../brief-access';
import type { Bot } from '../entry';
import type { Translate } from './labels';
import { button, check, note, folderReceipt } from './controls';

export function trialSettings(body: HTMLElement, bot: Bot, t: Translate, actions: {
  consent(): void; memory(): void; reload(): void; failure(): void;
}) {
  const { briefs, grants } = bot;
  const settings = briefs.settings;
  function row() { return body.createDiv({ cls: 'tangrow-bot-card tangrow-bot-setting' }); }
  function change(patch: Parameters<typeof briefs.configure>[0]) {
    try { briefs.configure(patch); }
    catch { actions.reload(); actions.failure(); }
  }
  const master = row();
  const automatic = briefs.consentChoice === true;
  const followAllowed = bot.followUps.choice === true;
  const work = bot.proactive.choices;
  const enabled = !!(grants?.autoMemory || automatic || followAllowed || bot.piles.choice || work?.autoTag || work?.proactive);
  check(master, t('Proactive help'), enabled && settings.active, active => {
    if (active && !enabled) actions.consent();
    else change({ active });
  }).disabled = briefs.consentChoice === undefined;
  note(master, enabled ? t('Pause background work on this device.') : t('Briefs run only when you ask. Automatic work is off.'));
  note(master, t('Back up your vault and load this build before switching to an older release. Bot undo history stays on this device.'));

  const scope = row();
  scope.createEl('h4', { text: t('Allowed folders') });
  note(scope, grants?.folders.join(' · ') || t('0 folders. Ordinary note text stays private.'));
  if (grants?.backgroundFolders) note(scope, t('Briefs and background work · {folders}', {
    folders: grants.backgroundFolders.join(' · ') || t('0 folders. Ordinary note text stays private.')
  }));
  folderReceipt(scope, bot, t, actions.reload);
  if (bot.piles.choice) note(scope, t('Preparing yesterday’s notes'));
  if (work?.autoTag) note(scope, t('Automatic start for tagged tasks'));
  if (work?.proactive) note(scope, t('Preparing drafts from the brief'));
  button(scope, t('Manage read access'), actions.consent);

  const daily = row();
  check(daily, t('Daily brief'), automatic && settings.brief, brief => {
    if (brief && !automatic) actions.consent();
    else change({ brief });
  }).disabled = !settings.active || briefs.consentChoice === undefined;
  const label = daily.createEl('label', { cls: 'tangrow-bot-field' });
  label.createSpan({ text: t('Prepare at') });
  const time = label.createEl('input', { attr: { type: 'time', required: '' } });
  time.value = settings.time;
  time.disabled = !automatic || !settings.active || !settings.brief;
  time.addEventListener('change', () => {
    if (time.value && time.validity.valid) change({ time: time.value });
    else time.value = settings.time;
  });
  if (!settings.active) note(daily, t('Paused'));
  else if (!settings.brief) note(daily, t('Manual briefs are still available.'));
  else if (automatic) {
    if (localBriefTool(grants?.connection)) {
      note(daily, t('If the local tool cannot prepare its temporary files and sends nothing, it can try again after a minute.'));
      note(daily, t('If the local tool fails or times out, it can retry after you reconnect only if this device was offline when the request started or failed.'));
      note(daily, t('Sign-in errors, rate limits, stopped requests and invalid replies never trigger a retry.'));
    } else note(daily, t('After a network failure, the brief waits for you to reconnect.'));
    note(daily, t('Only one retry is allowed per day. Both attempts count toward the daily limit. Preparing the brief manually cancels the retry.'));
  }

  const resume = settings.active && settings.brief && automatic && briefs.skippedToday
    ? note(daily, t('Automatic briefs resume at the next scheduled time.')) : undefined;

  const follow = row();
  check(follow, t('Proactive questions · up to 5 a day'), followAllowed && settings.questions !== false, questions => {
    if (questions && !followAllowed) actions.consent();
    else change({ questions });
  }).disabled = !settings.active || bot.followUps.choice === undefined;

  const memory = row();
  memory.createEl('h4', { text: t('Memory') });
  const pending = grants?.memory && !bot.access(false);
  note(memory, pending ? t('Pending reconfirmation. Review access before editing memory.') :
    grants?.memory ? t('Approved memory') : t('Reading is off.'));
  if (pending) button(memory, t('Review access again'), actions.consent);
  note(memory, !grants?.autoMemory ? t('Automatic memory is off. Edits need your confirmation.')
    : settings.active ? t('Automatic memory is on. Up to five entries a day.') : t('Automatic memory is paused.'));
  button(memory, t('Change automatic memory'), actions.consent);
  button(memory, t('Open memory'), actions.memory);
  button(memory, t('Preview memory'), actions.consent);

  const logs = row();
  logs.createEl('h4', { text: t('Daily log') });
  note(logs, !grants?.log ? t('Reading is off.') : bot.memory.canOpen() ? t('Approved log facts') : t('Log reading is temporarily unavailable.'));
  note(logs, !grants?.journal ? t('Logging is off.') : bot.access(true) ? t('Logging is on.') : t('Logging is temporarily unavailable.'));
  button(logs, t('Preview log facts'), actions.consent);
  button(logs, t('Change logging'), actions.consent);

  const tagRow = row();
  const tag = tagRow.createEl('input', { attr: { 'aria-label': t('Assignment tag') } });
  tag.value = bot.delegate.tag;
  button(tagRow, t('Assignment tag'), () => {
    try { bot.delegate.rename(tag.value); tag.value = bot.delegate.tag; }
    catch { note(tagRow, t('Choose a valid tag different from Later.')); }
  });
  note(tagRow, t('Renaming only affects future assignments. Existing task lines stay unchanged.'));

  const usage = row();
  const amount = note(usage, t('Daily usage'));
  const details = usage.createDiv({ attr: { role: 'status' } });
  const select = usage.createEl('select', { attr: { 'aria-label': t('Daily background request limit') } });
  for (const limit of [20, 40, 60] as const) select.createEl('option', { text: String(limit), value: String(limit) });
  select.value = String(settings.limit);
  select.addEventListener('change', () => change({ limit: Number(select.value) as 20 | 40 | 60 }));
  const trial = bot.trial;
  const panel = trial && usage.createDiv({ attr: { role: 'status' } });
  let statsTicket = 0;
  async function refreshTrial() {
    if (!trial || !panel) return;
    const ticket = ++statsTicket;
    const summary = await trial.read().catch(() => null);
    if (ticket !== statsTicket) return;
    panel.empty();
    panel.createEl('strong', { text: t('Last 14 days · This device only') });
    if (!summary) {
      note(panel, summary === null ? t('Temporarily unavailable') : t('No activity recorded yet.'));
      return;
    }
    const { briefs: [ready, viewed], drafts: [made, opened, saved], steps: [shown, accepted, edited, rejected] } = summary;
    note(panel, t('Briefs · {ready} days prepared, {viewed} days opened', { ready, viewed }));
    note(panel, t('Drafts · {made} ready, {opened} opened, {saved} saved', { made, opened, saved }));
    note(panel, t('Next steps · {shown} shown, {accepted} accepted, {edited} changed, {rejected} declined',
      { shown, accepted, edited, rejected }));
    const [asked, handled, snoozed, ignored, unanswered] = summary.questions;
    note(panel, t('Proactive questions · {asked} shown, {handled} handled, {snoozed} snoozed, {ignored} ignored, {unanswered} unanswered',
      { asked, handled, snoozed, ignored, unanswered }));
  }
  // A late read must never replace a newer count or reset the user's other fields.
  let revision = 0;
  let day = briefs.usageDay;
  async function refreshUsage() {
    day = briefs.usageDay;
    void refreshTrial();
    const ticket = ++revision;
    if (resume) resume.hidden = !briefs.skippedToday;
    const result = await briefs.usage().catch(() => undefined);
    if (ticket !== revision) return;
    details.empty();
    if (!result) {
      amount.textContent = t('Usage unavailable');
      return;
    }
    amount.textContent = t('Daily usage · {used} of {limit} background requests', { used: result.used, limit: settings.limit });
    if (!result.used) return;
    if (result.tokens === undefined) {
      note(details, t('No token counts are available for today’s background requests.'));
      return;
    }
    note(details, t('Background tokens reported today · {tokens}', { tokens: result.tokens }));
    if (result.reported < result.used) note(details, t('Only reported tokens are included. Full counts are available for {reported} of {used} requests.',
      { reported: result.reported, used: result.used }));
  }
  // A paused scheduler has no clock watcher. Keep just this visible day's
  // local counter up to date, including after sleep or a time-zone change.
  const doc = body.ownerDocument;
  const win = doc?.defaultView;
  let midnight: number | undefined;
  function checkDay() {
    if (!win) return;
    if (day !== briefs.usageDay) void refreshUsage();
    const now = new Date();
    const next = new Date(now).setHours(24, 0, 0, 0);
    win.clearTimeout(midnight);
    midnight = win.setTimeout(checkDay, next - now.getTime());
  }
  trial?.changes.addEventListener('change', refreshTrial);
  win?.addEventListener('focus', refreshTrial);
  win?.addEventListener('focus', checkDay);
  doc?.addEventListener('visibilitychange', checkDay);
  checkDay();
  const services = [briefs, bot.piles, bot.delegate, bot.followUps];
  for (const service of services) service?.addEventListener?.('change', refreshUsage);
  briefs.addEventListener('usage', refreshUsage);
  void refreshUsage();
  note(body, t('Try “Move the brief to 09:00” or “Skip weekend briefs” in the main thread.'));
  return () => {
    revision++; statsTicket++;
    trial?.changes.removeEventListener('change', refreshTrial);
    win?.removeEventListener('focus', refreshTrial);
    win?.clearTimeout(midnight);
    win?.removeEventListener('focus', checkDay);
    doc?.removeEventListener('visibilitychange', checkDay);
    for (const service of services) service?.removeEventListener?.('change', refreshUsage);
    briefs.removeEventListener('usage', refreshUsage);
  };
}
