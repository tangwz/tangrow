# 只读工具循环原型

用来回答一个问题：Bot 的交办和随口一问，能不能在不改服务商适配层的前提下自己翻笔记。结论和证据见[施工计划](../../docs/PERSONAL-AGENT-BUILD.md)第 2 节。

这里的代码不进正式包：`src/` 不引用它（`tests/bot-loop-prototype.test.ts` 有一条测试守着），打包入口只有 `src/main.ts`。

| 文件 | 内容 | 以后怎么用 |
| --- | --- | --- |
| `loop.ts` | 12 步循环、每步的 JSON 格式、收尾、停下的几种原因、已读清单 | 可直接转成 `src/bot/loop.ts`，要加「下一步」字段、提问快捷回答和记忆 |
| `tools.ts` | 搜索、读一篇、列任务行；每次执行都按当前内容核对范围和排除规则 | 可直接转成 `src/bot/tools.ts`，要加「列一个项目的笔记和任务」，搜索要加缓存 |
| `fixture-vault.ts` | 合成的笔记库，全部是编的内容 | 只用于测试 |
| `try-live.ts` | 用真实连接跑一次，只发上面的合成内容 | 只用于试跑 |

跑测试：

```bash
npx tsx --test tests/bot-loop-prototype.test.ts
```

用真实连接试跑（用本机命令行自己的登录，会消耗它的额度）：

```bash
npx tsx prototypes/bot-loop/try-live.ts codex
```

在线服务要先在环境变量里放密钥，名字和 `scripts/provider-smoke.ts` 一样，例如 `TANGROW_SMOKE_DEEPSEEK_KEY`。脚本不打印密钥。
