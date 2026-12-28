import { digest } from './chat';
import type { EngineHost } from './types';

export function projectNoteWithId(content: string, id: string, fields: Record<string, unknown> | null) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(id) || fields?.tangrow_id !== undefined) return;
  const line = 'tangrow_id: ' + id;
  if (fields) {
    const opening = /^---[ \t]*(\r?\n)/u.exec(content);
    if (!opening) return;
    return opening[0] + line + opening[1] + content.slice(opening[0].length);
  }
  if (/^\uFEFF|^\s*(?:---|\+\+\+|%YAML\b)|\r(?!\n)|\x00/u.test(content)) return;
  const ending = /\r?\n/u.exec(content)?.[0] ?? '\n';
  return ['---', line, '---', content].join(ending);
}

export interface ProjectIdUndo {
  current(): boolean;
  restore(valid: () => boolean): Promise<boolean>;
}

export function projectIdUndo(host: Pick<EngineHost, 'split' | 'readForWrite' | 'replace'>, path: string, id: string,
  before: string, after: string, current: () => boolean): ProjectIdUndo {
  const previous = digest(before);
  const assigned = digest(after);
  const offset = /^---[ \t]*\r?\n/u.exec(before)?.[0].length ?? 0;
  const size = after.length - before.length;
  return {
    current,
    async restore(valid) {
      const allowed = () => current() && valid();
      if (!allowed() || !host.readForWrite || size <= 0) return false;
      const { content, fromEditor } = await host.readForWrite(path);
      if (fromEditor || content === null || !allowed() || digest(content) !== assigned
        || host.split(content).fields?.tangrow_id !== id) return false;
      const original = content.slice(0, offset) + content.slice(offset + size);
      if (digest(original) !== previous || projectNoteWithId(original, id, host.split(original).fields) !== content) return false;
      if (!await host.replace(path, content, original, allowed)) return false;
      const disk = await host.readForWrite(path);
      return !disk.fromEditor && disk.content === original;
    }
  };
}
