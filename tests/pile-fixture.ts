// Synthetic host only. In production admission and credentials belong to BotHost.
import type { App } from 'obsidian';
import { Pile, type Decision, type PileHost, type Prepared } from '../src/bot/pile';
import { prepareBackgroundProposal, type BackgroundHost } from '../src/engine/background-organize';
import { ObsidianEngineHost } from '../src/engine/obsidian-host';
import { revisionOf } from '../src/engine/revision';
import { EngineRuntime } from '../src/engine/runtime';

export async function fixture(app: App, plain = false) {
  let ids = 0;
  const id = () => 'pile-' + ++ids;
  const host: ObsidianEngineHost = new ObsidianEngineHost(app, record => runtime.saveRecord(record));
  const runtime: EngineRuntime = new EngineRuntime({ host, persist: async () => {}, canUse: () => true,
    device: () => 'fixture', now: Date.now, id, locale: () => 'en', notify() {} });
  const candidates = Array.from({ length: 6 }, (_, n) => 'Inbox/Idea ' + (n + 1) + '.md');
  if (plain) candidates.push('Inbox/Plain.md', 'Inbox/Another.md');
  const grant = { epoch: '1', connection: 'synthetic', folders: ['Inbox', 'Work'], exclusions: {},
    enabled: true, tasksAndProjects: true, tasks: ['distill-cards', 'para-file'] } as const;
  const adapter: BackgroundHost = {
    id, locale: 'en', current: () => grant, verifyNow() {}, async verify() {},
    exists: path => host.exists(path), resolveLink: (link, from) => host.resolveLink(link, from),
    async open(path) {
      const content = await host.read(path);
      if (!content) return null;
      const { body, fields } = host.split(content);
      return { path, fields, filteredBody: body, revision: revisionOf(host, content) };
    },
    async request(_connection, prompt, _signal, check) {
      check();
      const common = { confidence: 'high', reason: 'Example' };
      if (prompt.system.includes('distill permanent')) return {
        cards: ['Limits', 'Timing', 'Queues'].map(title => ({ ...common, title, body: 'An independent idea.' }))
      };
      return { items: candidates.map((path, index) => ({
        ...common, path, action: index >= 6 ? 'project' : index ? 'processed' : 'note',
        title: 'Budget', body: 'Draft text', destination: 'Work', project: 'Work/Launch.md'
      })) };
    }
  };
  const signal = new AbortController().signal;
  const prepared: Prepared[] = [
    await prepareBackgroundProposal({ task: 'para-file', candidates, inboxFolder: 'Inbox',
      destinations: [{ kind: 'project', folder: 'Work', notePath: 'Work/Launch.md', title: 'Launch' }],
      taskOverviewPath: '', avoidNames: () => [] }, adapter, signal),
    await prepareBackgroundProposal({ task: 'distill-cards', source: candidates[0]!, cardFolder: 'Cards' }, adapter, signal)
  ];
  runtime.load({ ...runtime.toJSON(), proposals: prepared.map(({ proposal, plan, hints }) => ({
    proposal, sources: plan.sources, hints, usage: null
  })) });
  const decisions: Decision[] = [];
  const undos: string[] = [];
  const bridge: PileHost = {
    available: proposalId => !!runtime.proposal(proposalId),
    async decide(decision) {
      decisions.push(decision);
      if (!decision.selected.length) return null;
      for (const { id, ...patch } of decision.edits) await runtime.edit(decision.proposalId, id, patch);
      return runtime.apply(decision.proposalId, new Set(decision.selected));
    },
    canUndo: key => !!runtime.changeSet(key) && !undos.includes(key),
    async undo(key) { undos.push(key); return runtime.undo(key); }
  };
  return { pile: new Pile(prepared, bridge), bridge, decisions, undos, host, prepared, runtime };
}
