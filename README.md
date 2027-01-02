# Tangrow

Tangrow 是一款 Obsidian 插件，帮你把随手记下的想法变成写作时能用的笔记。

在侧栏记下一段会议见闻，事后从中提炼一张观点卡片。下次写文章引用这张卡片时，沿着来源链接就能找回当时的记录。

速记和卡片都是你现有笔记库里的 Markdown 文件。无需迁移旧笔记，也不用先配置 AI。想让 AI 帮忙时，可以让它起草整理建议，由你决定哪些写入笔记库。

[图解安装](https://tangrow.tangwz.com/start/) · [下载最新版](https://github.com/tangwz/tangrow/releases/latest) · [试用与购买](https://tangrow.tangwz.com/#pricing) · [反馈问题](https://github.com/tangwz/tangrow/issues/new/choose)

## 安装

建议先在桌面端使用。需要 **Obsidian 1.10.0 或更新版本**，并开启核心插件 Bases。官方安装包可试用 **24 小时**，从点击开始试用时计时，到期后需购买兑换码。下面的练习不需要 AI 账号或密钥。

1. 在 [GitHub Releases](https://github.com/tangwz/tangrow/releases/latest) 下载 `tangrow-<版本>.zip`，不要选 GitHub 自动生成的 Source code 压缩包。
2. 解压后，把整个 `tangrow` 文件夹放进笔记库的 `.obsidian/plugins/`。检查文件路径应为 `.obsidian/plugins/tangrow/manifest.json`。如果找不到 `.obsidian`，请先显示隐藏文件；没有 `plugins` 就新建一个。
3. 在 Obsidian 的「设置 → 第三方插件」中退出受限模式，刷新已安装插件列表，启用 Tangrow。
4. 在首次使用引导中点「开始 24 小时试用」，或输入兑换码后点「激活本机」。如果跳过了引导，也可以在右侧栏操作；看不到侧栏时，在命令面板运行「Tangrow: 打开侧栏」。
5. 核对收件箱和卡片目录。已有自己的目录就直接选用，不必搬动笔记。你可以在引导中选择路径，也可以稍后在「设置 → Tangrow → 笔记库结构」调整。

## 试一次：从速记到卡片

**先记下发生了什么。** 在侧栏打开「速记」，输入下面这段话，点「保存速记」。Tangrow 会把它存进收件箱，默认是 `00-Inbox`。

> 上周开会时，我问大家对新手指南有什么建议，没人开口。今天先看了草稿，十分钟就定了下一步：把安装截图放到第一步。

**写下你从中得出的判断。** 在这条速记上点「处理速记」→「提炼为卡片」。第一行写标题，下面写理由。例如：

```text
讨论前先给出草稿，能让反馈更具体
面对空白页，大家得先猜作者想写什么。有了草稿，读者就能指出自己在哪一步卡住了。
```

如果这条速记已经处理完，勾选「同时标记这条速记已处理」，然后保存。还想从中提取任务，就先不勾选。看不到「提炼为卡片」时，请在 Tangrow 设置里检查「启用知识功能」。

**把观点用到稿件里。** 在「知识 → 卡片」打开新卡片（默认保存在 `50-Zettel`），通过来源链接回看原始速记。写团队协作指南时，在正文输入 `[[讨论前先给出草稿，能让反馈更具体]]`，就能把这段经验和稿件连起来。

## 还有哪些用法？

| 如果你想…… | 可以从这里开始 |
| --- | --- |
| 记录一件有截止日期的事 | 在命令面板运行「Tangrow: 快速新建」，选「任务」。[任务与标签](docs/TASKS-TAGS.md) |
| 整理已有目录 | 将项目、领域、资源和归档分别指向已有目录。文件放在哪里，和它是不是卡片，是两件事。[PARA 目录](docs/PARA.md) |
| 重读过去的想法 | 打开「知识 → 回顾」，重新审视卡片里的观点。[卡片与来源](docs/ZETTELKASTEN.md) |
| 在 Obsidian 之外记录 | 用[手机快捷指令或浏览器](docs/CAPTURE-URI.md)保存速记，或从 [flomo 同步](docs/FLOMO.md)。 |
| 查看笔记和项目进展 | 运行「Tangrow: 初始化补充数据库」，在默认的 `99-Tangrow` 目录查看原生 Bases。[报表统计口径](docs/REPORTING.md) |

## 可选：让 AI 帮忙整理

AI 功能默认关闭。想试试时，打开「设置 → Tangrow → AI → 连接」，添加模型服务并填写 API 密钥，或在桌面端选择已登录的本机工具（如 Claude Code、Codex）。点「测试连接」，成功后点「设为默认」，再开启「AI 功能」。

- **只想快速分类**：在「快速新建」里点「AI 分拣」。建议只会预填表单，检查类型和标题后再保存。
- **想整理一篇长笔记**：打开笔记，在命令面板运行「Tangrow: 用 AI 从这篇笔记提炼卡片」。发送前核对范围，再逐项审阅提案。确认应用后才会写入笔记库。

**本机工具不等于离线处理。** AI 请求可能包含笔记正文和路径，所选工具可能把内容发送到在线服务。测试连接不发送笔记，但测试和生成都可能消耗第三方额度。开启「信任的任务直接运行」后，部分任务会跳过发送预览。详见 [AI 连接与整理任务](docs/AI-ENGINE.md)。

## 数据、设备与升级

**会改动旧笔记吗？** 安装不要求重新分类，也不会自动移动原有笔记。某些操作会直接修改原文件，例如勾选任务会更新原笔记里的任务行，收藏会写入 `tangrow_pin` 属性。停用插件后，已保存的 Markdown 和原生 Bases 仍可在 Obsidian 中打开。

**换设备要重新买吗？** 不用。一次买断覆盖当前和未来版本的本地功能，不含第三方 AI 费用。一个兑换码最多同时激活 3 台电脑，手机和平板用同一个兑换码激活，不占名额。同一设备上的多个笔记库共用一次试用和一次激活。激活需联网，此后每 30 天内至少联网一次以自动续期。授权服务不接收笔记内容、文件名或标签。[购买与激活](docs/PURCHASE-ACTIVATION.md) · [授权数据说明](docs/ACCESS-CONTRACT.md)

**手机能用吗？** iOS 和 Android 支持仍属实验性。将 `.obsidian/plugins/tangrow/` 同步到手机，再在手机上启用插件。激活状态不会同步，手机需要单独试用或激活。

**怎样升级才不会丢草稿？** 用新版安装包中的六个文件覆盖插件目录里的同名文件，然后重启 Obsidian。不要删除整个目录：其中的 `data.json` 保存着设置、未提交的速记和写作草稿。

## 反馈与贡献

- [报告故障或提出建议](https://github.com/tangwz/tangrow/issues/new/choose)。内容公开，请勿粘贴私人笔记、密钥或兑换码。
- [私下报告安全问题](SECURITY.md)。请勿在公开的 issue 或 PR 中披露漏洞细节。
- [参与开发](CONTRIBUTING.md) · [产品定位与实现进度](docs/POSITIONING.md) · [维护者发布流程](.agents/skills/tangrow-release/SKILL.md)

### 从源码构建

需要 Node.js 22 或更新版本、npm，以及测试用的 `zip` 和 `unzip`。在仓库根目录执行以下命令，把示例路径换成临时笔记库的实际路径。先预览安装计划，核对后再执行最后一行。

```sh
npm ci
npm run build
npm test
npm run install:vault -- --vault /absolute/path/to/vault --dry-run
npm run install:vault -- --vault /absolute/path/to/vault
```

在 Obsidian 的「设置 → 第三方插件」中启用 Tangrow。常规构建也会检查使用权限，临时库和日常笔记库共用本机试用机会。

## 许可

Tangrow 自 0.4.0 起采用 [GPL-3.0-or-later](LICENSE)。官方安装包的激活要求不限制 GPL 授予的使用、修改和再分发权利，你的笔记也不会因此采用 GPL。再分发时请保留相关声明并按许可提供对应源码。

[许可与对应源码](docs/LICENSING.md) · [项目附加声明](NOTICE) · [第三方声明](THIRD_PARTY_NOTICES.md)
