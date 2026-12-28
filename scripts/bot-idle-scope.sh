#!/usr/bin/env bash
# Reuse the pinned product test's fixture verbatim. Never edit product tests.
set -eu
cd "$(dirname "$0")/.."
probe=$(mktemp scripts/scope-XXXXXX.ts)
trap 'unlink "$probe"' EXIT
sed '/^test(/,$d' tests/bot-background.test.ts >"$probe"
cat >>"$probe" <<'TS'
test('35/48 independent reads', async()=>{
  const {bot,host,sent,tick,reads}=await fixture();
  const requests: string[] = [];
  const request = host.request!;
  host.request = (...args) => {
    requests.push(JSON.stringify(args[1]));
    return request(...args);
  };
  assert.ok(await bot.confirm(await bot.review(),{connection:'custom',folders:[],memory:true,log:true}));
  reads.length=0;
  await tick();
  console.log('brief',sent.length,reads);
  assert.deepEqual([...new Set(reads)].sort(),['Helper/Bot 记忆.md','Helper/Bot 日志/2026-12-24.md'].sort());
  assert.equal(sent.length,1);
  assert.match(sent[0]!,/preference/);
  assert.match(sent[0]!,/event 8/);
  assert.equal(requests.length, 1);
  assert.doesNotMatch(requests[0]!,/secret|unrelated/);
  for(const goal of ['这周我答应了谁什么','上周三我交给你什么']){
    reads.length=0;
    const plan=await bot.questions.prepare({goal,thread:'main',selected:[]});
    assert.equal(plan.kind,'folders');
    await assert.rejects(bot.questions.send(plan,{folders:[],remember:false}));
    console.log(goal,plan.kind,'additional calls',sent.length-1,'reads',reads);
    assert.equal(sent.length,1);
    assert.equal(requests.length,1);
    assert.deepEqual(reads,[]);
  }
});
TS
node_modules/.bin/tsx --test "$probe"
