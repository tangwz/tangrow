import { CONNECTION_HEADINGS, type CardRelation } from '../knowledge-index';
import type { Settings } from '../types';
import { AGENT_PROPERTIES } from './agent-properties';
import {
  EXTERNAL_CHANGE_KINDS, EXTERNAL_CREATE_PROPERTIES, EXTERNAL_MAX_CHANGES, EXTERNAL_MAX_NOTES, EXTERNAL_MAX_SOURCES,
  EXTERNAL_NOTE_KINDS, EXTERNAL_PROPOSAL_VERSION, EXTERNAL_SET_PROPERTIES
} from './external-proposal';
import type { JsonSchema } from './providers/types';
import { CHANGE_KINDS, type Change, type ChangeKind, type Confidence } from './types';

export { AGENT_CONTRACT_PATH } from './agent-properties';

const text = { type: 'string' };
const nonempty = { ...text, minLength: 1 };
const id = { ...text, pattern: '^[A-Za-z0-9_-]{1,64}$', not: { enum: ['__proto__', 'constructor', 'prototype'] } };
const path = { ...nonempty, maxLength: 1024, pattern: '\\.[mM][dD]$', description: 'A vault-relative Markdown path with a .md extension.' };
const noteLink = { ...nonempty, description: 'One internal note link in Markdown or wikilink syntax.' };
const dateTime = { ...text, format: 'date-time' };
const heading = { ...nonempty, maxLength: 120, description: 'Plain one-line Markdown heading text without markup.' };
const relations = ['supports', 'challenges', 'extends', 'exemplifies', 'contrasts', 'related'] satisfies CardRelation[];
const confidence = ['high', 'medium', 'low'] satisfies Confidence[];
const common = {
  id, target: path, reason: text, sources: { type: 'array', maxItems: EXTERNAL_MAX_SOURCES, items: path }, confidence: { type: 'string', enum: confidence },
  dependsOn: id, requires: { type: 'array', items: id }
};

type PayloadKeys<Kind extends ChangeKind> = Exclude<keyof Extract<Change, { kind: Kind }>, keyof typeof common | 'kind' | 'projectConsent'>;
type Payloads = { [Kind in (typeof CHANGE_KINDS)[number]]: { properties: Record<PayloadKeys<Kind>, JsonSchema>; required: readonly PayloadKeys<Kind>[] } };

function propertyValue(key: string): JsonSchema {
  const definition = AGENT_PROPERTIES[key];
  if (!definition) throw new Error(`Missing collaboration property definition: ${key}`);
  return key === 'tangrow_sources' ? { ...definition.value, minItems: 1, maxItems: EXTERNAL_MAX_SOURCES } : definition.value;
}

const payloads: Payloads = {
  'create-note': {
    properties: {
      objectId: { ...id, readOnly: true, description: 'Assigned by Tangrow.' },
      fields: {
        type: 'object', additionalProperties: false,
        properties: Object.fromEntries([...EXTERNAL_CREATE_PROPERTIES].map((key) => [key, key === 'tangrow_kind'
          ? { type: 'string', enum: EXTERNAL_NOTE_KINDS, default: 'note' } : propertyValue(key)]))
      },
      body: text
    },
    required: ['fields', 'body']
  },
  'append-section': { properties: { heading, text: nonempty }, required: ['heading', 'text'] },
  'add-connection': {
    properties: {
      heading: { ...heading, description: 'Connection section title. Case-insensitive.', examples: [...CONNECTION_HEADINGS] },
      link: noteLink, relation: { type: 'string', enum: relations }, note: text
    },
    required: ['heading', 'link', 'relation', 'note']
  },
  'add-task': { properties: { text: { ...nonempty, pattern: '^[^\\r\\n]+$', description: 'One line of task text, without the checkbox marker.' } }, required: ['text'] },
  'update-managed-block': { properties: { content: text }, required: ['content'] },
  'set-property': {
    properties: {
      key: { type: 'string', enum: [...EXTERNAL_SET_PROPERTIES] },
      value: { description: 'The value schema is determined by the key.' },
      merge: { type: 'boolean', description: 'Add missing source links while keeping the existing order. Applies to tangrow_sources only.' }
    },
    required: ['key', 'value']
  },
  'mark-processed': { properties: { at: { ...dateTime, readOnly: true, description: 'Assigned by Tangrow.' } }, required: [] }
};

function changeSchema(kind: (typeof CHANGE_KINDS)[number]): JsonSchema {
  const payload = payloads[kind];
  return {
    type: 'object',
    required: ['id', 'kind', 'target', 'reason', 'sources', 'confidence', ...payload.required],
    properties: { ...common, kind: { const: kind }, ...payload.properties },
    ...(kind === 'set-property' ? {
      allOf: [...EXTERNAL_SET_PROPERTIES].map((key) => ({
        if: { properties: { key: { const: key } } },
        then: { properties: { value: propertyValue(key), ...(key === 'tangrow_sources' ? {} : { merge: { const: false } }) } }
      }))
    } : {})
  };
}

type ContractPathSettings = Readonly<Pick<Settings,
  'inboxFolder' | 'projectFolder' | 'areaFolder' | 'resourcesFolder' | 'archiveFolder' | 'cardFolder' | 'journalFolder' | 'supportFolder' | 'taskOverviewPath'
>>;

export function agentContractPaths(settings: ContractPathSettings): ContractPathSettings {
  const { inboxFolder, projectFolder, areaFolder, resourcesFolder, archiveFolder, cardFolder, journalFolder, supportFolder, taskOverviewPath } = settings;
  return { inboxFolder, projectFolder, areaFolder, resourcesFolder, archiveFolder, cardFolder, journalFolder, supportFolder, taskOverviewPath };
}

/** A read-only description of the current vault layout and supported proposal parameters. */
export function buildAgentContract(settings: ContractPathSettings) {
  const definitions = Object.fromEntries(CHANGE_KINDS.map((kind) => [kind, changeSchema(kind)]));
  const available = new Set<ChangeKind>(EXTERNAL_CHANGE_KINDS);
  const changes = Object.fromEntries(CHANGE_KINDS.map((kind) => [kind, {
    external: available.has(kind), schema: definitions[kind]
  }]));
  const inbox = `${settings.supportFolder}/proposals`;
  return structuredClone({
    version: 1,
    paths: agentContractPaths(settings),
    properties: AGENT_PROPERTIES,
    changes,
    proposal: {
      inbox, done: `${inbox}/done`,
      schema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $defs: definitions,
        type: 'object', required: ['id', 'source', 'taskVersion', 'changes'],
        properties: {
          id, source: { const: 'external' }, taskVersion: { const: EXTERNAL_PROPOSAL_VERSION },
          linkNotes: { type: 'array', maxItems: EXTERNAL_MAX_NOTES, items: path, description: 'Additional existing vault note paths for links.' },
          changes: { type: 'array', minItems: 1, maxItems: EXTERNAL_MAX_CHANGES, items: { oneOf: [...available].map((kind) => ({ $ref: `#/$defs/${kind}` })) } },
          taskId: { ...text, readOnly: true }, createdAt: { ...dateTime, readOnly: true },
          revisions: { type: 'object', readOnly: true, additionalProperties: { type: ['string', 'null'] } },
          dropped: { type: 'array', readOnly: true }
        }
      }
    }
  } as const);
}
