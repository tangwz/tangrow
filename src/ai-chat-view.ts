// Rendering of conversation turns in the AI panel (docs/AI-WORKSPACE.md 4.2, 4.3). Answers are built from the
// safe Markdown subset with text nodes only; evidence opens the note at the quote without writing to it.

import type { ChatTurn } from './chat-conversation';
import { answerMarkdown, type AnswerBlock, type Evidence, type SentSummary } from './engine/chat';
import { parseSafeMarkdown, type Inline, type SafeBlock } from './engine/chat-markdown';
import type { SidebarUI } from './ui';

export interface ChatViewDeps {
  ui: SidebarUI;
  t(source: string, values?: Record<string, string | number>): string;
  /** Opens a note an answer linked to (only notes sent in that turn). */
  openNote(path: string, subpath: string | null): void;
  /** Opens a piece of evidence at its quote. */
  reveal(evidence: Evidence): void;
  copy(text: string): void;
  stop(turn: ChatTurn): void;
  resolveLink(link: string, from: string): string | null;
  /** Registers the element that shows a generating turn's elapsed time. */
  elapsed(turn: ChatTurn, element: HTMLElement): void;
  /** Blocks whose evidence list is open, by `turn:block:letter`; kept across re-renders. */
  open: Set<string>;
  rerender(): void;
  /**
   * The two fixed actions under an answer (docs/AI-WORKSPACE.md 4.5), never suggested by the model. Absent where they
   * do not apply; `disabled` while another request runs or the conversation can no longer continue.
   */
  organize?: { run(action: 'wiki-compile' | 'distill-cards'): void; disabled: boolean };
  /** Draws below the answer's actions (what an action could not work on, and how to go on). */
  after?(block: HTMLElement): void;
}

function seconds(ms: number): string { return `${Math.max(0, Math.round(ms / 1000))}s`; }

/** Elapsed generation time of a turn: from the request, not from the preview. */
export function turnElapsed(turn: ChatTurn, now: number): string {
  return seconds((turn.ended ?? now) - (turn.generating ?? turn.started));
}

/** Resolves a wikilink to a note sent in this turn, or null so it stays plain text. */
function sentResolver(sent: readonly SentSummary[], resolve: ChatViewDeps['resolveLink']): (target: string) => string | null {
  const paths = new Set(sent.map((source) => source.path));
  return (target) => {
    for (const source of sent) {
      const path = resolve(target, source.path);
      if (path && paths.has(path)) return path;
    }
    return null;
  };
}

type LinkDeps = Pick<ChatViewDeps, 'openNote'>;

function renderInlines(parent: HTMLElement, inlines: readonly Inline[], deps: LinkDeps): void {
  for (const node of inlines) {
    if (node.kind === 'text') parent.appendText ? parent.appendText(node.text) : parent.createSpan({ text: node.text });
    else if (node.kind === 'code') parent.createEl('code', { text: node.text });
    else if (node.kind === 'strong') renderInlines(parent.createEl('strong'), node.children, deps);
    else {
      const link = parent.createEl('a', { cls: 'internal-link tangrow-ai-answer-link', text: node.text, attr: { href: '#', title: node.path } });
      link.addEventListener('click', (event) => { event.preventDefault(); deps.openNote(node.path, node.subpath); });
    }
  }
}

function renderBlocks(parent: HTMLElement, blocks: readonly SafeBlock[], deps: LinkDeps): void {
  for (const block of blocks) {
    if (block.kind === 'paragraph') renderInlines(parent.createEl('p'), block.inlines, deps);
    else if (block.kind === 'code') parent.createEl('pre').createEl('code', { text: block.text });
    else if (block.kind === 'list') {
      const list = parent.createEl(block.ordered ? 'ol' : 'ul');
      for (const item of block.items) renderInlines(list.createEl('li'), item, deps);
    } else {
      const table = parent.createDiv({ cls: 'tangrow-ai-answer-table' }).createEl('table');
      const head = table.createEl('thead').createEl('tr');
      for (const cell of block.header) renderInlines(head.createEl('th'), cell, deps);
      const body = table.createEl('tbody');
      for (const row of block.rows) {
        const tr = body.createEl('tr');
        for (const cell of row) renderInlines(tr.createEl('td'), cell, deps);
      }
    }
  }
}

/**
 * Text from an agent this panel did not prompt itself (a Claudian workflow reply), in the same safe subset. No note
 * was sent with it, so every [[wikilink]] stays plain text; code blocks never reach Obsidian's Markdown processors,
 * so a `dataviewjs` block or a remote image in the reply is shown, not run or loaded.
 */
export function renderSafeReply(parent: HTMLElement, text: string): void {
  renderBlocks(parent, parseSafeMarkdown(text, () => null), { openNote: () => undefined });
}

function renderEvidence(parent: HTMLElement, turn: ChatTurn, index: number, block: AnswerBlock, deps: ChatViewDeps): void {
  const letters = [...new Set(block.evidence.map((entry) => entry.letter))];
  if (!letters.length) return;
  const marks = parent.createDiv({ cls: 'tangrow-ai-evidence-marks' });
  for (const letter of letters) {
    const key = `${turn.id}:${index}:${letter}`;
    const first = block.evidence.find((entry) => entry.letter === letter)!;
    const button = deps.ui.userButton(marks, `〔${letter}〕`, () => {
      if (deps.open.has(key)) deps.open.delete(key); else deps.open.add(key);
      deps.rerender();
    }, { level: 'text', cls: 'tangrow-ai-evidence-mark' });
    button.setAttribute('aria-label', deps.t('Evidence {letter} · {title}', { letter, title: first.title }));
    button.setAttribute('aria-expanded', String(deps.open.has(key)));
  }
  for (const letter of letters) {
    if (!deps.open.has(`${turn.id}:${index}:${letter}`)) continue;
    const list = parent.createDiv({ cls: 'tangrow-ai-evidence' });
    for (const entry of block.evidence.filter((item) => item.letter === letter)) {
      const row = list.createDiv({ cls: 'tangrow-ai-evidence-item' });
      row.createDiv({ cls: 'tangrow-ai-evidence-where', text: `〔${letter}〕 ${entry.title}${entry.section ? ` › ${entry.section}` : ''}`, attr: { title: entry.path } });
      row.createDiv({ cls: 'tangrow-ai-evidence-quote', text: entry.quote });
      deps.ui.button(row, 'Show in note', () => deps.reveal(entry), { level: 'text', icon: 'file-search', cls: 'tangrow-ai-evidence-open' });
    }
  }
}

/** One turn: the question, its sources, then the generating line, the outcome, or the answer with its evidence. */
export function renderChatTurn(feed: HTMLElement, turn: ChatTurn, deps: ChatViewDeps): void {
  const { t, ui } = deps;
  const block = feed.createDiv({ cls: 'tangrow-ai-turn' });
  block.setAttribute('data-state', turn.state);
  const question = block.createDiv({ cls: 'tangrow-ai-question' });
  question.createSpan({ cls: 'tangrow-ai-speaker', text: t('You') });
  question.createDiv({ cls: 'tangrow-ai-question-text', text: turn.question });
  if (turn.sent?.length) {
    block.createDiv({ cls: 'tangrow-ai-turn-sources tangrow-muted', text: t('Sources · {list}', {
      list: turn.sent.map((source) => `${source.letter} ${source.title}${source.passage ? ` (${t('selection')})` : ''}`).join(' · ')
    }) });
  }
  const status = (text: string, tone: string): HTMLElement => {
    const row = block.createDiv({ cls: 'tangrow-ai-step' });
    row.setAttribute('data-tone', tone);
    return row.createSpan({ text });
  };
  if (turn.state === 'preparing') { status(t('Choosing notes to send…'), 'active'); return; }
  if (turn.state === 'generating') {
    const line = block.createDiv({ cls: 'tangrow-ai-step tangrow-ai-generating', attr: { role: 'status' } });
    line.setAttribute('data-tone', 'active');
    const text = line.createSpan({ text: t('Generating · {elapsed}', { elapsed: turnElapsed(turn, Date.now()) }) });
    deps.elapsed(turn, text);
    ui.button(line, 'Stop', () => deps.stop(turn), { level: 'text', cls: 'tangrow-ai-stop', icon: 'square' });
    return;
  }
  if (turn.state === 'cancelled') { status(t('Cancelled. Nothing was sent.'), 'muted'); return; }
  if (turn.state === 'stopped') { status(t('Stopped. The provider may still bill this request.'), 'muted'); return; }
  if (turn.state === 'error') { status(turn.error ?? t('Tangrow could not complete this action.'), 'error'); return; }
  const answer = turn.answer;
  if (!answer) return;
  const body = block.createDiv({ cls: 'tangrow-ai-answer' });
  body.createSpan({ cls: 'tangrow-ai-speaker', text: 'AI' });
  const resolve = sentResolver(turn.sent ?? [], deps.resolveLink);
  answer.blocks.forEach((entry, index) => {
    const part = body.createDiv({ cls: 'tangrow-ai-answer-block' });
    renderBlocks(part, parseSafeMarkdown(entry.text, resolve), deps);
    renderEvidence(part, turn, index, entry, deps);
  });
  if (answer.dropped) {
    block.createEl('p', { cls: 'tangrow-muted tangrow-ai-note', text: t('{count} evidence entries were removed because they were not found in the sources sent.', { count: answer.dropped }) });
  }
  const actions = block.createDiv({ cls: 'tangrow-ai-proposal-actions' });
  ui.button(actions, 'Copy as Markdown', () => deps.copy(answerMarkdown(answer, t('Evidence'), resolve)), { level: 'text', icon: 'copy' });
  if (deps.organize) {
    const organize = deps.organize;
    ui.button(actions, 'Compile into the Wiki', () => organize.run('wiki-compile'), { level: 'text', icon: 'book-open', disabled: organize.disabled });
    ui.button(actions, 'Distill into cards', () => organize.run('distill-cards'), { level: 'text', icon: 'layers', disabled: organize.disabled });
  }
  deps.after?.(block);
}
