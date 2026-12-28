# 自动记忆与日期链独立复核 · d1587d1

> 历史验收记录。结论只适用于文中标明的产品提交。复跑请在隔离检出中使用本页命令并记录候选版本的结果。可对照[原始验收脚本](https://github.com/tangwz/tangrow/tree/8e580c7a416ff0bd475627f5ca861f63874bfe7f/scripts)。

只读导出 [#189 d1587d192699829557be812d0f0915faad332744](https://github.com/tangwz/tangrow/commit/d1587d192699829557be812d0f0915faad332744)。[旧快照 P2](BOT-MEMORY-BCC.md) 的四个同字节场景在本次合成复核均已通过。36、50、53、54、57 的这些子项获得同 SHA 合成证据。[旧矩阵](BOT-MATRIX-CANDIDATE.md)的宿主结论仍限原 SHA。本次未运行 Obsidian、真实模型、实体双设备、全天或用户库，未重新判定全部 77 项。

|检测|结果|
|---|---|
|正式与 owner 构建、产品全套|两种构建成功，2,128 通过，0 跳过|
|#192 9ad0c54 原耐久性与归属|1 + 7 通过，包括来源日志、授权变更、写入中断、重载与回执清理|
|F1–F3|迁移无残留。简报和手写标签对照各发 1 次、含目标、预算 1，疑似指令各发 0 次、预算 0|
|组合 4 项|短日志重试与来源配对、撤权与移除、独立设备账本模拟、旧配置迁移均通过|
|加强复跑原四项|旧版 0/4，新版 4/4。与原检测重叠，不重复计数|
|日期链两项|旧版 0/2，新版 2/2|

## 检查命中

用[未改动的原夹具](https://github.com/tangwz/tangrow/blob/9ad0c546d59bafd2db88c128b995b115c4445710/scripts/owner-audit/ownership.fragment)在 bcc95a9 再跑，四次均失败于最终文件相等断言。正向三例在保存 done 时先替换再恢复，编辑代次必须到 2。逆向在 replace 返回前恢复同文，版本必须到 handwritten-copy。新版四例都到达这些断言，重启改口、容量移出及撤销后改口均保留手工副本。

新版 capture 对同文副本返回 undefined，原用例中的条件撤销会跳过。[加强夹具](../scripts/owner-audit/strict-copy.sh)强制从记忆页取得唯一回执，与引擎记录核对后调用 page.undo。旧版返回 true，新版返回 false 且逐字保留文件。此项补足原检测的空路径。

[日期链](../scripts/owner-audit/date-chain.fragment)用 EngineRuntime 真实提案和批准连续改期两次，撤销第一笔命中 skipped，按 main.ts 顺序映射回执，保留第二次日期。旧版此时已失联。新版在第七天边界第二笔仍可撤销，再过 1 ms 拒绝。另一路用 200 份独立 ID 的填充记录触发容量清理。两路均调用 pruneRuns 并重载，两个旧 ID 都被引擎拒绝，超期组也拒绝拆小撤销。勾选仍计 1，人工改成第三个日期不再认领。模拟时钟、内存文件与任务卡适配器只验证逻辑，未覆盖真实编辑器事件时序。

## 复跑

在固定验收脚本检出的根目录使用 Bash、Node 24、Python 3。prepare 只写临时目录，脚本显式运行附加检测。仅执行 npm test 不会覆盖附加检测。

~~~bash
set -eu
git fetch --no-tags origin 04c62f0ae483448228e40f76af5a44e0e8b83629 8e580c7a416ff0bd475627f5ca861f63874bfe7f 02beddb7286317cd7cb000d5f3e5570e8e8e7fc9 b537122ab33da6a29d686d948a60ac39b89b9bf2
qa="$PWD/scripts/owner-audit"
out=$(bash "$qa/prepare.sh" d1587d192699829557be812d0f0915faad332744)
(cd "$out" && bash "$qa/gates.sh" && bash "$qa/combine.sh" && bash "$qa/ownership.sh" && bash "$qa/strict-copy.sh" && bash "$qa/date-chain.sh")
old=$(bash "$qa/prepare.sh" bcc95a9bc1f3a216e564f11c7cdc211a1aac22cb)
for probe in ownership strict-copy date-chain; do
  (cd "$old" && bash "$qa/$probe.sh") || echo "Inspect the expected baseline failure in $probe"
done
~~~

本轮复用已安装依赖。正式 release.cjs 与 owner main.js 的本地 SHA-256 分别为 `6ccb45e5bbd0e400b0252efc51ddf3768ebdb9b6bf3f2877d4563923638fea23` 和 `ed34198a156869bddaf30eee6e4589b54d24439961f0a2ca88c832624f58340f`。
