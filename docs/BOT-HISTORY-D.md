# 第 35、48 项的零普通目录提问复验

> 历史验收记录。结果对应文中指定的产品提交和隔离环境。复跑请使用一次性检出和[固定脚本](https://github.com/tangwz/tangrow/tree/02beddb7286317cd7cb000d5f3e5570e8e8e7fc9/scripts)，不要连接个人库。

本目录只提供验收脚本。产品增量在 [#199](https://github.com/tangwz/tangrow/pull/199)，基线为 #189 e2c0b10。[旧探针](BOT-IDLE-D.md) 中的 bot-idle-scope.sh 只复现旧版空目录拒绝发送的路径，未点击新选项。

02beddb 的排除断言只检查逐轮消息正文。下方原始记录不能证明其他请求字段也没有排除内容。[后续脚本](../scripts/bot-history-native.mjs)在模型桩入口另存每次请求的完整序列化内容，同时核对系统提示词、消息和其他字段，并在回答后复查目录、记忆与日志授权。复验新候选时应指定适配的脚本提交并单独记录结果。

## 从历史产品检出运行

Linux、Node 22+、隔离 Obsidian 和独立显示器。以下命令在 e677565 的一次性检出根目录运行。按隔离环境调整 OBSIDIAN_BIN。无需把证据分支合入产品或复制文件到产品树。只使用可信检出和新构建的常规 owner 包。

```bash
set -eu
test "$(git rev-parse HEAD)" = e677565052f6e1fec82b17006a23648f93f9e687
git fetch --no-tags origin 02beddb7286317cd7cb000d5f3e5570e8e8e7fc9
evidence=$(git rev-parse FETCH_HEAD)
test "$evidence" = 02beddb7286317cd7cb000d5f3e5570e8e8e7fc9
echo "$evidence"
proof=$(mktemp -d)
git show "$evidence:scripts/bot-history-native.mjs" > "$proof/history.mjs"
test -s "$proof/history.mjs"
node --check "$proof/history.mjs"
npm ci
npm run build
sha256sum main.js
npm test
npm run build:owner
sha256sum main.js
OBSIDIAN_BIN=../native/app/opt/Obsidian/obsidian xvfb-run -a -s "-screen 0 1440x940x24 -nolisten tcp" node "$proof/history.mjs"
```

已有独立显示器时，保留 DISPLAY，最后一行可直接运行 `OBSIDIAN_BIN=../native/app/opt/Obsidian/obsidian node "$proof/history.mjs"`。如果已有 #194 的独立相邻工作树 matrixD，可改用 `node ../matrixD/scripts/bot-history-native.mjs`，仍需先导出 OBSIDIAN_BIN。脚本以当前目录读取候选构建，拒绝正式包，另建随机临时 HOME、配置和合成库，不接收用户库参数。进程结束后临时目录保留四张面板截图，路径见 Synthetic profile。深浅主题分别检查确认卡片及答案下方的日志日期，原始截图和宿主日志不入库。

## 判定与固定样本

本次复跑产品 `e677565052f6e1fec82b17006a23648f93f9e687`，Node 24.22.3，常规 owner SHA-256 为 `f07530b68e3b2b7682b6995adb879354ea34276d3c948abcfbbe2d53eca96f76`。该产品双构建成功、2114 项测试通过，正式包 SHA-256 为 `be68f2e75afd0f8d23628c5ca84d41e9623f8ea6a0c9f4bf75fe7b358d01901f`。新组合应另记产品 SHA、证据 SHA、两个包的哈希、测试总数和以下脚本输出。哈希仅用于追溯。

```text
{"requests":3,"messageCounts":[1,3,5],"distinctBotReads":2,"unchangedNotes":3,"logDate":"2026-12-16","grants":[]}
PASS history
```

- 建立时只勾记忆与日志读取。问「这周我答应了谁什么」，两种目录许可均禁用，没有历史按钮，取消前请求为 0。一次及长期授权另由候选产品 tests/bot-questions.test.ts 覆盖。
- 问「上周三我交给你什么」，未点限定按钮时请求仍为 0。点击后前台模型桩收到三轮消息，依次含规则摘要、日志日期检索结果、相应日志事实。尝试列任务、查项目及展开记忆全文均未取得普通任务、项目私有段落或日志自留区的哨兵。消息条数依次为 1、3、5，由本脚本的模型桩决定。
- 界面显示合成回答与 2026-12-16 的日志，普通目录仍为空。建立后 BotHost.read 去重路径严格等于指定记忆和日志，三篇 Markdown 逐字不变，无新增笔记。退出码为 0 且末行 PASS history 才算通过。
- 仅验证手动提问路径。真实 Linux 宿主、脚本操作、固定日期、合成历史、模型桩，自动调度被隔离。未验证次日自动写入、实体输入、真实模型、真实设备或用户数据。宿主自身联网检查被隔离时可能打印更新失败。
