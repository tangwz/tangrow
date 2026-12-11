import test from 'node:test';
import assert from 'node:assert/strict';
import { dayKey, inFolder, previousDayKey, readSession, readSettings, recentDays, safeFolder, safeTitle, streak } from '../src/model';

test('paths reject traversal, hidden config, and absolute destinations', () => {
  for (const path of ['../notes', '/tmp/notes', '.obsidian/plugins', 'a/../b', 'a//b', 'C:/vault', 'notes/\u0000']) assert.throws(() => safeFolder(path));
  assert.equal(safeFolder('10-Life(Meta)\\Tangrow/'), '10-Life(Meta)/Tangrow');
  assert.equal(inFolder('20-Project-X/note.md', '20-Project'), false);
  assert.equal(inFolder('20-Project/one/note.md', '20-Project'), true);
});

test('note titles cannot escape their destination or break internal links', () => {
  for (const title of ['../escape', 'a/b', 'a\\b', '[[link]]', '.hidden', 'a#section', 'a\nname']) assert.throws(() => safeTitle(title));
  assert.equal(safeTitle(' A useful note.md '), 'A useful note');
});

test('settings migration ignores malformed data and does not reuse mutable defaults', () => {
  const settings = readSettings({ supportFolder: '../escape', focusMinutes: 0, habits: [{ id: 'one', name: 'Read' }, { id: 'one', name: 'Duplicate' }, { id: '../bad', name: 'Bad' }] });
  assert.equal(settings.supportFolder, '99-Tangrow');
  assert.equal(settings.focusMinutes, 25);
  assert.equal(settings.habits.length, 1);
  settings.habits.push({ id: 'two', name: 'Write' });
  assert.equal(readSettings(null).habits.length, 0);
  assert.equal(readSession({ id: '../bad' }), null);
});

test('new installations use a root companion folder while stored paths remain explicit', () => {
  assert.equal(readSettings(null).supportFolder, '99-Tangrow');
  assert.equal(readSettings({ supportFolder: '10-Life(Meta)/Tangrow' }).supportFolder, '10-Life(Meta)/Tangrow');
  assert.equal(readSettings({ supportFolder: 'Custom/Companion' }).supportFolder, 'Custom/Companion');
});

test('organizing preferences use boolean defaults and read explicit choices', () => {
  const preferences = ({ showComingSoon, prepareDailyReview }: ReturnType<typeof readSettings>) => ({ showComingSoon, prepareDailyReview });
  assert.deepEqual(preferences(readSettings({})), { showComingSoon: true, prepareDailyReview: false });
  assert.deepEqual(preferences(readSettings({ showComingSoon: false, prepareDailyReview: true })), { showComingSoon: false, prepareDailyReview: true });
  assert.deepEqual(preferences(readSettings({ showComingSoon: 'no', prepareDailyReview: 'yes' })), { showComingSoon: true, prepareDailyReview: false });
});

test('calendar days and streaks cross month boundaries and tolerate today pending', () => {
  const time = new Date(2026, 10, 1, 12).getTime();
  assert.deepEqual(recentDays(3, time), ['2026-10-30', '2026-10-31', '2026-11-01']);
  assert.equal(dayKey(time), '2026-11-01');
  assert.equal(streak(new Set(['2026-10-30', '2026-10-31']), time), 2);
  assert.equal(streak(new Set(['2026-10-30', '2026-10-31', '2026-11-01']), time), 3);
});

test('the day before is counted in calendar days, across months, years, leap days and daylight-saving changes', () => {
  assert.equal(previousDayKey('2026-03-09'), '2026-03-08');
  assert.equal(previousDayKey('2026-03-01'), '2026-02-28');
  assert.equal(previousDayKey('2028-03-01'), '2028-02-29');
  assert.equal(previousDayKey('2027-01-01'), '2026-12-31');
  assert.equal(previousDayKey('2026-11-02'), '2026-11-01');
});
