import { TFile, type Vault } from 'obsidian';
import type { Settings } from '../types';
import { AGENT_CONTRACT_PATH, buildAgentContract } from './agent-contract';
import { revisionOfParts } from './revision';

function digest(value: unknown): string {
  const json = JSON.stringify(value);
  return revisionOfParts(null, json, json);
}

function generated(content: string): boolean {
  try {
    const record = JSON.parse(content) as Record<string, unknown> | null;
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
    const { tangrowManaged, ...contract } = record;
    return tangrowManaged === digest(contract);
  } catch { return false; }
}

/** Publishes a stable file that installed guides can locate after any directory setting changes. */
export class AgentContractFile {
  private pending = Promise.resolve<unknown>(undefined);

  constructor(private readonly vault: Vault, private readonly alive: () => boolean) {}

  sync(settings: Settings, create = false): Promise<boolean> {
    const contract = buildAgentContract(settings);
    const expected = `${JSON.stringify({ ...contract, tangrowManaged: digest(contract) }, null, 2)}\n`;
    const update = this.pending.then(async () => {
      if (!this.alive()) return false;
      const file = this.vault.getAbstractFileByPath(AGENT_CONTRACT_PATH);
      if (!file && create) {
        await this.vault.create(AGENT_CONTRACT_PATH, expected);
        return true;
      }
      if (!(file instanceof TFile)) return false;
      const atExportPath = () => this.alive() && file.path === AGENT_CONTRACT_PATH
        && this.vault.getAbstractFileByPath(AGENT_CONTRACT_PATH) === file;
      const current = await this.vault.read(file);
      if (!atExportPath() || !generated(current)) return false;
      if (current === expected) return true;
      const written = await this.vault.process(file, (latest) => atExportPath() && latest === current ? expected : latest);
      return written === expected;
    });
    this.pending = update.catch(() => undefined);
    return update;
  }
}
