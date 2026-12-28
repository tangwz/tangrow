# 主线拆小与上次日志 · 复验

> 历史验收记录。结果对应文中指定的产品提交和隔离环境。复跑请使用一次性检出和[固定脚本](https://github.com/tangwz/tangrow/tree/02beddb7286317cd7cb000d5f3e5570e8e8e7fc9/scripts)，不要连接个人库。

[产品 #197](https://github.com/tangwz/tangrow/pull/197) 的 `910398ff96911143031e39cba91d0a79299b9e36` 基于 #189 `1c161ce`，已含 #195。双构建和 2110 项测试通过。[CI](https://github.com/tangwz/tangrow/actions/runs/51941720159) 及[独立 GitHub Codex 复审](https://github.com/tangwz/tangrow/pull/197#issuecomment-8091971530)通过。本地 autoreview 在只读沙箱预检失败。

沿用[上轮复跑命令和环境](BOT-HOST-BOUNDARIES-D.md#复跑)，将[本轮脚本](https://github.com/tangwz/tangrow/blob/e0d7c76c42d0b8e07ea4d55a5360245dae3104e2/scripts/bot-owner-recheck.mjs)复制到 910398f 的 scripts/bot-owner-recheck.mjs 再运行。此脚本与上方 02beddb 中的文件相同，增加了实际点击检查。上轮命令末尾两项在本次应当退出 0。[48 项原生摘录](owner-receipt-footer-d.txt)按模式和参数查找。

| 场景 | 修复前 5b7f747 | 修复后 910398f |
| --- | --- | --- |
| breakdown strict | 主线切走再回没有撤销按钮 | 仅一条回执，显示总览位置、父行、降级提示。实点两次，恢复原内容，父行不变，回执移除。普通 breakdown 仍从任务详情撤销 |
| week | 周一简报缺上次日志日期 | 独立配置 B 周一重启，页底显示“上次的日志 · 01-02 · 打开”。点击打开 99-Tangrow/Bot 日志/2027-01-02.md，全库 Markdown 不变 |

首轮并行 46/48。journal 在收进动作后 400ms 未看到撤销确认按钮，edit deleteConflict 在记忆刷新前未找到输入控件。后者单跑还曾在修改落盘前读到旧值。补上等待实际控件、状态及文件内容的断言，复跑这两项与另外五项相关模式，在同一份所有者包上累计 48/48 通过。strict 和 week 除原有断言外还验证实际点击。不是一次连续无人值守通过。

常规所有者包 SHA-256 为 `3ebfd10c4c32b866e3247ab7381869b1610f68cf7e9b40940c941748ca6579c0`。正式包与上一轮逐字相同，SHA-256 为 `be68f2e75afd0f8d23628c5ca84d41e9623f8ea6a0c9f4bf75fe7b358d01901f`。回切后仍保留 50 条合成手工凭据和 Markdown，**两条 Bot 撤销凭据丢失**。

隔离 Linux Obsidian、两份临时配置、模型桩、控制日期、脚本操作。未测试真实同步、双设备、实体输入、付费模型或用户库。此轮仅核验日期入口与拆小回执，未对自动记忆内容和后续阶段功能给出验收结论。
