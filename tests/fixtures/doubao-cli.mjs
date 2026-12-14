// Local ACP test double. No network, desktop app, login or filesystem access.
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('doubao 2.40.2');
} else if (args[0] === 'auth') {
  assert.deepEqual(args, ['auth', 'status']);
  console.log('Signed in');
} else {
  assert.deepEqual(args, ['acp', 'serve', '--permission-mode', 'default']);
  const sessionId = 'demo';
  const send = (value) => JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n';
  const chunk = (text) => send({
    method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } }
  });
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') {
      assert.equal(params.clientInfo.name, 'Tangrow');
      assert.ok(params.clientInfo.version);
      assert.deepEqual(params.clientCapabilities, {});
      process.stdout.write(send({ id, result: { protocolVersion: 1 } }));
    } else if (method === 'session/new') {
      assert.deepEqual(params.mcpServers, []);
      process.stdout.write(send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'available_commands_update' } } }));
      process.stdout.write(send({ id, result: {
        sessionId, modes: { currentModeId: 'default' }, configOptions: [{ id: '_permissions', currentValue: 'ask_always' }]
      } }));
    } else {
      assert.equal(method, 'session/prompt');
      assert.equal(params.sessionId, sessionId);
      const { input, schema } = JSON.parse(params.prompt[0].text.split('\n\n').at(-1));
      const response = schema.properties.ok ? { ok: true } : { title: input };
      const reply = JSON.stringify(response);
      const wire = chunk(reply.slice(0, 5)) + chunk(reply.slice(5)) + send({ id, result: { stopReason: 'end_turn' } });
      // Deliberately split a frame and put several frames in the next write.
      process.stdout.write(wire.slice(0, 13));
      setTimeout(() => process.stdout.write(wire.slice(13)), 15);
    }
  }
}
