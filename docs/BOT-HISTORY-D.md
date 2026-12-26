# 第 35、48 项的零普通目录提问复验

本目录只提供验收脚本。产品增量在 [#199](https://github.com/tangwz/tangrow/pull/199)，基线为 #189 e2c0b10。[旧探针](BOT-IDLE-D.md) 中的 bot-idle-scope.sh 只复现旧版空目录拒绝发送的路径，未点击新选项。最终组合请用本页脚本复验。

## 从候选产品检出运行

Linux、Node 22+、隔离 Obsidian 和独立显示器。以下命令在待验收产品 SHA 的仓库根运行。将 OBSIDIAN_BIN 设为已安装的隔离测试程序路径。无需把证据分支合入产品或复制文件到产品树。只使用可信检出和新构建的常规 owner 包。

```bash
set -eu
git rev-parse HEAD
git fetch origin refs/pull/194/head
evidence=$(git rev-parse FETCH_HEAD)
echo "$evidence"
proof=$(mktemp -d)
git show "$evidence:scripts/bot-history-native.mjs" > "$proof/history.mjs"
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
