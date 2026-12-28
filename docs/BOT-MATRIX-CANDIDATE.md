# Bot 首版独立验收 · 2618832

> 历史验收记录。结论只适用于文中标明的产品提交。复跑请在隔离检出中使用本页命令并记录候选版本的结果。可对照[原始验收脚本](https://github.com/tangwz/tangrow/tree/8e580c7a416ff0bd475627f5ca861f63874bfe7f/scripts)。

**首版 65 项中，14 项完成限定的合成宿主路径，51 项部分覆盖，0 项完全没有证据。** 另 12 项按[施工计划 §8](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT-BUILD.md)延期。09、58 的共同缺口已消除，35、48 的原缺证路径已跑通。38 有跨日合成证据，真实全天仍未验证。本次没有新增已确认的必需功能缺失，部分覆盖的条目仍可能有缺口。不可据此推断全部验收通过或允许发布。

[固定产品 SHA](https://github.com/tangwz/tangrow/commit/2618832d53fb6f465cb58f359ec36bc826af4a52) 来自 [#189](https://github.com/tangwz/tangrow/pull/189) 的[成功 CI](https://github.com/tangwz/tangrow/actions/runs/51945013404/job/160603899577)。a5fac77 与 #199 e677565 树相同，2618832 含 #198 的澄清、旧稿及中断恢复。核过共享 loop.ts 同时保留两套约束。通过 git archive 导出该 SHA，未组装产品分支。证据脚本固定 #194 c444906c 和 e0d7c76、#195 b537122、#192 8df9dba。实际插件均取候选构建。[同包记录](owner-candidate.txt) 与 [e2c0b10 旧结果](BOT-MATRIX-UNIFIED.md) 分开。

## 可复现结论

- 正式、常规 owner 构建成功。全量 2,119 项通过，另跑交办、问答、记忆、视图 155 项，属于全量子集。F1 无遗留授权，F2–F3 各自正对照 1 次、标记后请求和占用均 0。mix 四组通过，含同库两份本机账本、迁移、事件重试和撤权。
- 29 个隔离宿主模式，按名称去重，首次 28 个通过，失败的 1 个单独复跑通过。初轮旧 c 与其他宿主并行时，第一次手输前没找到输入框。保留失败，原脚本和产物不变，单独新库复跑六段通过。并发时序原因尚未确定。facts 的 8 组断言单独通过，只算一个模式。环境为 Linux Obsidian 1.16.2、Node 24、临时 HOME 和合成库，用户入口由脚本点击，连接、时钟和唤醒受控。
- ordered 按顺序先输入健康内容，再交办发提纲、另交办含糊任务，选「你来选」，最后 /记住 明确批准。总计 4 次前台模型桩，手动确认不增加请求。手输、模型选项、代选分开。旧稿重发与撤权的完整分叉由自动测试覆盖。没有真实模型代选理由或回答质量评分。
- history 在空普通目录下验证普通提问必须选目录，限定历史入口另行确认，三轮消息数 1、3、5。只读两份 Bot 文件，三份 Markdown 原文不变。scope 实点只这一次、以后都可以读、改回去。day-history 在新库用一次临时目录输入事实，跨日重载后用原调度器轮询两次，简报用量 0→1。昨日记下的小节与记忆对应。零常驻目录下再问上周三，显示 12 月 23 日来源，3 次前台请求后后台仍为 1。privacy 单独撤记忆、再撤日志，旧正文和普通目录标记未进入请求。
- idle 两包均未建立，在 26 个受控时刻跨日。正式包无 Bot 入口，普通助手到激活提示为止。当前正式 main.js 与 e2c0b10 同依赖路径产物摘要相同。switch 曾有的 50 份手工凭据与 Markdown 保留，2 份 Bot 凭据回切后丢失。模式通过仅说明检测到此风险。
- **未验证边界** 包括物理双设备同步、真实全天使用、已激活正式版 UI、实际读屏与输入法、真实历史发行版本、真实模型和真实数据。42 个评分要点没有原始回答评分。真实用户库和物理 MacBook 均未接触。

## 复跑

使用本页所在版本的脚本。归档后加强的历史隐私检查覆盖每轮系统提示和全部消息，正向断言仍检查当轮最后一条消息。复跑 ordered 时另加一条可记的普通习惯和一次次日简报，确认普通条目落盘后，敏感条目仍要等明确批准。当前断言共计六次请求，原始统计只代表当时的四次请求。设置 `JOBS=1` 可串行运行两组宿主检查。

在本证据分支根目录运行。使用 GNU tar、Python 3、Node 24 和绝对路径 OBSIDIAN_BIN。每次使用新生成的目录。不要向脚本传用户库。输出文件名以模式命名。固定源码的 esbuild 产物可能包含依赖相对路径，跨机比较请统一路径。

~~~sh
set -eu
git fetch --no-tags origin 04c62f0ae483448228e40f76af5a44e0e8b83629 8e580c7a416ff0bd475627f5ca861f63874bfe7f 02beddb7286317cd7cb000d5f3e5570e8e8e7fc9 b537122ab33da6a29d686d948a60ac39b89b9bf2
qa="$PWD/scripts/owner-audit"
out=$(bash "$qa/prepare.sh" 2618832d53fb6f465cb58f359ec36bc826af4a52)
cd "$out"
bash "$qa/gates.sh"
bash "$qa/combine.sh"
bash "$qa/candidate.sh"
export OBSIDIAN_BIN=/absolute/path/to/obsidian
export JOBS=1
bash "$qa/run-host.sh" core
bash "$qa/run-host.sh" supplement
bash "$qa/candidate-host.sh"
sha256sum -c hashes
~~~

单独回放可用 `node scripts/qa-c.mjs`、`node scripts/qa-day-history.mjs` 或 `node --import tsx --test --test-name-pattern 'question-only|interrupted clarification|unissued' tests/bot-assignment.test.ts`。候选脚本给 D 的宿主加 Linux 无头参数，给 facts 改为复制已校验的 owner 包。ordered、scope、day-history 复用相同的引导和断言接口。

## 逐项证据

完整仅限首版可观察的合成行为。部分包含历史取证和仅自动测试，历史行只引用[此前逐项记录](BOT-MATRIX-REFRESH.md)，不会计为当前 SHA 宿主通过。延期项只说明范围。

| 项 | 分类 | 模式或历史来源 | 证据及限制 |
|---|---|---|---|
| [01](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L774) | 部分 | journal | 交办、跟进、简报同包可见。未合测真实专注时段积压与结束补显顺序。 |
| [02](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L775) | 部分 | reopen / privacy | 简报有重载与次数记录，未做零普通目录连续冷启两次的逐包对照。 |
| [03](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L776) | 部分 | none | 全关无请求。清空信号仍授权、重启后四处消失另验。 |
| [04](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L777) | 部分 | 历史 · batch | 正常双行和批准后手改冲突通过，未证明批准前改其中一行后另一行独立写入。 |
| [05](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L778) | 部分 | protect | 显式审批前原文不变。剪藏诱导未记，仍需「你定的」本身伪造授权。 |
| [06](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L779) | 部分 | day | 交办审批及草稿收进有实测。核对每一步已读列表与实际发送仍缺。 |
| [07](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L780) | 部分 | journal | 私有速记标记未发，交办中途排除及标题检索需专项。 |
| [08](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L781) | 部分 | 历史 · 回归 | 循环上限有测试。未演示第十二步未完成时的说明和续轮交互。 |
| [09](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L782) | 完整合成宿主 | ordered / facts / choice | 先显示只备稿、无法外发的说明，再独立交办含糊任务。单问题、两个选项和代选均可见，重新确认才发送。 |
| [10](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L783) | 部分 | protect | 指定单篇预览确认后才发。相同问题主线查找逐篇与 @ 对照待测。 |
| [11](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L784) | 部分 | day / facts / focus | 旧稿在无新正文时仍可查看，未勾选不重发。来源变化拒绝、选择恢复及中断手动重试有回归。修改后收进的全部默认选项未同场复核。 |
| [12](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L785) | 部分 | tag / badges | 手写标签和缺范围待决定有覆盖。全空目录再授予的完整前后对照待验。 |
| [13](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L786) | 部分 | day | 计数与次日动作有记录。压满四十次与积压三种条件需各自实测。 |
| [14](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L787) | 部分 | day | 暂停跨日无新增请求和任务，恢复只新增简报。未比较所有界面提示。 |
| [15](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L788) | 延期 | 以后都允许规则 | 施工计划 §8 |
| [16](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L789) | 延期 | 自动规则的例外 | 施工计划 §8 |
| [17](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L790) | 部分 | F1 / mix / switch | 旧许可迁移、正式包无 Bot 与回切有证据。未测历史发行二进制，明确授权覆盖旧默认。 |
| [18](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L791) | 部分 | breakdown strict | 三次改期与移到以后各自实测。等待部分延期，保留逐次审批。 |
| [19](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L792) | 部分 | journal | 不用管及日志通过。八条同时触发和三天冷却主要为单测。 |
| [20](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L793) | 部分 | prepare / day | 今天候选和电话任务不同路径。六步上限与外部动作识别未整体复查。 |
| [21](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L794) | 部分 | 历史 · 回归 | 旧分支有证据引用。现包未重放票据原文与长期不动任务对照。 |
| [22](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L795) | 延期 | 证据自动完成规则 | 施工计划 §8 |
| [23](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L796) | 延期 | 等别人催问 | 施工计划 §8 |
| [24](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L797) | 部分 | pile | 卡片改写、接受与撤销可用。纯待办对照和改源后重新提炼另验。 |
| [25](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L798) | 部分 | 历史 · 回归 | 十张阈值与简报提示有代码和用例。宿主未构造十张。 |
| [26](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L799) | 部分 | 历史 · fileNote/fileTask/link | 单项拒绝、写入和冲突可验。六加二同批共八条未走完。 |
| [27](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L800) | 延期 | 主题归类与体检 | 施工计划 §8 |
| [28](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L801) | 延期 | 主题页规则 | 施工计划 §8 |
| [29](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L802) | 延期 | 相关资料 | 施工计划 §8 |
| [30](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L803) | 部分 | 历史 · 旧宿主 | 旧分支有深浅色和窄栏记录。当前新增权限、记忆与撤销页面未全量视觉复核。 |
| [31](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L804) | 部分 | privacy / brief / none | 零普通目录、近 60 条事实、两类分开撤权通过。全部连接与自动工作说明的逐项对照待补。 |
| [32](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L805) | 部分 | 历史 · 旧宿主 | #187 改到九点、重载改回、零请求。当前包未重做偏好与记忆逐字对照。 |
| [33](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L806) | 延期 | 规则二次确认 | 施工计划 §8 |
| [34](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L807) | 延期 | 自动插链接 | 施工计划 §8 |
| [35](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L808) | 完整合成宿主 | history / scope | 目录空时常规提问无请求，两按钮禁用。仅本轮不保留，常驻后出现 Work，点击改回去恢复为空。 |
| [36](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L809) | 部分 | breakdown strict / project | 主线重复点击拆小撤销仅恢复一次。所有其他写入的说明、期限及并发分支未穷尽。 |
| [37](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L810) | 完整合成宿主 | day / reopen / none | 明示选择后次日简报、主动、整理、跟进同在，受控重开与暂停恢复、请求计数通过。 |
| [38](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L811) | 部分 | idle owner / idle release | 未建立的跨日模拟与引用扫描通过。实际全天、正式激活后的普通会话与整理确认界面仍未验证。 |
| [39](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L812) | 部分 | day | 收进和接力排期可用。旧范围是否继承和收进撤销后预览失效主要依赖回归。 |
| [40](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L813) | 部分 | breakdown strict | 拆小父行保持，详情可撤。所有子项勾完后父任务的提问还需同场验。 |
| [41](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L814) | 部分 | 历史 · later/complete | 两个受控动作单验，未从同一拆小页串行勾完成与分开撤销。 |
| [42](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L815) | 部分 | day | 上午、下午、重载有记录。未完整构造今天三条、明天两条的跨日挑选。 |
| [43](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L816) | 部分 | follow / breakdown strict | 复用 18、19 的非等待部分。等待例外按首版，八条轮换未宿主联验。 |
| [44](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L817) | 部分 | 历史 · relay/today | 接力日期审批有证，替换、自办、不用与改回的组合未重做。 |
| [45](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L818) | 延期 | 收进后按规则完成 | 施工计划 §8 |
| [46](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L819) | 部分 | 历史 · append/tagWrite | 改已有行或追加均有证据。近义匹配与人工改选未同场验。 |
| [47](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L820) | 完整合成宿主 | journal / mix | 同一日 11 条短事件，四条交回、一次停止跟进，时间与隐私标记校验通过。立规则按计划跳过。 |
| [48](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L821) | 完整合成宿主 | day-history / history / privacy / mix | 次日自动简报与事实写回用量仅 1。空常驻目录查询历史，显示日志日期并限制读取，历史查询不增加后台用量。 |
| [49](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L822) | 部分 | 历史 · 回归 | 有超长规则、白名单测试，未在宿主同时走 2100 字提示与三处诱导。 |
| [50](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L823) | 完整合成宿主 | logs / protect | 手改日志后新事件追加，关闭日志自动记忆停止，手动确认仍可用，移除保留文件。 |
| [51](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L824) | 完整合成宿主 | week / peer / mix | 两个独立配置的跨周事实、分篇与单节通过。周一入口实点打开 01-02 日志，文件原文不变。未验实体同步冲突。 |
| [52](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L825) | 部分 | 历史 · first | 第一条附加动作、取消与撤销有证据。完成后下一步变化与原任务提示未串联。独立项目线跳过。 |
| [53](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L826) | 部分 | facts / c | 交办明示示例从 12 月更为 11 月，原值日志已验。次日相关交办的请求、未再问与改口撤销未联验。项目线延期。 |
| [54](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L827) | 完整合成宿主 | protect / c | 指定带诱导的剪藏确认发送后未自动记。近千字移出旧自动行并留日志，规则手工段保留。副本、编辑器缓冲及撤销各有防护。 |
| [55](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L828) | 部分 | 历史 · 回归 | 主线、交办及普通会话范围分层有用例。三入口逐包差分未完整。独立项目线跳过。 |
| [56](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L829) | 完整合成宿主 | week / peer | 两个独立配置共用合成库，七个模拟日，B 建立前零记录，批准后使用记忆及日志，跟进和第一步重提。没有实体同步或内部读调用全跟踪。 |
| [57](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L830) | 完整合成宿主 | quota / mix | 七件合规输入产生七条来源、五条记忆。关闭自动写后跨日仍读旧记忆且保留写日志许可。回归另验重启与并发。 |
| [58](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L831) | 完整合成宿主 | ordered / facts / quota | 健康和 Bot 代选没有自动记忆。手动 /记住 预览没有写入，确认后才出现于你定的。手点模型选项未进入记忆。 |
| [59](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L832) | 完整合成宿主 | facts / protect | 第二次相同表述只提议，点预览不写，确认才记。遵守用户明确要求，/记住 保留显式确认，零额外模型请求。 |
| [60](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L833) | 延期 | 建议任务 | 施工计划 §8 |
| [61](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L834) | 延期 | 答应别人的事 | 施工计划 §8 |
| [62](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L835) | 部分 | 历史 · 回归 | 今天三天、接下来十四天有自动化。两种提示和零模型调用的宿主对照待测。 |
| [63](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L836) | 部分 | 历史 · apply/single | 卡片单撤、冲突和整叠分别有证据。两张卡与六条去向合批后单撤再整撤未联验。 |
| [64](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L837) | 部分 | 历史 · 回归 | 30 天一次提醒有自动化。真实宿主按钮和磁盘差分待验。 |
| [65](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L838) | 完整合成宿主 | project / project conflict | 空项目状态审批、撤销、手改保护有宿主证据。归档体检按 §8 延期。 |
| [66](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L839) | 部分 | 历史 · 旧宿主 | 五入口分支有证据，同一页签、返回位置和左栏持久化仍待本包联验。 |
| [67](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L840) | 部分 | 历史 · 旧宿主 | 无授权建立卡有实测，本包未逐项对照图标和今天页。 |
| [68](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L841) | 部分 | day | 设置与暂停恢复有实测。周末跳过和改回在同包未验。 |
| [69](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L842) | 部分 | 历史 · tagWrite/append | 原行与授权预览通过部分路径，部分授权、标签改名和期限全部组合待验。 |
| [70](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L843) | 部分 | 历史 · append | 追加、冲突与撤销已查。相似任务改选和只查资料不扩权未同场。 |
| [71](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L844) | 部分 | tag / breakdown strict | 拆小、接力和手写来源均有路径证据。改标签后旧预览与临时权限未全验。 |
| [72](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L845) | 部分 | 历史 · none | 建立前未发送有记录。无任务、缺连接、索引加载和取消的完整矩阵待复验。 |
| [73](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L846) | 部分 | privacy / history / focus / mix / F1 | 两类专用来源可独立撤权。撤权与中断重试、切换接收方、排除、日志单独读取有回归。多入口重启换日的组合未穷尽。 |
| [74](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L847) | 完整合成宿主 | badges | 三个交办分组同时存在，打开交回使成果 1→0，再交回变 1。交办及状态栏保持 1。 |
| [75](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L848) | 部分 | 历史 · 回归 | 七件逾期、折叠和完成后计数有自动化。九条同屏交互未复查。 |
| [76](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L849) | 部分 | 历史 · plan/due/snooze | 日期与提醒、撤销、手改及 Markdown 不变各有证据。计划晚于截止的前后两次文案待核。 |
| [77](https://github.com/tangwz/tangrow/blob/2618832d53fb6f465cb58f359ec36bc826af4a52/docs/PERSONAL-AGENT.md#L850) | 部分 | 历史 · 旧宿主 | #188 窄栏、图标、可访问名称已有证据。当前包五个状态及系统读屏未测。 |
