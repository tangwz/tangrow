# D 线复验 · #196

[原始验收](BOT-OWNER-ACCEPTANCE-D.md)保留 #194 最初的两项失败。本轮将此处的 scripts/bot-owner-recheck.mjs 复制到 [#196](https://github.com/tangwz/tangrow/pull/196) 的独立检出，运行常规所有者包。只取 #196 的产品改动，不需要合入 #194。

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

共享引擎在刚满 7 天仍可撤，+1ms 不可。拆小组在精确边界早 1ms 失效，见 src/bot/split.ts 的 canUndo。交由 B 与拆小负责人核对。拆小批准后主线曾未显示撤销，实际从任务详情找到按钮。各处确认前的说明、会话内长期可见回执还没全部证实。暂未逐项覆盖同类按钮的所有入口、每个失败分支、自动记忆和后续阶段的引用等写入，不能关闭整个第 36 项。

## 复跑

在 Linux 上准备独立检出，复制本脚本到其 scripts 目录并设 OBSIDIAN_BIN 为绝对路径。只接受脚本自己新建的空库。冲突模式仅适用于下列第二组。

~~~sh
set -e
npm ci
npm run build
npm test
npm run build:owner
node scripts/bot-soak.mjs
for mode in none brief tag follow pile prepare reopen day reject apply failure peer badges journal edit append plan due complete snooze clearPlan clearDue later project relay finish split breakdown batch
do
  xvfb-run -a node scripts/bot-owner-recheck.mjs "$mode"
done
for mode in plan due complete clearPlan clearDue later project relay finish split breakdown batch
do
  xvfb-run -a node scripts/bot-owner-recheck.mjs "$mode" conflict
done
~~~
