interface BriefUndo {
  id: string;
  expired?: string;
  render: () => void;
}

const owners = new WeakMap<HTMLElement, BriefUndo>();

export function briefUndo(status?: HTMLElement) {
  return status && owners.get(status);
}

// Losing the receipt on rollover keeps the last action; showing another replaces it.
export function trackBriefUndo(status: HTMLElement, allowed: boolean, last: { id?: string } | undefined,
  render: () => void, expiryMessage: string) {
  if (!allowed || (last && !last.id)) owners.delete(status);
  else if (last?.id && owners.get(status)?.id !== last.id) {
    // Orca needs a fresh insertion if the next receipt expires with the same message.
    if (status.textContent === expiryMessage) status.textContent = '';
    owners.set(status, { id: last.id, render });
  }
  return owners.get(status)?.expired;
}
