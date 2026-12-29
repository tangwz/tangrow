# Bot 首版组合复核 · e2c0b10

> 历史验收记录。结论只适用于文中标明的产品提交。复跑请在隔离检出中使用本页命令并记录候选版本的结果。可对照[原始验收脚本](https://github.com/tangwz/tangrow/tree/8e580c7a416ff0bd475627f5ca861f63874bfe7f/scripts)。
> e2c0b10 中列为缺失的 09、58 在 [310f24e](https://github.com/tangwz/tangrow/commit/310f24ea412b3931e4a43399d9c60eb0e1209aae) 已有相应路径。见[当前逐项结论与剩余差异](BOT-TRIAL-MATRIX.md#当前逐项结论)。以下保留原提交的实测结论。

[受测快照](https://github.com/tangwz/tangrow/commit/e2c0b10057c750eb968e457c5026c2c1915c3a2e) 来自 B 的 #189，[CI](https://github.com/tangwz/tangrow/actions/runs/51942265227/job/160595250909) 成功。与 D 的 #197 910398f 产品树均为 ca5aab9e41a708c3ce8024c7019cf56c1a5a5474。[D 的 48 项](https://github.com/tangwz/tangrow/blob/e0d7c76c42d0b8e07ea4d55a5360245dae3104e2/docs/BOT-RECEIPT-FOOTER-D.md) 和 [C 的上一轮 74 项](BOT-MATRIX-REFRESH.md) 单列，不加到本次通过数。

**首版 65 项，完整合成宿主 10、部分 52、未验证主场景 1、实现缺失 2。** 另 12 项延期。口径和历史来源见上轮逐项表。下方按 77 项原编号列出最新结论，历史链接保留原操作、步骤和各条缺口。标为「历史」的行只使用此前证据，不推定在 e2c0b10 上完成。完整仅指首版范围内列出的模拟路径，不能代表真实设备或任意模型输出。

## 同一包的结果

- 独立导出 e2c0b10，正式与常规 owner 双构建，2110 个测试无失败。F1–F3 及跨事件 mix 四项均通过。正式产物 SHA-256 与上次 1c161ce 相同。Linux Obsidian 1.16.2，合成临时库、模型桩、受控时钟。[22 个实际执行模式](owner-unified.txt) 有 21 个通过。每个模式只计一次，C 六段算一次。privacy 定位零目录时修正了测试脚本里的目录选择，最终先断言目录为零再查发送内容。
- **09 与 58 共用的 choice 仍失败。** 合成回复给了「用哪次示例？」及两个候选，详情没有快捷回答或「你来选」。用现有成果、继续修改不能表达让 Bot 代选。建议交办侧提供受限选项，保留明示用户输入与 Bot 代选来源，代选不得产生事实、偏好或自动扩权。该行为在产品决定 75、验收 09、58，未列入施工计划 §8。外发只备稿的解释、健康内容手动记住仍需独立验证。
- **36 的特定失败已修复，整行仍部分。** 实点主线唯一拆小撤销按钮两次，仅恢复一次，原任务行不变，回执清空。各类写入的所有提示、位置、七天边界及并发故障未全覆盖。
- **51 的跨周缺口已修复。** 周五同一文件保留两配置事实，周六新文件，周日不运行，周一实际点击上次日期打开 2027-01-02.md，Markdown 不变。56 的另一配置没有继承跟进，授权后获得现有记忆、日志、第一步和新跟进。只验同机两个独立配置，未验物理设备与离线并发同步。自动记忆的本机账本不能证明跨设备全局五条上限。
- **隐私和历史来源。** 零普通目录、既有记忆、两天日志、最新 62 条来源，三次手动简报分别验证两类获准、只准日志、全部排除。首次只发最新 60 条事实及获准记忆，排除记录小节、较老日志和普通正文。撤记忆后只发事实，再撤日志，两类标记和历史入口均消失，原文件保持不变。73 的搜索、交办、历史重发和所有重启组合仍为部分。48 还需明确普通目录为空时的主线历史问答路径，35 要求先选目录，未选不得发送。不能用简报权限或一个模拟回答绕过该限制。
- **回切风险未消失。** 同 SHA 正式包无 Bot 实例与命令。重启保存后 50 个合成手工凭据及 Markdown 保留，2 个 Bot 凭据未恢复。该模式通过指检测到既定行为。切回前应先撤销需恢复的改动。未验真实历史版本、原始模型答案、物理输入与读屏、全天待机或生产。42 个模型评分要点不是对原回答的打分。

## 复跑

在具有完整历史的 #192 当前证据检出中，准备 Node 24、Python 3、GNU tar、Bash 和绝对路径 OBSIDIAN_BIN。只运行可信提交。脚本执行指定提交中的 npm 脚本和模型桩，除下载依赖外不需要外部模型。普通 owner 产物逐字复制，#194 脚本固定 e0d7c76，另加 Linux 无头启动参数。各原生模式独立新建库。两组均要跑完，不能因第一组已知失败跳过补测。

~~~sh
set -euo pipefail
git fetch --no-tags origin 04c62f0ae483448228e40f76af5a44e0e8b83629 8e580c7a416ff0bd475627f5ca861f63874bfe7f 02beddb7286317cd7cb000d5f3e5570e8e8e7fc9 b537122ab33da6a29d686d948a60ac39b89b9bf2
qa="$PWD/scripts/owner-audit"
sha=e2c0b10057c750eb968e457c5026c2c1915c3a2e
out=$(bash "$qa/prepare.sh" "$sha")
echo "$out"
cd "$out"
bash "$qa/gates.sh"
bash "$qa/combine.sh"
export OBSIDIAN_BIN=/absolute/path/to/obsidian
status=0
bash "$qa/run-host.sh" core || status=1
bash "$qa/run-host.sh" supplement || status=1
exit "$status"
~~~

单个失败用 `node scripts/qa-choice.mjs`。历史全套改用 all，不能将 supplement 再相加。原 1c161ce 版本脚本可在 [34da290](https://github.com/tangwz/tangrow/tree/34da2903803dc5647e60251deedc9c134619bb23/scripts/owner-audit) 复跑。

## 77 项对照

| 项 | 最新分类 | 本轮模式或历史范围 |
|---|---|---|
| [01](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L774) | 部分 | journal |
| [02](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L775) | 部分 | reopen / privacy |
| [03](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L776) | 部分 | none |
| [04](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L777) | 部分 | 历史 · batch |
| [05](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L778) | 部分 | protect |
| [06](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L779) | 部分 | day |
| [07](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L780) | 部分 | journal |
| [08](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L781) | 部分 | 历史 · 回归 |
| [09](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L782) | 实现缺失 | choice 缺快捷回答 |
| [10](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L783) | 部分 | protect |
| [11](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L784) | 部分 | day |
| [12](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L785) | 部分 | tag / badges |
| [13](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L786) | 部分 | day |
| [14](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L787) | 部分 | day |
| [15](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L788) | 延期 | 以后都允许规则 |
| [16](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L789) | 延期 | 自动规则的例外 |
| [17](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L790) | 部分 | F1 / mix / switch |
| [18](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L791) | 部分 | breakdown strict |
| [19](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L792) | 部分 | journal |
| [20](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L793) | 部分 | prepare / day |
| [21](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L794) | 部分 | 历史 · 回归 |
| [22](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L795) | 延期 | 证据自动完成规则 |
| [23](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L796) | 延期 | 等别人催问 |
| [24](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L797) | 部分 | pile |
| [25](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L798) | 部分 | 历史 · 回归 |
| [26](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L799) | 部分 | 历史 · fileNote/fileTask/link |
| [27](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L800) | 延期 | 主题归类与体检 |
| [28](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L801) | 延期 | 主题页规则 |
| [29](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L802) | 延期 | 相关资料 |
| [30](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L803) | 部分 | 历史 · 旧宿主 |
| [31](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L804) | 部分 | privacy / brief / none |
| [32](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L805) | 部分 | 历史 · 旧宿主 |
| [33](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L806) | 延期 | 规则二次确认 |
| [34](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L807) | 延期 | 自动插链接 |
| [35](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L808) | 部分 | 历史 · 回归 |
| [36](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L809) | 部分 | breakdown strict 修复通过，其余入口见历史 |
| [37](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L810) | 完整合成宿主 | day / reopen / none |
| [38](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L811) | 未验证 | 历史 · 启动回归 |
| [39](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L812) | 部分 | day |
| [40](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L813) | 部分 | breakdown strict |
| [41](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L814) | 部分 | 历史 · later/complete |
| [42](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L815) | 部分 | day |
| [43](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L816) | 部分 | follow / breakdown strict |
| [44](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L817) | 部分 | 历史 · relay/today |
| [45](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L818) | 延期 | 收进后按规则完成 |
| [46](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L819) | 部分 | 历史 · append/tagWrite |
| [47](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L820) | 完整合成宿主 | journal / mix |
| [48](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L821) | 部分 | c / mix / privacy，零目录仅实测简报 |
| [49](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L822) | 部分 | 历史 · 回归 |
| [50](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L823) | 完整合成宿主 | logs / protect |
| [51](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L824) | 完整合成宿主 | week / peer 实点历史日期通过 |
| [52](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L825) | 部分 | 历史 · first |
| [53](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L826) | 部分 | c |
| [54](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L827) | 完整合成宿主 | protect / c |
| [55](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L828) | 部分 | 历史 · 回归 |
| [56](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L829) | 完整合成宿主 | week / peer |
| [57](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L830) | 完整合成宿主 | quota / mix |
| [58](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L831) | 实现缺失 | choice 缺代选入口，quota 验纯文本拒绝 |
| [59](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L832) | 完整合成宿主 | c / protect |
| [60](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L833) | 延期 | 建议任务 |
| [61](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L834) | 延期 | 答应别人的事 |
| [62](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L835) | 部分 | 历史 · 回归 |
| [63](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L836) | 部分 | 历史 · apply/single |
| [64](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L837) | 部分 | 历史 · 回归 |
| [65](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L838) | 完整合成宿主 | project / project conflict |
| [66](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L839) | 部分 | 历史 · 旧宿主 |
| [67](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L840) | 部分 | 历史 · 旧宿主 |
| [68](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L841) | 部分 | day |
| [69](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L842) | 部分 | 历史 · tagWrite/append |
| [70](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L843) | 部分 | 历史 · append |
| [71](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L844) | 部分 | tag / breakdown strict |
| [72](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L845) | 部分 | 历史 · none |
| [73](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L846) | 部分 | privacy / mix / F1，未穷尽问答和交办 |
| [74](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L847) | 完整合成宿主 | badges |
| [75](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L848) | 部分 | 历史 · 回归 |
| [76](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L849) | 部分 | 历史 · plan/due/snooze |
| [77](https://github.com/tangwz/tangrow/blob/e2c0b10057c750eb968e457c5026c2c1915c3a2e/docs/PERSONAL-AGENT.md#L850) | 部分 | 历史 · 旧宿主 |
