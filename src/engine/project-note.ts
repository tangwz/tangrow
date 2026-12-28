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
