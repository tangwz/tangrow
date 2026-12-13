# flomo 同步设计

状态：第一期已实现（MCP 同步、设置页、命令与定时同步，代码在 `src/flomo.ts`），导出包导入（第 8 节）尚未实现。更新于 2026-12-11（按 flomo MCP 实测修订第 5.2、7、9 节，并按实现核对全文）。

本文说明 Tangrow 如何把用户在 flomo 中的记录同步进 Obsidian 库：采用哪种接入方式、用户需要配置什么、同步来的记录落在哪里、长什么样，以及更新、删除和附件怎样处理。速记的定义见 [领域语言](../CONTEXT.md)，收件箱与 PARA 落点见 [PARA.md](PARA.md)，只新增不移动的写入边界见 [设计边界](DESIGN.md#保留已有组织)。本文与这些文档冲突时，在本提案被接受并更新它们之前，以它们为准。

## 1. 结论

- **flomo 是速记的又一个入口。** 每条 flomo 记录（memo）同步成收件箱里的一条速记（`tangrow_kind: capture`），之后和在 Tangrow 里写的速记一样处理、提炼和统计。不另立「flomo 笔记」这种内容角色。
- **主路径用 flomo 官方 MCP 和个人 Token。** 用户在 flomo 里生成专用 Token，填进 Tangrow 设置即可。需要 flomo PRO 或 MAX 会员。
- **兜底路径是导入 flomo 导出包（后续阶段）。** 不需要 Token，免费用户也能用；也用来补齐单日超过 50 条的记录。
- **不使用 flomo 网页端的私有接口。** 理由见第 3.2 节。
- **只新增，不删除。** flomo 里删除或修改了记录，Tangrow 都不会删除库里的笔记；用户在库里改过的笔记也不会被覆盖。

## 2. 目标与非目标

**目标**

1. 用户在 flomo 记下的内容，不需要手动复制，就会出现在 Obsidian 收件箱里，作为待处理的速记。
2. 配置只有一步：粘贴一个 flomo Token。
3. 增量同步，可重复执行，不产生重复笔记。
4. 桌面端和移动端都能用（只依赖 `requestUrl`，不依赖 Electron）。

**非目标**

- 不把 Obsidian 笔记写回 flomo（反向同步）。flomo 自带的记录 API（incoming webhook）只负责写入 flomo，与本功能无关。
- 不做双向合并，不解决两边同时编辑同一条记录的冲突。flomo 是来源，库里的笔记归用户。
- 不同步 flomo 的批注、回收站和 AI 洞察等内容。

## 3. 接入方式

### 3.1 现有做法

现有的把 flomo 记录拉进 Obsidian 的做法有三种：

| 做法 | 用户要配置什么 | 特点 |
| --- | --- | --- |
| A. 官方 MCP + 个人 Token | flomo 设置中创建的个人 Token | flomo 官方支持，Token 可单独注销；需要 PRO 或 MAX |
| B. 网页私有接口 + 登录 Token | 从浏览器里抓登录 Token，或在弹出的登录窗口里自动读取 | 调用 `/api/v1/memo/updated/`，请求签名依赖 flomo 网页客户端里的固定密钥 |
| C. 导入导出包 | 不需要 | 手动执行，不是持续同步 |

### 3.2 选择

**采用 A 为主路径、C 为兜底，不采用 B。** 不采用 B 的原因：

1. **合规与来源。** B 需要把从 flomo 客户端中提取的签名密钥写进代码。Tangrow 以 GPLv3 开源发布，这个密钥会出现在公开仓库里，不符合 [PROVENANCE.md](PROVENANCE.md) 对第三方材料来源的要求，也可能违反 flomo 的服务条款。
2. **稳定性。** 私有接口、签名参数和客户端版本号随 flomo 改版变化。登录 Token 会过期，用户需要反复重新登录。
3. **凭据边界。** 登录 Token 等同于完整的账号会话，不能限定用途，也不能单独注销。官方个人 Token 可以按工具创建、单独注销。
4. **自动登录窗口。** B 的自动获取方式依赖 Electron `BrowserWindow`，只能在桌面端用，还要从网页的 localStorage 里读取凭据。

参考实现 B 的插件在 flomo 删除记录后，会同步删除库里的笔记。无论采用哪种方式，Tangrow 都不这样做（第 6 节）。

## 4. 用户配置

### 4.1 官方 Token（主路径）

用户在 flomo 中的操作（来源：[flomo Token 指南](https://help.flomoapp.com/advance/mcp/token.html)）：

1. 打开 flomo 网页版，点击左上角昵称，进入「设置 → MCP / API」，保持在 MCP 标签。
2. 点击「添加其他应用」，选择底部的「Token 连接」。
3. 在「Token 列表」旁点击「创建」，起一个可辨认的名字，例如「Tangrow」。
4. 复制 Token。Token 只显示一次。

用户在 Tangrow 设置中的操作：

1. 在设置中心新增的「flomo」分区粘贴 Token，点击「测试连接」。测试成功后显示 flomo 账号可读，并开放同步选项。
2. 选择「从哪天开始同步」：默认是启用当天，也可以选更早的日期或「全部」。
3. 选择同步时机：启动时同步（默认开）、定时同步（默认每 30 分钟，可关闭）。命令面板始终提供「从 flomo 同步」。

Token 不再使用时，用户可以在 Tangrow 中清除，也可以在 flomo 的 Token 列表中注销。注销立即生效，无法恢复。

### 4.2 Token 的保存与使用

- Token 存进 Obsidian `secretStorage`，做法与 AI 密钥相同（`src/main.ts` 中的 `secrets()`）。`secretStorage` 不可用时，退回保存在插件数据中，设置页提示 Token 以明文保存。
- Token 只发送到 `https://flomoapp.com/mcp`，请求头为 `Authorization: Bearer <token>`，不写进日志、通知或错误信息。
- `secretStorage` 只在本设备生效，所以只有填过 Token 的设备会执行同步。建议用户只在一台常用设备上配置，减少多设备同时同步的情况（去重见第 5.3 节）。

### 4.3 会员与授权

- flomo 侧：官方 MCP 需要 PRO（99 元/年）或 MAX（299 元/年），来源：[flomo PRO 会员说明](https://help.flomoapp.com/membership/pro.html)。测试连接失败且原因是会员权限时，设置页说明这一点，并引导使用导出包导入。
- Tangrow 侧：同步会写入笔记，与其他写入功能一样需要激活 Tangrow（试用期内可用）。未激活时自动同步跳过，手动同步提示激活。

## 5. 同步

### 5.1 落点与笔记格式

每条 flomo 记录写成收件箱（`inboxFolder`）中的一条速记：

```markdown
---
tangrow_kind: capture
created: 2026-12-09T08:30:00+08:00
tangrow_flomo_id: <memo id>
tangrow_flomo_updated: 2026-12-09T08:31:12+08:00
---
记录正文，保留 flomo 中的 #标签 和 #多级/标签

![[flomo-<memo id>-1.jpg]]

[在 flomo 中打开](https://v.flomoapp.com/mine/?memo_id=<memo id>)
```

- **文件名**沿用速记的命名（「速记 YYYY-MM-DD HHmmss」/「Capture YYYY-MM-DD HHmmss」），时间取 flomo 记录的创建时间，重名时由 `createUnique` 加后缀。
- **`created`** 取 flomo 记录的创建时间，而不是同步时间，这样报表中的速记趋势按记录发生的日期统计。
- **正文**直接使用 MCP 返回的 Markdown。flomo 只支持加粗、高亮（`<mark>`）、下划线（`<u>`）和有序、无序列表；`<mark>` 转成 Obsidian 的 `==高亮==`，`<u>` 原样保留（Obsidian 能渲染）。标签保留在正文中，Obsidian 直接识别为标签；不再复制到 `tags` 属性，避免两处不一致。
- **来源链接**放在正文末尾，便于回到 flomo 查看原记录。不使用 `tangrow_source`：该字段表示库内的来源笔记链接。
- **新属性**：新建时只写 `tangrow_flomo_id` 和 `tangrow_flomo_updated`；只在第 6 节的情况下才追加 `tangrow_flomo_changed` 或 `tangrow_flomo_deleted`。均使用 `tangrow_` 前缀，外部代理的可写属性白名单不包含它们。

### 5.2 增量同步

flomo MCP 没有「按更新时间列出全部记录」或可翻页的工具（2026-12-11 用 `tools/list` 核对，工具清单见第 9 节）。同步用以下两个读取工具拼出来：

| 工具 | 用途 | 限制 |
| --- | --- | --- |
| `memo_search` | 按 `start_date` / `end_date` 列出一段日期内的记录，不填关键词即可，按创建时间倒序 | 单次最多 50 条，没有翻页参数；日期只精确到天，时分会被忽略；正文超过 500 字时截断中间部分（`content_truncated: true`），实测多数记录都会截断 |
| `memo_batch_get` | 按 id 取全文 | 单次最多 10 条，累计正文最多 30000 字，超出的 id 列在 `omitted_ids` 中，需要再取一次 |

同步按日期区间扫描，区间结果满 50 条就对半拆分：

1. **新记录。** 查询「游标日期 → 今天」。返回不足 50 条，说明区间内的记录都拿到了；满 50 条，把区间对半拆开分别再查，直到每个区间不足 50 条或只剩一天。索引中没有的 id 是新记录，用 `memo_batch_get` 每 10 条一批取全文后写入（`omitted_ids` 中的 id 单独再取）。每处理完一个区间保存一次游标，中途失败时下次从这个区间继续。首次同步全部历史也用同样的拆分，请求数大致是记录数 ÷ 25，而不是天数。
2. **最近的修改。** 每次同步额外回扫最近 7 天（可设置）。返回的 `updated_at` 比索引中新的，按第 6 节处理更新。
3. **更早的修改和删除。** 增量扫描发现不了。设置里提供「全面核对」，从「开始同步的日期」扫到今天：补上漏掉的记录，处理更新；索引中有、但所在区间扫描结果里没有的 id，用 `memo_batch_get` 再确认一次，仍取不到才按第 6 节标记为已删除；区间结果满 50 条时不做删除判断。全面核对只在用户手动执行时运行。
4. **单日超过 50 条。** 日期只能精确到天，单日满 50 条时无法再拆。同步结果里提示该日期，建议用导出包导入补齐（第 8 节）。

插件数据（`data.json` 的 `flomo` 字段）只保存三样：同步游标（已扫描到的日期）；每条已同步记录上次写入正文的摘要（`memo id → 摘要`，用来判断用户是否改过正文，也用来识别用户删掉的笔记）；附件下载失败、待重试的记录。笔记路径和 flomo 更新时间从笔记属性读取，不另存索引。同一时间只运行一次同步，每次写入与其他写入共用插件现有的 `exclusive` 互斥。flomo 返回 429 或 5xx 时按 1、2、4 秒退避重试。

### 5.3 去重

- 每次同步开始时，用 `metadataCache` 找出库中所有带 `tangrow_flomo_id` 的笔记。同一 id 已有笔记就不再新建。
- 这一步同时覆盖三种情况：插件数据丢失或重置；两台设备都配置了 Token；先用导出包导入、后开启 MCP 同步（第 8 节）。
- 两台设备在库同步完成前同时同步，仍可能各建一份。设置页的建议（只在一台设备配置）用来降低这种可能。检测到同一 `tangrow_flomo_id` 有多条笔记时，只提示用户，不自动删除或合并。

## 6. 更新与删除

遵守 [PARA.md](PARA.md) 第 1 节「只新增，不移动」的约定：

| flomo 中发生的事 | 库里的笔记 | Tangrow 的处理 |
| --- | --- | --- |
| 记录被修改 | 用户没改过正文（当前正文哈希等于上次写入的哈希） | 用新内容替换正文，更新 `tangrow_flomo_updated` |
| 记录被修改 | 用户改过正文，或已经处理过这条速记 | 不覆盖正文，写入 `tangrow_flomo_changed: <flomo 更新时间>`，并在同步结果里列出 |
| 记录被删除 | 任意 | 不删除笔记。能检测到删除时，写入 `tangrow_flomo_deleted: <检测日期>` |
| 库里的笔记被用户删除 | — | 从索引中移除，不再重新创建，除非用户在设置里选择「重新同步全部」 |

- 属性的修改只用 `processFrontMatter`，只改 `tangrow_` 属性。
- 速记被处理后，处理结果字段（`tangrow_capture_results` 等）属于用户，同步不读也不改。
- 用户移动或重命名了笔记，以 `tangrow_flomo_id` 重新找到它，更新索引中的路径。

## 7. 附件

- MCP 返回的附件地址（`files[].url`）是短期签名地址，过期后无法下载，所以附件在写入笔记的同一次同步中下载，不能把远程地址长期留在笔记里。
- flomo 记录中的图片下载到库中，文件名为 `flomo-<memo id>-<序号>.<扩展名>`，路径由 `app.fileManager.getAvailablePathForAttachment` 决定，跟随用户的 Obsidian 附件设置。正文中用 `![[...]]` 嵌入。
- 图片、语音等所有附件都下载。扩展名取自地址或响应类型；同名文件已存在时直接复用，不重复下载。
- 任一附件下载失败时，这条记录先不写入，留到下次同步用 `memo_batch_get` 取新的签名地址重试。连续 3 次失败后照常写入，缺失的附件在正文中用一行说明标出。
- 下载请求只发往 flomo 返回的附件地址，不携带 Token。

## 8. 导出包导入（兜底路径，后续阶段，尚未实现）

- 用户在 flomo 中导出全部记录（见 [flomo 存储与导出](https://help.flomoapp.com/basic/storage.html)），在 Tangrow 中执行「导入 flomo 导出包」，选择导出的文件。
- 每条记录按第 5.1 节的格式写成速记，附件从导出包中复制进库。
- 导出包中的记录可能没有 memo id。没有 id 时，用「创建时间 + 正文哈希」作为临时标识写入 `tangrow_flomo_key`。之后开启 MCP 同步时，按同一规则匹配，匹配上就补写 `tangrow_flomo_id`，不再新建。
- 导入可重复执行，已导入的记录跳过。

导出包的实际结构需要用真实导出文件核对后再定稿。

## 9. 待验证与待决定

**已核对（2026-12-11，`tools/list`）**

flomo MCP 提供的工具：`memo_search`、`memo_batch_get`、`memo_recommended`、`get_daily_review`（读取）；`memo_create`、`memo_update`、`tag_rename`（写入）；`tag_search`、`tag_tree`、`get_format_guide`、`get_tag_guide`（标签与规范）。结论：

- 没有按更新时间列出或翻页的工具，同步按日期区间扫描并按需拆分（第 5.2 节）。
- 返回的每条记录包含 `id`、`url`、Markdown 正文、`created_at`、`updated_at`、`tags`、`files`（类型与短期签名下载地址）、`linked_memos`、`word_count`，没有删除状态。
- 正文是 Markdown，不需要 HTML 转换。
- 同步只调用 `memo_search` 和 `memo_batch_get`。同一个 Token 也有写入权限，代码中不调用任何写入工具，并有测试覆盖这一点。

**已核对（2026-12-11，`memo_search` 实测，只读取条数和时间）**

- 不填 `keywords`、只填日期可以列出记录；什么参数都不填时返回最新的记录。结果按创建时间倒序。
- 日期格式 `YYYY-MM-DD` 有效，单日查询有效；带时分（`2026-06-29 08:00`）时时分被忽略，按整天返回。
- 全部历史一次查询只返回 50 条，必须按区间拆分（第 5.2 节）。
- 时间带时区（`+08:00`）。MCP 会话 id 不被校验，客户端可以不维护会话。

**待验证（实现前或实现中完成）**

1. **日期按哪个时间过滤。** 实测样本的创建时间和更新时间几乎相同，无法区分。实现时按「创建时间」处理；如果实际按更新时间过滤，回扫窗口可以覆盖更早记录的修改，第 5.2 节第 3 条可以简化。
2. **限流与 Token 有效期。** flomo 文档未说明，需要实测。
3. **附件地址有效期。** 签名地址多久过期。
4. **导出包结构。** 见第 8 节。

**待决定**

1. 是否在报表中区分 flomo 来源的速记，例如速记趋势按来源拆分。

## 10. 测试与验收

**自动化测试**（`tests/flomo.test.ts`，不访问网络，用固定的 MCP 响应；导出包相关的一项待第 8 节实现）：

- 正文转换：加粗、列表、引用、高亮、链接、标签、多级标签。
- 增量同步：区间满 50 条时对半拆分、断点续传、回扫窗口内的更新、单日满 50 条的提示、截断正文改用 `memo_batch_get` 取全文（含 `omitted_ids`）、重复执行不新建笔记。
- 只调用读取工具：任何代码路径都不会发出 `memo_create`、`memo_update`、`tag_rename`。
- 去重：索引丢失后按 `tangrow_flomo_id` 找回；导出包导入与 MCP 同步合并。
- 更新：未修改的笔记被更新；已修改或已处理的笔记不被覆盖，只写 `tangrow_flomo_changed`。
- 删除：flomo 删除后只写 `tangrow_flomo_deleted`；用户删除笔记后不重新创建。
- Token：不出现在日志、通知和错误信息中；`secretStorage` 不可用时的提示。

**真实环境验收**：

- 用真实 PRO 账号在桌面端和移动端各同步一次，核对正文、标签、图片和 `created`。
- 两台设备都配置 Token 时的去重表现。
- 在 flomo 中注销 Token 后，同步给出明确的失败提示。

## 参考

- [flomo Token 指南](https://help.flomoapp.com/advance/mcp/token.html)
- [flomo 在 Codex 中的接入说明](https://help.flomoapp.com/advance/mcp/connect-codex-cli.html)（MCP 地址与请求头格式）
- [flomo API 说明](https://help.flomoapp.com/advance/api.html)（记录 API 只能写入）
- [flomo PRO 会员说明](https://help.flomoapp.com/membership/pro.html)
