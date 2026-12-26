# 自动记忆落盘和归属复验

#189 固定 `bcc95a9bc1f3a216e564f11c7cdc211a1aac22cb`。[CI](https://github.com/tangwz/tangrow/actions/runs/51946534628/job/160608664292) 成功，本地双构建成功，npm test 2123/2123。正式包 SHA-256 为 `be68f2e75afd0f8d23628c5ca84d41e9623f8ea6a0c9f4bf75fe7b358d01901f`。下表全部使用同一个常规 owner 产物 `0b6e81286d90411628a07c72a848360b33bd26ae9996e91510b062972472f221`。

[脚本](../scripts/bot-fact-durability.mjs) 从产品的 bot-facts-native.mjs 提取隔离启动、建立许可和主线输入流程。每个模式新建合成库、配置和 Linux Obsidian 进程，使用模型桩、固定日期，隔离后台轮询。重启为关闭插件和进程，再用同一合成库和配置创建新进程。编辑器使用 MarkdownView，另由 Node 读取磁盘。

| 模式 | 结果与关键断言 |
|---|---|
| saved | 通过。编辑器存在手写修改与来源事件，显式保存 1 次。进入提交时磁盘与视图相同，重启后来源和手写行保留，记忆回执 1 条 |
| blocked | 通过。来源日志模拟保存不落盘，保存尝试 1 次，拒绝提交。内存里手写内容保留，磁盘日志与记忆逐字未变。重启无新记忆或回执 |
| revoke | 通过。在来源校验开始时通过 confirm 撤回自动记忆授权，保存尝试 0 次，提交 0 次，重启授权仍关闭。已在缓冲区追加的来源事件并未被删除 |
| aged | 通过。将原记录应用时间设到 8 天前，真实引擎保存后磁盘 changeSets 为 0。重启改口只换指定行，点击撤销逐字还原，旧撤销始终不可用 |
| quota | 通过。插入 200 组合成新交办回执后，实际持久化的记忆 changeSets 为 0、交办回执 200。重启、更正、单撤与旧撤销断言同上 |
| manual | 通过。手工重写再还原为相同字节，版本变化。过期清理、重启后新提问被理解为习惯并产生第二条来源事件，但不替换手工行，无新撤销 |
| device | 通过。同一库和记忆版本，重启前只换本地设备标识，过期清理后拒绝替换，无新撤销。未使用物理双设备 |
| targetSaved | **失败**。目标记忆有未保存手写修改，暂停独立自动保存，允许正常显式保存。submit 返回时保存调用 0、成功标志 true、磁盘尚无新增记忆、视图与磁盘不一致。已出现 1 条撤销凭据 |
| targetBlocked | **失败**。目标保存被阻断，仍返回成功并出现 1 条撤销凭据，原磁盘未改。两个目标场景均在首进程断言失败，未宣称已实测崩溃或重启丢失 |

后两项对应[新审查意见](https://github.com/tangwz/tangrow/pull/189#discussion_r5060449579)。建议修复后同一候选重跑全部九项。最初只拦截 view.save 时，Obsidian 自带延迟保存仍会写入，因此来源负例额外对单一合成日志模拟丢写，并断言撤权分支连显式保存也没有尝试。磁盘与缓冲区分别比较，不将编辑器未保存的新文本视为持久化。这里只模拟过期、额度和故障，未测试真实断电、用户库、实体输入、生产服务或真实模型。

## 复跑

在候选 SHA 的一次性独立检出根目录执行。Linux、Node 24、已安装 Obsidian。相对示例路径按隔离环境调整。

```bash
git rev-parse HEAD
git fetch origin refs/pull/194/head
git rev-parse FETCH_HEAD
git show FETCH_HEAD:scripts/bot-fact-durability.mjs > scripts/bot-fact-durability.mjs
npm ci && npm run build:owner
sha256sum main.js
export OBSIDIAN_BIN="$(realpath ../native/app/opt/Obsidian/obsidian)"
status=0
for m in saved blocked revoke aged quota manual device targetSaved targetBlocked
do
  node scripts/bot-fact-durability.mjs "$m" || status=1
done
exit "$status"
```
