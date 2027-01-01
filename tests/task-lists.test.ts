import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTaskDisplay } from '../src/task-display';
import { dateInputValue, dragPlanDays, filterByTag, groupAreaTasks, groupProjectTasks, groupTaskList, planDateOfGroup, taskList, taskNavCounts, taskTagFacets, type TaskItem } from '../src/task-lists';

const today = new Date(2026, 11, 8, 23, 30);
let id = 0;
function item(label: string, options: Partial<TaskItem> = {}): TaskItem {
  id++;
  return { key: `k${id}`, path: options.path ?? 'Tasks.md', line: options.line ?? id, noteName: 'Tasks', modified: 0, status: ' ', label,
    pending: false, display: parseTaskDisplay(label), projects: [], areas: [], inSortScope: false, ...options };
}
const project = { path: '20-Project/Fog', name: 'Fog' };
const area = { path: '30-Area/Health', name: 'Health' };

test('each task lands in exactly one time list, with later first and dates before ownership', () => {
  const cases: Array<[TaskItem, string]> = [
    [item('Later even if overdue #以后 📅 2026-12-01'), 'later'],
    [item('Only a child of the later tag #以后/someday'), 'ready'],
    [item('Planned today ⏳ 2026-12-08'), 'today'],
    [item('Planned before ⏳ 2026-12-06'), 'today'],
    [item('Overdue 📅 2026-12-07'), 'today'],
    [item('Due today 📅 2026-12-08'), 'today'],
    [item('Planned tomorrow ⏳ 2026-12-09 📅 2026-12-08'), 'today'],
    [item('Planned later ⏳ 2026-12-09'), 'upcoming'],
    [item('Starts later 🛫 2026-12-20'), 'upcoming'],
    [item('Due later only 📅 2026-12-20', { inSortScope: true }), 'ready'],
    [item('New in the overview', { inSortScope: true }), 'unsorted'],
    [item('In an old note'), 'ready'],
    [item('Owned', { inSortScope: true, projects: [project] }), 'ready'],
    [item('Started already 🛫 2026-12-01', { inSortScope: true }), 'ready']
  ];
  for (const [task, list] of cases) assert.equal(taskList(task, today, '以后'), list, task.label);
  assert.equal(taskList(item('Tagged #LATER'), today, 'later'), 'later');
  assert.equal(taskList(item('No later tag configured #以后', { inSortScope: true }), today, ''), 'unsorted');
});

test('today groups overdue, planned and due tasks, with work in progress and priority first', () => {
  const groups = groupTaskList('today', [
    item('Due today 📅 2026-12-08'),
    item('Planned low 🔽 ⏳ 2026-12-08'),
    item('Planned high ⏫ ⏳ 2026-12-06'),
    item('Planned doing ⏳ 2026-12-08', { status: '/' }),
    item('Overdue and planned ⏳ 2026-12-08 📅 2026-12-07')
  ], today);
  assert.deepEqual(groups.map((group) => [group.id, group.items.map((entry) => entry.display.title)]), [
    ['overdue', ['Overdue and planned']],
    ['planned', ['Planned doing', 'Planned high', 'Planned low']],
    ['due', ['Due today']]
  ]);
});

test('coming up is grouped by day for two months, then by month', () => {
  const groups = groupTaskList('upcoming', [
    item('Far ⏳ 2027-03-02'), item('Start 🛫 2026-12-10'), item('Plan ⏳ 2026-12-09'), item('Same day ⏫ ⏳ 2026-12-09')
  ], today);
  assert.deepEqual(groups.map((group) => [group.id, group.items.map((entry) => entry.display.title)]), [
    ['day:2026-12-09', ['Same day', 'Plan']], ['day:2026-12-10', ['Start']], ['month:2027-03', ['Far']]
  ]);
});

test('ready groups by project, then area, then a collapsed group of other notes', () => {
  const groups = groupTaskList('ready', [
    item('Loose'), item('Area task', { areas: [area] }), item('Both', { projects: [project], areas: [area] }), item('Project task', { projects: [project] })
  ], today);
  assert.deepEqual(groups.map((group) => [group.id, group.items.map((entry) => entry.display.title), group.collapsed ?? false]), [
    ['project:20-Project/Fog', ['Both', 'Project task'], false], ['area:30-Area/Health', ['Area task'], false], ['other', ['Loose'], true]
  ]);
});

test('to sort shows the most recently written tasks first and later keeps note order', () => {
  const groups = groupTaskList('unsorted', [
    item('Old', { path: 'a.md', modified: 1, line: 1 }), item('New top', { path: 'b.md', modified: 5, line: 1 }), item('New bottom', { path: 'b.md', modified: 5, line: 9 })
  ], today);
  assert.deepEqual(groups[0]?.items.map((entry) => entry.display.title), ['New bottom', 'New top', 'Old']);
  assert.deepEqual(groupTaskList('later', [item('B', { path: 'b.md' }), item('A', { path: 'a.md' })], today)[0]?.items.map((entry) => entry.label), ['A', 'B']);
  assert.deepEqual(groupTaskList('later', [], today), []);
});

test('project and area lists keep detail rules and add served projects after the area itself', () => {
  const tasks = [item('Chapter', { path: '20-Project/Fog/Ch2.md', noteName: 'Ch2', projects: [project] }),
    item('Outline', { path: '20-Project/Fog/Fog.md', noteName: 'Fog', projects: [project] }), item('Checkup', { areas: [area] })];
  assert.deepEqual(groupProjectTasks(tasks.slice(0, 2)).map((group) => group.title), [{ name: 'Ch2' }, { name: 'Fog' }]);
  assert.deepEqual(groupAreaTasks(area, tasks, [project]).map((group) => [group.id, group.items.length]), [['area:30-Area/Health', 1], ['project:20-Project/Fog', 2]]);
});

test('an area list shows each task once, matching its count, so every row has its own key', () => {
  const second = { path: '20-Project/Atlas', name: 'Atlas' };
  const both = item('Plan route', { areas: [area], projects: [project] });
  const twoProjects = item('Shared step', { projects: [project, second] });
  const served = item('Pack', { projects: [project] });
  const groups = groupAreaTasks(area, [both, twoProjects, served], [project, second]);
  // Own tasks stay under the area; a task of two serving projects goes under the first by name.
  assert.deepEqual(groups.map((group) => [group.id, group.items.map((entry) => entry.label)]),
    [['area:30-Area/Health', ['Plan route']], ['project:20-Project/Atlas', ['Shared step']], ['project:20-Project/Fog', ['Pack']]]);
  const keys = groups.flatMap((group) => group.items.map((entry) => entry.key));
  assert.equal(new Set(keys).size, keys.length);
  const counts = taskNavCounts([both, twoProjects, served], [{ ...area, projects: [project, second] }], today, '以后');
  assert.equal(counts.get(`area:${area.path}`), keys.length);
});

test('tag facets aggregate one level at a time and never count the later tag itself', () => {
  const tasks = [item('A #写作/初稿 #写作/选题/AI'), item('B #写作'), item('C #读书'), item('D #以后')];
  assert.deepEqual(taskTagFacets(tasks, null, '以后').map((facet) => [facet.tag, facet.count, facet.hasChildren]), [['写作', 2, true], ['读书', 1, false]]);
  assert.deepEqual(taskTagFacets(tasks, '写作', '以后').map((facet) => [facet.tag, facet.count, facet.hasChildren]), [['写作/初稿', 1, false], ['写作/选题', 1, true]]);
  assert.deepEqual(filterByTag(tasks, '写作').map((entry) => entry.display.title), ['A', 'B']);
  assert.deepEqual(filterByTag(tasks, '写作/选题').map((entry) => entry.display.title), ['A']);
  assert.equal(filterByTag(tasks, null).length, 4);
});

test('child tags of the later tag stay filterable, since they do not put a task in Later', () => {
  const someday = item('E #以后/某天');
  assert.equal(taskList(someday, today, '以后'), 'ready');
  assert.deepEqual(taskTagFacets([someday, item('F #以后')], null, '以后').map((facet) => [facet.tag, facet.count, facet.hasChildren]), [['以后', 1, true]]);
  assert.deepEqual(taskTagFacets([someday], '以后', '以后').map((facet) => [facet.tag, facet.count]), [['以后/某天', 1]]);
  assert.deepEqual(filterByTag([someday], '以后/某天').map((entry) => entry.display.title), ['E']);
});

test('area counts include the tasks of projects serving the area, each task once', () => {
  const own = item('Walk', { areas: [area] });
  const both = item('Plan route', { areas: [area], projects: [project] });
  const served = item('Pack', { projects: [project] });
  const pending = item('', { pending: true, projects: [project] });
  const counts = taskNavCounts([own, both, served, pending], [{ ...area, projects: [project] }], today, '以后');
  assert.equal(counts.get(`area:${area.path}`), 3);
  assert.equal(counts.get(`project:${project.path}`), 2);
  assert.equal(counts.get('ready'), 3);
  // A project serving no listed area adds nothing to any area.
  assert.equal(taskNavCounts([served], [{ ...area, projects: [] }], today, '以后').get(`area:${area.path}`), undefined);
});

test('date inputs write only complete dates in range; a cleared field removes the date', () => {
  // Typing a year digit by digit passes through these values in Chromium; none may reach the note.
  for (const partial of ['0002-12-10', '0020-12-10', '0202-12-10', '3020-01-01']) assert.equal(dateInputValue(partial), undefined, partial);
  assert.equal(dateInputValue('2027-12-10'), '2027-12-10');
  assert.equal(dateInputValue('2026-02-30'), undefined);
  assert.equal(dateInputValue('2026-1-5'), undefined);
  assert.equal(dateInputValue(''), null);
  // Deleting only the year, month or day leaves an empty value with badInput set: the note keeps its date.
  assert.equal(dateInputValue('', true), undefined);
});

test('only Today and single days are dates to drop a task on', () => {
  assert.equal(planDateOfGroup('today', null, today), '2026-12-08');
  assert.equal(planDateOfGroup('today', 'planned', today), '2026-12-08');
  assert.equal(planDateOfGroup('upcoming', 'day:2026-12-10', today), '2026-12-10');
  for (const [list, group] of [['today', 'overdue'], ['today', 'due'], ['upcoming', null], ['upcoming', 'month:2027-03'],
    ['ready', 'other'], ['later', 'later'], ['unsorted', null], ['project:20-Project/Fog', 'day:2026-12-10']] as const) {
    assert.equal(planDateOfGroup(list, group, today), null, `${list} ${group}`);
  }
  assert.deepEqual(dragPlanDays(new Date(2026, 11, 28, 23, 30)),
    ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03', '2027-01-04']);
});
