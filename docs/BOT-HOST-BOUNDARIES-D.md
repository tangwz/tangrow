# D 线宿主补测 · 交办、日志和版本回切

> 历史验收记录。结果对应文中指定的产品提交和隔离环境。复跑请使用一次性检出和[当时的固定脚本](https://github.com/tangwz/tangrow/blob/2352bf16e2cd00462283047b20381f9b5d277e14/scripts/bot-owner-recheck.mjs)，不要连接个人库。两条失败路径的后续复验见[主线撤销与日志](BOT-RECEIPT-FOOTER-D.md)。

受测 #189 为 `5b7f747adc0fd6e237dfc9a7a2cc4ba775342445`。已包含 #196，集成提交 cd336b3 的树与早先在 027bc6e 单独叠加 #196 的结果完全相同。仅把 #194 的复验脚本复制到独立检出，不需要合入测试分支。未更改正式版本号或产品代码。

双构建通过，受测源 npm test 2093 项通过。原生宿主 48 次独立场景执行，46 次通过，2 次明确失败。每种模式连同参数计一次，跨进程步骤不重复计数。[原生摘录](owner-host-boundaries-d.txt)以模式名定位。相同常规所有者包分批运行，调试中增加对异步面板和回执的等待后复跑相应场景，非一次连续运行。

## 交给集成线的两项失败

1. 第 36 项。运行 `breakdown strict`。三次调整计划日期后，从主线点“帮我拆小”，确认子任务。轮询后、切到成果再回会话依然看不到可点击的“撤销”。不带 strict 重跑，接下来 → 制定报告 → 撤销能恢复内容，原本不存在的任务总览保留为空文件。父行未改。src/bot/view/question.ts 的跟进区随 question 重绘，src/bot/view/follow-up.ts 中的拆小卡依附于该区。任务详情另有入口。未证明是单一函数引起。
2. 第 51 项。运行 `week`。周五两配置同库，周六产生新日志，周日未启动，周一重开配置 B 后“成果”只显示“打开今天的日志”。缺少产品方案第 206 行规定的“上次的日志 · 01-02”。任务截止日 12-24 不算日志日期。src/bot/view/brief.ts 的今日入口在第 63 行，未见最近历史日志的页底入口。此前的跨日断言均通过。

## 第 36 项仍为部分验收

| 按钮 | 实测 |
| --- | --- |
| 任务详情改计划、改截止、勾完成 | taskPlan、taskDue、taskDone 验目标、批准卡、日期或勾选、回执、撤销和手改后保留。另跑清除日期、移到以后、跟进、批量排期、项目完成 |
| 收进、加标签、新增交办 | failure 在确认撤销收进前手改成果，拒绝覆盖。tagWrite 与 append 对比取消前后全库、批准目标、交办详情回执、期限及原行手改冲突 |
| 接力排进今天、明天、完成及加为任务 | today、relay、finish、split 验审批和撤销。first 验简报第一步写入任务总览、取消、父任务未改和撤销。breakdown 与 split 在 7 天前 1ms、刚好 7 天、之后 1ms 分别为可撤、可撤、不可撤 |
| 卡片改写 | single 验取消编辑、实际写入、速记未变及单卡按钮撤销。cardConflict 验保留手改卡。apply 验整叠撤销 |
| 归位到新笔记、追加到任务总览、普通笔记关联项目 | fileNote、fileTask、link 确认预览说明、写入前全库不变，独立跳过与冲突。新笔记、任务均改写为测试值后检查实际目标。普通笔记原正文仍在，撤销逐字恢复 |
| 手动偏好 | journal、edit 验拒绝、新增、修改、删除、撤销及编辑和删除后保留手动追加行。未测试 C 的自动记忆 |

期限测试短暂切换实际回执的时钟，未等真实 7 天。拒绝比较 Markdown，不保证完全没有本地状态写入。部分回执只见于各自详情，未逐一证明主线长期可用。未逐个组合所有持久化故障、并发改名和期限后的按钮状态。未覆盖后续阶段入口。

## 第 50、51、56 项与降级

- logs 手改第一条日志后停止跟进，原行保留、新事实在后。关闭写日志后次日准备简报、手动记住偏好，均无新增日志。移除 Bot 后所有 Markdown 逐字不变。第 50 项中自动记忆的部分待 C 验收。
- week 使用同一临时库、两个独立应用配置和两份本地存储。A 轮询七个合成日，手动记偏好、点不用管。B 建立前展开记忆和日志预览，无请求、跟进记录数为零。授权后首个简报请求包含该偏好和一条先前日志事实，重新出现跟进与第一步建议。B 回答不用管。周五同篇保留 A 原行及两条简报、一条停止跟进。跨日另建，周一重启后周五文件未变，只有一节“记下的”，偏好仅一份。第 56 项覆盖这些行为，未用跟踪工具证明内部没有任何其他日志读取。
- switch 使用临时插件目录先后加载常规所有者包、同一提交的正式包、所有者包，均实际重启并保存设置。设置显示“切回旧正式版前请先撤销需要还原的 Bot 改动。旧版保存时可能丢失撤销记录。”手工桶由实际卡片回执复制成 50 条不同标识、路径及对应 chain 的合成凭据，不代表执行了 50 次真人操作。首次重启先核对所有者包读回 52 条。正式包无 Bot 实例或 Bot 命令，保存和切回后 50 条手工记录逐条相同，所有 Markdown 保持原样。**两条 Bot 凭据在正式包读取时被过滤，保存后回切不恢复**，对应 src/engine/runtime.ts 对缺少 allowTaskEdit 的宿主分支。未测试历史发行二进制。
- Linux Obsidian 1.16.2、Xvfb、合成时钟及模型响应、脚本 UI。未使用真实库、真实模型、真实设备同步、实体输入、全天待机或发布环境。后续统一候选另行复数。

## 复跑

在 5b7f747 的临时检出中，将上方固定的 `2352bf1` 脚本复制到 scripts/bot-owner-recheck.mjs。复跑后续记录时，按对应页面选择配套的产品和脚本提交。需要 Node 24、Xvfb 和已指定绝对路径的 OBSIDIAN_BIN。脚本自行创建库，不接收用户库路径。release.cjs 仅存放在临时检出，不提交、不部署。

~~~sh
set -eu
test -s scripts/bot-owner-recheck.mjs
node --check scripts/bot-owner-recheck.mjs
test -x "$OBSIDIAN_BIN"
export OBSIDIAN_BIN
npm ci
npm run build
cp main.js release.cjs
npm run build:owner
npm test
run_host() { xvfb-run -a node scripts/bot-owner-recheck.mjs "$@"; }
for m in append apply badges batch breakdown cardConflict clearDue clearPlan complete due edit failure fileNote fileTask finish first journal later link logs plan project relay single snooze split switch tagWrite taskDone taskDue taskPlan today
do run_host "$m"; done
for m in fileNote fileTask link; do run_host "$m" reject; done
for m in append edit fileNote fileTask link tagWrite taskDone taskDue taskPlan today
do run_host "$m" conflict; done
run_host edit deleteConflict
# Exercise both failures independently.
status=0
run_host breakdown strict || status=1
run_host week || status=1
exit "$status"
~~~
