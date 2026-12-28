# 未建立 Bot 与零目录授权的独立复验

> 历史验收记录。结果对应文中指定的产品提交和隔离环境。复跑请使用一次性检出和[固定脚本](https://github.com/tangwz/tangrow/tree/02beddb7286317cd7cb000d5f3e5570e8e8e7fc9/scripts)，不要连接个人库。 后续入口见[历史查询专项复验](BOT-HISTORY-D.md)。

固定 #189 `e2c0b10057c750eb968e457c5026c2c1915c3a2e`。受测检出双构建成功，npm test 2110 项全过。这里的脚本和记录仅作验收用。

## 第 38 项

两个独立 Linux Obsidian 进程，各自新建临时 HOME、配置与合成库。启用插件后保持未建立，UTC 2026-12-25 07 时至次日 08 时按小时推动渲染进程 Date，共 26 个检查时刻。每步等待 650ms，真实定时器照常走，跨过一次 15 秒轮询间隔。打开笔记、新建任务笔记、改内容、重命名、开任务视图、触发焦点与可见性事件，跨日后开助手。受控模拟不代表实际全天待机。

| 产物 | SHA-256 | 结果 |
| --- | --- | --- |
| 常规所有者 | `3ebfd10c4c32b866e3247ab7381869b1610f68cf7e9b40940c941748ca6579c0` | PASS owner。可见建立入口，普通输入框实点发送，显示合成回答。卡片提炼先取消，再从发送预览确认，看到待确认提案、目标 Cards/知识.md、正文与应用和丢弃按钮。合计 2 次前台模型桩，取消未发，未应用前文件仍只有原笔记与改名的任务笔记。 |
| 正式 | `be68f2e75afd0f8d23628c5ca84d41e9623f8ea6a0c9f4bf75fe7b358d01901f` | PASS release。没有 Bot 对象，助手显示激活提示，未绕过授权。未做已激活正式包的普通会话与提炼 UI 对照。 |

启用前捕捉插件调用栈。所有者在本次样本共见 46 次 timeout、4 次 interval、34 次列笔记、8 次读、1 次打开数据库、3 次 put。正式包为 36、3、16、4、1、0，另有 1 次 setItem。总数随宿主刷新浮动。唯一含 Bot 源文件的栈是普通会话打开时 Obsidian 自身 requestActiveLeafEvents 经 setActiveLeaf、ensureSideLeaf 发起的 timeout，异步上层为 tab.ts 和 view/index.ts。无 Bot 自建计时器。启用后 BotHost 的 watch、index、request、read、databases、saveLocal 均 0 次，未见 Bot 本机键或数据库。tests/bot-dormant.test.ts 的启动对照另证仅多读一次建立标记，未新增副作用。宿主自身更新检查被隔离环境阻挡。

tests/bot-boundary.test.ts 扫描源代码导入和直接写库，tests/bot-bundle.test.ts 核对打包输入。脚本另按 esbuild 源文件标记扫描实测产物的引擎写入符号和直接写库引用，未命中。正式包仅含 absent.ts 占位，无 Bot 实现与入口文字。静态扫描覆盖已知写入引用，无法证明任意运行时反射。

## 第 35 与 48 项

独立合成夹具使用真实 Scheduler 和 prepareBrief，内存数据库和模型桩。授权记忆与日志、普通目录为空，1 次简报请求只读 Helper/Bot 记忆.md 与 Helper/Bot 日志/2026-12-24.md，含偏好和昨日事件，无普通正文及无关项目内容。随后分别在主线 prepare「这周我答应了谁什么」「上周三我交给你什么」，均返回 folders，空选择 send 均拒绝，新增正文读取和模型请求均为 0。

产品稿 docs/PERSONAL-AGENT.md 第 102、173 行将记忆和日志单列授权，第 676 行决定 41 与第 808 行要求无目录提问先选目录。src/bot/questions.ts 第 124、163–175 行对两个未指定来源的问题执行相同门槛。第 35 项首道门槛符合预期，一次与长期授权另见 tests/bot-questions.test.ts。第 821 行第 48 项的零普通目录简报可读，主线无法仅凭这两项授权回答并列日志日期。保留为部分验证，未放宽目录审批。本次未复验自动记忆落笔。

## 复跑

02beddb 的简报探针只检查首条消息正文，未建立场景只统计前台请求次数。后续的[简报探针](../scripts/bot-idle-scope.sh)和[未建立场景](../scripts/bot-idle-native.mjs)分别检查完整请求中的排除标记，并核对未选择的任务笔记改名后仍保留预期内容。这些新增断言不计入上方历史结果。

在上述受测 SHA 的一次性检出中复制上方固定的 02beddb 版本 scripts 下的 bot-idle-native.mjs 和 bot-idle-scope.sh。沿用 BOT-HOST-BOUNDARIES-D.md 的 Linux 隔离显示器与 OBSIDIAN_BIN，Node 22+。无外部模型、个人库、真实输入设备或授权凭据。

```sh
set -eu
test -s scripts/bot-idle-native.mjs
test -s scripts/bot-idle-scope.sh
node --check scripts/bot-idle-native.mjs
bash -n scripts/bot-idle-scope.sh
test -x "$OBSIDIAN_BIN"
export OBSIDIAN_BIN
npm ci
npm run build
cp main.js release.cjs
npm run build:owner
npm test
node scripts/bot-idle-native.mjs owner
node scripts/bot-idle-native.mjs release
bash scripts/bot-idle-scope.sh
```
