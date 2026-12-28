# 自动记忆独立复核 · bcc95a9

> 历史验收记录。结论只适用于文中标明的产品提交。复跑请在隔离检出中使用本页命令并记录候选版本的结果。可对照[原始验收脚本](https://github.com/tangwz/tangrow/tree/8e580c7a416ff0bd475627f5ca861f63874bfe7f/scripts)。 后续修复的合成复验见[日期链和撤销](BOT-MEMORY-D158.md)。

[固定产品快照](https://github.com/tangwz/tangrow/commit/bcc95a9bc1f3a216e564f11c7cdc211a1aac22cb) 只读导出。仅跑代码和合成测试。**P2，写入与登记归属之间发生的手工副本仍可能被认领。** 涉及 36、50、53、54、57。54 暂列部分且存在失败。不能把[2618832 的宿主矩阵](BOT-MATRIX-CANDIDATE.md)迁移到此 SHA，也不能把本轮自动化计成原生通过。

## 复现与最小修复约束

1. 在真实 EngineRuntime 的 saveRecord 保存 done 后、port.submit 返回前，用合成文件替换「我习惯上午写作」再手工恢复相同正文。编辑代次从 0 变为 1 再变为 2，磁盘标记不变。未替换 submit。此时人工副本与写入结果字节完全一致，版本不同。
2. 预期保留人工副本。实际直接点撤销会删掉该行。另两个独立用例清空引擎回执再重启，同主题改口会覆盖该行，近满小节新输入会把该行当最旧自动行移出。
3. 另从已清理回执的原行改口，撤销此次改口。模拟 host.replace 写完逆向操作、返回前的同字节手工替换。重启再改口会覆盖手工恢复的原行。这次注入在宿主接口返回前，属于合成调度窗口。

[src/bot/facts.ts](https://github.com/tangwz/tangrow/blob/bcc95a9bc1f3a216e564f11c7cdc211a1aac22cb/src/bot/facts.ts#L181-L204) 在 submit 和 settle 后才获取版本，随后以预期正文建立证明。[逆向提交](https://github.com/tangwz/tangrow/blob/bcc95a9bc1f3a216e564f11c7cdc211a1aac22cb/src/bot/facts.ts#L267-L292) 同样事后取版本。建议正反两处在实际写入操作中绑定目标文件、编辑代次和本次写入结果，提交完成后核验是否仍一致。任何额外编辑或版本来源不明时不要认领该版、不要恢复前驱证明。只复读正文不能识别同字节副本。保留现有 7 天和 200 组撤销边界。此实验并未证明实体宿主必然出现指定时序。

## 通过的边界

- main.ts 的 persistSource 核对当前日志授权、精确文件正文和日期。ObsidianEngineHost.saveTask 核对同一文件对象、每个编辑器、输入法和实际磁盘内容。durable.fragment 用真实适配器及模拟宿主跑 9 个分支，两种成功，其余拒绝。未直接实例化完整插件。
- ownership.fragment 在保存来源期间分别撤销 journal、autoMemory、log、memory，以及拒绝、移动、保存异常、缺失版本。没有产生记忆变更。实际 pruneRuns 跑满七天与超一毫秒、201 组裁到 200。新改口可撤，清理掉的旧记录在页面和引擎两处均不能撤。容量压力用克隆的已完成回执，未执行 201 次真实写入。
- writing 和 done 两个持久化点模拟中断后各重启恢复两次，前者没有误写，后者记忆、来源与记下的记录都只出现一次。未穷尽数据库故障或实体断电。两个构建与 2,123 项回归、F1–F3 和 mix 四组通过。新增独立检测共 8 项，其中 4 过、4 失败。未使用真实模型、后台或用户库。

## 复跑

在 #192 证据检出根目录，使用 Node 24、Bash 和 Python 3。最后一步预期返回非零。重测后续修复时替换完整 SHA。只有临时目录写入附加测试。

~~~sh
set -eu
git fetch --no-tags origin 04c62f0ae483448228e40f76af5a44e0e8b83629 8e580c7a416ff0bd475627f5ca861f63874bfe7f 02beddb7286317cd7cb000d5f3e5570e8e8e7fc9 b537122ab33da6a29d686d948a60ac39b89b9bf2
qa="$PWD/scripts/owner-audit"
out=$(bash "$qa/prepare.sh" bcc95a9bc1f3a216e564f11c7cdc211a1aac22cb)
cd "$out"
bash "$qa/gates.sh"
bash "$qa/combine.sh"
bash "$qa/ownership.sh"
~~~
