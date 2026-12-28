import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const single = 'sent.push(req.messages[0].content);';
const multiple = 'sent.push(req.messages.map(m=>m.content));';
const capture = 'sent.push(JSON.stringify({system:req.system,messages:req.messages}));';

for (const file of process.argv.slice(2)) {
  assert.match(file, /^scripts\/qa-[a-z-]+\.mjs$/u);
  let source = readFileSync(file, 'utf8');
  const marker = source.includes(single) ? single : multiple;
  assert.equal(source.split(marker).length, 2, 'Unexpected capture in ' + file);
  source = source.replace(marker, capture);
  if (file === 'scripts/qa-history.mjs') {
    const before = "const messages=await evaluate('return sent');";
    assert.ok(source.includes(before) && source.includes('JSON.stringify(messages),/HIDDEN'));
    source = source.replace(before, "const requests=await evaluate('return sent');\n    const messages=requests.map(entry=>JSON.parse(entry).messages.map(m=>m.content));")
      .replace('JSON.stringify(messages),/HIDDEN', 'JSON.stringify(requests),/HIDDEN');
  }
  assert.ok(!source.includes(single) && !source.includes(multiple));
  writeFileSync(file, source);
}
