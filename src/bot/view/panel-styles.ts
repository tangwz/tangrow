export const panelStyles = `
.tangrow-bot-view .tangrow-bot-consent { font-size: var(--font-ui-small); }
.tangrow-bot-consent [hidden] { display: none !important; }
.tangrow-bot-consent .tangrow-bot-field { margin-top: 6px; min-width: 0; }
.tangrow-bot-view .tangrow-bot-consent .tangrow-bot-details { padding: 5px 8px; border-radius: var(--radius-s); }
.tangrow-bot-view .tangrow-bot-preview-sources .tangrow-bot-details { margin: 3px 0; padding-block: 2px; }
.tangrow-bot-consent summary { min-height: 24px; line-height: 1.6; }
.tangrow-bot-consent summary:focus-visible { outline: 2px solid var(--interactive-accent); outline-offset: 2px; }
.tangrow-bot-consent .tangrow-bot-actions { margin-top: 8px; }
.tangrow-bot-view .tangrow-bot-consent > .tangrow-bot-note { margin-block: 4px; }
@container (min-width: 250px) {
  .tangrow-bot-view .tangrow-bot-consent .tangrow-bot-actions { flex-direction: row; }
  .tangrow-bot-view .tangrow-bot-consent .tangrow-bot-action { flex: 1 1 90px; }
}
.tangrow-bot-view .tangrow-bot-suggestion > :first-child {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
.tangrow-bot-view .tangrow-bot-suggestion strong { min-width: 0; }
@container (min-width: 235px) {
  .tangrow-bot-view .tangrow-bot-suggestion .tangrow-bot-actions { flex-direction: row; }
  .tangrow-bot-view .tangrow-bot-suggestion .tangrow-bot-action { flex: 1 1 5em; }
}
.tangrow-bot-view button.tangrow-brief-original {
  display: block;
  padding-inline: 0;
  border: none;
  border-radius: var(--radius-s);
  text-align: start;
}
.tangrow-bot-view .tangrow-bot-card input[type="text"] { max-width: 100%; }
.tangrow-bot-view .tangrow-bot-log-retry:empty { display: none; }
.tangrow-bot-view .tangrow-bot-log-retry {
  max-height: 30%;
  overflow-y: auto;
  padding: 3px;
}
.tangrow-bot-view .tangrow-bot-memory-change {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  padding: 8px;
  margin-block: 8px;
  border-inline-start: 2px solid var(--interactive-accent);
  overflow-wrap: anywhere;
  user-select: text;
}
.tangrow-bot-view .tangrow-bot-memory-change :is(del, ins) { white-space: pre-wrap; }
.tangrow-bot-view .tangrow-bot-memory-change del { color: var(--text-muted); }
.tangrow-bot-view .tangrow-bot-memory-change ins { color: var(--text-normal); text-decoration: none; }
.tangrow-bot-view .tangrow-bot-start pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  padding: var(--size-4-2);
  background: var(--background-secondary);
}
`;
