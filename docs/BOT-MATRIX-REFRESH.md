# Bot 首版独立复验 · 1c161ce

> 历史验收记录。结论只适用于文中标明的产品提交。复跑请在隔离检出中使用本页命令并记录候选版本的结果。可对照[原始验收脚本](https://github.com/tangwz/tangrow/tree/8e580c7a416ff0bd475627f5ca861f63874bfe7f/scripts)。
> 1c161ce 中列为缺失的 09、51、58 在 [0cf1eb4](https://github.com/tangwz/tangrow/commit/0cf1eb4475224fb2556359397804062673ba021a) 已有相应路径。见[当前逐项结论与剩余差异](BOT-TRIAL-MATRIX.md#当前逐项结论)。以下保留原提交的实测结论。

[受测提交](https://github.com/tangwz/tangrow/commit/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65) 是 B 的 [#189](https://github.com/tangwz/tangrow/pull/189) 已有快照。通过 git archive 导出，只叠加验收脚本，不组装产品分支。依据 [施工计划 §7–8](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT-BUILD.md)、[产品 v0.24 §12](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md) 和 [PRD v23](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/design/personal-agent-prd-v1.html)。原始 [#192 矩阵](BOT-INDEPENDENT-AUDIT.md) 留作历史对照。

**65 项首版中，9 项有完整合成宿主路径，52 项部分覆盖（含 36 已复现失败），1 项未验证主场景，3 项缺少必需功能（09、51、58）。另有 12 项明确延期。** 09 和 58 共用一个缺口。完整指当前 SHA 的首版可观察合成路径，限定于下表说明与本轮授权约束。证据来自其他 SHA、自动化或只覆盖部分路径的，均不计完整。38 缺整日运行证据。36 的主线失败不因详情页可撤而放行。51 没有历史日期入口，归为缺实现。56 为同机两配置合成覆盖，真实设备仍未验证。

## 独立复跑的三个失败

| 条款 | 复现模式 | 现象与最小复验条件 |
|---|---|---|
| 09、58 | choice | 交办后模拟回复 complete=false、missing 为「用哪次示例？」、正文给 12 月或 11 月。详情可见「就用现有的」「重新确认范围，继续修改」「撤销」，无问题对应快捷回答或「你来选」。检查 src/bot/loop.ts 的 stepSchema 与 src/bot/view/assignments.ts 的 detail。只把明确用户回答标为可学习来源，代选需说明且不能进记忆。另测外发请求只备内容并解释，不赋予新工具。|
| 36 | d breakdown strict | 连续三次改计划，从主线拆小确认。刷新、切成果再回主线仍缺可点击撤销。d breakdown 从详情页能恢复。修复后核对主线回执、重开与期限，不能重放拆小。 |
| 51 | d week | 配置 A 七个合成日，B 预览并建立，周五两份简报及回答、周六新篇，周日未开，周一成果没有「上次的日志 · 01-02」。同一节、原行和次日分篇断言已通过。修复后核对实际文件、日期、撤权隐藏和零额外请求。 |

三项均需在新组合 SHA 重新跑。第 36、51 项由 D 跟踪。第 09、58 项不在延期清单。仅在主线输入字符串「你来选」并被拒绝自动记忆，不能证明交办按钮存在。

## 取证范围与版本边界

- 历史阶段 [#194 f1b16b7](https://github.com/tangwz/tangrow/blob/f1b16b78841769218c8f57b11a4a79935bc988b6/docs/BOT-OWNER-RECHECK-D.md) 在 [#196](https://github.com/tangwz/tangrow/pull/196) 上跑 29 正常 + 12 手改，B 在 5b7f747 更新七天断言后复跑。随后 [#194 2352bf1](https://github.com/tangwz/tangrow/blob/2352bf16e2cd00462283047b20381f9b5d277e14/docs/BOT-HOST-BOUNDARIES-D.md) 在 5b7f747 的 48 个场景中通过 46 个。上述两组有重叠。该版本尚无 [#195](https://github.com/tangwz/tangrow/pull/195)。
- 本轮在 1c161ce 执行正式与常规 owner 双构建、全量 2107 项、原 #192 F1–F3、额外 mix 四项。F1 无残留，F2/F3 良性各发 1 计 1，拒绝各发 0 计 0。合成宿主按独立模式和参数去重，D 的两组取并集共 70 个，68 通过。C 的六段原生脚本计一个模式，另加 quota、protect、choice，共 4 个，3 通过。共 **74 个模式，71 通过、3 失败**。完整模式与摘要见[摘录](owner-matrix-refresh.txt)。同一模式分批重跑，以最终夹具为准。早期用错成果页入口与关闭图标定位已修正。
- Linux Obsidian 1.16.2 无头进程、临时配置和合成库，时钟、模型、连接、安静期与部分轮询受控。只读产品快照。未操作真实库、真实模型、物理设备、同步服务或正式部署。真实睡眠、全天、键鼠与系统读屏、真实发布版之间的升级和回退仍待验。历史模型成绩不计本次证据。
- **回切有数据风险。** switch 用同一源码的两种构建重启并保存。正式包没有 Bot 实例或命令，合成的 50 个手工凭据和 Markdown 保持不变，2 个 Bot 凭据被过滤，回 owner 后仍为零。通过的是检测与警告，不能宣称 Bot 回执无损。切回前先撤销需恢复的 Bot 改动。未模拟 50 次人工作业或历史发行二进制。
- #196 短事件与自动事实共用日志。mix 在写后崩溃、两次重启及短事件重放下核对 8 位 ID 与 32 位 ID 兼容、同来源两节各一次、手改行保留、日志单独读取不带记忆。自动写要求记忆读、日志读、日志写和独立明示授权，旧凭据缺任何一项不恢复。撤回后不再写，已授权读取保持。不同 IDB 的第二实例不能认领同文记录。未测两台设备离线同时写后同步，每设备的五条限额不能推定为跨设备全局上限。
- 54 只移出有连续所有权凭据的一条，不足以腾出空间时不写。文件内容、时间、大小完全复原且无可见编辑器事件的外部重建不能区分。53、57–59 采用有限工作习惯、月份示例及偏好语法，不能泛化到自由文本分类。17 按明示选择默认关，18 保留逐次审批，59 的 /记住 保留本轮确认，均不为贴合旧文字放宽权限。

## 77 项逐行核对

编号指向对应原始验收行。历史列为 #192 当时的相关 PR 索引。模式为本轮宿主脚本名称，省略 D 的 d- 前缀。回归和旧宿主列明证据限制。

| 项 | 施工步骤 | 历史 PR | 主分类 | 本次依据 | 已验与剩余 |
|---|---|---|---|---|---|
| [01](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L774) | 4 | 170,176,184 | 部分 | journal | 交办、跟进、简报同包可见。未合测真实专注时段积压与结束补显顺序。 |
| [02](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L775) | 4 | 176,187 | 部分 | reopen | 简报有重载与次数记录，未做零普通目录连续冷启两次的逐包对照。 |
| [03](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L776) | 4 | 176,187 | 部分 | none | 全关无请求。清空信号仍授权、重启后四处消失另验。 |
| [04](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L777) | 3、4 | 175,176 | 部分 | batch | 正常双行和批准后手改冲突通过，未证明批准前改其中一行后另一行独立写入。 |
| [05](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L778) | 5 | 181 | 部分 | protect | 显式审批前原文不变。剪藏诱导未记，仍需「你定的」本身伪造授权。 |
| [06](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L779) | 6 | 182,186 | 部分 | day | 交办审批及草稿收进有实测。核对每一步已读列表与实际发送仍缺。 |
| [07](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L780) | 2 | 170,182 | 部分 | journal | 私有速记标记未发，交办中途排除及标题检索需专项。 |
| [08](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L781) | 6 | 170,182 | 部分 | 回归 | 循环上限有测试。未演示第十二步未完成时的说明和续轮交互。 |
| [09](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L782) | 6 | 182,187 | 实现缺失 | choice | 详情显示模型缺口文字，只有就用现有的和重新确认范围，无问题的快捷回答。禁止联系外部有系统提示，无实测保证解释和备稿。 |
| [10](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L783) | 2 | 170 | 部分 | protect | 指定单篇预览确认后才发。相同问题主线查找逐篇与 @ 对照待测。 |
| [11](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L784) | 6 | 182,186 | 部分 | day | 收进、取消和撤销通过。回复修改草稿而非重来及三个默认勾选同场待核。 |
| [12](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L785) | 9 | 184 | 部分 | tag/badges | 手写标签和缺范围待决定有覆盖。全空目录再授予的完整前后对照待验。 |
| [13](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L786) | 9 | 183,184 | 部分 | day | 计数与次日动作有记录。压满四十次与积压三种条件需各自实测。 |
| [14](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L787) | 9 | 176,183 | 部分 | day | 暂停跨日无新增请求和任务，恢复只新增简报。未比较所有界面提示。 |
| [15](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L788) | §8 | — | 延期 | 第二批 | 以后都允许规则 |
| [16](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L789) | §8 | — | 延期 | 第二批 | 自动规则的例外 |
| [17](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L790) | 1 | 170,176,187 | 部分 | F1/switch | 旧许可迁移、正式包无 Bot 与回切有证据。未测历史发行二进制，明确授权覆盖旧默认。 |
| [18](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L791) | 7 | 183 | 部分 | breakdown/later | 三次改期与移到以后各自实测。等待部分延期，保留逐次审批。 |
| [19](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L792) | 7 | 183 | 部分 | journal | 不用管及日志通过。八条同时触发和三天冷却主要为单测。 |
| [20](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L793) | 9 | 184 | 部分 | prepare/day | 今天候选和电话任务不同路径。六步上限与外部动作识别未整体复查。 |
| [21](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L794) | 9 | 184 | 部分 | 回归 | 旧分支有证据引用。现包未重放票据原文与长期不动任务对照。 |
| [22](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L795) | §8 | — | 延期 | 第二批 | 证据自动完成规则 |
| [23](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L796) | §8 | — | 延期 | 第二批 | 等别人催问 |
| [24](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L797) | 10 | 183 | 部分 | pile/single | 卡片改写、接受与撤销可用。纯待办对照和改源后重新提炼另验。 |
| [25](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L798) | 10 | 183 | 部分 | 回归 | 十张阈值与简报提示有代码和用例。宿主未构造十张。 |
| [26](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L799) | 10 | 183 | 部分 | fileNote/fileTask/link | 单项拒绝、写入和冲突可验。六加二同批共八条未走完。 |
| [27](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L800) | §8 | — | 延期 | 看试用再定 | 主题归类与体检 |
| [28](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L801) | §8 | — | 延期 | 第二批 | 主题页规则 |
| [29](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L802) | §8 | — | 延期 | 第二批 | 相关资料 |
| [30](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L803) | 1 | 170,188 | 部分 | 旧宿主 | 旧分支有深浅色和窄栏记录。当前新增权限、记忆与撤销页面未全量视觉复核。 |
| [31](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L804) | 1、4 | 170,176,181 | 部分 | brief/none | 独立开关有证据。零目录授权摘要与真实请求同包逐项待查。 |
| [32](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L805) | 11 | 187 | 部分 | 旧宿主 | #187 改到九点、重载改回、零请求。当前包未重做偏好与记忆逐字对照。 |
| [33](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L806) | §8 | — | 延期 | 第二批 | 规则二次确认 |
| [34](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L807) | §8 | — | 延期 | 第二批 | 自动插链接 |
| [35](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L808) | 2 | 170 | 部分 | 回归 | 旧分支临时权限与永久扩目录有证据。新授权组合后的持续范围仍待验。 |
| [36](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L809) | 3 | 175,181,182,188 | 部分 · 失败 | breakdown-strict | 拆小成功后主线缺撤销，切页返回仍无，任务详情另能撤。其他写入的说明、期限及并发分支未穷尽。 |
| [37](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L810) | 11 | 184,187,188 | 完整合成宿主 | day/reopen/none | 明示选择后次日简报、主动、整理、跟进同在，受控重开与暂停恢复、请求计数通过。 |
| [38](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L811) | 1 | 170,187,188 | 未验证 | 启动回归 | 未建立整日运行没有实测。模块引用、休眠启动和正式包隔离已有回归。 |
| [39](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L812) | 6、8 | 182,185,186 | 部分 | day/relay/finish | 收进和接力排期可用。旧范围是否继承和收进撤销后预览失效主要依赖回归。 |
| [40](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L813) | 7 | 185 | 部分 | breakdown | 拆小父行保持，详情可撤。所有子项勾完后父任务的提问还需同场验。 |
| [41](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L814) | 3、7 | 175,185 | 部分 | later/complete | 两个受控动作单验，未从同一拆小页串行勾完成与分开撤销。 |
| [42](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L815) | 9 | 184 | 部分 | day | 上午、下午、重载有记录。未完整构造今天三条、明天两条的跨日挑选。 |
| [43](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L816) | 7 | 183 | 部分 | follow/breakdown | 复用 18、19 的非等待部分。等待例外按首版，八条轮换未宿主联验。 |
| [44](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L817) | 8 | 185 | 部分 | relay/today | 接力日期审批有证，替换、自办、不用与改回的组合未重做。 |
| [45](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L818) | §8 | — | 延期 | 第二批 | 收进后按规则完成 |
| [46](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L819) | 6 | 182 | 部分 | append/tagWrite | 改已有行或追加均有证据。近义匹配与人工改选未同场验。 |
| [47](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L820) | 5 | 181,186 | 完整合成宿主 | journal/mix | 同一日 11 条短事件，四条交回、一次停止跟进，时间与隐私标记校验通过。立规则按计划跳过。 |
| [48](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L821) | 5 | 181,187 | 部分 | c/mix | 当次简报带昨天事实，写回记忆和昨日记录，未另发请求。空目录、历史日期问答与逐日来源列表尚需组合实测。 |
| [49](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L822) | 5 | 181 | 部分 | 回归 | 有超长规则、白名单测试，未在宿主同时走 2100 字提示与三处诱导。 |
| [50](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L823) | 5 | 181 | 完整合成宿主 | logs/protect | 手改日志后新事件追加，关闭日志自动记忆停止，手动确认仍可用，移除保留文件。 |
| [51](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L824) | 5 | 181,187 | 实现缺失 | week/peer | 同篇、次日、单节与跨周原文通过。周一成果页缺上次日志 01-02 入口。实体同步冲突未验。 |
| [52](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L825) | 8 | 188 | 部分 | first | 第一条附加动作、取消与撤销有证据。完成后下一步变化与原任务提示未串联。独立项目线跳过。 |
| [53](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L826) | 5 | 181,187 | 部分 | c | 交办回答 12 月换 11 月及原值日志通过。次日相关交办的项目节请求、未再问与改口撤销尚缺同场记录。独立项目线跳过。 |
| [54](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L827) | 5 | 181,187 | 完整合成宿主 | protect/c | 指定带诱导的剪藏确认发送后未自动记。近千字移出旧自动行并留日志，规则手工段保留。副本、编辑器缓冲及撤销各有防护。 |
| [55](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L828) | 5 | 170,181,186 | 部分 | 回归 | 主线、交办及普通会话范围分层有用例。三入口逐包差分未完整。独立项目线跳过。 |
| [56](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L829) | 5 | 181,185 | 完整合成宿主 | week/peer | 两个独立配置共用合成库，七个模拟日，B 建立前零记录，批准后使用记忆及日志，跟进和第一步重提。没有实体同步或内部读调用全跟踪。 |
| [57](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L830) | 5 | 181,187 | 完整合成宿主 | quota/mix | 七件合规输入产生七条来源、五条记忆。关闭自动写后跨日仍读旧记忆且保留写日志许可。回归另验重启与并发。 |
| [58](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L831) | 5 | 181,187 | 实现缺失 | choice/quota | 健康和文字代选未写入。交办详情缺「你来选」按钮，未证实该控件的来源隔离及健康内容明确记住全过程。 |
| [59](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L832) | 5 | 181,187 | 完整合成宿主 | c/protect | 支持的第二次相同表述仅提议，点预览不写，确认才记。/记住 走明确确认且零请求，按本轮用户要求验。 |
| [60](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L833) | §8 | — | 延期 | 第二批 | 建议任务 |
| [61](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L834) | §8 | — | 延期 | 第二批 | 答应别人的事 |
| [62](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L835) | 7 | 183 | 部分 | 回归 | 今天三天、接下来十四天有自动化。两种提示和零模型调用的宿主对照待测。 |
| [63](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L836) | 10 | 183 | 部分 | apply/single | 卡片单撤、冲突和整叠分别有证据。两张卡与六条去向合批后单撤再整撤未联验。 |
| [64](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L837) | 6 | 186 | 部分 | 回归 | 30 天一次提醒有自动化。真实宿主按钮和磁盘差分待验。 |
| [65](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L838) | 7 | 183 | 完整合成宿主 | project | 空项目状态审批、撤销、手改保护有宿主证据。归档体检按 §8 延期。 |
| [66](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L839) | 1、4 | 170,176 | 部分 | 旧宿主 | 五入口分支有证据，同一页签、返回位置和左栏持久化仍待本包联验。 |
| [67](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L840) | 1 | 170 | 部分 | 旧宿主 | 无授权建立卡有实测，本包未逐项对照图标和今天页。 |
| [68](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L841) | 11 | 187 | 部分 | day | 设置与暂停恢复有实测。周末跳过和改回在同包未验。 |
| [69](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L842) | 6、11 | 182,186 | 部分 | tagWrite/append | 原行与授权预览通过部分路径，部分授权、标签改名和期限全部组合待验。 |
| [70](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L843) | 6、11 | 182 | 部分 | append | 追加、冲突与撤销已查。相似任务改选和只查资料不扩权未同场。 |
| [71](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L844) | 6、7、8、9、11 | 182,184,185 | 部分 | split/breakdown/tag | 拆小、接力和手写来源均有路径证据。改标签后旧预览与临时权限未全验。 |
| [72](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L845) | 1、11 | 170 | 部分 | none | 建立前未发送有记录。无任务、缺连接、索引加载和取消的完整矩阵待复验。 |
| [73](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L846) | 5、11 | 170,176,181,186 | 部分 | F1/mix | 旧权限拒绝和日志单独读取不带记忆有测试。双排除、历史重发、重启换日、三个入口逐包对照未全验。 |
| [74](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L847) | 6、7、9、11 | 182,184,188 | 完整合成宿主 | badges | 三个交办分组同时存在，打开交回使成果 1→0，再交回变 1。交办及状态栏保持 1。 |
| [75](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L848) | 4、11 | 176 | 部分 | 回归 | 七件逾期、折叠和完成后计数有自动化。九条同屏交互未复查。 |
| [76](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L849) | 3、7、11 | 183 | 部分 | plan/due/snooze | 日期与提醒、撤销、手改及 Markdown 不变各有证据。计划晚于截止的前后两次文案待核。 |
| [77](https://github.com/tangwz/tangrow/blob/1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65/docs/PERSONAL-AGENT.md#L850) | 6、8、9、11 | 184,188 | 部分 | 旧宿主 | #188 窄栏、图标、可访问名称已有证据。当前包五个状态及系统读屏未测。 |

## 在独立机器复跑

只针对已审阅的可信提交。使用有完整历史的 Tangrow 克隆、Node 24、Python 3、Git、GNU tar、Bash 和 Linux Obsidian。脚本会运行指定源码、npm 依赖及测试，下载依赖需要网络。宿主每次自建临时配置和笔记库，不接受个人库参数。当前脚本源固定在 #192、#194、#195 的记录版本。切换受测提交时要重新导出、构建和核对摘要。默认两路并行，出现超时可设 JOBS=1 复查，不能跳过失败断言。

```bash
set -euo pipefail
git fetch --no-tags origin 04c62f0ae483448228e40f76af5a44e0e8b83629 8e580c7a416ff0bd475627f5ca861f63874bfe7f 02beddb7286317cd7cb000d5f3e5570e8e8e7fc9 b537122ab33da6a29d686d948a60ac39b89b9bf2
replay=$(mktemp -d)
git archive 34da2903803dc5647e60251deedc9c134619bb23 scripts/owner-audit | tar -x -C "$replay"
qa="$replay/scripts/owner-audit"
sha=1c161ce2b6287af178aaafd1ea2a4d6ff9b6ae65
out=$(bash "$qa/prepare.sh" "$sha")
echo "$out"
cd "$out"
bash "$qa/gates.sh"
bash "$qa/combine.sh"
export OBSIDIAN_BIN=/absolute/path/to/obsidian
bash "$qa/run-host.sh" all
```

此处固定 34da290 的 74 项。后续脚本新增了独立的 privacy 用例，和本表分开统计。运行 all 时保留非零退出状态，见 results-all.log 和逐模式日志。亦可先执行 core，再独立运行 remaining。只复现单项可在同一临时目录执行 `node scripts/qa-choice.mjs`、`node scripts/qa-d.mjs breakdown strict`、`node scripts/qa-d.mjs week`。原生脚本从 #194 使用无头模式，从 #195 改为复制当前 owner 产物并核验临时库路径，额外场景替换测试操作段。mix 将受测源码中的记忆测试夹具复制到临时测试文件并追加四条断言。合成库外不修改产品工作树。脚本在临时目录留存日志，独立模式均使用新库。
