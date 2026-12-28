# 自动记忆落盘和归属复验

> 历史验收记录。结果只对应文中指定的产品提交和隔离环境。复跑请使用一次性检出和[固定脚本](https://github.com/tangwz/tangrow/blob/02beddb7286317cd7cb000d5f3e5570e8e8e7fc9/scripts/bot-fact-durability.mjs)，不要连接个人库。后续修复的合成复验见[记忆与日期链](https://github.com/tangwz/tangrow/blob/8e580c7a416ff0bd475627f5ca861f63874bfe7f/docs/BOT-MEMORY-D158.md)。

#189 固定 `bcc95a9bc1f3a216e564f11c7cdc211a1aac22cb`。[CI](https://github.com/tangwz/tangrow/actions/runs/51946534628/job/160608664292) 成功，本地双构建成功，npm test 2123/2123。正式包 SHA-256 为 `be68f2e75afd0f8d23628c5ca84d41e9623f8ea6a0c9f4bf75fe7b358d01901f`。下表全部使用同一个常规 owner 产物 `0b6e81286d90411628a07c72a848360b33bd26ae9996e91510b062972472f221`。

[原生断言摘录](owner-bcc95a9-facts-d.txt)保留了 7 项通过和 6 项失败。

当时的脚本从产品的 bot-facts-native.mjs 提取隔离启动、建立许可和主线输入流程。每个模式新建合成库、配置和 Linux Obsidian 进程，使用模型桩、固定日期，隔离后台轮询。重启为关闭插件和进程，再用同一合成库和配置创建新进程。编辑器使用 MarkdownView，另由 Node 读取磁盘。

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

最后两项目标落盘失败对应[当时的审查意见](https://github.com/tangwz/tangrow/pull/189#discussion_r5060449579)。最初只拦截 view.save 时，Obsidian 自带延迟保存仍会写入，因此来源负例额外对单一合成日志模拟丢写，并断言撤权分支连显式保存也没有尝试。磁盘与缓冲区分别比较，不将编辑器未保存的新文本视为持久化。这里只模拟过期、额度和故障，未测试真实断电、用户库、实体输入、生产服务或真实模型。

## 同字节副本 · 再现 4 个失败

在 bcc95a9 上以真实 Obsidian 编辑器和 IndexedDB 验证 [#192 的 4 个合成调度窗口](https://github.com/tangwz/tangrow/blob/9ad0c54/docs/BOT-MEMORY-BCC.md)。在脚本限定的时机插入两次 editor.setValue，中间等待 90ms，不模拟版本值。正文先改成人工替换，再还原。全部四项均观察到 sameText、sameStat、generations 三个断言为真，分别要求编辑器与磁盘均为预期原文、ctime/mtime/大小不变、两次实际编辑代次变化。只在该合成记忆视图暂停延迟保存。未证明物理输入能稳定命中恰好相同的时刻。

| 模式 | bcc95a9 的实际结果 |
| --- | --- |
| copyUndo | 完成记录已保存、引擎尚未返回时替换，直接调用记忆页面撤销返回 true，删除了手工副本 |
| copyCorrect | 同一时机替换。让原凭据过期并保存后重启，新提问将副本从上午写作更改为晚上写作 |
| copyRetire | 同一时机替换，预先用手写内容填至接近栏目上限。清理、重启后下午开会挤掉了手工副本 |
| copyInverse | 正常记忆、改口，点击撤销该次改口。在逆向 replace 成功后且宿主方法尚未返回时替换。清理、重启后晚上写作覆盖了副本 |

这四个脚本都要求保护同字节手工副本，失败时保留严格的逐字比较，不把异常退出当作通过。直接撤销分支通过页面服务执行，改口与满节移出走主线输入。若后续实现改动了保存接口而未触发注入，应先验证上述三个时序断言，不能将未进测试窗口计作通过。

## 历史断言与后续复验

早期 aba7ad1 脚本引入目标模式时，调试页变量遮蔽了模式开关，已有来源与清理模式会被误路由到目标测试。02beddb 将调试页变量改名为 tab 并统一重跑。首轮来源和清理结果来自增加目标模式以前的独立脚本。

在 `copyCorrect`、`copyRetire` 和 `copyInverse` 中，02beddb 重启后只查日志是否含习惯事件，旧事件也能满足这一条件。上表记录的副本被改写来自记忆文件的逐字比较。[后续复验脚本](../scripts/bot-fact-durability.mjs)还会在重启后发送前后读取磁盘日志，要求保留原来源 ID 并恰好新增一个不同的 ID，再核对手工副本未变且没有新撤销凭据。历史计数不包含这些新增断言。

02beddb 的 `targetBlocked` 仅在编辑器里检查手写标记。后续脚本会留存提交前的完整未保存内容，要求失败返回时和读取回执后编辑器均逐字不变，磁盘保留原文件，主线没有“记下了”的卡片或撤销凭据。来源保存受阻和撤权时也核对缓冲区，保留已追加的来源事件。复验还检查每次请求均不含日志个人区的合成标记、重启后的实际授权和第二个进程关闭后的磁盘内容。

## 复跑

在 bcc95a9 的一次性独立检出根目录执行。Linux、Node 24、已安装 Obsidian。相对示例路径按隔离环境调整。准备失败即停止。进入场景循环后，逐项收集退出状态，任一项失败则整体返回非零。按历史结果，六项失败应保留，不作为当前产品的结论。复验其他候选时须同时指定待验产品和适配的脚本提交，另记产物散列与结果。

```bash
set -eu
test "$(git rev-parse HEAD)" = bcc95a9bc1f3a216e564f11c7cdc211a1aac22cb
driver=02beddb7286317cd7cb000d5f3e5570e8e8e7fc9
git fetch --no-tags origin "$driver"
test "$(git rev-parse FETCH_HEAD)" = "$driver"
script=$(mktemp scripts/durability-XXXXXX.mjs)
git show "$driver:scripts/bot-fact-durability.mjs" > "$script"
test -s "$script"
node --check "$script"
OBSIDIAN_BIN=$(realpath ../native/app/opt/Obsidian/obsidian)
test -x "$OBSIDIAN_BIN"
export OBSIDIAN_BIN
npm ci
npm run build:owner
sha256sum main.js
status=0
for m in saved blocked revoke aged quota manual device targetSaved targetBlocked copyUndo copyCorrect copyRetire copyInverse
do
  node "$script" "$m" || status=1
done
exit "$status"
```
