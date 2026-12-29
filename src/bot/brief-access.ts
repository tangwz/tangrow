// Only the desktop tools available to Bot can report a pre-launch file failure.
export function localBriefTool(connection?: string) {
  return connection === 'codex' || connection === 'claude-code' || connection === 'workbuddy';
}
