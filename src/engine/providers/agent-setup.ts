import { AgentSetupBlocked } from './types';
import type { AgentHost } from './agents';

// Only transient failures preparing local files *before* any launch prove
// non-delivery. Do not infer this from generic provider, spawn or exit errors.
export function trackAgentSetup(host: AgentHost): AgentHost {
  let launched = false;
  function failed(error: unknown): never {
    if (!launched && error instanceof Error && 'code' in error && typeof error.code === 'string'
      && ['EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE'].includes(error.code)) {
      throw new AgentSetupBlocked('Local workspace temporarily unavailable.', { cause: error });
    }
    throw error;
  }
  return {
    locate: (...args) => host.locate(...args),
    async workspace() {
      const workspace = await host.workspace().catch(failed);
      return {
        path: workspace.path,
        write: (name, content) => workspace.write(name, content).catch(failed),
        dispose: () => workspace.dispose()
      };
    },
    run(request) {
      launched = true;
      return host.run(request);
    }
  };
}
