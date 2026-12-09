import { readFileSync, writeFileSync } from 'node:fs';
import { AGENT_PROPERTY_TABLE_MARKERS, renderAgentPropertyTable } from '../src/engine/agent-properties';

const document = new URL('../docs/ZETTELKASTEN.md', import.meta.url);
const [start, end] = AGENT_PROPERTY_TABLE_MARKERS;
const original = readFileSync(document, 'utf8');
const first = original.indexOf(start);
const last = original.indexOf(end);
if (first === -1 || last <= first) throw new Error('The generated property table markers are missing.');
const updated = `${original.slice(0, first)}${start}\n${renderAgentPropertyTable()}\n${original.slice(last)}`;
if (updated !== original) writeFileSync(document, updated);
