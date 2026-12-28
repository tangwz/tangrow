# D 线复验 · #196

> 历史验收记录。结果只对应 #196 的指定提交和隔离环境。请在一次性检出中使用[当时的复验脚本](https://github.com/tangwz/tangrow/blob/f1b16b78841769218c8f57b11a4a79935bc988b6/scripts/bot-owner-recheck.mjs)，不要连接个人库。

[原始验收](BOT-OWNER-ACCEPTANCE-D.md)保留 #194 最初的两项失败。本轮在 [#196](https://github.com/tangwz/tangrow/pull/196) 的独立检出运行常规所有者包。#194 的 `9044abe` 所用脚本在 `f1b16b7` 改名为 `bot-owner-recheck.mjs`，文件内容相同，无需合入 #194。

- 受测源 `4a7f7aa800d8f723d413c45f8e14ffe7fdaa40ba`，基于 #189 `bfdee7140df94c831b8afa637eded7fec836852f`。与随后 #189 的 `027bc6e` 试合并无冲突，未执行合并。B 需要在最终组合上另跑。
- 双构建通过，npm test 2089 项通过。UTC、洛杉矶、上海分别 171、8、8。[CI](https://github.com/tangwz/tangrow/actions/runs/51938812086) 和 [GitHub Codex 复审](https://github.com/tangwz/tangrow/pull/196#issuecomment-8091495150)通过。本地 autoreview 只读沙箱预检未通过。
- Linux Obsidian 1.16.2、Xvfb、隔离临时配置、中文 UI、受控时钟和模型桩。只使用合成 Markdown，未用真实模型或个人库。没测物理输入、真实双设备、全天待机、同步冲突或正式部署。抽取的[原生记录](owner-recheck-d.txt)只保留断言相关行。
- 固定的常规 owner main.js SHA-256 为 `171ca9b7fa3edc60bccdfbcab5b73d7a3d72a6e80c3012a5aa277c3d6726361d`。按模式单独启动，迭代修正脚本后分批复跑，非一次连续无人值守。日志写入会引起索引重建，badges 在请求挂起时再次轮询本机跟进。day 在并行负载下出现一次磁盘已撤销、面板 400ms 尚未刷新的误报，改为等待撤销状态并同时核对磁盘。

## 第 74 与 47 项

在 bfdee71 复现成果未读仍为 1、跟进决定无日志、自动交回无日志。修复后原 14 个场景全部通过。交办三个分组同屏时，打开汇总材料的正文使成果 1 → 0，交办和状态栏均为 1。放行第二件后有两件交回和一件待决定，成果计数恢复为 1。单测另验其他窗口的旧快照、迟到标读和交回版本隔离。

当天共 11 条，自动交回 3 次，手动交回 1 次，停止跟进 1 次。未见测试正文标记。推迟和撤销提醒均比较全库 Markdown 不变。单测覆盖重复回答、重启重试复用同一事件、撤回授权后不投递。未对任意自由文本做形式证明。

## 第 36 项 · 仍为部分验收

取消逐次比较全库 Markdown，批准核对目标变更和可点击撤销，正常撤销核对目标恢复。conflict 另开新库，批准后手改目标，触发撤销后核对该文件逐字不变。期限只短暂替换回执判定的时钟。下表仅对应实际走过的入口。

| 模式 | 原生按钮及覆盖 | 期限与失败 |
| --- | --- | --- |
| plan、due、complete | 逾期跟进改计划、改截止、勾完成 | 7 天及 +1ms，三种手改 |
| clearPlan、clearDue、later | 任务详情清计划、清截止、移到以后 | 同上，三种手改 |
| batch、project | 两项排入今天、完成空项目 | 同上，两种手改 |
| relay、finish | 已收进成果排到明天、确认勾完成 | 同上，两种手改 |
| split、breakdown | 接力加为任务、改期三次后拆成两项，均核对父行不变。拆小从任务详情撤销 | 两种手改。第 7 天前 1ms 可撤，刚好 7 天和之后均不可。原先不存在的任务总览撤后保留空文件 |
| edit | 编辑及删除已有偏好，均取消、确认、撤销 | 两次核对 7 天及 +1ms，未测手改 |
| day、append、failure | 记住偏好、已有任务加标签、新增交办、收进成果 | 收进验期限和追加内容冲突。新增交办撤后核对新增内容消失 |
| reject、apply | 卡片及归位分别拒绝、接受及整叠撤销 | 最新一笔共享引擎回执验期限，未逐卡验冲突 |
| snooze | 推迟及撤销提醒 | 本地状态，不产生写入回执 |

当时共享引擎在刚满 7 天仍可撤，+1ms 不可。[#196 的 canUndo](https://github.com/tangwz/tangrow/blob/4a7f7aa800d8f723d413c45f8e14ffe7fdaa40ba/src/bot/split.ts) 使用严格小于，拆小组在刚满 7 天已不可撤。拆小批准后主线曾未显示撤销，实际从任务详情找到按钮。后续的[期限复验](BOT-HOST-BOUNDARIES-D.md)和[主线撤销复验](BOT-RECEIPT-FOOTER-D.md)另有记录。本轮未逐项覆盖同类按钮的所有入口、每个失败分支、自动记忆和后续阶段的引用等写入，不能关闭整个第 36 项。

## 历史断言与后续复验

对第 7 天前 1ms、刚满 7 天和之后 1ms，`split` 和 `breakdown` 的原始结果均为 `[true,false,false]`。下方固定脚本按此核对。产品 `5b7f747` 及其[后续复验脚本](../scripts/bot-owner-recheck.mjs)采用 `[true,true,false]`。

历史脚本只在部分场景核对排除内容，逾期跟进批准后只断言任务文件发生变化。后续脚本要求每个所有者进程结束前检查全部模型请求，按预期任务行逐字比较整个文件，改计划必须保留原截止日期。新增的任务归位场景还要验证旧总览原文保留、撤销后逐字恢复。原始通过数不包含这些加强的断言。

收进交办成果时，旧记录主要核对撤销后的内容。后续复验以加标签后的任务文件为准，先检查预览中的路径、正文、三个选项和任务差异，再核对收进后的完整文件。只允许移除交办标签并插入新成果链接，其他行、任务文字、日期和完成状态都要保留。链接应能解析到本次新建的笔记。正常撤销后检查原任务恢复、成果移出，手改冲突时检查可见提示与文件保护。接力改期和拆小也先做这项核对。

## 复跑

在 Linux 上准备上述 #196 提交的一次性检出、Node 24 和 Xvfb。预先将 OBSIDIAN_BIN 设为隔离 Obsidian 可执行文件的绝对路径。脚本只使用自己新建的空库。第二组单独验证手改冲突。

~~~sh
set -eu
test "$(git rev-parse HEAD)" = 4a7f7aa800d8f723d413c45f8e14ffe7fdaa40ba
driver=f1b16b78841769218c8f57b11a4a79935bc988b6
git fetch --no-tags origin "$driver"
test "$(git rev-parse FETCH_HEAD)" = "$driver"
script=$(mktemp scripts/recheck-XXXXXX.mjs)
git show "$driver:scripts/bot-owner-recheck.mjs" > "$script"
test -s "$script"
node --check "$script"
test -x "$OBSIDIAN_BIN"
export OBSIDIAN_BIN
npm ci
npm run build
npm test
npm run build:owner
sha256sum main.js
node scripts/bot-soak.mjs
for mode in none brief tag follow pile prepare reopen day reject apply failure peer badges journal edit append plan due complete snooze clearPlan clearDue later project relay finish split breakdown batch
do
  xvfb-run -a node "$script" "$mode"
done
for mode in plan due complete clearPlan clearDue later project relay finish split breakdown batch
do
  xvfb-run -a node "$script" "$mode" conflict
done
~~~
