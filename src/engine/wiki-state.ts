import type { Confidence } from './types';
import type { ProviderUsage } from './providers/types';
import { normalizePath } from './validate';

export interface WikiDestination {
  path: string;
  title: string;
  reason: string;
  confidence: Confidence;
  existing: boolean;
}

export interface WikiMaterialState {
  revision: string;
  destinations: WikiDestination[];
}

export interface WikiCursor {
  classificationCursor?: string;
  compileCursor?: string;
  preferClassification?: boolean;
}

export interface WikiState extends WikiCursor {
  materials: Record<string, WikiMaterialState>;
  usage: ProviderUsage;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function notePath(value: unknown): value is string {
  return typeof value === 'string' && /\.md$/iu.test(value) && normalizePath(value) === value
    && value.split('/').every((segment) => !segment.startsWith('.'));
}

function readDestination(value: unknown): WikiDestination | null {
  if (!object(value) || !notePath(value.path) || typeof value.title !== 'string' || !value.title.trim()
    || typeof value.reason !== 'string' || typeof value.existing !== 'boolean'
    || (value.confidence !== 'low' && value.confidence !== 'medium' && value.confidence !== 'high')) return null;
  return { path: value.path, title: value.title, reason: value.reason, confidence: value.confidence, existing: value.existing };
}

export function emptyWikiState(): WikiState {
  return { materials: {}, usage: { input: 0, output: 0 } };
}

export function readWikiState(value: unknown): WikiState {
  const state = emptyWikiState();
  if (!object(value)) return state;
  if (object(value.materials)) {
    for (const [path, entry] of Object.entries(value.materials)) {
      if (!notePath(path) || !object(entry) || typeof entry.revision !== 'string' || !entry.revision
        || !Array.isArray(entry.destinations) || !entry.destinations.length) continue;
      const destinations = entry.destinations.map(readDestination);
      if (destinations.some((destination) => destination === null)) continue;
      state.materials[path] = { revision: entry.revision, destinations: destinations as WikiDestination[] };
    }
  }
  if (object(value.usage)) {
    const count = (amount: unknown): number => typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? Math.floor(amount) : 0;
    state.usage = { input: count(value.usage.input), output: count(value.usage.output) };
  }
  if (notePath(value.classificationCursor)) state.classificationCursor = value.classificationCursor;
  if (notePath(value.compileCursor)) state.compileCursor = value.compileCursor;
  if (value.preferClassification === true) state.preferClassification = true;
  return state;
}
